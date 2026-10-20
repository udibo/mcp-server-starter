import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import { logError } from "../log.ts";
import type { ServerLog } from "../log.ts";

/** A drizzle client with its connection pool; close it with `$client.end()`. */
export type Database = NodePgDatabase & { $client: Pool };

/**
 * A drizzle client on the Postgres at `url`. A connection Postgres closes while
 * the pool holds it idle (a restart, a failover, `pg_terminate_backend`) is
 * logged through `report` and replaced by the next query, instead of ending
 * the process.
 */
export function connect(url: string, report: ServerLog["error"] = logError): Database {
  const db = drizzle({ connection: url });
  db.$client.on("error", (error) => {
    report("idle database connection closed; the next query opens a new one", error);
  });
  return db;
}
