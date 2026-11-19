/**
 * Vitest `globalSetup` for the server tests: creates a throwaway schema in the
 * Postgres `TEST_DATABASE_URL` (else `DATABASE_URL`, else the one `.env`
 * names) points at, applies this app's migrations to it, hands tests its URL,
 * and drops it afterwards. Your own data is never touched: everything lives in
 * the `test_<hex>` schema.
 *
 * @module
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Client } from "pg";
import type { TestProject } from "vitest/node";

import { connect } from "../server/db/client.ts";
import { migrateDatabase } from "../server/db/migrate.ts";

declare module "vitest" {
  export interface ProvidedContext {
    /** The migrated test schema's connection URL. */
    templateDatabaseUrl: string;
  }
}

const ENV_FILE = fileURLToPath(new URL("../.env", import.meta.url));

async function run(url: string, statement: string): Promise<void> {
  const client = new Client({ connectionString: url });
  client.on("error", (error) => {
    process.stderr.write(`Postgres closed the test schema's setup connection. ${error.message}\n`);
  });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

/** A migrated `test_<hex>` schema and the means to drop it. */
export interface TestSchema {
  /** Connects to the schema: its `search_path` names it. */
  url: string;
  drop: () => Promise<void>;
}

/**
 * Creates and migrates a `test_<hex>` schema in the database `base` names. A
 * test file that clears or counts a whole table calls it for a schema of its
 * own, since the other files of the run share `templateDatabaseUrl`'s tables.
 */
export async function createTestSchema(base: string): Promise<TestSchema> {
  const schema = `test_${randomBytes(4).toString("hex")}`;
  await run(base, `CREATE SCHEMA "${schema}"`);
  const url = new URL(base);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const drop = () => run(base, `DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  const db = connect(url.toString());
  try {
    await migrateDatabase(db);
  } catch (error) {
    await drop();
    throw error;
  } finally {
    await db.$client.end();
  }
  return { url: url.toString(), drop };
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  if (!process.env.TEST_DATABASE_URL && !process.env.DATABASE_URL && existsSync(ENV_FILE)) {
    process.loadEnvFile(ENV_FILE);
  }
  const base = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!base) {
    throw new Error(
      "The server tests need a Postgres: start one (README.md) and set DATABASE_URL or TEST_DATABASE_URL.",
    );
  }
  const schema = await createTestSchema(base);
  project.provide("templateDatabaseUrl", schema.url);
  return schema.drop;
}
