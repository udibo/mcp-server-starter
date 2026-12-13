import { fileURLToPath } from "node:url";

import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";

import { connect } from "./client.ts";
import type { Database } from "./client.ts";

/** The committed migrations, generated from `schema.ts` by `pnpm db:generate`. */
export const MIGRATIONS_FOLDER: string = fileURLToPath(new URL("./migrations", import.meta.url));

/**
 * Applies the committed migrations that `db` has not applied yet. The ledger
 * table lives in the connection's own schema beside the tables, so a
 * `DATABASE_URL` that sets `search_path` keeps one schema's history to itself.
 */
export async function migrateDatabase(db: Database): Promise<void> {
  const { rows } = await db.execute<{ schema: string }>(sql`select current_schema() as schema`);
  const schema = rows[0]?.schema;
  if (!schema) throw new Error("The database connection has no current schema.");
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER, migrationsSchema: schema });
}

/** Runs the migration command and closes its database pool on every outcome. */
export async function runMigrations(url: string | undefined): Promise<void> {
  if (!url)
    throw new Error(
      "DATABASE_URL is not set. Run pnpm env:init if .env is missing, then set DATABASE_URL in .env (README.md).",
    );
  const db = connect(url);
  try {
    await migrateDatabase(db);
    process.stdout.write("Migrations applied.\n");
  } finally {
    await db.$client.end();
  }
}

if (import.meta.main) {
  await runMigrations(process.env.DATABASE_URL);
}
