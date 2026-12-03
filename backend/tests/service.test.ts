import { randomUUID } from "node:crypto";
import { AIMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { fakeModel } from "langchain";
import { describe, expect, it, vi } from "vitest";
import { createAgentRunner } from "../src/agent/agent.js";
import { EmptyResponseError } from "../src/agent/errors.js";
import type { AgentEvent, TravelSnapshot } from "@app/shared/contract";
import { createConversationRepository } from "../src/conversations/conversation.repository.js";
import { ConversationNotFoundError, createConversationService } from "../src/conversations/conversation.service.js";
import { createMessageRepository } from "../src/conversations/message.repository.js";
import type { Db } from "../src/db/pool.js";
import { createLogger, type Logger } from "../src/observability/logger.js";
import { createTestDb, deferred, silentLogger, stubRunner } from "./helpers.js";

const OWNER = "web:alice";

async function setup(
  script: Parameters<typeof stubRunner>[0],
  travel: TravelSnapshot | null = null,
  options: { logger?: Logger; resultTimeoutMs?: number } = {},
) {
  const db = await createTestDb();
  const runner = stubRunner(script, travel);
  const service = createConversationService({
    conversations: createConversationRepository(db),
    messages: createMessageRepository(db),
    runner,
    logger: options.logger ?? silentLogger,
    resultTimeoutMs: options.resultTimeoutMs,
  });
  const conversation = await service.createWebConversation(OWNER);
  const input = (message: string) => ({
    channel: "web" as const,
    ownerId: OWNER,
    conversationId: conversation.id,
    message,
    messageId: randomUUID(),
  });
  const send = (message: string, messageId: string = randomUUID(), onEvent?: (e: AgentEvent) => void) =>
    service.processMessage({ ...input(message), messageId }, onEvent);
  const transcript = async () =>
    (await service.listMessages(OWNER, conversation.id)).map((m) => `${m.role}:${m.content}:${m.status}`);
  return { service, runner, conversation, input, send, transcript };
}

const rateLimited = () => Object.assign(new Error("quota"), { statusCode: 429 });

describe("processMessage", () => {
  it("stores both messages and reports the reply", async () => {
    const { send, service, conversation } = await setup(["Here are your flights."]);
    const events: AgentEvent[] = [];
    const messageId = randomUUID();

    const result = await send("Find me a flight", messageId, (e) => events.push(e));

    expect(result).toMatchObject({ status: "completed", content: "Here are your flights." });
    expect(events.map((e) => e.type)).toEqual(["agent_started", "completed"]);
    const [user, assistant] = await service.listMessages(OWNER, conversation.id);
    expect(user).toMatchObject({ id: messageId, role: "user", content: "Find me a flight", status: "completed" });
    expect(assistant).toMatchObject({ role: "assistant", content: "Here are your flights.", status: "completed" });
    expect(result.status === "completed" && result.messageId).toBe(assistant!.id);
  });

  it("refuses another owner's conversation without writing or running anything", async () => {
    const { service, runner, conversation, transcript } = await setup(["never"]);
    const asMallory = { channel: "web" as const, ownerId: "web:mallory", conversationId: conversation.id };

    await expect(
      service.processMessage({ ...asMallory, message: "hi", messageId: randomUUID() }),
    ).rejects.toBeInstanceOf(ConversationNotFoundError);
    await expect(service.listMessages("web:mallory", conversation.id)).rejects.toBeInstanceOf(ConversationNotFoundError);
    await expect(service.getTravel("web:mallory", conversation.id)).rejects.toBeInstanceOf(ConversationNotFoundError);
    expect(runner.calls).toHaveLength(0);
    expect(await transcript()).toEqual([]);
  });

  it("sends only the new message on the conversation's own thread", async () => {
    const { send, runner, conversation } = await setup(["one", "two"]);
    await send("first");
    await send("second");
    expect(runner.calls.map((c) => c.threadId)).toEqual([conversation.threadId, conversation.threadId]);
    expect(runner.calls.map((c) => c.text)).toEqual(["first", "second"]);
  });

  it("gives two Telegram users separate threads", async () => {
    const { service } = await setup([]);
    const one = await service.getOrCreateTelegramConversation("telegram:1");
    const two = await service.getOrCreateTelegramConversation("telegram:2");
    expect(one.threadId).not.toBe(two.threadId);
    expect((await service.getOrCreateTelegramConversation("telegram:1")).threadId).toBe(one.threadId);
  });

  it("reports an LLM failure as retryable and marks the message failed", async () => {
    const { send, transcript } = await setup([rateLimited()]);
    const events: AgentEvent[] = [];

    const result = await send("Find me a flight", randomUUID(), (e) => events.push(e));

    expect(result).toEqual({
      status: "failed",
      error: {
        code: "llm_unavailable",
        message: "The assistant is temporarily unavailable. Please try again in a moment.",
        retryable: true,
      },
    });
    expect(events.at(-1)).toMatchObject({ type: "error", code: "llm_unavailable", retryable: true });
    expect(await transcript()).toEqual(["user:Find me a flight:failed"]);
  });

  it("retries a failed message without storing it twice", async () => {
    const { send, runner, transcript } = await setup([rateLimited(), "Here you go."]);
    const messageId = randomUUID();
    await send("Find me a flight", messageId);

    const retry = await send("Find me a flight", messageId);

    expect(retry).toMatchObject({ status: "completed", content: "Here you go." });
    expect(await transcript()).toEqual(["user:Find me a flight:completed", "assistant:Here you go.:completed"]);
    expect(runner.calls.map((c) => c.messageId)).toEqual([messageId, messageId]);
    // The agent is told this is a retry, so an answer it already gave is not generated again.
    expect(runner.calls.map((c) => c.retry)).toEqual([false, true]);
  });

  it("finishes the run when the listener throws", async () => {
    const { send, runner, transcript } = await setup(["Here you go."]);

    const result = await send("Find me a flight", randomUUID(), () => {
      throw new Error("the tab was closed");
    });

    expect(result).toMatchObject({ status: "completed", content: "Here you go." });
    expect(runner.calls).toHaveLength(1);
    expect(await transcript()).toEqual(["user:Find me a flight:completed", "assistant:Here you go.:completed"]);
  });

  it("keeps a reply when updating the conversation timestamp fails", async () => {
    const db = await createTestDb();
    const conversations = createConversationRepository(db);
    conversations.touch = () => Promise.reject(new Error("connection terminated"));
    const runner = stubRunner(["Here you go."]);
    const service = createConversationService({ conversations, messages: createMessageRepository(db), runner, logger: silentLogger });
    const conversation = await service.createWebConversation(OWNER);

    const result = await service.processMessage({
      channel: "web",
      ownerId: OWNER,
      conversationId: conversation.id,
      message: "hello",
      messageId: randomUUID(),
    });

    expect(result).toMatchObject({ status: "completed", content: "Here you go." });
    expect(runner.calls).toHaveLength(1);
    expect((await service.listMessages(OWNER, conversation.id)).map((m) => `${m.role}:${m.status}`)).toEqual([
      "user:completed",
      "assistant:completed",
    ]);
  });

  it("answers a repeated completed request from the transcript, without a run", async () => {
    const { send, runner } = await setup(["Here you go."]);
    const messageId = randomUUID();
    const first = await send("Find me a flight", messageId);
    const events: AgentEvent[] = [];

    const again = await send("Find me a flight", messageId, (e) => events.push(e));

    expect(again).toEqual(first);
    expect(events.map((e) => e.type)).toEqual(["completed"]);
    expect(runner.calls).toHaveLength(1);
  });

  it("answers in_progress for a request that is still running", async () => {
    const gate = deferred<string>();
    const { send, runner, transcript } = await setup([() => gate.promise]);
    const messageId = randomUUID();
    const first = send("Find me a flight", messageId);
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));

    const duplicate = await send("Find me a flight", messageId);

    expect(duplicate).toEqual({
      status: "failed",
      // Retryable: once the run has finished, the same request returns the stored reply.
      error: { code: "in_progress", message: "Your previous message is still being processed.", retryable: true },
    });
    gate.resolve("Done.");
    expect(await first).toMatchObject({ status: "completed", content: "Done." });
    expect(runner.calls).toHaveLength(1);
    expect(await transcript()).toEqual(["user:Find me a flight:completed", "assistant:Done.:completed"]);
  });

  it("rejects a request id that belongs to another conversation", async () => {
    const { service, send, runner } = await setup(["first reply"]);
    const messageId = randomUUID();
    await send("hello", messageId);
    const other = await service.createWebConversation(OWNER);

    const result = await service.processMessage({
      channel: "web",
      ownerId: OWNER,
      conversationId: other.id,
      message: "hello",
      messageId,
    });

    expect(result).toMatchObject({ status: "failed", error: { code: "agent_error", retryable: false } });
    expect(runner.calls).toHaveLength(1);
    expect(await service.listMessages(OWNER, other.id)).toEqual([]);
  });

  it("stores two concurrent messages one after the other, each followed by its own reply", async () => {
    const gate = deferred<string>();
    const { send, runner, transcript } = await setup([() => gate.promise, "reply two"]);
    const idOne = randomUUID();
    const idTwo = randomUUID();

    const first = send("one", idOne);
    const second = send("two", idTwo);
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    // The second message is not persisted, let alone run, while the first holds the conversation.
    expect(await transcript()).toEqual(["user:one:pending"]);

    gate.resolve("reply one");
    await Promise.all([first, second]);
    expect(await transcript()).toEqual([
      "user:one:completed",
      "assistant:reply one:completed",
      "user:two:completed",
      "assistant:reply two:completed",
    ]);

    // Each request id is associated with its own reply.
    expect(await send("one", idOne)).toMatchObject({ status: "completed", content: "reply one" });
    expect(await send("two", idTwo)).toMatchObject({ status: "completed", content: "reply two" });
    expect(runner.calls).toHaveLength(2);
  });

  it("keeps replies with their messages when an earlier message is retried after a later one", async () => {
    const { send, runner, transcript } = await setup([rateLimited(), "reply two", "reply one"]);
    const idOne = randomUUID();
    const idTwo = randomUUID();
    await send("one", idOne);
    await send("two", idTwo);

    await send("one", idOne);

    expect(await transcript()).toEqual([
      "user:two:completed",
      "assistant:reply two:completed",
      "user:one:completed",
      "assistant:reply one:completed",
    ]);
    expect(await send("two", idTwo)).toMatchObject({ content: "reply two" });
    expect(await send("one", idOne)).toMatchObject({ content: "reply one" });
    expect(runner.calls).toHaveLength(3);
  });

  it("runs different conversations concurrently", async () => {
    const gate = deferred<string>();
    const { service, send, runner } = await setup([() => gate.promise, "reply in B"]);
    const held = send("in A");
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    const b = await service.createWebConversation(OWNER);

    const inB = await service.processMessage({
      channel: "web",
      ownerId: OWNER,
      conversationId: b.id,
      message: "in B",
      messageId: randomUUID(),
    });

    expect(inB).toMatchObject({ status: "completed", content: "reply in B" });
    gate.resolve("reply in A");
    expect(await held).toMatchObject({ status: "completed", content: "reply in A" });
  });

  it("presents each result before the next message of the conversation starts", async () => {
    const order: string[] = [];
    const { service, input } = await setup([
      async () => (order.push("run one"), "reply one"),
      async () => (order.push("run two"), "reply two"),
    ]);
    const present = (label: string) => async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push(`presented ${label}`);
    };

    await Promise.all([
      service.processMessage(input("one"), undefined, present("one")),
      service.processMessage(input("two"), undefined, present("two")),
    ]);

    expect(order).toEqual(["run one", "presented one", "run two", "presented two"]);
  });

  it("releases the conversation when presenting a result throws", async () => {
    const lines: Record<string, unknown>[] = [];
    const { service, input } = await setup(["reply one", "reply two"], null, {
      logger: createLogger("info", (line) => lines.push(JSON.parse(line))),
    });

    const first = await service.processMessage(input("one"), undefined, () => Promise.reject(new Error("socket closed")));
    const second = await service.processMessage(input("two"));

    expect(first).toMatchObject({ status: "completed", content: "reply one" });
    expect(second).toMatchObject({ status: "completed", content: "reply two" });
    expect(lines).toContainEqual(expect.objectContaining({ level: "error", event: "reply_presentation_failed" }));
  });

  it("releases the conversation when presenting a result never ends", async () => {
    const lines: Record<string, unknown>[] = [];
    const { service, input } = await setup(["reply one", "reply two"], null, {
      logger: createLogger("info", (line) => lines.push(JSON.parse(line))),
      resultTimeoutMs: 20,
    });

    const first = await service.processMessage(input("one"), undefined, () => new Promise<void>(() => {}));
    const second = await service.processMessage(input("two"));

    expect(first).toMatchObject({ status: "completed", content: "reply one" });
    expect(second).toMatchObject({ status: "completed", content: "reply two" });
    expect(lines).toContainEqual(expect.objectContaining({ level: "error", event: "reply_presentation_timeout" }));
  });

  it("forwards the run's events in order and logs each tool with its duration", async () => {
    const lines: Record<string, unknown>[] = [];
    const db = await createTestDb();
    const runner = stubRunner([
      async (_input, onEvent) => {
        onEvent?.({ type: "tool_started", tool: "search_flights" });
        await new Promise((resolve) => setTimeout(resolve, 5));
        onEvent?.({ type: "tool_completed", tool: "search_flights" });
        onEvent?.({ type: "token", delta: "Done." });
        return "Done.";
      },
    ]);
    const service = createConversationService({
      conversations: createConversationRepository(db),
      messages: createMessageRepository(db),
      runner,
      logger: createLogger("info", (line) => lines.push(JSON.parse(line))),
    });
    const conversation = await service.createWebConversation(OWNER);
    const events: AgentEvent[] = [];

    await service.processMessage(
      { channel: "web", ownerId: OWNER, conversationId: conversation.id, message: "secret trip to London", messageId: randomUUID() },
      (e) => events.push(e),
    );

    expect(events.map((e) => e.type)).toEqual(["agent_started", "tool_started", "tool_completed", "token", "completed"]);
    const toolLog = lines.find((l) => l.event === "tool_completed");
    expect(toolLog).toMatchObject({ tool: "search_flights", conversationId: conversation.id, channel: "web" });
    expect(toolLog!.durationMs).toBeGreaterThanOrEqual(4);
    expect(toolLog!.runId).toBe(lines.find((l) => l.event === "agent_run_completed")!.runId);
    // Logs carry identifiers and timings, never what was said.
    expect(JSON.stringify(lines)).not.toContain("secret trip");
    expect(JSON.stringify(lines)).not.toContain("Done.");
  });

  it("fails the run when the reply cannot be stored, and completes on retry with one user message", async () => {
    const db = await createTestDb();
    const messages = createMessageRepository(db);
    const insertReply = messages.insertReply;
    let failures = 1;
    messages.insertReply = (input) =>
      failures-- > 0 ? Promise.reject(new Error("connection terminated")) : insertReply(input);
    const runner = stubRunner(["first answer", "second answer"]);
    const service = createConversationService({
      conversations: createConversationRepository(db),
      messages,
      runner,
      logger: silentLogger,
    });
    const conversation = await service.createWebConversation(OWNER);
    const request = { channel: "web" as const, ownerId: OWNER, conversationId: conversation.id, message: "hello", messageId: randomUUID() };

    const failed = await service.processMessage(request);
    expect(failed).toMatchObject({ status: "failed", error: { retryable: true } });
    expect(JSON.stringify(failed)).not.toContain("connection terminated");
    expect((await service.listMessages(OWNER, conversation.id)).map((m) => `${m.role}:${m.status}`)).toEqual(["user:failed"]);

    const retried = await service.processMessage(request);
    expect(retried).toMatchObject({ status: "completed", content: "second answer" });
    expect((await service.listMessages(OWNER, conversation.id)).map((m) => `${m.role}:${m.content}:${m.status}`)).toEqual([
      "user:hello:completed",
      "assistant:second answer:completed",
    ]);
  });

  it("returns the model's answer once when the reply could not be stored and the message is retried", async () => {
    const db = await createTestDb();
    const messages = createMessageRepository(db);
    const insertReply = messages.insertReply;
    let failures = 1;
    messages.insertReply = (input) =>
      failures-- > 0 ? Promise.reject(new Error("connection terminated")) : insertReply(input);
    const model = fakeModel().respond(new AIMessage("first answer")).respond(new AIMessage("second answer"));
    const service = createConversationService({
      conversations: createConversationRepository(db),
      messages,
      runner: createAgentRunner({ model, checkpointer: new MemorySaver(), tools: [], timeoutMs: 5000 }),
      logger: silentLogger,
    });
    const conversation = await service.createWebConversation(OWNER);
    const request = { channel: "web" as const, ownerId: OWNER, conversationId: conversation.id, message: "hello", messageId: randomUUID() };
    expect(await service.processMessage(request)).toMatchObject({ status: "failed" });

    const retried = await service.processMessage(request);

    expect(retried).toMatchObject({ status: "completed", content: "first answer" });
    expect(model.callCount).toBe(1);
    expect((await service.listMessages(OWNER, conversation.id)).map((m) => `${m.role}:${m.content}:${m.status}`)).toEqual([
      "user:hello:completed",
      "assistant:first answer:completed",
    ]);
  });

  it("stores the answer once when the reply write was applied but reported as failed", async () => {
    const real = await createTestDb();
    let failures = 1;
    // The statement that completes the user message is applied, and then reported as failed once.
    const db: Db = {
      async query(text, params) {
        const result = await real.query(text, params);
        const completes =
          /set status = 'completed'/.test(text) || (/set status = \$2/.test(text) && params?.[1] === "completed");
        if (completes && failures-- > 0) throw new Error("connection terminated");
        return result;
      },
    };
    const model = fakeModel().respond(new AIMessage("first answer")).respond(new AIMessage("second answer"));
    const service = createConversationService({
      conversations: createConversationRepository(db),
      messages: createMessageRepository(db),
      runner: createAgentRunner({ model, checkpointer: new MemorySaver(), tools: [], timeoutMs: 5000 }),
      logger: silentLogger,
    });
    const conversation = await service.createWebConversation(OWNER);
    const request = { channel: "web" as const, ownerId: OWNER, conversationId: conversation.id, message: "hello", messageId: randomUUID() };
    expect(await service.processMessage(request)).toMatchObject({ status: "failed" });

    const retried = await service.processMessage(request);

    expect(retried).toMatchObject({ status: "completed", content: "first answer" });
    expect(model.callCount).toBe(1);
    expect((await service.listMessages(OWNER, conversation.id)).map((m) => `${m.role}:${m.content}:${m.status}`)).toEqual([
      "user:hello:completed",
      "assistant:first answer:completed",
    ]);
  });

  it("passes the channel's trace and capabilities to the run and logs the trace with it", async () => {
    const lines: Record<string, unknown>[] = [];
    const db = await createTestDb();
    const runner = stubRunner(["Here you go."]);
    const service = createConversationService({
      conversations: createConversationRepository(db),
      messages: createMessageRepository(db),
      runner,
      logger: createLogger("info", (line) => lines.push(JSON.parse(line))),
    });
    const conversation = await service.createWebConversation(OWNER);

    await service.processMessage({
      channel: "web",
      ownerId: OWNER,
      conversationId: conversation.id,
      message: "hello",
      messageId: randomUUID(),
      flightCards: true,
      trace: { requestId: "req-1" },
    });

    expect(runner.calls[0]).toMatchObject({
      flightCards: true,
      trace: { requestId: "req-1", runId: expect.any(String), conversationId: conversation.id, channel: "web" },
    });
    expect(lines.find((l) => l.event === "agent_run_completed")).toMatchObject({ requestId: "req-1" });
  });

  it("retries a message that stayed pending because its failure could not be recorded", async () => {
    const db = await createTestDb();
    const messages = createMessageRepository(db);
    const setStatus = messages.setStatus;
    let failures = 1;
    messages.setStatus = (id, status) =>
      status === "failed" && failures-- > 0 ? Promise.reject(new Error("connection terminated")) : setStatus(id, status);
    const service = createConversationService({
      conversations: createConversationRepository(db),
      messages,
      runner: stubRunner([rateLimited(), "Here you go."]),
      logger: silentLogger,
    });
    const conversation = await service.createWebConversation(OWNER);
    const request = { channel: "web" as const, ownerId: OWNER, conversationId: conversation.id, message: "hello", messageId: randomUUID() };
    await service.processMessage(request);
    expect((await service.listMessages(OWNER, conversation.id)).map((m) => `${m.role}:${m.status}`)).toEqual(["user:pending"]);

    const retried = await service.processMessage(request);

    expect(retried).toMatchObject({ status: "completed", content: "Here you go." });
    expect((await service.listMessages(OWNER, conversation.id)).map((m) => `${m.role}:${m.content}:${m.status}`)).toEqual([
      "user:hello:completed",
      "assistant:Here you go.:completed",
    ]);
  });

  it("never stores an empty assistant reply", async () => {
    const { send, transcript } = await setup([new EmptyResponseError()]);
    const result = await send("hello");
    expect(result).toMatchObject({ status: "failed", error: { code: "agent_error", retryable: true } });
    expect(await transcript()).toEqual(["user:hello:failed"]);
  });

  it("returns the travel state of an owned conversation", async () => {
    const travel = { status: "ok" } as TravelSnapshot;
    const { service, conversation } = await setup([], travel);
    expect(await service.getTravel(OWNER, conversation.id)).toBe(travel);
  });
});
