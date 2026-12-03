import { randomUUID } from "node:crypto";
import type { MessageRole, MessageStatus } from "@app/shared/contract";
import type { Db } from "../db/pool.js";

export type Message = {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  status: MessageStatus;
  createdAt: Date;
};

function toMessage(row: any): Message {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role,
    content: row.content,
    status: row.status,
    createdAt: row.created_at,
  };
}

/**
 * A timestamp later than every message already in the conversation. Transcript order must not
 * depend on clock resolution: two writes in the same clock tick would otherwise tie.
 */
const nextCreatedAt = (conversationId: string) => `greatest(
  clock_timestamp(),
  (select max(created_at) from messages where conversation_id = ${conversationId}) + interval '1 microsecond'
)`;

export type MessageRepository = ReturnType<typeof createMessageRepository>;

export function createMessageRepository(db: Db) {
  return {
    /**
     * Stores a user message as pending. The id is the idempotency key: if it already exists,
     * nothing is written and the existing row is returned, whichever conversation it belongs to.
     */
    async insertUser(input: {
      id: string;
      conversationId: string;
      content: string;
    }): Promise<{ message: Message; created: boolean }> {
      const inserted = await db.query(
        `insert into messages (id, conversation_id, role, content, status, created_at)
         values ($1, $2, 'user', $3, 'pending', ${nextCreatedAt("$2")})
         on conflict (id) do nothing returning *`,
        [input.id, input.conversationId, input.content],
      );
      if (inserted.rows[0]) return { message: toMessage(inserted.rows[0]), created: true };
      const existing = await db.query("select * from messages where id = $1", [input.id]);
      return { message: toMessage(existing.rows[0]), created: false };
    },

    /**
     * Stores the reply and marks its user message completed in one statement: both happen or
     * neither does, so a retry can never find a stored reply next to an unanswered message.
     */
    async insertReply(input: { conversationId: string; userMessageId: string; content: string }): Promise<Message> {
      const { rows } = await db.query(
        `with answered as (update messages set status = 'completed' where id = $4)
         insert into messages (id, conversation_id, role, content, status, created_at)
         values ($1, $2, 'assistant', $3, 'completed', ${nextCreatedAt("$2")}) returning *`,
        [randomUUID(), input.conversationId, input.content, input.userMessageId],
      );
      return toMessage(rows[0]);
    },

    /** A completed message is final: a failure reported after its reply was stored does not undo it. */
    async setStatus(id: string, status: MessageStatus): Promise<void> {
      await db.query("update messages set status = $2 where id = $1 and status <> 'completed'", [id, status]);
    },

    /**
     * Takes an unanswered message (failed, or left pending by a run that could not record its
     * failure) back to pending. The message moves to the end of the transcript, so its reply
     * will again be the message right after it.
     */
    async claimForRetry(id: string): Promise<boolean> {
      const { rows } = await db.query(
        `update messages as retried set status = 'pending', created_at = ${nextCreatedAt("retried.conversation_id")}
         where id = $1 and status <> 'completed' returning id`,
        [id],
      );
      return rows.length === 1;
    },

    /** The reply to a user message is the message right after it, when that is an assistant message. */
    async findReplyTo(userMessageId: string): Promise<Message | null> {
      const { rows } = await db.query(
        `select m.* from messages m
         join messages u on u.id = $1
         where m.conversation_id = u.conversation_id
           and (m.created_at, m.id) > (u.created_at, u.id)
         order by m.created_at, m.id
         limit 1`,
        [userMessageId],
      );
      return rows[0]?.role === "assistant" ? toMessage(rows[0]) : null;
    },

    async listByConversation(conversationId: string): Promise<Message[]> {
      const { rows } = await db.query(
        "select * from messages where conversation_id = $1 order by created_at, id",
        [conversationId],
      );
      return rows.map(toMessage);
    },

    /** Run at startup: a user message still pending belongs to a run that died with the process. */
    async failStalePending(): Promise<number> {
      const { rows } = await db.query(
        "update messages set status = 'failed' where status = 'pending' and role = 'user' returning id",
      );
      return rows.length;
    },
  };
}
