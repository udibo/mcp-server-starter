/**
 * This server's own table: the data your customers' AI clients read through
 * it. Replace it with yours and keep the one shape that matters: a row belongs
 * to an **organization id**. Each of your customers is an organization in your
 * tenant, and that id is what keeps one customer's data from another's.
 *
 * @module
 */

import { index, snakeCase, text, timestamp } from "drizzle-orm/pg-core";

/**
 * One note, owned by exactly one organization. The id is text so any cursor
 * is a valid lookup. `createdBy` and `clientId` record the person and the AI
 * client whose token wrote the note; both are null for a note written outside
 * a tool call.
 */
export const notes = snakeCase.table(
  "notes",
  {
    id: text().primaryKey(),
    organizationId: text().notNull(),
    text: text().notNull(),
    createdBy: text(),
    clientId: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index().on(table.organizationId, table.createdAt)],
);
