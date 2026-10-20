import { z } from "zod";

import { notesFor } from "../data/notes.ts";
import { defineTool, ToolError } from "./define.ts";

const note = z.object({ id: z.string(), text: z.string() });

/** Reads the caller's organization's notes, a page at a time. */
export const teamNotes = defineTool({
  name: "team_notes",
  permission: "notes:read",
  title: "Team notes",
  description:
    "Read the notes of the organization you signed in to, oldest first. When the answer has a nextCursor, pass it back as cursor for the next page.",
  inputSchema: z.object({
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .default(50)
      .describe("How many notes to return, at most 200."),
    cursor: z.string().min(1).max(200).optional().describe("The nextCursor of the previous page."),
  }),
  outputSchema: z.object({
    organizationId: z.string(),
    notes: z.array(note),
    nextCursor: z.string().optional(),
  }),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
  async handler({ db, organizationId }, { limit, cursor }) {
    const page = await notesFor(db, organizationId, { limit, cursor });
    if (!page) {
      throw new ToolError(
        "That cursor is not from this list. Call team_notes without a cursor to start from the first page.",
      );
    }
    return { organizationId, ...page };
  },
});
