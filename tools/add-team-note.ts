import { z } from "zod";

import { addNote } from "@/data/notes.ts";

import { defineTool } from "./define.ts";

/** Adds a note to the caller's organization, recording who wrote it. */
export const addTeamNote = defineTool({
  name: "add_team_note",
  permission: "notes:write",
  title: "Add a team note",
  description: "Add a note to the organization you signed in to.",
  inputSchema: z.object({ text: z.string().trim().min(1).max(2000) }),
  outputSchema: z.object({
    organizationId: z.string(),
    note: z.object({ id: z.string(), text: z.string() }),
  }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  async handler({ db, organizationId, userId, clientId }, { text }) {
    const note = await addNote(db, organizationId, text, {
      createdBy: userId,
      clientId,
    });
    return { organizationId, note };
  },
});
