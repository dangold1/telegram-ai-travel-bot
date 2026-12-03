import { migrations } from "./migrations/index.js";
import type { Db } from "./pool.js";

/** Applies pending migrations in order and returns the ids applied by this call. */
export async function migrate(db: Db): Promise<string[]> {
  await db.query(
    `create table if not exists schema_migrations (
      id text primary key,
      applied_at timestamptz not null default clock_timestamp()
    )`,
  );
  const { rows } = await db.query("select id from schema_migrations");
  const done = new Set(rows.map((row) => row.id as string));

  const applied: string[] = [];
  for (const migration of migrations) {
    if (done.has(migration.id)) continue;
    for (const statement of migration.statements) await db.query(statement);
    await db.query("insert into schema_migrations (id) values ($1)", [migration.id]);
    applied.push(migration.id);
  }
  return applied;
}
