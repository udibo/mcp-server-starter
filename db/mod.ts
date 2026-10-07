/**
 * The database this app reads and writes, at `DATABASE_URL`. Import `db` from
 * here in app code; tests and scripts that need a different database call
 * {@linkcode connect} instead.
 *
 * @module
 */

import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import { DATABASE_URL } from "@/config.ts";
import { logError } from "@/log.ts";

/** A Drizzle client with its connection pool, which `$client.end()` closes. */
export type Database = NodePgDatabase & { $client: Pool };

/**
 * A Drizzle client on the database at `url`. Close it with `$client.end()`.
 * A connection Postgres closes while the pool holds it idle — a restart, a
 * failover, `pg_terminate_backend` — is logged as one JSON line on stderr and
 * replaced by the next query, instead of ending the process.
 */
export function connect(url: string): Database {
  const db = drizzle({ connection: url, casing: "snake_case" });
  db.$client.on("error", (error) => {
    logError(
      "idle database connection closed; the next query opens a new one",
      error,
    );
  });
  return db;
}

/** This app's database. */
export const db: Database = connect(DATABASE_URL);
