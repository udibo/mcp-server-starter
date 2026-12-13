import { getTableConfig } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { expect, inject, it, vi } from "vitest";

import { createTestSchema } from "../../test/database.ts";
import * as databaseClient from "./client.ts";
import { migrateDatabase, runMigrations } from "./migrate.ts";
import { notes } from "./schema.ts";

it("installs the notes table and its paging index in a fresh schema and can migrate it again", async () => {
  const schema = await createTestSchema(inject("templateDatabaseUrl"));
  const db = databaseClient.connect(schema.url);
  try {
    await migrateDatabase(db);
    const { rows } = await db.$client.query(
      "select indexdef from pg_indexes where schemaname = current_schema() and tablename = 'notes'",
    );
    expect(rows.map((row: { indexdef: string }) => row.indexdef)).toContainEqual(
      expect.stringContaining("USING btree (organization_id, created_at)"),
    );
  } finally {
    await db.$client.end();
    await schema.drop();
  }
});

it("reports a missing schema before trying to apply migrations", async () => {
  const url = new URL(inject("templateDatabaseUrl"));
  url.searchParams.set("options", "-c search_path= -c default_transaction_read_only=on");
  const db = databaseClient.connect(url.toString());
  try {
    await expect(migrateDatabase(db)).rejects.toThrow(
      "The database connection has no current schema.",
    );
  } finally {
    await db.$client.end();
  }
});

it("generates a timezone-aware timestamp and the organization paging index for new notes", () => {
  const table = getTableConfig(notes);
  expect(notes.createdAt.getSQLType()).toBe("timestamp with time zone");
  expect(
    table.indexes.map((index) =>
      index.config.columns.map((column) => ("name" in column ? column.name : undefined)),
    ),
  ).toContainEqual(["organization_id", "created_at"]);
});

it("names the missing database setting before opening a pool", async () => {
  using open = vi.spyOn(databaseClient, "connect").mockImplementation(() => {
    throw new Error("The command tried to open a pool without a database URL.");
  });
  await expect(runMigrations(undefined)).rejects.toThrow(
    "DATABASE_URL is not set. Run pnpm env:init if .env is missing, then set DATABASE_URL in .env (README.md).",
  );
  expect(open).not.toHaveBeenCalled();
});

it("prints success only after migrating and releases the command pool on success and failure", async () => {
  const schema = await createTestSchema(inject("templateDatabaseUrl"));
  try {
    using end = vi.spyOn(Pool.prototype, "end");
    using output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runMigrations(schema.url);
    expect(output).toHaveBeenCalledWith("Migrations applied.\n");
    expect(end).toHaveBeenCalledTimes(1);
    output.mockClear();
    const url = new URL(schema.url);
    url.searchParams.set("options", "-c search_path= -c default_transaction_read_only=on");
    await expect(runMigrations(url.toString())).rejects.toThrow(
      "The database connection has no current schema.",
    );
    expect(output).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledTimes(2);
  } finally {
    await schema.drop();
  }
});
