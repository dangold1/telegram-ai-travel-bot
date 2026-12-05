// Applies pending database migrations to the database in .env: `npm run db:migrate`.
// Local development shares production's database, so this changes production's schema too.
import { setupCheckpointer } from "../src/agent/checkpointer.js";
import { loadEnv } from "../src/config/env.js";
import { migrate } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";
import { createLogger } from "../src/observability/logger.js";

const env = loadEnv();
const logger = createLogger(env.LOG_LEVEL);
// DDL runs over a direct connection, not through the pooler.
const pool = createPool(env.DATABASE_URL_UNPOOLED ?? env.DATABASE_URL, logger, 1);
try {
  const applied = await migrate(pool);
  await setupCheckpointer(pool);
  console.log(applied.length > 0 ? `Applied: ${applied.join(", ")}` : "No pending migrations.");
} finally {
  await pool.end();
}
