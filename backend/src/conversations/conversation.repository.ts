import { randomUUID } from "node:crypto";
import type { Db } from "../db/pool.js";

export type Channel = "web" | "telegram";

export type Conversation = {
  id: string;
  ownerId: string;
  channel: Channel;
  threadId: string;
  createdAt: Date;
  updatedAt: Date;
};

function toConversation(row: any): Conversation {
  return {
    id: row.id,
    ownerId: row.owner_id,
    channel: row.channel,
    threadId: row.thread_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type ConversationRepository = ReturnType<typeof createConversationRepository>;

export function createConversationRepository(db: Db) {
  return {
    async createWeb(ownerId: string): Promise<Conversation> {
      const { rows } = await db.query(
        `insert into conversations (id, owner_id, channel, thread_id)
         values ($1, $2, 'web', $3) returning *`,
        [randomUUID(), ownerId, randomUUID()],
      );
      return toConversation(rows[0]);
    },

    /** A Telegram owner has exactly one conversation: the private chat. */
    async getOrCreateTelegram(ownerId: string): Promise<Conversation> {
      const { rows } = await db.query(
        `insert into conversations (id, owner_id, channel, thread_id)
         values ($1, $2, 'telegram', $3)
         on conflict (owner_id) where channel = 'telegram'
         do update set owner_id = excluded.owner_id
         returning *`,
        [randomUUID(), ownerId, randomUUID()],
      );
      return toConversation(rows[0]);
    },

    async findOwned(id: string, ownerId: string): Promise<Conversation | null> {
      const { rows } = await db.query("select * from conversations where id = $1 and owner_id = $2", [id, ownerId]);
      return rows[0] ? toConversation(rows[0]) : null;
    },

    async touch(id: string): Promise<void> {
      await db.query("update conversations set updated_at = clock_timestamp() where id = $1", [id]);
    },
  };
}
