import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { createTelegramUpdateRepository } from "../src/channels/telegram.updates.js";
import { createConversationRepository } from "../src/conversations/conversation.repository.js";
import { createMessageRepository } from "../src/conversations/message.repository.js";
import { migrate, pendingMigrations } from "../src/db/migrate.js";
import type { Db } from "../src/db/pool.js";
import { createTestDb } from "./helpers.js";

let db: Db;
let conversations: ReturnType<typeof createConversationRepository>;
let messages: ReturnType<typeof createMessageRepository>;

beforeEach(async () => {
  db = await createTestDb();
  conversations = createConversationRepository(db);
  messages = createMessageRepository(db);
});

describe("migrate", () => {
  it("applies the schema once", async () => {
    const pglite = new PGlite();
    const fresh: Db = { query: (text, params) => pglite.query(text, params as any[]) };
    expect(await migrate(fresh)).toEqual(["001_init", "002_telegram_delivery_retry", "003_message_cancelled"]);
    expect(await migrate(fresh)).toEqual([]);
  });

  it("can apply the delivery-retry statements again after an interruption", async () => {
    const { migrations } = await import("../src/db/migrations/index.js");
    for (const statement of migrations.find((m) => m.id === "002_telegram_delivery_retry")!.statements) {
      await db.query(statement);
    }
  });

  it("lists pending migrations without changing the database", async () => {
    const pglite = new PGlite();
    const fresh: Db = { query: (text, params) => pglite.query(text, params as any[]) };
    const tables = async () => (await fresh.query("select count(*)::int as n from information_schema.tables where table_schema = 'public'")).rows[0]!.n;

    expect(await pendingMigrations(fresh)).toEqual(["001_init", "002_telegram_delivery_retry", "003_message_cancelled"]);
    expect(await tables()).toBe(0);
    await migrate(fresh);
    expect(await pendingMigrations(fresh)).toEqual([]);
  });

  // Local development and production share one database, so a migration must keep the previous
  // code working: add tables, columns and indexes, or widen a check; never remove or rename.
  it("has only additive or widening migrations", async () => {
    const { migrations } = await import("../src/db/migrations/index.js");
    for (const migration of migrations) {
      const sql = migration.statements.join("\n");
      expect(sql, migration.id).not.toMatch(/\b(drop\s+(table|column)|rename|truncate|delete\s+from)\b/i);
      for (const [, name] of sql.matchAll(/drop\s+constraint\s+if\s+exists\s+(\w+)/gi)) {
        expect(sql, `${migration.id} re-adds ${name}`).toMatch(new RegExp(`add\\s+constraint\\s+${name}\\b`, "i"));
      }
    }
  });
});

describe("conversation repository", () => {
  it("finds a conversation only for its owner", async () => {
    const conv = await conversations.createWeb("web:a");
    expect(await conversations.findOwned(conv.id, "web:other")).toBeNull();
    expect((await conversations.findOwned(conv.id, "web:a"))?.id).toBe(conv.id);
  });

  it("gives every web conversation its own thread", async () => {
    const first = await conversations.createWeb("web:a");
    const second = await conversations.createWeb("web:a");
    expect(first.id).not.toBe(second.id);
    expect(first.threadId).not.toBe(second.threadId);
    expect(first.channel).toBe("web");
  });

  it("keeps one telegram conversation per owner", async () => {
    const first = await conversations.getOrCreateTelegram("telegram:1");
    const again = await conversations.getOrCreateTelegram("telegram:1");
    const other = await conversations.getOrCreateTelegram("telegram:2");
    expect(again.id).toBe(first.id);
    expect(again.threadId).toBe(first.threadId);
    expect(other.threadId).not.toBe(first.threadId);
  });
});

describe("message repository", () => {
  it("never stores the same user message id twice", async () => {
    const conv = await conversations.createWeb("web:a");
    const id = randomUUID();
    const first = await messages.insertUser({ id, conversationId: conv.id, content: "hello" });
    const second = await messages.insertUser({ id, conversationId: conv.id, content: "hello again" });
    expect(first.created).toBe(true);
    expect(first.message.status).toBe("pending");
    expect(second.created).toBe(false);
    expect(second.message.content).toBe("hello");
    expect(await messages.listByConversation(conv.id)).toHaveLength(1);
  });

  it("reports the owning conversation when the id exists elsewhere", async () => {
    const a = await conversations.createWeb("web:a");
    const b = await conversations.createWeb("web:b");
    const id = randomUUID();
    await messages.insertUser({ id, conversationId: a.id, content: "hello" });
    const result = await messages.insertUser({ id, conversationId: b.id, content: "hello" });
    expect(result.created).toBe(false);
    expect(result.message.conversationId).toBe(a.id);
    expect(await messages.listByConversation(b.id)).toHaveLength(0);
  });

  it("claims an unanswered message for retry, never an answered one", async () => {
    const conv = await conversations.createWeb("web:a");
    const id = randomUUID();
    await messages.insertUser({ id, conversationId: conv.id, content: "hello" });
    // Still pending: its run died without recording the failure.
    expect(await messages.claimForRetry(id)).toBe(true);
    await messages.setStatus(id, "failed");
    expect(await messages.claimForRetry(id)).toBe(true);
    expect((await messages.listByConversation(conv.id))[0]?.status).toBe("pending");
    await messages.setStatus(id, "completed");
    expect(await messages.claimForRetry(id)).toBe(false);
    expect((await messages.listByConversation(conv.id))[0]?.status).toBe("completed");
  });

  it("moves a retried message to the end of the transcript", async () => {
    const conv = await conversations.createWeb("web:a");
    const a = randomUUID();
    const b = randomUUID();
    await messages.insertUser({ id: a, conversationId: conv.id, content: "A" });
    await messages.setStatus(a, "failed");
    await messages.insertUser({ id: b, conversationId: conv.id, content: "B" });
    await messages.claimForRetry(a);
    expect((await messages.listByConversation(conv.id)).map((m) => m.content)).toEqual(["B", "A"]);
  });

  it("finds the reply as the message right after the user message", async () => {
    const conv = await conversations.createWeb("web:a");
    const first = randomUUID();
    await messages.insertUser({ id: first, conversationId: conv.id, content: "question" });
    expect(await messages.findReplyTo(first)).toBeNull();
    const reply = await messages.insertReply({ conversationId: conv.id, userMessageId: first, content: "answer" });
    expect(reply.status).toBe("completed");
    expect((await messages.findReplyTo(first))?.id).toBe(reply.id);
  });

  it("stores a reply and completes its user message together", async () => {
    const conv = await conversations.createWeb("web:a");
    const id = randomUUID();
    await messages.insertUser({ id, conversationId: conv.id, content: "question" });

    await messages.insertReply({ conversationId: conv.id, userMessageId: id, content: "answer" });

    expect((await messages.listByConversation(conv.id)).map((m) => `${m.role}:${m.content}:${m.status}`)).toEqual([
      "user:question:completed",
      "assistant:answer:completed",
    ]);
  });

  it("never takes a completed message back to failed", async () => {
    const conv = await conversations.createWeb("web:a");
    const id = randomUUID();
    await messages.insertUser({ id, conversationId: conv.id, content: "question" });
    await messages.insertReply({ conversationId: conv.id, userMessageId: id, content: "answer" });

    await messages.setStatus(id, "failed");

    expect((await messages.listByConversation(conv.id))[0]?.status).toBe("completed");
  });

  it("stores a cancelled user message", async () => {
    const conv = await conversations.createWeb("web:a");
    const id = randomUUID();
    await messages.insertUser({ id, conversationId: conv.id, content: "question" });

    await messages.setStatus(id, "cancelled");

    expect((await messages.listByConversation(conv.id))[0]?.status).toBe("cancelled");
  });

  it("never turns a completed message into a cancelled one", async () => {
    const conv = await conversations.createWeb("web:a");
    const id = randomUUID();
    await messages.insertUser({ id, conversationId: conv.id, content: "question" });
    await messages.insertReply({ conversationId: conv.id, userMessageId: id, content: "answer" });

    await messages.setStatus(id, "cancelled");

    expect((await messages.listByConversation(conv.id))[0]?.status).toBe("completed");
  });

  it("takes a cancelled message back for a retry", async () => {
    const conv = await conversations.createWeb("web:a");
    const id = randomUUID();
    await messages.insertUser({ id, conversationId: conv.id, content: "question" });
    await messages.setStatus(id, "cancelled");

    expect(await messages.claimForRetry(id)).toBe(true);
    expect((await messages.listByConversation(conv.id))[0]?.status).toBe("pending");
  });

  it("finds no reply when the next message is another user message", async () => {
    const conv = await conversations.createWeb("web:a");
    const first = randomUUID();
    await messages.insertUser({ id: first, conversationId: conv.id, content: "one" });
    const second = randomUUID();
    await messages.insertUser({ id: second, conversationId: conv.id, content: "two" });
    await messages.insertReply({ conversationId: conv.id, userMessageId: second, content: "answer to two" });
    expect(await messages.findReplyTo(first)).toBeNull();
  });

  it("fails user messages left pending by a crash", async () => {
    const conv = await conversations.createWeb("web:a");
    await messages.insertUser({ id: randomUUID(), conversationId: conv.id, content: "hello" });
    expect(await messages.failStalePending()).toBe(1);
    expect((await messages.listByConversation(conv.id))[0]?.status).toBe("failed");
    expect(await messages.failStalePending()).toBe(0);
  });

  it("removes messages with their conversation", async () => {
    const conv = await conversations.createWeb("web:a");
    await messages.insertUser({ id: randomUUID(), conversationId: conv.id, content: "hello" });
    await db.query("delete from conversations where id = $1", [conv.id]);
    expect(await messages.listByConversation(conv.id)).toHaveLength(0);
  });
});

describe("telegram update repository", () => {
  it("claims an update id once", async () => {
    const updates = createTelegramUpdateRepository(db);
    expect(await updates.claim(7)).toBe(true);
    expect(await updates.claim(7)).toBe(false);
    await updates.finish(7, "completed");
    const { rows } = await db.query("select status from processed_telegram_updates where update_id = $1", [7]);
    expect(rows[0].status).toBe("completed");
  });

  describe("delivery retries", () => {
    let updates: ReturnType<typeof createTelegramUpdateRepository>;
    beforeEach(() => {
      updates = createTelegramUpdateRepository(db);
    });

    async function storedReply(ownerId = "telegram:7") {
      const conv = await conversations.getOrCreateTelegram(ownerId);
      const { message } = await messages.insertUser({ id: randomUUID(), conversationId: conv.id, content: "hi" });
      return messages.insertReply({ conversationId: conv.id, userMessageId: message.id, content: "Stored reply." });
    }
    async function scheduled(updateId: number, options: { chatId?: number; retryAfterSeconds?: number } = {}) {
      const chatId = options.chatId ?? 7;
      const reply = await storedReply(`telegram:${chatId}`);
      await updates.claim(updateId);
      await updates.scheduleRetry(updateId, {
        chatId,
        replyMessageId: reply.id,
        deliveredChunks: 0,
        retryAfterSeconds: options.retryAfterSeconds,
        lastError: "http_429",
      });
      return reply;
    }
    const row = async (updateId: number) =>
      (
        await db.query(
          `select status, attempts, last_error, extract(epoch from next_attempt_at - now()) as due_in
           from processed_telegram_updates where update_id = $1`,
          [updateId],
        )
      ).rows[0];

    it("claims a due retry once, even when asked twice at the same time", async () => {
      const reply = await scheduled(1);

      const claimed = await Promise.all([updates.claimDueRetry(), updates.claimDueRetry()]);

      expect(claimed.filter(Boolean)).toHaveLength(1);
      expect(claimed.find(Boolean)).toMatchObject({
        updateId: 1,
        chatId: 7,
        replyMessageId: reply.id,
        content: "Stored reply.",
        deliveredChunks: 0,
        attempts: 1,
      });
      expect(await row(1)).toMatchObject({ status: "processing", attempts: 1 });
    });

    it("claims only retries that are due, and only the asked chat's", async () => {
      await scheduled(1, { retryAfterSeconds: 60 });
      await scheduled(2, { chatId: 8 });

      expect(await updates.claimDueRetry(7)).toBeNull();
      expect(await updates.claimDueRetry(8)).toMatchObject({ updateId: 2, chatId: 8 });
      expect(await updates.claimDueRetry()).toBeNull();
    });

    it("never claims an update that failed before retries existed", async () => {
      await updates.claim(1);
      await updates.finish(1, "failed");

      expect(await updates.claimDueRetry()).toBeNull();
    });

    it("returns no content when the reply was deleted with its conversation", async () => {
      await scheduled(1);
      await db.query("delete from conversations");

      expect(await updates.claimDueRetry()).toMatchObject({ updateId: 1, content: null, replyMessageId: null });
    });

    it("is due at once the first time, then waits longer after each failed attempt", async () => {
      const reply = await scheduled(1);
      expect(Number((await row(1)).due_in)).toBeLessThanOrEqual(0);

      const again = { chatId: 7, replyMessageId: reply.id, deliveredChunks: 0, lastError: "http_500" };
      await updates.claimDueRetry();
      await updates.scheduleRetry(1, again);
      expect(Number((await row(1)).due_in)).toBeGreaterThan(25);
      expect(Number((await row(1)).due_in)).toBeLessThanOrEqual(30);

      await db.query("update processed_telegram_updates set next_attempt_at = now()");
      await updates.claimDueRetry();
      await updates.scheduleRetry(1, { ...again, retryAfterSeconds: 300 });
      // Telegram's own wait wins when it is longer than the backoff (120 s).
      expect(Number((await row(1)).due_in)).toBeGreaterThan(290);
    });

    it("records why an update failed", async () => {
      await updates.claim(1);
      await updates.finish(1, "failed", "http_403");

      expect(await row(1)).toMatchObject({ status: "failed", last_error: "http_403" });
    });

    it("fails updates a previous process left processing", async () => {
      await updates.claim(1);
      await updates.claim(2);
      await updates.finish(2, "completed");

      expect(await updates.failStaleProcessing()).toBe(1);
      expect(await row(1)).toMatchObject({ status: "failed", last_error: "interrupted" });
      expect(await row(2)).toMatchObject({ status: "completed" });
    });
  });
});
