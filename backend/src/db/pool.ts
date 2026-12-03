import pg from "pg";
import { errorFields, type Logger } from "../observability/logger.js";

/** The one database operation the application needs. Satisfied by `pg.Pool` and by PGlite in tests. */
export type Db = {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
};

export function createPool(connectionString: string, logger: Logger, max = 5): pg.Pool {
  const pool = new pg.Pool({
    // Neon writes sslmode=require; verify-full is what pg recommends and what Neon supports.
    connectionString: connectionString.replace("sslmode=require", "sslmode=verify-full"),
    max,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
  });
  // Neon drops idle connections when it scales to zero. Without a listener that crashes the process.
  pool.on("error", (err) => logger.warn("db_pool_error", errorFields(err)));
  return pool;
}
