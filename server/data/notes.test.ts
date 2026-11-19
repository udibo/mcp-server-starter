import { expect, inject, it } from "vitest";

import { createTestSchema } from "../../test/database.ts";
import { connect } from "../db/client.ts";
import { addNote } from "./notes.ts";

it("reports when a database trigger skips the note insert and returns no row", async () => {
  const schema = await createTestSchema(inject("templateDatabaseUrl"));
  const db = connect(schema.url);
  try {
    await db.$client.query(
      "CREATE FUNCTION skip_note() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'",
    );
    await db.$client.query(
      "CREATE TRIGGER skip_note BEFORE INSERT ON notes FOR EACH ROW EXECUTE FUNCTION skip_note()",
    );
    await expect(
      addNote(db, "org-1", "A note", { createdBy: "user-1", clientId: "client-1" }),
    ).rejects.toThrow("The note insert returned no row.");
  } finally {
    await db.$client.end();
    await schema.drop();
  }
});
