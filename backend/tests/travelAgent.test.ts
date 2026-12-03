import { randomUUID } from "node:crypto";
import { AIMessage, type BaseMessage, type ToolMessage } from "@langchain/core/messages";
import { copyCheckpoint, MemorySaver } from "@langchain/langgraph";
import { fakeModel, tool, type ToolRuntime } from "langchain";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createAgentRunner, type AgentRunInput, type AgentRunner, type RunEvent } from "../src/agent/agent.js";
import { RunCancelledError } from "../src/agent/errors.js";
import { createSearchFlightsTool } from "../src/agent/tools/searchFlights.js";

const NOW = new Date("2026-12-02T10:00:00Z");

const callSearch = (args: Record<string, unknown>, id: string = randomUUID()) =>
  new AIMessage({ content: "", tool_calls: [{ name: "search_flights", args, id, type: "tool_call" }] });

const toolTexts = (messages: BaseMessage[]) => messages.filter((m) => m.getType() === "tool").map((m) => m.text);
const numbers = (travel: { outbound: { flightNumber: string }[] } | null) => travel?.outbound.map((f) => f.flightNumber);
/** What the model was sent besides the system prompt. */
const conversation = (messages: BaseMessage[]) => messages.filter((m) => m.getType() !== "system");
const withToolCalls = (message: BaseMessage) => Boolean((message as AIMessage).tool_calls?.length);

const route = { origin: "Tel Aviv", destination: "London", departureDate: "2026-12-07" };

/** A search that only ends when its run is cancelled or times out. */
const waitingSearch = () =>
  tool(
    (_input, runtime: ToolRuntime) =>
      new Promise<string>((_resolve, reject) => runtime.signal?.addEventListener("abort", () => reject(runtime.signal!.reason))),
    { name: "search_flights", description: "Search flights", schema: z.object({ origin: z.string() }) },
  );

/** Runs a turn and cancels it as soon as it reports the event `on`. */
async function cancelledTurn(runner: AgentRunner, input: AgentRunInput, on: RunEvent["type"]) {
  const controller = new AbortController();
  const cancel = new RunCancelledError();
  const run = runner.run({ ...input, signal: controller.signal }, (e) => {
    if (e.type === on) controller.abort(cancel);
  });
  await expect(run).rejects.toBe(cancel);
}

describe("travel assistant agent", () => {
  it("runs the reference scenario: clarify, search, then refine keeping the context", async () => {
    const model = fakeModel()
      .respond(new AIMessage("What's your maximum budget?"))
      .respond(callSearch({ ...route, maxBudget: 500, maxStops: 0 }, "call-1"))
      .respond(new AIMessage("I found two direct flights."))
      .respond(callSearch({ ...route, maxBudget: 600, maxStops: 0 }))
      .respond(new AIMessage("With $600 there are three direct flights."));
    const runner = createAgentRunner({ model, checkpointer: new MemorySaver(), timeoutMs: 5000, now: () => NOW });
    const threadId = randomUUID();
    const say = (text: string) => runner.run({ threadId, messageId: randomUUID(), text });

    // Turn 1: the assistant asks instead of searching.
    const first = await say("I need a flight from Tel Aviv to London next Monday.");
    expect(first.text).toBe("What's your maximum budget?");
    expect(await runner.getTravel(threadId)).toBeNull();

    // Turn 2: the search runs and its real results reach the model and the state.
    const second = await say("Up to $500, preferably direct.");
    expect(second.text).toBe("I found two direct flights.");
    const afterSearch = toolTexts(model.calls[2]!.messages);
    expect(afterSearch).toHaveLength(1);
    expect(afterSearch[0]).toContain("LY315");
    expect(afterSearch[0]).toContain("BA164");
    expect(afterSearch[0]).not.toContain("VS454");
    const toolMessage = model.calls[2]!.messages.find((m) => m.getType() === "tool") as ToolMessage;
    expect(toolMessage.tool_call_id).toBe("call-1");
    let travel = await runner.getTravel(threadId);
    expect(travel?.status).toBe("ok");
    expect(travel?.context.maxBudget).toBe(500);
    expect(numbers(travel)).toEqual(["LY315", "BA164"]);

    // Turn 3: the follow-up sees the earlier conversation and replaces the travel state.
    await say("What if I increase my budget to $600?");
    const followUpInput = model.calls[3]!.messages;
    expect(followUpInput.map((m) => m.text)).toContain("I need a flight from Tel Aviv to London next Monday.");
    expect(toolTexts(followUpInput)[0]).toContain("LY315");
    travel = await runner.getTravel(threadId);
    expect(travel?.context).toMatchObject({ ...route, maxBudget: 600, maxStops: 0 });
    expect(numbers(travel)).toEqual(["LY315", "BA164", "VS454"]);

    expect(await runner.getTravel(randomUUID())).toBeNull();
  });

  it("answers two searches asked for in one turn", async () => {
    const both = new AIMessage({
      content: "",
      tool_calls: [
        { name: "search_flights", args: route, id: "call-monday", type: "tool_call" },
        { name: "search_flights", args: { ...route, departureDate: "2026-12-08" }, id: "call-tuesday", type: "tool_call" },
      ],
    });
    const model = fakeModel().respond(both).respond(new AIMessage("Both days have the same flights."));
    const runner = createAgentRunner({ model, checkpointer: new MemorySaver(), timeoutMs: 5000, now: () => NOW });
    const threadId = randomUUID();
    const events: RunEvent[] = [];

    const result = await runner.run({ threadId, messageId: randomUUID(), text: "Compare Monday and Tuesday" }, (e) =>
      events.push(e),
    );

    expect(result.text).toBe("Both days have the same flights.");
    expect(toolTexts(model.calls[1]!.messages)).toHaveLength(2);
    expect((await runner.getTravel(threadId))?.context.departureDate).toBe("2026-12-08");
    // Each search reports its results before it is reported as completed.
    const types = events.map((e) => e.type);
    expect(types.filter((t) => t === "flight_results")).toHaveLength(2);
    expect(types.filter((t) => t === "tool_completed")).toHaveLength(2);
    expect(types.indexOf("flight_results")).toBeLessThan(types.indexOf("tool_completed"));
    expect(types.lastIndexOf("flight_results")).toBeLessThan(types.lastIndexOf("tool_completed"));
  });

  it("lets the fallback model finish a turn in which the main model searched and then failed", async () => {
    const main = fakeModel()
      .respond(callSearch({ ...route, maxBudget: 500, maxStops: 0 }))
      .respond(Object.assign(new Error("HTTP 503"), { statusCode: 503 }));
    const fallback = fakeModel().respond(new AIMessage("I found two direct flights."));
    const runner = createAgentRunner({
      model: main,
      fallbackModel: fallback,
      checkpointer: new MemorySaver(),
      timeoutMs: 5000,
      now: () => NOW,
    });
    const threadId = randomUUID();

    const result = await runner.run({ threadId, messageId: randomUUID(), text: "Tel Aviv to London on Dec 7, up to $500, direct" });

    expect(result.text).toBe("I found two direct flights.");
    expect(main.callCount).toBe(2);
    // The fallback sees the search the main model asked for and its results.
    expect(toolTexts(fallback.calls[0]!.messages)[0]).toContain("LY315");
    expect(numbers(await runner.getTravel(threadId))).toEqual(["LY315", "BA164"]);
  });

  it("explains a rejected search to the model and leaves the travel state unchanged", async () => {
    const model = fakeModel()
      .respond(callSearch({ ...route, maxBudget: 500 }))
      .respond(new AIMessage("Found some."))
      .respond(callSearch({ ...route, departureDate: "2026-11-30" }))
      .respond(new AIMessage("That date is in the past."));
    const runner = createAgentRunner({ model, checkpointer: new MemorySaver(), timeoutMs: 5000, now: () => NOW });
    const threadId = randomUUID();
    await runner.run({ threadId, messageId: randomUUID(), text: "Tel Aviv to London on Dec 7, up to $500" });
    const before = await runner.getTravel(threadId);

    const result = await runner.run({ threadId, messageId: randomUUID(), text: "Actually, November 30" });

    expect(result.text).toBe("That date is in the past.");
    expect(toolTexts(model.calls[3]!.messages).at(-1)).toContain("date_in_past");
    expect(await runner.getTravel(threadId)).toEqual(before);
  });

  it("lets the model correct invalid arguments instead of failing the run", async () => {
    const model = fakeModel()
      .respond(callSearch({ origin: "Tel Aviv", departureDate: "2026-12-07" }))
      .respond(new AIMessage("Where would you like to fly to?"));
    const runner = createAgentRunner({ model, checkpointer: new MemorySaver(), timeoutMs: 5000, now: () => NOW });
    const threadId = randomUUID();

    const result = await runner.run({ threadId, messageId: randomUUID(), text: "From Tel Aviv on Dec 7" });

    expect(result.text).toBe("Where would you like to fly to?");
    const correction = toolTexts(model.calls[1]!.messages)[0];
    expect(correction).toContain("destination");
    expect(await runner.getTravel(threadId)).toBeNull();
  });

  it("reports tool progress, the flight results and the reply while it runs", async () => {
    const model = fakeModel()
      .respond(callSearch({ ...route, maxBudget: 500, maxStops: 0 }))
      .respond(new AIMessage("I found two direct flights."));
    const runner = createAgentRunner({ model, checkpointer: new MemorySaver(), timeoutMs: 5000, now: () => NOW });
    const events: RunEvent[] = [];

    const result = await runner.run(
      { threadId: randomUUID(), messageId: randomUUID(), text: "Tel Aviv to London on Dec 7, up to $500, direct" },
      (event) => events.push(event),
    );

    expect(events.map((e) => e.type)).toEqual(["tool_started", "flight_results", "tool_completed", "token"]);
    expect(events[0]).toEqual({ type: "tool_started", tool: "search_flights" });
    const results = events[1] as Extract<RunEvent, { type: "flight_results" }>;
    expect(numbers(results.travel)).toEqual(["LY315", "BA164"]);
    expect(results.travel.context.maxBudget).toBe(500);
    expect(events[2]).toEqual({ type: "tool_completed", tool: "search_flights" });
    const streamed = events.flatMap((e) => (e.type === "token" ? [e.delta] : [])).join("");
    expect(streamed).toBe(result.text);
    expect(result.text).toBe("I found two direct flights.");
  });

  it("reports only the reply for a turn without a search", async () => {
    const model = fakeModel().respond(new AIMessage("What's your maximum budget?"));
    const runner = createAgentRunner({ model, checkpointer: new MemorySaver(), timeoutMs: 5000, now: () => NOW });
    const events: RunEvent[] = [];

    await runner.run({ threadId: randomUUID(), messageId: randomUUID(), text: "Tel Aviv to London" }, (e) => events.push(e));

    expect(events).toEqual([{ type: "token", delta: "What's your maximum budget?" }]);
  });

  it("reports no flight results for a search that was rejected or crashed", async () => {
    const rejected = fakeModel()
      .respond(callSearch({ ...route, departureDate: "2026-11-30" }))
      .respond(new AIMessage("That date is in the past."));
    const events: RunEvent[] = [];
    await createAgentRunner({ model: rejected, checkpointer: new MemorySaver(), timeoutMs: 5000, now: () => NOW }).run(
      { threadId: randomUUID(), messageId: randomUUID(), text: "Tel Aviv to London on November 30" },
      (e) => events.push(e),
    );
    expect(events.map((e) => e.type)).toEqual(["tool_started", "tool_completed", "token"]);

    const crashing = tool(
      async () => {
        throw new Error("boom-secret");
      },
      { name: "search_flights", description: "Search flights", schema: z.object({ origin: z.string() }) },
    );
    const crashed = fakeModel().respond(callSearch({ origin: "Tel Aviv" })).respond(new AIMessage("Sorry, please try again."));
    const crashEvents: RunEvent[] = [];
    await createAgentRunner({
      model: crashed,
      checkpointer: new MemorySaver(),
      tools: [crashing],
      timeoutMs: 5000,
      now: () => NOW,
    }).run({ threadId: randomUUID(), messageId: randomUUID(), text: "Find a flight" }, (e) => crashEvents.push(e));
    expect(crashEvents.map((e) => e.type)).toEqual(["tool_started", "tool_completed", "token"]);
    expect(JSON.stringify(crashEvents)).not.toContain("boom-secret");
  });

  it("turns a tool crash into a safe message with no internal error text", async () => {
    const crashing = tool(
      async () => {
        throw new Error("boom-secret");
      },
      { name: "search_flights", description: "Search flights", schema: z.object({ origin: z.string() }) },
    );
    const model = fakeModel()
      .respond(callSearch({ origin: "Tel Aviv" }))
      .respond(new AIMessage("Sorry, the search could not be completed. Please try again."));
    const runner = createAgentRunner({
      model,
      checkpointer: new MemorySaver(),
      tools: [crashing],
      timeoutMs: 5000,
      now: () => NOW,
    });

    const result = await runner.run({ threadId: randomUUID(), messageId: randomUUID(), text: "Find a flight" });

    expect(result.text).toContain("could not be completed");
    const seenByModel = model.calls.flatMap((call) => call.messages.map((m) => m.text)).join("\n");
    expect(seenByModel).toContain("tool_failed");
    expect(seenByModel).not.toContain("boom-secret");
  });

  it("keeps answering a thread whose saved flight results predate the current contract", async () => {
    const model = fakeModel()
      .respond(callSearch(route))
      .respond(new AIMessage("I found flights."))
      .respond(new AIMessage("Sure, what else?"));
    const checkpointer = new MemorySaver();
    const runner = createAgentRunner({ model, checkpointer, timeoutMs: 5000, now: () => NOW });
    const threadId = randomUUID();
    await runner.run({ threadId, messageId: randomUUID(), text: "Tel Aviv to London on 7 December" });

    // Save the snapshot again as an older release stored it, without the newer fields, as the thread's latest checkpoint.
    const saved = (await checkpointer.getTuple({ configurable: { thread_id: threadId, checkpoint_ns: "" } }))!;
    const stale = copyCheckpoint(saved.checkpoint);
    const travel = stale.channel_values.travel as any;
    delete travel.context.cabin;
    for (const flight of travel.outbound) {
      for (const field of ["cabin", "layovers", "aircraft", "checkedBag"]) delete flight[field];
    }
    await checkpointer.put(saved.config, { ...stale, id: `${saved.checkpoint.id}-stale` }, saved.metadata!);

    // Reading the thread, as the travel endpoint does before any new message, does not return the stale snapshot.
    expect(await runner.getTravel(threadId)).toBeNull();

    const result = await runner.run({ threadId, messageId: randomUUID(), text: "Thanks" });

    expect(result.text).toBe("Sure, what else?");
    expect(await runner.getTravel(threadId)).toBeNull();
  });
});

describe("cancelled turns", () => {
  it("forgets a turn cancelled during a search", async () => {
    const model = fakeModel()
      .respond(new AIMessage("Where would you like to go?"))
      .respond(callSearch({ origin: "Tel Aviv" }))
      .respond(new AIMessage("Paris it is."));
    const runner = createAgentRunner({ model, checkpointer: new MemorySaver(), tools: [waitingSearch()], timeoutMs: 5000, now: () => NOW });
    const threadId = randomUUID();
    await runner.run({ threadId, messageId: randomUUID(), text: "I want to fly somewhere." });

    await cancelledTurn(runner, { threadId, messageId: randomUUID(), text: "From Tel Aviv." }, "tool_started");
    await runner.run({ threadId, messageId: randomUUID(), text: "Actually, to Paris." });

    const sent = conversation(model.calls[2]!.messages);
    expect(sent.map((m) => m.text)).toEqual(["I want to fly somewhere.", "Where would you like to go?", "Actually, to Paris."]);
    expect(sent.some(withToolCalls)).toBe(false);
  });

  it("forgets a cancelled first turn", async () => {
    const model = fakeModel().respond(callSearch({ origin: "Tel Aviv" })).respond(new AIMessage("Hello!"));
    const runner = createAgentRunner({ model, checkpointer: new MemorySaver(), tools: [waitingSearch()], timeoutMs: 5000, now: () => NOW });
    const threadId = randomUUID();

    await cancelledTurn(runner, { threadId, messageId: randomUUID(), text: "From Tel Aviv." }, "tool_started");
    await runner.run({ threadId, messageId: randomUUID(), text: "Hi" });

    expect(conversation(model.calls[1]!.messages).map((m) => m.text)).toEqual(["Hi"]);
  });

  it("restores the previous search when a turn is cancelled after its search ran", async () => {
    const model = fakeModel()
      .respond(callSearch({ ...route, maxBudget: 500 }))
      .respond(new AIMessage("Found some."))
      .respond(callSearch({ ...route, maxBudget: 600 }))
      .respond(new AIMessage("Never shown."));
    const runner = createAgentRunner({ model, checkpointer: new MemorySaver(), timeoutMs: 5000, now: () => NOW });
    const threadId = randomUUID();
    await runner.run({ threadId, messageId: randomUUID(), text: "Tel Aviv to London on Dec 7, up to $500" });

    await cancelledTurn(runner, { threadId, messageId: randomUUID(), text: "Up to $600 then" }, "tool_completed");

    expect((await runner.getTravel(threadId))?.context.maxBudget).toBe(500);

    // A first search cancelled the same way leaves no search behind.
    const first = createAgentRunner({
      model: fakeModel().respond(callSearch(route)).respond(new AIMessage("Never shown.")),
      checkpointer: new MemorySaver(),
      timeoutMs: 5000,
      now: () => NOW,
    });
    const fresh = randomUUID();
    await cancelledTurn(first, { threadId: fresh, messageId: randomUUID(), text: "Tel Aviv to London on Dec 7" }, "tool_completed");
    expect(await first.getTravel(fresh)).toBeNull();
  });

  it("keeps an earlier unanswered message when its retry is cancelled", async () => {
    const model = fakeModel()
      .respond(Object.assign(new Error("HTTP 400"), { statusCode: 400 }))
      .respond(new AIMessage("Answer to B."))
      .respond(callSearch({ origin: "Tel Aviv" }))
      .respond(new AIMessage("Answer to C."));
    const runner = createAgentRunner({ model, checkpointer: new MemorySaver(), tools: [waitingSearch()], timeoutMs: 5000, now: () => NOW });
    const threadId = randomUUID();
    const a = { threadId, messageId: randomUUID(), text: "A" };
    await expect(runner.run(a)).rejects.toThrow();
    await runner.run({ threadId, messageId: randomUUID(), text: "B" });

    await cancelledTurn(runner, { ...a, retry: true }, "tool_started");
    await runner.run({ threadId, messageId: randomUUID(), text: "C" });

    expect(conversation(model.calls[3]!.messages).map((m) => m.text)).toEqual(["A", "B", "Answer to B.", "C"]);
  });

  it("repairs a thread left with an unanswered tool call", async () => {
    const model = fakeModel().respond(callSearch({ origin: "Tel Aviv" })).respond(new AIMessage("Hello again."));
    const runner = createAgentRunner({ model, checkpointer: new MemorySaver(), tools: [waitingSearch()], timeoutMs: 50, now: () => NOW });
    const threadId = randomUUID();
    await expect(runner.run({ threadId, messageId: randomUUID(), text: "From Tel Aviv." })).rejects.toThrow();

    const result = await runner.run({ threadId, messageId: randomUUID(), text: "Hi" });

    expect(result.text).toBe("Hello again.");
    expect(model.calls[1]!.messages.some(withToolCalls)).toBe(false);
  });

  it("writes no flight results once the run is cancelled", async () => {
    const search = createSearchFlightsTool(() => NOW);
    const call = { name: "search_flights", args: route, id: "call-1", type: "tool_call" as const };
    const written: unknown[] = [];
    const writer = (chunk: unknown) => written.push(chunk);
    const cancel = new RunCancelledError();

    await expect(search.invoke(call, { signal: AbortSignal.abort(cancel), writer } as never)).rejects.toBe(cancel);
    expect(written).toEqual([]);

    // The same call on a live run does write them.
    await search.invoke(call, { writer } as never);
    expect(written).toHaveLength(1);
  });
});
