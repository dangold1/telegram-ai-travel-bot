import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createTelegramUpdateRepository } from "../src/channels/telegram.updates.js";
import { createTelegramChannel, splitForTelegram, telegramWebhookHandler, webhookLifecycle } from "../src/channels/telegram.webhook.js";
import { createConversationRepository } from "../src/conversations/conversation.repository.js";
import { createConversationService } from "../src/conversations/conversation.service.js";
import { createMessageRepository } from "../src/conversations/message.repository.js";
import { createLogger, type Logger } from "../src/observability/logger.js";
import { createTestDb, deferred, silentLogger, stubRunner } from "./helpers.js";

const BOT_INFO = {
  id: 42,
  is_bot: true,
  first_name: "Travel Assistant",
  username: "travel_test_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
} as any;

const SECRET = "webhook_secret-1";

type ApiCall = { method: string; payload: any };
type Failure = { error_code: number; description: string; parameters?: { retry_after?: number } };

async function setup(
  script: Parameters<typeof stubRunner>[0] = [],
  options: {
    /**
     * Fails a Bot API call: with Telegram's error answer, as a request that never got through,
     * or as one that never returns.
     */
    failCall?: (call: ApiCall, attempt: number) => Failure | "network" | "hang" | undefined;
    /** Milliseconds the fake API takes to answer a call. */
    delayCall?: (call: ApiCall) => number;
    claim?: () => Promise<boolean>;
    typingIntervalMs?: number;
    draftIntervalMs?: number;
    draftRefreshMs?: number;
    deliveryTimeoutMs?: number;
    logger?: Logger;
    /** The bot's identity is not known in advance, as in production: grammY asks Telegram (getMe). */
    unknownBot?: boolean;
  } = {},
) {
  const db = await createTestDb();
  const runner = stubRunner(script);
  const service = createConversationService({
    conversations: createConversationRepository(db),
    messages: createMessageRepository(db),
    runner,
    logger: silentLogger,
  });
  const updates = createTelegramUpdateRepository(db);
  if (options.claim) updates.claim = options.claim;

  // A fake Telegram Bot API at the HTTP boundary, below the retry plugin: records every call when
  // it is sent (`calls`) and when it is answered (`answered`), without a network.
  const calls: ApiCall[] = [];
  const answered: ApiCall[] = [];
  const fetch = async (url: unknown, init?: { body?: unknown; signal?: AbortSignal }) => {
    const method = String(url).split("/").pop()!;
    const call = { method, payload: JSON.parse(String(init?.body ?? "{}")) };
    calls.push(call);
    const failure = options.failCall?.(call, calls.filter((c) => c.method === method).length);
    if (failure === "network") throw new Error("ECONNRESET");
    if (failure === "hang")
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    const delay = options.delayCall?.(call) ?? 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    answered.push(call);
    const answer = failure
      ? { ok: false, ...failure }
      : { ok: true, result: method === "sendMessage" ? { message_id: calls.length } : method === "getMe" ? BOT_INFO : true };
    return new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } });
  };

  const channel = createTelegramChannel({
    token: "123:TEST",
    service,
    updates,
    logger: options.logger ?? silentLogger,
    botInfo: options.unknownBot ? undefined : BOT_INFO,
    client: { fetch: fetch as any },
    typingIntervalMs: options.typingIntervalMs,
    draftIntervalMs: options.draftIntervalMs,
    draftRefreshMs: options.draftRefreshMs,
    deliveryTimeoutMs: options.deliveryTimeoutMs,
  });

  const sent = () => calls.filter((c) => c.method === "sendMessage").map((c) => c.payload.text as string);
  const updateStatus = async (updateId: number) =>
    (await db.query("select status from processed_telegram_updates where update_id = $1", [updateId])).rows[0]?.status;
  /** The update's delivery state; `due_in` is the seconds until its next attempt. */
  const delivery = async (updateId: number) =>
    (
      await db.query(
        `select status, chat_id::int as chat_id, reply_message_id, delivered_chunks, attempts, last_error,
           extract(epoch from next_attempt_at - now()) as due_in
         from processed_telegram_updates where update_id = $1`,
        [updateId],
      )
    ).rows[0];
  const handle = async (update: any) => {
    await channel.bot.handleUpdate(update);
    await channel.idle();
  };
  /** Handles an update whose delivery waits between attempts: the waits are skipped, not slept. */
  const handleSkippingWaits = async (update: any) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let done = false;
      const handled = handle(update).finally(() => (done = true));
      while (!done) await vi.advanceTimersByTimeAsync(1000);
      await handled;
    } finally {
      vi.useRealTimers();
    }
  };
  return { db, runner, service, channel, calls, answered, sent, updateStatus, delivery, handle, handleSkippingWaits };
}

let nextUpdateId = 1000;
const message = (userId: number, fields: Record<string, unknown>, chat?: Record<string, unknown>): any => ({
  update_id: nextUpdateId++,
  message: {
    message_id: 1,
    date: 1_764_670_000,
    chat: chat ?? { id: userId, type: "private", first_name: "Dana" },
    from: { id: userId, is_bot: false, first_name: "Dana" },
    ...fields,
  },
});
const text = (userId: number, value: string) => message(userId, { text: value });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const drafts = (calls: ApiCall[]) => calls.filter((c) => c.method === "sendMessageDraft");
type Run = (input: { text: string }, onEvent?: (e: any) => void) => Promise<string>;
/** A run that streams each piece as a token, `gapMs` apart, and answers with all of them. */
const streaming =
  (pieces: string[], gapMs = 20): Run =>
  async (_input, onEvent) => {
    for (const delta of pieces) {
      onEvent?.({ type: "token", delta });
      await wait(gapMs);
    }
    return pieces.join("");
  };
const tooManyRequests = (retryAfter: number) => ({
  error_code: 429,
  description: `Too Many Requests: retry after ${retryAfter}`,
  parameters: { retry_after: retryAfter },
});
const logged = () => {
  const lines: Record<string, unknown>[] = [];
  return { lines, logger: createLogger("info", (line) => lines.push(JSON.parse(line))), count: (event: string) => lines.filter((l) => l.event === event).length };
};

describe("telegram channel", () => {
  it("answers a private text message through the Bot API", async () => {
    const { handle, runner, calls, updateStatus } = await setup(["Here are your flights."]);
    const update = text(7, "Tel Aviv to London next Monday");

    await handle(update);

    expect(runner.calls.map((c) => c.text)).toEqual(["Tel Aviv to London next Monday"]);
    // The flights follow the reply as a numbered list with buttons, so the reply does not list them.
    expect(runner.calls[0]!.flightCards).toBe(true);
    expect(runner.calls[0]!.trace).toMatchObject({ updateId: update.update_id, channel: "telegram" });
    expect(calls.map((c) => c.method)).toEqual(["sendChatAction", "sendMessage"]);
    expect(calls[0]!.payload).toMatchObject({ chat_id: 7, action: "typing" });
    expect(calls[1]!.payload).toMatchObject({ chat_id: 7, text: "Here are your flights." });
    expect(calls[1]!.payload.parse_mode).toBeUndefined();
    expect(await updateStatus(update.update_id)).toBe("completed");
  });

  it("keeps each user on their own thread and continues it on follow-up", async () => {
    const { handle, runner } = await setup(["a", "b", "c"]);
    await handle(text(1, "from user one"));
    await handle(text(2, "from user two"));
    await handle(text(1, "user one again"));
    const [one, two, oneAgain] = runner.calls.map((c) => c.threadId);
    expect(one).not.toBe(two);
    expect(oneAgain).toBe(one);
  });

  it("runs the agent once for a redelivered update", async () => {
    const { handle, runner, sent } = await setup(["Only once."]);
    const update = text(7, "hello");
    await handle(update);
    await handle(update);
    expect(runner.calls).toHaveLength(1);
    expect(sent()).toEqual(["Only once."]);
  });

  it("acknowledges the webhook before the agent has finished", async () => {
    const gate = deferred<string>();
    const { channel, runner, sent } = await setup([() => gate.promise]);

    await channel.bot.handleUpdate(text(7, "slow question"));

    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    expect(sent()).toEqual([]);
    gate.resolve("Finally.");
    await channel.idle();
    expect(sent()).toEqual(["Finally."]);
  });

  it("keeps showing the typing indicator while the agent works, and stops when the reply is sent", async () => {
    const { handle, calls } = await setup(
      [() => new Promise<string>((resolve) => setTimeout(() => resolve("Here you go."), 30))],
      { typingIntervalMs: 5 },
    );

    await handle(text(7, "slow question"));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const methods = calls.map((c) => c.method);
    expect(methods.filter((m) => m === "sendChatAction").length).toBeGreaterThan(1);
    expect(methods.at(-1)).toBe("sendMessage");
    expect(methods.indexOf("sendMessage")).toBe(methods.length - 1);
  });

  it("answers even when the typing indicator cannot be sent", async () => {
    const { handle, sent, updateStatus } = await setup(["Here you go."], {
      failCall: (call) => (call.method === "sendChatAction" ? { error_code: 400, description: "Bad Request" } : undefined),
    });
    const update = text(7, "hello");

    await handle(update);

    expect(sent()).toEqual(["Here you go."]);
    expect(await updateStatus(update.update_id)).toBe("completed");
  });

  it("streams the reply into a draft while the agent works, then sends the final message last", async () => {
    const { handle, calls } = await setup(
      [
        async (_input, onEvent) => {
          onEvent?.({ type: "token", delta: "Hel" });
          await wait(20);
          onEvent?.({ type: "token", delta: "lo" });
          await wait(20);
          return "Hello";
        },
      ],
      { draftIntervalMs: 5 },
    );

    await handle(text(7, "hi"));

    const methods = calls.map((c) => c.method);
    expect(drafts(calls)[0]!.payload).toMatchObject({ chat_id: 7, text: "Hel" });
    expect(drafts(calls).map((c) => c.payload.text)).toContain("Hello");
    expect(methods.lastIndexOf("sendMessageDraft")).toBeLessThan(methods.indexOf("sendMessage"));
    expect(calls.at(-1)!.payload).toMatchObject({ chat_id: 7, text: "Hello" });
  });

  it("uses one draft id for each response, different between users", async () => {
    const streamer = async (_input: unknown, onEvent?: (e: any) => void) => {
      onEvent?.({ type: "token", delta: "a" });
      await wait(20);
      onEvent?.({ type: "token", delta: "b" });
      await wait(20);
      return "ab";
    };
    const { handle, calls } = await setup([streamer, streamer], { draftIntervalMs: 5 });

    await handle(text(7, "one"));
    await handle(text(8, "two"));

    const idsOf = (chatId: number) => drafts(calls).filter((c) => c.payload.chat_id === chatId).map((c) => c.payload.draft_id);
    const first = idsOf(7);
    const second = idsOf(8);
    expect(first.length).toBeGreaterThan(0);
    expect(new Set(first).size).toBe(1);
    expect(Number.isInteger(first[0]) && first[0] > 0).toBe(true);
    expect(new Set(second).size).toBe(1);
    expect(second[0]).not.toBe(first[0]);
  });

  it("sends one draft with all the text for a burst of tokens", async () => {
    const burst = async (_input: unknown, onEvent?: (e: any) => void) => {
      for (let n = 0; n < 20; n++) onEvent?.({ type: "token", delta: "x" });
      await wait(30);
      return "x".repeat(20);
    };
    const { handle, calls } = await setup([burst], { draftIntervalMs: 1000 });

    await handle(text(7, "hi"));

    expect(drafts(calls).map((c) => c.payload.text)).toEqual(["x".repeat(20)]);
  });

  it("sends the first draft at once, then no more than one per interval", async () => {
    const steady = async (_input: unknown, onEvent?: (e: any) => void) => {
      onEvent?.({ type: "token", delta: "H" });
      for (let n = 0; n < 10; n++) {
        await wait(5);
        onEvent?.({ type: "token", delta: "i" });
      }
      return "Hiiiiiiiiii";
    };
    const { handle, calls } = await setup([steady], { draftIntervalMs: 1000 });

    await handle(text(7, "hi"));

    expect(drafts(calls).map((c) => c.payload.text)).toEqual(["H"]);
  });

  it("starts the draft over on a restart token", async () => {
    const restarted = async (_input: unknown, onEvent?: (e: any) => void) => {
      onEvent?.({ type: "token", delta: "abc" });
      await wait(20);
      onEvent?.({ type: "token", delta: "xyz", restart: true });
      await wait(20);
      return "xyz";
    };
    const { handle, calls } = await setup([restarted], { draftIntervalMs: 5 });

    await handle(text(7, "hi"));

    const texts = drafts(calls).map((c) => c.payload.text);
    expect(texts).toContain("xyz");
    expect(texts).not.toContain("abcxyz");
  });

  it("sends no draft for blank text", async () => {
    const blank = async (_input: unknown, onEvent?: (e: any) => void) => {
      onEvent?.({ type: "token", delta: "   " });
      await wait(20);
      onEvent?.({ type: "token", delta: "\n" });
      await wait(20);
      return "Hi";
    };
    const { handle, calls, sent } = await setup([blank], { draftIntervalMs: 5 });

    await handle(text(7, "hi"));

    expect(drafts(calls)).toHaveLength(0);
    expect(sent()).toEqual(["Hi"]);
  });

  it("cuts a draft at the Telegram limit, stops updating it there, and still splits the final reply", async () => {
    const long = async (_input: unknown, onEvent?: (e: any) => void) => {
      onEvent?.({ type: "token", delta: "a".repeat(5000) });
      await wait(20);
      onEvent?.({ type: "token", delta: "b" });
      await wait(20);
      return "a".repeat(5000) + "b";
    };
    const { handle, calls, sent } = await setup([long], { draftIntervalMs: 5 });

    await handle(text(7, "hi"));

    expect(drafts(calls)).toHaveLength(1);
    expect(drafts(calls)[0]!.payload.text).toHaveLength(4096);
    expect(sent()).toHaveLength(2);
  });

  it("still delivers the reply when a draft fails, with no further drafts", async () => {
    const lines: Record<string, unknown>[] = [];
    const streamer = async (_input: unknown, onEvent?: (e: any) => void) => {
      onEvent?.({ type: "token", delta: "a" });
      await wait(20);
      onEvent?.({ type: "token", delta: "b" });
      await wait(20);
      onEvent?.({ type: "token", delta: "c" });
      await wait(20);
      return "abc";
    };
    const update = text(7, "hi");
    const { handle, calls, sent, updateStatus } = await setup([streamer], {
      draftIntervalMs: 5,
      logger: createLogger("info", (line) => lines.push(JSON.parse(line))),
      failCall: (call) => (call.method === "sendMessageDraft" ? { error_code: 400, description: "Bad Request" } : undefined),
    });

    await handle(update);

    expect(drafts(calls)).toHaveLength(1);
    expect(sent()).toEqual(["abc"]);
    expect(await updateStatus(update.update_id)).toBe("completed");
    expect(lines.filter((l) => l.event === "telegram_draft_failed")).toHaveLength(1);
  });

  it("aborts a draft still in flight and lets it settle before the final message", async () => {
    const hung = async (_input: unknown, onEvent?: (e: any) => void) => {
      onEvent?.({ type: "token", delta: "Hel" });
      await wait(20);
      return "Hello";
    };
    const { handle, calls, sent, updateStatus } = await setup([hung], {
      draftIntervalMs: 5,
      failCall: (call) => (call.method === "sendMessageDraft" ? "hang" : undefined),
    });
    const update = text(7, "hi");

    await handle(update);

    expect(drafts(calls)).toHaveLength(1);
    expect(sent()).toEqual(["Hello"]);
    expect(calls.at(-1)!.method).toBe("sendMessage");
    expect(await updateStatus(update.update_id)).toBe("completed");
  });

  describe("rate limits", () => {
    it("stops drafts after a 429 without retrying them, and still delivers the reply", async () => {
      const log = logged();
      const { handle, calls, sent, updateStatus } = await setup([streaming(["a", "b", "c"])], {
        draftIntervalMs: 5,
        logger: log.logger,
        failCall: (call) => (call.method === "sendMessageDraft" ? tooManyRequests(5) : undefined),
      });
      const update = text(7, "hi");
      const startedAt = Date.now();

      await handle(update);

      // Refused at once, not waited out until the reply cancels it.
      expect(log.lines).toContainEqual(
        expect.objectContaining({ event: "telegram_draft_failed", name: "GrammyError", message: expect.stringContaining("429") }),
      );
      expect(drafts(calls)).toHaveLength(1);
      expect(sent()).toEqual(["abc"]);
      expect(await updateStatus(update.update_id)).toBe("completed");
      expect(Date.now() - startedAt).toBeLessThan(2000);
    });

    it("stops typing once the first draft is shown", async () => {
      const late = async (_input: unknown, onEvent?: (e: any) => void) => {
        await wait(45);
        onEvent?.({ type: "token", delta: "Hi" });
        await wait(120);
        return "Hi";
      };
      const { handle, calls } = await setup([late], { typingIntervalMs: 30, draftIntervalMs: 5 });

      await handle(text(7, "hi"));

      const methods = calls.map((c) => c.method);
      const firstDraft = methods.indexOf("sendMessageDraft");
      expect(methods.slice(0, firstDraft).filter((m) => m === "sendChatAction").length).toBeGreaterThan(1);
      expect(methods.slice(firstDraft)).not.toContain("sendChatAction");
    });

    it("keeps a long run within the call budget", async () => {
      const { handle, calls } = await setup([streaming(Array(100).fill("x"), 2)], {
        typingIntervalMs: 5,
        draftIntervalMs: 20,
      });

      const startedAt = Date.now();
      await handle(text(7, "hi"));
      const elapsedMs = Date.now() - startedAt;

      // At most the first draft plus one per interval.
      expect(drafts(calls).length).toBeGreaterThan(2);
      expect(drafts(calls).length).toBeLessThanOrEqual(Math.floor(elapsedMs / 20) + 1);
      expect(calls.filter((c) => c.method === "sendChatAction").length).toBeLessThanOrEqual(2);
      expect(calls.at(-1)!.method).toBe("sendMessage");
    });

    it("retries a rate-limited final message and records completed only after it is sent", async () => {
      const { handleSkippingWaits, calls, sent, updateStatus } = await setup([streaming(["a", "b"])], {
        draftIntervalMs: 5,
        failCall: (call, attempt) =>
          call.method === "sendMessageDraft"
            ? tooManyRequests(5)
            : call.method === "sendMessage" && attempt === 1
              ? tooManyRequests(1)
              : undefined,
      });
      const update = text(7, "hi");

      await handleSkippingWaits(update);

      expect(drafts(calls)).toHaveLength(1);
      expect(sent()).toEqual(["ab", "ab"]);
      expect(await updateStatus(update.update_id)).toBe("completed");
    });

    it("stops at the delivery deadline, keeps the stored reply and schedules a retry", async () => {
      const { handle, service, delivery } = await setup(["Stored reply."], {
        deliveryTimeoutMs: 50,
        failCall: (call) => (call.method === "sendMessage" ? tooManyRequests(1) : undefined),
      });
      const update = text(7, "hi");
      const startedAt = Date.now();

      await handle(update);

      expect(Date.now() - startedAt).toBeLessThan(900);
      // The deadline ended a wait between attempts, with no request in flight: safe to send later.
      expect(await delivery(update.update_id)).toMatchObject({ status: "retrying", last_error: "aborted_wait" });
      const conversation = await service.getOrCreateTelegramConversation("telegram:7");
      const transcript = await service.listMessages("telegram:7", conversation.id);
      expect(transcript.map((m) => `${m.role}:${m.content}`)).toEqual(["user:hi", "assistant:Stored reply."]);
    });
  });

  describe("ordering", () => {
    it("delivers each reply before the next message of the same chat streams", async () => {
      const { channel, answered, sent } = await setup(
        [streaming(["first"], 10), streaming(["second"], 10)],
        {
          draftIntervalMs: 5,
          delayCall: (call) => (call.method === "sendMessage" && call.payload.text === "first" ? 50 : 0),
        },
      );

      await channel.bot.handleUpdate(text(7, "one"));
      await channel.bot.handleUpdate(text(7, "two"));
      await channel.idle();

      const seen = answered.map((c) => (c.method === "sendMessageDraft" ? `draft:${c.payload.text}` : c.payload.text));
      expect(seen.indexOf("first")).toBeLessThan(seen.indexOf("draft:second"));
      expect(sent()).toEqual(["first", "second"]);
    });

    it("answers another chat while one chat's delivery is slow", async () => {
      const reply: Run = async (input) => (input.text === "from seven" ? "Reply seven" : "Reply eight");
      const { channel, answered } = await setup([reply, reply], {
        delayCall: (call) => (call.method === "sendMessage" && call.payload.chat_id === 7 ? 100 : 0),
      });

      await channel.bot.handleUpdate(text(7, "from seven"));
      await channel.bot.handleUpdate(text(8, "from eight"));
      await channel.idle();

      expect(answered.filter((c) => c.method === "sendMessage").map((c) => c.payload.text)).toEqual([
        "Reply eight",
        "Reply seven",
      ]);
    });
  });

  describe("draft lifetime", () => {
    it("refreshes an unchanged draft before it expires", async () => {
      const { handle, calls } = await setup([streaming(["Hi"], 120)], { draftIntervalMs: 5, draftRefreshMs: 30 });

      await handle(text(7, "hi"));

      const texts = drafts(calls).map((c) => c.payload.text);
      expect(texts.length).toBeGreaterThanOrEqual(3);
      expect(new Set(texts)).toEqual(new Set(["Hi"]));
      const methods = calls.map((c) => c.method);
      expect(methods.lastIndexOf("sendMessageDraft")).toBeLessThan(methods.indexOf("sendMessage"));
    });

    it("never lets a pending refresh delay new text", async () => {
      const { handle, calls } = await setup([streaming(["a", "b"], 30)], { draftIntervalMs: 5, draftRefreshMs: 10_000 });

      await handle(text(7, "hi"));

      expect(drafts(calls).map((c) => c.payload.text)).toEqual(["a", "ab"]);
    });

    it("sends no draft while or after the final message is delivered", async () => {
      const { handle, calls } = await setup([streaming(["Hi"], 30)], {
        draftIntervalMs: 5,
        draftRefreshMs: 10,
        delayCall: (call) => (call.method === "sendMessage" ? 50 : 0),
      });

      await handle(text(7, "hi"));

      const methods = calls.map((c) => c.method);
      expect(methods.indexOf("sendMessageDraft")).toBeGreaterThanOrEqual(0);
      expect(methods.slice(methods.indexOf("sendMessage"))).not.toContain("sendMessageDraft");
    });
  });

  it("never splits an emoji when cutting a draft", async () => {
    const { handle, calls } = await setup([streaming(["a".repeat(4095) + "😀b"])], { draftIntervalMs: 5 });

    await handle(text(7, "hi"));

    expect(drafts(calls)[0]!.payload.text).toBe("a".repeat(4095));
  });

  describe("typing failures", () => {
    it("logs a refused typing call once and stops typing", async () => {
      const log = logged();
      const { handle, calls, sent } = await setup([streaming(["Here you go."], 80)], {
        typingIntervalMs: 10,
        logger: log.logger,
        failCall: (call) =>
          call.method === "sendChatAction" ? { error_code: 403, description: "Forbidden: bot was blocked by the user" } : undefined,
      });

      await handle(text(7, "hi"));

      expect(calls.filter((c) => c.method === "sendChatAction")).toHaveLength(1);
      expect(log.count("telegram_typing_failed")).toBe(1);
      expect(sent()).toEqual(["Here you go."]);
    });

    it("keeps typing after a network error, logging it once", async () => {
      const log = logged();
      const { handle, calls } = await setup([async () => (await wait(80), "Here you go.")], {
        typingIntervalMs: 10,
        logger: log.logger,
        failCall: (call) => (call.method === "sendChatAction" ? "network" : undefined),
      });

      await handle(text(7, "hi"));

      expect(calls.filter((c) => c.method === "sendChatAction").length).toBeGreaterThan(2);
      expect(log.count("telegram_typing_failed")).toBe(1);
    });
  });

  it("tells the user when the assistant is unavailable", async () => {
    const { handle, sent } = await setup([Object.assign(new Error("quota"), { statusCode: 429 })]);
    await handle(text(7, "hello"));
    expect(sent()).toEqual(["The assistant is temporarily unavailable. Please try again in a moment."]);
  });

  it("starts the run without waiting for the typing call", async () => {
    const { handle, sent } = await setup(["Here you go."], {
      failCall: (call) => (call.method === "sendChatAction" ? "hang" : undefined),
    });

    await handle(text(7, "hello"));

    expect(sent()).toEqual(["Here you go."]);
  });

  it("apologizes when the message cannot be handled at all", async () => {
    const lines: Record<string, unknown>[] = [];
    const { handle, service, runner, sent, updateStatus } = await setup(["never"], {
      logger: createLogger("info", (line) => lines.push(JSON.parse(line))),
    });
    service.getOrCreateTelegramConversation = () => Promise.reject(new Error("connection terminated"));
    const update = text(7, "hello");

    await handle(update);

    expect(sent()).toEqual(["Something went wrong while answering. Please try again."]);
    expect(runner.calls).toHaveLength(0);
    // The update is done once the user was told: `failed` is kept for a reply that never arrived.
    expect(await updateStatus(update.update_id)).toBe("completed");
    expect(lines).toMatchObject([{ event: "channel_message_failed", channel: "telegram", updateId: update.update_id }]);
  });

  it("retries a failed delivery with the same stored reply and never reruns the agent", async () => {
    const { handleSkippingWaits, runner, service, sent, delivery } = await setup(["Stored reply."], {
      failCall: (call) =>
        call.method === "sendMessage" ? { error_code: 500, description: "Internal Server Error" } : undefined,
    });
    const update = text(7, "hello");

    await handleSkippingWaits(update);

    expect(runner.calls).toHaveLength(1);
    expect(sent()).toEqual(["Stored reply.", "Stored reply.", "Stored reply."]);
    const conversation = await service.getOrCreateTelegramConversation("telegram:7");
    const transcript = await service.listMessages("telegram:7", conversation.id);
    expect(transcript.map((m) => `${m.role}:${m.content}:${m.status}`)).toEqual([
      "user:hello:completed",
      "assistant:Stored reply.:completed",
    ]);
    // Telegram's server kept failing: the reply is kept for a later attempt.
    expect(await delivery(update.update_id)).toMatchObject({ status: "retrying", last_error: "http_500" });
  });

  it("delivers on a later attempt after a server error", async () => {
    const { handleSkippingWaits, runner, sent, updateStatus } = await setup(["Here you go."], {
      failCall: (call, attempt) =>
        call.method === "sendMessage" && attempt === 1 ? { error_code: 502, description: "Bad Gateway" } : undefined,
    });
    const update = text(7, "hello");

    await handleSkippingWaits(update);

    expect(runner.calls).toHaveLength(1);
    expect(sent()).toEqual(["Here you go.", "Here you go."]);
    expect(await updateStatus(update.update_id)).toBe("completed");
  });

  it("gives up for good on a delivery that cannot succeed or might arrive twice", async () => {
    const lost = [
      // Telegram refused it, for example a user who blocked the bot.
      [{ error_code: 403, description: "Forbidden: bot was blocked by the user" }, "http_403"],
      // The request never got an answer: Telegram may have sent it already.
      ["network", "network"],
      // Cut off by the deadline while the request was in flight: same as no answer.
      ["hang", "network"],
    ] as const;
    for (const [failure, category] of lost) {
      const { handle, runner, sent, delivery } = await setup(["Here you go."], {
        deliveryTimeoutMs: 50,
        failCall: (call) => (call.method === "sendMessage" ? failure : undefined),
      });
      const update = text(7, "hello");

      await handle(update);

      expect(sent()).toEqual(["Here you go."]);
      expect(runner.calls).toHaveLength(1);
      expect(await delivery(update.update_id)).toMatchObject({ status: "failed", last_error: category });
    }
  });

  describe("later delivery", () => {
    const firstDeliveryFails =
      (failure: Failure, chatId = 7) =>
      (call: ApiCall, attempt: number) =>
        call.method === "sendMessage" && call.payload.chat_id === chatId && attempt === 1 ? failure : undefined;
    /** Makes every scheduled retry due now, as if its wait had passed. */
    const makeDue = (db: { query: (sql: string) => Promise<unknown> }) =>
      db.query("update processed_telegram_updates set next_attempt_at = now() where status = 'retrying'");

    it("schedules a retry when Telegram asks for a longer wait than a reply may take", async () => {
      const { handle, db, delivery } = await setup(["Old reply."], { failCall: firstDeliveryFails(tooManyRequests(31)) });
      const update = text(7, "one");

      await handle(update);

      const reply = (await db.query("select id from messages where role = 'assistant'")).rows[0];
      expect(await delivery(update.update_id)).toMatchObject({
        status: "retrying",
        chat_id: 7,
        reply_message_id: reply.id,
        delivered_chunks: 0,
        last_error: "http_429",
      });
      expect(Number((await delivery(update.update_id)).due_in)).toBeGreaterThan(25);
    });

    it("delivers a stored reply on the chat's next message, before the new reply", async () => {
      const { handle, db, runner, sent, delivery } = await setup(["Old reply.", "New reply."], {
        failCall: firstDeliveryFails(tooManyRequests(31)),
      });
      const first = text(7, "one");
      await handle(first);
      await makeDue(db);

      await handle(text(7, "two"));

      expect(sent()).toEqual(["Old reply.", "Old reply.", "New reply."]);
      expect(await delivery(first.update_id)).toMatchObject({ status: "completed", attempts: 1 });
      expect(runner.calls).toHaveLength(2);
    });

    it("resumes a partly sent reply at the next chunk", async () => {
      const long = "a".repeat(5000);
      const { handleSkippingWaits, handle, db, sent, delivery } = await setup([long, "New reply."], {
        failCall: (call, attempt) =>
          call.method === "sendMessage" && call.payload.text.length === 904 && attempt <= 4
            ? { error_code: 500, description: "Internal Server Error" }
            : undefined,
      });
      const first = text(7, "one");
      await handleSkippingWaits(first);
      expect(await delivery(first.update_id)).toMatchObject({ status: "retrying", delivered_chunks: 1 });
      await makeDue(db);

      await handle(text(7, "two"));

      expect(sent().filter((t) => t.length === 4096)).toHaveLength(1);
      expect(sent().slice(-2)).toEqual(["a".repeat(904), "New reply."]);
      expect(await delivery(first.update_id)).toMatchObject({ status: "completed" });
    });

    it("gives up after three later attempts", async () => {
      const log = logged();
      const { handle, channel, db, calls, delivery } = await setup(["Old reply."], {
        logger: log.logger,
        failCall: (call) => (call.method === "sendMessage" ? tooManyRequests(31) : undefined),
      });
      const update = text(7, "one");
      await handle(update);

      for (let n = 0; n < 4; n++) {
        await makeDue(db);
        await channel.retryDeliveries();
      }

      expect(calls.filter((c) => c.method === "sendMessage")).toHaveLength(4);
      expect(await delivery(update.update_id)).toMatchObject({ status: "failed", attempts: 3, last_error: "http_429" });
      expect(log.count("telegram_delivery_abandoned")).toBe(1);
    });

    it("gives up on a reply older than a day without sending it", async () => {
      const log = logged();
      const { handle, channel, db, calls, delivery } = await setup(["Old reply."], {
        logger: log.logger,
        failCall: firstDeliveryFails(tooManyRequests(31)),
      });
      const update = text(7, "one");
      await handle(update);
      await db.query(
        "update processed_telegram_updates set created_at = now() - interval '25 hours', next_attempt_at = now()",
      );

      await channel.retryDeliveries();

      expect(calls.filter((c) => c.method === "sendMessage")).toHaveLength(1);
      expect(await delivery(update.update_id)).toMatchObject({ status: "failed", last_error: "expired" });
      expect(log.count("telegram_delivery_abandoned")).toBe(1);
    });

    it("gives up on a reply that was deleted", async () => {
      const { handle, channel, db, calls, delivery } = await setup(["Old reply."], {
        failCall: firstDeliveryFails(tooManyRequests(31)),
      });
      const update = text(7, "one");
      await handle(update);
      await makeDue(db);
      await db.query("delete from conversations");

      await channel.retryDeliveries();

      expect(calls.filter((c) => c.method === "sendMessage")).toHaveLength(1);
      expect(await delivery(update.update_id)).toMatchObject({ status: "failed", last_error: "reply_missing" });
    });

    it("sends the old reply once when the start-up retry and a new message run together", async () => {
      const { handle, channel, db, sent } = await setup(["Old reply.", "New reply."], {
        failCall: firstDeliveryFails(tooManyRequests(31)),
      });
      await handle(text(7, "one"));
      await makeDue(db);

      await Promise.all([channel.retryDeliveries(), handle(text(7, "two"))]);

      expect(sent().filter((t) => t === "Old reply.")).toHaveLength(2);
      expect(sent()).toContain("New reply.");
    });

    it("leaves another chat's retry alone when a message arrives", async () => {
      const reply: Run = async (input) => (input.text === "from eight" ? "Reply eight" : "Reply seven");
      const { handle, db, delivery, calls } = await setup([reply, reply], {
        failCall: firstDeliveryFails(tooManyRequests(31), 8),
      });
      const fromEight = text(8, "from eight");
      await handle(fromEight);
      await makeDue(db);

      await handle(text(7, "from seven"));

      expect(await delivery(fromEight.update_id)).toMatchObject({ status: "retrying", attempts: 0 });
      expect(calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === 8)).toHaveLength(1);
    });
  });

  it("waits as long as Telegram asks when it is rate limited, then delivers", async () => {
    const { handleSkippingWaits, sent, updateStatus } = await setup(["Here you go."], {
      failCall: (call, attempt) =>
        call.method === "sendMessage" && attempt === 1
          ? { error_code: 429, description: "Too Many Requests: retry after 20", parameters: { retry_after: 20 } }
          : undefined,
    });
    const update = text(7, "hello");

    await handleSkippingWaits(update);

    expect(sent()).toEqual(["Here you go.", "Here you go."]);
    expect(await updateStatus(update.update_id)).toBe("completed");
  });

  it("replies that only text is supported, without running the agent", async () => {
    const { handle, runner, sent, updateStatus } = await setup();
    const update = message(7, { photo: [{ file_id: "f", file_unique_id: "u", width: 1, height: 1 }] });
    await handle(update);
    expect(sent()).toEqual(["I can only read text messages for now. Please type your request."]);
    expect(runner.calls).toHaveLength(0);
    expect(await updateStatus(update.update_id)).toBe("completed");
  });

  it("replies that it works in private chats only, without running the agent", async () => {
    const { handle, runner, calls } = await setup();
    await handle(message(7, { text: "find me a flight" }, { id: -100, type: "group", title: "Team" }));
    const sends = calls.filter((c) => c.method === "sendMessage");
    expect(sends).toHaveLength(1);
    expect(sends[0]!.payload).toMatchObject({
      chat_id: -100,
      text: "I only work in private chats. Message me directly to plan a trip.",
    });
    expect(runner.calls).toHaveLength(0);
  });

  it("greets on /start without running the agent", async () => {
    const { handle, runner, sent } = await setup();
    await handle(text(7, "/start"));
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain("I'm your Travel Assistant");
    expect(runner.calls).toHaveLength(0);
  });

  it("splits a reply longer than Telegram's limit into several messages", async () => {
    const reply = "a".repeat(9000);
    const { handle, sent } = await setup([reply]);
    await handle(text(7, "long answer please"));
    expect(sent()).toHaveLength(3);
    expect(sent().every((chunk) => chunk.length <= 4096)).toBe(true);
    expect(sent().join("")).toBe(reply);
  });

  it("lets Telegram redeliver when the update cannot be recorded", async () => {
    const { channel, runner } = await setup(["never"], { claim: () => Promise.reject(new Error("db down")) });
    await expect(channel.bot.handleUpdate(text(7, "hello"))).rejects.toThrow();
    expect(runner.calls).toHaveLength(0);
  });
});

describe("splitForTelegram", () => {
  it("cuts at the limit when there is nowhere better", () => {
    expect(splitForTelegram("a".repeat(5000)).map((c) => c.length)).toEqual([4096, 904]);
  });

  it("prefers a line break, then a space, and never returns an empty chunk", () => {
    expect(splitForTelegram("first line\nsecond line", 15)).toEqual(["first line", "second line"]);
    expect(splitForTelegram("alpha beta gamma", 12)).toEqual(["alpha beta", "gamma"]);
    expect(splitForTelegram("short")).toEqual(["short"]);
    expect(splitForTelegram("abc\n\n\n", 3)).toEqual(["abc"]);
  });

  it("never splits an emoji at a hard cut", () => {
    expect(splitForTelegram("a".repeat(9) + "😀b", 10)).toEqual(["a".repeat(9), "😀b"]);
  });
});

describe("POST /webhooks/telegram", () => {
  async function appWithWebhook(options: Parameters<typeof setup>[1] = {}) {
    const ctx = await setup(["Hello from the webhook."], options);
    const app = createApp({
      db: ctx.db,
      logger: silentLogger,
      service: ctx.service,
      sessionSecret: "s".repeat(32),
      secureCookies: false,
      telegramWebhook: telegramWebhookHandler(ctx.channel.bot, SECRET),
    });
    const post = (headers: Record<string, string>) =>
      app.request("/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(text(7, "hello")),
      });
    return { ...ctx, post };
  }

  it("rejects a request without Telegram's secret token", async () => {
    const { post, runner, channel } = await appWithWebhook();
    const res = await post({});
    await channel.idle();
    expect(res.status).toBe(401);
    expect(runner.calls).toHaveLength(0);
  });

  it("rejects a request with a wrong secret token", async () => {
    const { post, runner, channel } = await appWithWebhook();
    const res = await post({ "x-telegram-bot-api-secret-token": "not-the-secret-1" });
    await channel.idle();
    expect(res.status).toBe(401);
    expect(runner.calls).toHaveLength(0);
  });

  it("makes no Telegram API call for a request it rejects", async () => {
    // Without a known identity grammY asks Telegram who the bot is on its first request.
    const { post, calls, channel, updateStatus } = await appWithWebhook({ unknownBot: true });

    const missing = await post({});
    const wrong = await post({ "x-telegram-bot-api-secret-token": "not-the-secret-1" });
    await channel.idle();

    expect([missing.status, wrong.status]).toEqual([401, 401]);
    expect(calls).toEqual([]);
    expect(await updateStatus(nextUpdateId - 1)).toBeUndefined();
  });

  it("accepts a request with the secret token and answers the user", async () => {
    const { post, sent, channel } = await appWithWebhook();
    const res = await post({ "x-telegram-bot-api-secret-token": SECRET });
    await channel.idle();
    expect(res.status).toBe(200);
    expect(sent()).toEqual(["Hello from the webhook."]);
  });

  it("identifies the bot and processes the update once the secret is valid", async () => {
    const { post, calls, sent, channel } = await appWithWebhook({ unknownBot: true });

    const res = await post({ "x-telegram-bot-api-secret-token": SECRET });
    await channel.idle();

    expect(res.status).toBe(200);
    expect(calls[0]!.method).toBe("getMe");
    expect(sent()).toEqual(["Hello from the webhook."]);
  });
});

describe("webhook lifecycle", () => {
  const TUNNEL = "https://tunnel.example/webhooks/telegram";
  const PRODUCTION = "https://bot.onrender.com/webhooks/telegram";
  const setWebhooks = (calls: ApiCall[]) => calls.filter((c) => c.method === "setWebhook").map((c) => c.payload);

  it("registers the planned webhook with the secret and the update types", async () => {
    const { channel, calls } = await setup();
    const { lines, logger } = logged();

    await webhookLifecycle({ bot: channel.bot, plan: { register: TUNNEL, restoreOnExit: PRODUCTION }, secret: SECRET, logger }).start();

    expect(setWebhooks(calls)).toEqual([{ url: TUNNEL, secret_token: SECRET, allowed_updates: ["message", "callback_query"] }]);
    expect(lines).toContainEqual(expect.objectContaining({ event: "telegram_webhook_registered", url: TUNNEL }));
  });

  it("restores the production webhook when stopped", async () => {
    const { channel, calls } = await setup();
    const { lines, logger } = logged();

    await webhookLifecycle({ bot: channel.bot, plan: { register: TUNNEL, restoreOnExit: PRODUCTION }, secret: SECRET, logger }).stop();

    expect(setWebhooks(calls)).toEqual([{ url: PRODUCTION, secret_token: SECRET, allowed_updates: ["message", "callback_query"] }]);
    expect(lines).toContainEqual(expect.objectContaining({ event: "telegram_webhook_restored", url: PRODUCTION }));
  });

  it("stops without a call when there is nothing to restore", async () => {
    const { channel, calls } = await setup();

    await webhookLifecycle({ bot: channel.bot, plan: { register: PRODUCTION }, secret: SECRET, logger: silentLogger }).stop();

    expect(calls).toEqual([]);
  });

  it("restores once when stopped twice", async () => {
    const { channel, calls } = await setup();
    const webhooks = webhookLifecycle({ bot: channel.bot, plan: { register: TUNNEL, restoreOnExit: PRODUCTION }, secret: SECRET, logger: silentLogger });

    await Promise.all([webhooks.stop(), webhooks.stop()]);
    await webhooks.stop();

    expect(setWebhooks(calls)).toHaveLength(1);
  });

  it("logs a failed restore with the recovery command and never the token or secret", async () => {
    for (const failure of ["network", { error_code: 401, description: "Unauthorized" }] as const) {
      const { channel } = await setup([], { failCall: (call) => (call.method === "setWebhook" ? failure : undefined) });
      const { lines, logger, count } = logged();

      await expect(
        webhookLifecycle({ bot: channel.bot, plan: { register: TUNNEL, restoreOnExit: PRODUCTION }, secret: SECRET, logger }).stop(),
      ).resolves.toBeUndefined();

      expect(count("telegram_webhook_restore_failed")).toBe(1);
      expect(lines).toContainEqual(expect.objectContaining({ event: "telegram_webhook_restore_failed", recovery: "npm run webhook:production" }));
      const output = JSON.stringify(lines);
      expect(output).not.toContain("123:TEST");
      expect(output).not.toContain(SECRET);
    }
  });

  it("gives up a hanging restore after its timeout", async () => {
    const { channel } = await setup([], { failCall: (call) => (call.method === "setWebhook" ? "hang" : undefined) });
    const { logger, count } = logged();
    const started = Date.now();

    await webhookLifecycle({ bot: channel.bot, plan: { register: TUNNEL, restoreOnExit: PRODUCTION }, secret: SECRET, logger, timeoutMs: 50 }).stop();

    expect(Date.now() - started).toBeLessThan(1000);
    expect(count("telegram_webhook_restore_failed")).toBe(1);
  });
});
