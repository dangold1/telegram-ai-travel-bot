import type { Db } from "../db/pool.js";

export type TelegramUpdateRepository = ReturnType<typeof createTelegramUpdateRepository>;

/** A stored reply whose delivery is due again, claimed by exactly one caller. */
export type DueDelivery = {
  updateId: number;
  chatId: number;
  /** Null when the reply was deleted with its conversation. */
  replyMessageId: string | null;
  content: string | null;
  /** Chunks of the reply Telegram already accepted; the next attempt starts after them. */
  deliveredChunks: number;
  /** Deferred attempts so far, this one included. */
  attempts: number;
  createdAt: Date;
};

/** Telegram redelivers an update it believes was not handled. The update id makes that harmless. */
export function createTelegramUpdateRepository(db: Db) {
  return {
    /** True when this call is the first to see the update. */
    async claim(updateId: number): Promise<boolean> {
      const { rows } = await db.query(
        `insert into processed_telegram_updates (update_id, status)
         values ($1, 'processing') on conflict (update_id) do nothing returning update_id`,
        [updateId],
      );
      return rows.length === 1;
    },

    /** `lastError` is a category (`http_403`, `network`), never content. */
    async finish(updateId: number, status: "completed" | "failed", lastError?: string): Promise<void> {
      await db.query(
        "update processed_telegram_updates set status = $2, last_error = coalesce($3, last_error) where update_id = $1",
        [updateId, status, lastError ?? null],
      );
    },

    /**
     * Keeps a stored reply for another attempt. The first is due at once (or after Telegram's
     * `retry_after`); each later one waits longer: 30 s, then 2 min.
     */
    async scheduleRetry(
      updateId: number,
      input: { chatId: number; replyMessageId: string; deliveredChunks: number; retryAfterSeconds?: number; lastError: string },
    ): Promise<void> {
      await db.query(
        `update processed_telegram_updates
         set status = 'retrying', chat_id = $2, reply_message_id = $3, delivered_chunks = $4, last_error = $5,
             next_attempt_at = now() + make_interval(secs => greatest(
               $6::double precision,
               case when attempts = 0 then 0 else 30 * power(4, attempts - 1) end
             ))
         where update_id = $1`,
        [updateId, input.chatId, input.replyMessageId, input.deliveredChunks, input.lastError, input.retryAfterSeconds ?? 0],
      );
    },

    /**
     * Takes the oldest due retry (of one chat, when given) and counts the attempt, in one
     * statement: two callers never get the same update.
     */
    async claimDueRetry(chatId?: number): Promise<DueDelivery | null> {
      const { rows } = await db.query(
        `update processed_telegram_updates as u
         set status = 'processing', attempts = u.attempts + 1
         where u.status = 'retrying' and u.update_id = (
           select update_id from processed_telegram_updates
           where status = 'retrying' and next_attempt_at <= now() and ($1::bigint is null or chat_id = $1::bigint)
           order by created_at, update_id
           limit 1
           for update skip locked
         )
         returning u.update_id, u.chat_id, u.reply_message_id, u.delivered_chunks, u.attempts, u.created_at,
           (select content from messages where id = u.reply_message_id) as content`,
        [chatId ?? null],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        // bigint columns come back as strings.
        updateId: Number(row.update_id),
        chatId: Number(row.chat_id),
        replyMessageId: row.reply_message_id,
        content: row.content,
        deliveredChunks: row.delivered_chunks,
        attempts: row.attempts,
        createdAt: new Date(row.created_at),
      };
    },

    /** Run at startup: an update still processing belongs to a run that died with the process. */
    async failStaleProcessing(): Promise<number> {
      const { rows } = await db.query(
        `update processed_telegram_updates set status = 'failed', last_error = 'interrupted'
         where status = 'processing' returning update_id`,
      );
      return rows.length;
    },
  };
}
