/**
 * This server's own table — the data your customers' AI clients read through
 * it. Replace it with yours; keep the one shape that matters, which is that a
 * row belongs to an **organization id**. Each of your customers is an
 * organization in your tenant, and that id is the only thing standing between
 * one customer's data and another's.
 *
 * @module
 */

import { index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * One note, owned by exactly one organization. The id is text rather than a
 * UUID column so any id is a valid lookup. `createdBy` and `clientId` record
 * the person and the AI client whose token wrote the note; both are null for
 * a note written outside a tool call, such as by `db:seed`.
 */
export const notes = pgTable("notes", {
  id: text().primaryKey(),
  organizationId: text().notNull(),
  text: text().notNull(),
  createdBy: text(),
  clientId: text(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (table) => [index().on(table.organizationId, table.createdAt)]);
