/**
 * The notes one organization's members read through this server. Every read
 * filters by organization: this server answers every one of your customers, so
 * that filter is what keeps each customer's data its own.
 *
 * @module
 */

import { asc, eq } from "drizzle-orm";

import { db } from "@/db/mod.ts";
import { notes } from "@/db/schema.ts";

/** One note, as the `team_notes` tool returns it. */
export interface Note {
  id: string;
  text: string;
}

const WELCOME = "Replace these sample notes with your team's data.";

async function ownNotes(organizationId: string): Promise<Note[]> {
  return await db.select({ id: notes.id, text: notes.text }).from(notes)
    .where(eq(notes.organizationId, organizationId))
    .orderBy(asc(notes.createdAt), asc(notes.id));
}

/**
 * The organization's notes, writing a welcome note the first time this server
 * sees the organization — a real server does this when a customer signs up.
 * Safe under concurrent first calls: the welcome note's id is deterministic,
 * so a second insert is a no-op.
 */
export async function notesFor(organizationId: string): Promise<Note[]> {
  const own = await ownNotes(organizationId);
  if (own.length > 0) return own;
  await db.insert(notes).values({
    id: `${organizationId}-welcome`,
    organizationId,
    text: WELCOME,
  }).onConflictDoNothing();
  return await ownNotes(organizationId);
}

/**
 * Adds a note to the organization's own set and returns it. The id is the
 * server's, never the caller's: an id a caller could choose would let them
 * aim a write at a row that belongs to another organization.
 */
export async function addNote(
  organizationId: string,
  text: string,
): Promise<Note> {
  const [row] = await db.insert(notes).values({
    id: `${organizationId}-${crypto.randomUUID()}`,
    organizationId,
    text,
  }).returning({ id: notes.id, text: notes.text });
  return row;
}
