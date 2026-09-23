/**
 * The database this app reads and writes, at `DATABASE_URL`. Import `db` from
 * here in app code; tests and scripts that need a different database call
 * {@linkcode connect} instead.
 *
 * @module
 */

import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";

import { DATABASE_URL } from "@/config.ts";

/** A Drizzle client on the database at `url`. Close it with `$client.end()`. */
export function connect(url: string): NodePgDatabase {
  return drizzle({ connection: url, casing: "snake_case" });
}

/** This app's database. */
export const db: NodePgDatabase = connect(DATABASE_URL);
