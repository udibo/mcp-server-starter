/**
 * The notes one organization's members read through this server. Every
 * statement filters by organization: this server answers every one of your
 * customers, so that filter is what keeps each customer's data its own.
 *
 * @module
 */

import { randomUUID } from "node:crypto";

import { and, asc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { notes } from "../db/schema.ts";

/** One note, as the tools return it. */
export interface Note {
  id: string;
  text: string;
}

/** One page of an organization's notes, oldest first. */
export interface NotesPage {
  notes: Note[];
  /** Pass it back as `cursor` for the next page; absent on the last page. */
  nextCursor?: string;
}

/**
 * A page of the organization's notes, oldest first, starting after the note
 * `cursor` names. Returns `null` when `cursor` names no note of this
 * organization: another organization's note and a note that never existed
 * answer alike. Reads only.
 */
export async function notesFor(
  db: NodePgDatabase,
  organizationId: string,
  page: { limit: number; cursor?: string | undefined },
): Promise<NotesPage | null> {
  let after: SQL | undefined;
  if (page.cursor !== undefined) {
    const [position] = await db
      .select({ createdAt: sql<string>`${notes.createdAt}::text`, id: notes.id })
      .from(notes)
      .where(and(eq(notes.organizationId, organizationId), eq(notes.id, page.cursor)));
    if (!position) return null;
    after = sql`(${notes.createdAt}, ${notes.id}) > (${position.createdAt}::timestamptz, ${position.id})`;
  }
  const rows = await db
    .select({ id: notes.id, text: notes.text })
    .from(notes)
    .where(and(eq(notes.organizationId, organizationId), after))
    .orderBy(asc(notes.createdAt), asc(notes.id))
    .limit(page.limit + 1);
  if (rows.length <= page.limit) return { notes: rows };
  const shown = rows.slice(0, page.limit);
  return { notes: shown, nextCursor: shown.at(-1)?.id ?? "" };
}

/** Who and what wrote a note: the token's subject and the client it was issued to. */
export interface NoteAuthor {
  createdBy: string;
  clientId: string;
}

/**
 * Adds a note to the organization's own set and returns it. The id is the
 * server's, never the caller's: an id a caller could choose would let them aim
 * a write at a row that belongs to another organization.
 */
export async function addNote(
  db: NodePgDatabase,
  organizationId: string,
  text: string,
  author: NoteAuthor,
): Promise<Note> {
  const [row] = await db
    .insert(notes)
    .values({
      id: `${organizationId}-${randomUUID()}`,
      organizationId,
      text,
      createdBy: author.createdBy,
      clientId: author.clientId,
    })
    .returning({ id: notes.id, text: notes.text });
  if (!row) throw new Error("The note insert returned no row.");
  return row;
}
