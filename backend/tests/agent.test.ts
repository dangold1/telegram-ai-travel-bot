import { randomUUID } from "node:crypto";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { fakeModel, tool, type ToolRuntime } from "langchain";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createAgentRunner, type RunEvent } from "../src/agent/agent.js";
import { classifyAgentError, isTransientLlmError, RunCancelledError } from "../src/agent/errors.js";
import { createModels, FALLBACK_GEMINI_MODEL } from "../src/agent/model.js";
import { createLogger } from "../src/observability/logger.js";
import { hangingModel, streamingModel } from "./helpers.js";

const NOW = new Date("2026-12-02T10:00:00Z");

function setup(model = fakeModel()) {
  const runner = createAgentRunner({ model, checkpointer: new MemorySaver(), tools: [], timeoutMs: 5000, now: () => NOW });
  return { model, runner };
}

const textsOf = (call: { messages: { text: string }[] }) => call.messages.map((m) => m.text);
const httpError = (statusCode: number) => Object.assign(new Error(`HTTP ${statusCode}`), { statusCode });

describe("agent runner", () => {
  it("answers one turn", async () => {
    const { runner } = setup(fakeModel().respond(new AIMessage("Hello")));
    const result = await runner.run({ threadId: randomUUID(), messageId: randomUUID(), text: "Hi" });
    expect(result).toEqual({ text: "Hello" });
  });

  it("keeps context between turns on one thread", async () => {
    const { model, runner } = setup(fakeModel().respond(new AIMessage("Nice to meet you")).respond(new AIMessage("Dan")));
    const threadId = randomUUID();
    await runner.run({ threadId, messageId: randomUUID(), text: "My name is Dan." });
    await runner.run({ threadId, messageId: randomUUID(), text: "What is my name?" });
    const second = textsOf(model.calls[1]!);
    expect(second).toContain("My name is Dan.");
    expect(second).toContain("Nice to meet you");
    expect(second).toContain("What is my name?");
  });

  it("keeps threads isolated", async () => {
    const { model, runner } = setup(fakeModel().respond(new AIMessage("ok")).respond(new AIMessage("ok")));
    await runner.run({ threadId: randomUUID(), messageId: randomUUID(), text: "My name is Dan." });
    await runner.run({ threadId: randomUUID(), messageId: randomUUID(), text: "What is my name?" });
    expect(textsOf(model.calls[1]!)).not.toContain("My name is Dan.");
  });

  it("sends the travel assistant prompt with today's date", async () => {
    const { model, runner } = setup(fakeModel().respond(new AIMessage("ok")));
    await runner.run({ threadId: randomUUID(), messageId: randomUUID(), text: "Hi" });
    const system = model.calls[0]!.messages.find((m) => m.getType() === "system");
    expect(system?.text).toContain("You are Navan Travel Assistant");
    expect(system?.text).toContain("Today is Wednesday, 2026-12-02.");
  });

  it("does not duplicate the user message when a failed run is retried", async () => {
    const { model, runner } = setup(fakeModel().respond(httpError(400)).respond(new AIMessage("ok")));
    const input = { threadId: randomUUID(), messageId: randomUUID(), text: "Find me a flight" };
    await expect(runner.run(input)).rejects.toThrow();
    await runner.run(input);
    const humans = model.calls[1]!.messages.filter((m) => m.getType() === "human");
    expect(humans.map((m) => m.text)).toEqual(["Find me a flight"]);
  });

  it("returns the stored answer when an answered message is retried", async () => {
    const { model, runner } = setup(fakeModel().respond(new AIMessage("First answer.")).respond(new AIMessage("Second answer.")));
    const input = { threadId: randomUUID(), messageId: randomUUID(), text: "Find me a flight" };
    await runner.run(input);
    const events: RunEvent[] = [];

    const retried = await runner.run({ ...input, retry: true }, (e) => events.push(e));

    expect(retried).toEqual({ text: "First answer." });
    expect(model.callCount).toBe(1);
    expect(events).toEqual([{ type: "token", delta: "First answer." }]);
  });

  it("asks the model when a retried message has no answer on the thread", async () => {
    const { model, runner } = setup(fakeModel().respond(httpError(400)).respond(new AIMessage("Answer.")));
    const input = { threadId: randomUUID(), messageId: randomUUID(), text: "Find me a flight" };
    await expect(runner.run(input)).rejects.toThrow();

    const retried = await runner.run({ ...input, retry: true });

    expect(retried).toEqual({ text: "Answer." });
    expect(model.callCount).toBe(2);
  });

  it("does not answer a retried message with the reply to an earlier one", async () => {
    const { model, runner } = setup(fakeModel().respond(new AIMessage("Answer to A.")).respond(new AIMessage("Answer to B.")));
    const threadId = randomUUID();
    await runner.run({ threadId, messageId: randomUUID(), text: "A" });

    // B's first run failed before it reached the thread, so the thread still ends with the answer to A.
    const retried = await runner.run({ threadId, messageId: randomUUID(), text: "B", retry: true });

    expect(retried).toEqual({ text: "Answer to B." });
    expect(model.callCount).toBe(2);
  });

  it("sends the message and the prompt as text content blocks", async () => {
    const { model, runner } = setup(fakeModel().respond(new AIMessage("ok")));
    await runner.run({ threadId: randomUUID(), messageId: randomUUID(), text: "Hi" });
    const [system, human] = model.calls[0]!.messages;
    expect(system!.getType()).toBe("system");
    expect(system!.content).toEqual([{ type: "text", text: expect.stringContaining("You are Navan Travel Assistant") }]);
    expect(human!.content).toEqual([{ type: "text", text: "Hi" }]);
  });

  it("keeps model reasoning out of the reply", async () => {
    const thinking = new AIMessage({
      contentBlocks: [
        { type: "reasoning", reasoning: "thinking" },
        { type: "text", text: "Answer." },
      ],
    });
    const { runner } = setup(fakeModel().respond(thinking));
    const events: RunEvent[] = [];

    const result = await runner.run({ threadId: randomUUID(), messageId: randomUUID(), text: "Hi" }, (e) => events.push(e));

    expect(result.text).toBe("Answer.");
    expect(JSON.stringify(events)).not.toContain("thinking");
  });

  it("rejects an empty model answer instead of returning it", async () => {
    const { runner } = setup(fakeModel().respond(new AIMessage("")));
    const error = await runner.run({ threadId: randomUUID(), messageId: randomUUID(), text: "Hi" }).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(classifyAgentError(error).code).toBe("agent_error");
  });
});

describe("LLM retries and timeout", () => {
  const retrying = (model: ReturnType<typeof fakeModel>, maxRetries = 2) =>
    createAgentRunner({
      model,
      checkpointer: new MemorySaver(),
      tools: [],
      timeoutMs: 5000,
      maxRetries,
      retryInitialDelayMs: 1,
      now: () => NOW,
    });
  const input = () => ({ threadId: randomUUID(), messageId: randomUUID(), text: "Hi" });

  it("retries a transient failure and answers", async () => {
    const model = fakeModel().respond(httpError(503)).respond(new AIMessage("Hello"));
    const result = await retrying(model).run(input());
    expect(result.text).toBe("Hello");
    expect(model.callCount).toBe(2);
  });

  it("gives up after the configured number of retries", async () => {
    const model = fakeModel().respond(httpError(503)).respond(httpError(503)).respond(httpError(503));
    const error = await retrying(model, 2)
      .run(input())
      .catch((e) => e);
    expect(model.callCount).toBe(3);
    expect(classifyAgentError(error).code).toBe("llm_unavailable");
  });

  it("does not retry an invalid request or an authentication failure", async () => {
    for (const status of [400, 401]) {
      const model = fakeModel().respond(httpError(status)).respond(new AIMessage("never reached"));
      await expect(retrying(model).run(input())).rejects.toThrow();
      expect(model.callCount, `status ${status}`).toBe(1);
    }
  });

  it("stops a run that exceeds the timeout, without calling the model again", async () => {
    const model = hangingModel();
    const runner = createAgentRunner({
      model,
      checkpointer: new MemorySaver(),
      tools: [],
      timeoutMs: 20,
      maxRetries: 2,
      retryInitialDelayMs: 1,
      now: () => NOW,
    });

    const error = await runner.run(input()).catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(classifyAgentError(error)).toMatchObject({ code: "llm_unavailable", retryable: true });
    expect(model.callCount).toBe(1);
  });
});

describe("cancellation", () => {
  const input = () => ({ threadId: randomUUID(), messageId: randomUUID(), text: "Hi" });

  it("stops a model call when the run is cancelled", async () => {
    const model = hangingModel();
    const { runner } = setup(model as never);
    const controller = new AbortController();
    const cancel = new RunCancelledError();
    const run = runner.run({ ...input(), signal: controller.signal });
    await vi.waitFor(() => expect(model.callCount).toBe(1));

    const cancelledAt = Date.now();
    controller.abort(cancel);

    await expect(run).rejects.toBe(cancel);
    expect(Date.now() - cancelledAt).toBeLessThan(1000);
  });

  it("does not report a cancelled tool as a tool failure", async () => {
    const waiting = tool(
      (_input, runtime: ToolRuntime) =>
        new Promise<string>((_resolve, reject) => runtime.signal?.addEventListener("abort", () => reject(runtime.signal!.reason))),
      { name: "wait", description: "Waits until the run is cancelled", schema: z.object({}) },
    );
    const model = fakeModel().respond(
      new AIMessage({ content: "", tool_calls: [{ name: "wait", args: {}, id: "call-1", type: "tool_call" }] }),
    );
    const lines: Record<string, unknown>[] = [];
    const runner = createAgentRunner({
      model,
      checkpointer: new MemorySaver(),
      tools: [waiting],
      timeoutMs: 5000,
      logger: createLogger("info", (line) => lines.push(JSON.parse(line))),
      now: () => NOW,
    });
    const controller = new AbortController();
    const cancel = new RunCancelledError();

    const run = runner.run({ ...input(), signal: controller.signal }, (e) => {
      if (e.type === "tool_started") controller.abort(cancel);
    });

    await expect(run).rejects.toBe(cancel);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lines.map((l) => l.event)).not.toContain("tool_failed");
  });

  it("rejects a run cancelled before it started", async () => {
    const { model, runner } = setup(fakeModel().respond(new AIMessage("Too late.")));
    const cancel = new RunCancelledError();

    await expect(runner.run({ ...input(), signal: AbortSignal.abort(cancel) })).rejects.toBe(cancel);

    expect(model.callCount).toBe(0);
  });
});

describe("model fallback", () => {
  const withFallback =(model: ReturnType<typeof fakeModel>, fallbackModel: ReturnType<typeof fakeModel>, maxRetries = 0) =>
    createAgentRunner({
      model,
      fallbackModel,
      checkpointer: new MemorySaver(),
      tools: [],
      timeoutMs: 5000,
      maxRetries,
      retryInitialDelayMs: 1,
      now: () => NOW,
    });
  const input = () => ({ threadId: randomUUID(), messageId: randomUUID(), text: "Hi" });

  it("falls back to the second model when the first fails", async () => {
    const main = fakeModel().respond(httpError(503));
    const fallback = fakeModel().respond(new AIMessage("From the fallback."));

    const result = await withFallback(main, fallback).run(input());

    expect(result.text).toBe("From the fallback.");
    expect(main.callCount).toBe(1);
    expect(fallback.callCount).toBe(1);
  });

  it("falls back when the first model takes too long to answer", async () => {
    const main = hangingModel();
    const fallback = fakeModel().respond(new AIMessage("From the fallback."));
    const runner = createAgentRunner({
      model: main,
      fallbackModel: fallback,
      mainModelTimeoutMs: 20,
      checkpointer: new MemorySaver(),
      tools: [],
      timeoutMs: 5000,
      now: () => NOW,
    });

    const result = await runner.run(input());

    expect(result.text).toBe("From the fallback.");
    expect(main.callCount).toBe(1);
    expect(fallback.callCount).toBe(1);
  });

  it("reports llm_unavailable when both models fail", async () => {
    const main = fakeModel().respond(httpError(503)).respond(httpError(503));
    const fallback = fakeModel().respond(httpError(503)).respond(httpError(503));

    const error = await withFallback(main, fallback, 1)
      .run(input())
      .catch((e) => e);

    expect(classifyAgentError(error).code).toBe("llm_unavailable");
    expect(main.callCount).toBe(2);
    expect(fallback.callCount).toBe(2);
  });
});

describe("streamed text", () => {
  const input = () => ({ threadId: randomUUID(), messageId: randomUUID(), text: "Hi" });
  /** What a client shows after these events: a restart drops the text streamed so far. */
  const shown = (events: RunEvent[]) =>
    events.reduce((text, e) => (e.type === "token" ? (e.restart ? "" : text) + e.delta : text), "");
  const restarts = (events: RunEvent[]) => events.filter((e) => e.type === "token" && e.restart).length;

  it("starts the text over when the fallback answers after a partial answer", async () => {
    const main = streamingModel({ text: "Here is a partial ", error: httpError(503) });
    const fallback = fakeModel().respond(new AIMessage("Clean answer."));
    const runner = createAgentRunner({
      model: main,
      fallbackModel: fallback,
      checkpointer: new MemorySaver(),
      tools: [],
      timeoutMs: 5000,
      now: () => NOW,
    });
    const events: RunEvent[] = [];

    const result = await runner.run(input(), (e) => events.push(e));

    expect(result.text).toBe("Clean answer.");
    expect(events[0]).toEqual({ type: "token", delta: "Here " });
    expect(restarts(events)).toBe(1);
    expect(shown(events)).toBe("Clean answer.");
  });

  it("starts the text over when a retry answers after a partial answer", async () => {
    const model = streamingModel({ text: "Here is a partial ", error: httpError(503) }, { text: "Clean answer." });
    const runner = createAgentRunner({
      model,
      checkpointer: new MemorySaver(),
      tools: [],
      timeoutMs: 5000,
      maxRetries: 1,
      retryInitialDelayMs: 1,
      now: () => NOW,
    });
    const events: RunEvent[] = [];

    const result = await runner.run(input(), (e) => events.push(e));

    expect(result.text).toBe("Clean answer.");
    expect(restarts(events)).toBe(1);
    expect(shown(events)).toBe("Clean answer.");
  });

  it("marks no restart in an answer that streams in one go", async () => {
    const { runner } = setup(streamingModel({ text: "One two three." }) as never);
    const events: RunEvent[] = [];

    await runner.run(input(), (e) => events.push(e));

    expect(events.map((e) => e.type)).toEqual(["token", "token", "token"]);
    expect(restarts(events)).toBe(0);
    expect(shown(events)).toBe("One two three.");
  });
});

describe("fallback log", () => {
  const input = (text = "Hi") => ({ threadId: randomUUID(), messageId: randomUUID(), text, trace: { requestId: "req-1" } });
  const named = <T extends object>(model: T, name: string) => Object.assign(model, { model: name });
  function setupLogged(
    main: BaseChatModel,
    fallback: BaseChatModel,
    options: { mainModelTimeoutMs?: number; timeoutMs?: number; maxRetries?: number } = {},
  ) {
    const lines: Record<string, unknown>[] = [];
    const runner = createAgentRunner({
      model: named(main, "main-model"),
      fallbackModel: named(fallback, "fallback-model"),
      mainModelTimeoutMs: options.mainModelTimeoutMs,
      checkpointer: new MemorySaver(),
      tools: [],
      timeoutMs: options.timeoutMs ?? 5000,
      maxRetries: options.maxRetries,
      retryInitialDelayMs: 1,
      logger: createLogger("info", (line) => lines.push(JSON.parse(line))),
      now: () => NOW,
    });
    const fallbacks = () => lines.filter((l) => String(l.event).startsWith("model_fallback"));
    const events = () => fallbacks().map((l) => l.event);
    return { runner, lines, fallbacks, events };
  }

  it("logs the start and the success of a fallback with both model names, the reason and the request id, and no content", async () => {
    const { runner, lines, fallbacks } = setupLogged(
      fakeModel().respond(httpError(503)),
      fakeModel().respond(new AIMessage("From the fallback.")),
    );

    await runner.run(input("my secret plan"));

    const models = { requestId: "req-1", primaryModel: "main-model", fallbackModel: "fallback-model" };
    expect(fallbacks()).toEqual([
      expect.objectContaining({ level: "warn", event: "model_fallback_started", ...models, reason: "http_503" }),
      expect.objectContaining({ level: "info", event: "model_fallback_succeeded", ...models }),
    ]);
    const log = JSON.stringify(lines);
    expect(log).not.toContain("my secret plan");
    expect(log).not.toContain("Navan Travel Assistant");
    expect(log).not.toContain("From the fallback.");
  });

  it("gives timeout as the reason when the main model was too slow", async () => {
    const { runner, fallbacks } = setupLogged(hangingModel(), fakeModel().respond(new AIMessage("From the fallback.")), {
      mainModelTimeoutMs: 20,
    });

    await runner.run(input());

    expect(fallbacks()).toMatchObject([
      { event: "model_fallback_started", reason: "timeout", requestId: "req-1" },
      { event: "model_fallback_succeeded" },
    ]);
  });

  it("logs the start and the failure when the fallback fails too", async () => {
    const { runner, fallbacks } = setupLogged(fakeModel().respond(httpError(503)), fakeModel().respond(httpError(500)));

    await expect(runner.run(input())).rejects.toThrow();

    expect(fallbacks()).toMatchObject([
      { level: "warn", event: "model_fallback_started", reason: "http_503" },
      { level: "error", event: "model_fallback_failed", reason: "http_500" },
    ]);
  });

  it("logs one start and one outcome across retries", async () => {
    const { runner, events } = setupLogged(
      fakeModel().respond(httpError(503)).respond(httpError(503)).respond(httpError(503)),
      fakeModel().respond(httpError(503)).respond(httpError(503)).respond(new AIMessage("From the fallback.")),
      { maxRetries: 2 },
    );

    expect((await runner.run(input())).text).toBe("From the fallback.");

    expect(events()).toEqual(["model_fallback_started", "model_fallback_succeeded"]);
  });

  it("logs a skipped fallback, not a started one, when the run has already timed out", async () => {
    const { runner, fallbacks } = setupLogged(hangingModel(), fakeModel().respond(new AIMessage("Too late.")), {
      timeoutMs: 50,
    });

    await expect(runner.run(input())).rejects.toThrow();

    expect(fallbacks()).toMatchObject([{ level: "warn", event: "model_fallback_skipped", requestId: "req-1" }]);
  });

  it("logs nothing when the main model answers", async () => {
    const { runner, fallbacks } = setupLogged(fakeModel().respond(new AIMessage("Hello")), fakeModel());

    await runner.run(input());

    expect(fallbacks()).toEqual([]);
  });
});

describe("prompt by capability", () => {
  const promptFor = async (flightCards?: boolean) => {
    const { model, runner } = setup(fakeModel().respond(new AIMessage("ok")));
    await runner.run({ threadId: randomUUID(), messageId: randomUUID(), text: "Hi", flightCards });
    return model.calls[0]!.messages.find((m) => m.getType() === "system")!.text;
  };

  it("tells the model not to list flights in a chat that shows flight cards", async () => {
    const prompt = await promptFor(true);
    expect(prompt).toContain("as a card below your reply");
    expect(prompt).toContain("Do not list the flights");
    expect(prompt).not.toContain("one per line");
  });

  it("asks for one line per flight in a chat without cards", async () => {
    const prompt = await promptFor();
    expect(prompt).toContain("one per line");
    expect(prompt).not.toContain("card");
  });

  it("tells the model not to volunteer that the flights are sample data", async () => {
    for (const prompt of [await promptFor(true), await promptFor()]) {
      expect(prompt).toContain("Do not mention that the flights are sample or demo data unless");
    }
  });

  it("tells the model to search economy unless the traveler asks for business", async () => {
    for (const prompt of [await promptFor(true), await promptFor()]) {
      expect(prompt).toContain("Search economy unless the traveler asks for business");
    }
  });

  it("tells the model to name a few destinations, never the whole city list, for a route that is not served", async () => {
    for (const prompt of [await promptFor(true), await promptFor()]) {
      expect(prompt).toContain("name up to five of the cities flown to from the origin");
      expect(prompt).toContain("one main airport in every country");
      expect(prompt).not.toContain("list the supported cities");
    }
  });
});

describe("createModels", () => {
  const modelsFor = (GEMINI_MODEL: string) => createModels({ GEMINI_MODEL, GOOGLE_API_KEY: "test-key" });

  it("adds the fallback model to any other configured model", () => {
    const { model, fallbackModel } = modelsFor("gemini-3.5-flash");
    expect(model.model).toBe("gemini-3.5-flash");
    expect(fallbackModel?.model).toBe(FALLBACK_GEMINI_MODEL);
  });

  it("has no fallback when the configured model is the fallback model itself", () => {
    const { model, fallbackModel } = modelsFor(FALLBACK_GEMINI_MODEL);
    expect(model.model).toBe("gemini-3.5-flash-lite");
    expect(fallbackModel).toBeUndefined();
  });
});

describe("LLM error classification", () => {
  it("treats rate limits and server errors as transient and reads Retry-After", () => {
    const err = Object.assign(new Error("slow down"), { statusCode: 429, headers: { "retry-after": "3" } });
    expect(isTransientLlmError(err)).toBe(true);
    expect((err as { retryAfterMs?: number }).retryAfterMs).toBe(3000);
    expect(isTransientLlmError(httpError(503))).toBe(true);
    expect(isTransientLlmError(new TypeError("fetch failed"))).toBe(true);
  });

  it("treats invalid requests and auth failures as permanent", () => {
    expect(isTransientLlmError(httpError(400))).toBe(false);
    expect(isTransientLlmError(httpError(401))).toBe(false);
  });

  it("maps failures to safe, user-facing errors", () => {
    expect(classifyAgentError(httpError(429))).toEqual({
      code: "llm_unavailable",
      message: "The assistant is temporarily unavailable. Please try again in a moment.",
      retryable: true,
    });
    expect(classifyAgentError(new DOMException("timed out", "TimeoutError")).code).toBe("llm_unavailable");
    expect(classifyAgentError(httpError(400))).toEqual({
      code: "agent_error",
      message: "Something went wrong while answering. Please try again.",
      retryable: true,
    });
  });
});
