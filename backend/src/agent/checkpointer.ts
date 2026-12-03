import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import type pg from "pg";

/** Agent state (messages and the travel context) is checkpointed per thread in PostgreSQL. */
export function createCheckpointer(pool: pg.Pool): PostgresSaver {
  return new PostgresSaver(pool);
}

/** Creates the checkpoint tables. Idempotent; run once at startup over a direct connection. */
export async function setupCheckpointer(pool: pg.Pool): Promise<void> {
  await new PostgresSaver(pool).setup();
}
