/**
 * The example notes `deno task demo` shows, one set per demo organization, and
 * the organizations they belong to. `deno task db:seed` writes the same notes
 * to `DATABASE_URL`. Delete this file with `demo.ts` once you have a tenant:
 * nothing else depends on these rows.
 *
 * @module
 */

import { drizzle } from "drizzle-orm/node-postgres";

import { notes } from "./schema.ts";

/** An organization in the demo's stand-in tenant. */
export interface DemoOrganization {
  id: string;
  slug: string;
  name: string;
}

/** The demo's organizations. Their ids key the seeded notes. */
export const DEMO_ORGANIZATIONS = {
  acme: { id: "org_acme", slug: "acme", name: "Acme Inc." },
  initech: { id: "org_initech", slug: "initech", name: "Initech" },
} as const satisfies Record<string, DemoOrganization>;

const EXAMPLE_NOTES = [
  {
    id: "org_acme-kickoff",
    organizationId: DEMO_ORGANIZATIONS.acme.id,
    text: "Acme: the launch review moved to Thursday.",
  },
  {
    id: "org_acme-renewal",
    organizationId: DEMO_ORGANIZATIONS.acme.id,
    text: "Acme: the renewal quote is waiting on legal.",
  },
  {
    id: "org_initech-kickoff",
    organizationId: DEMO_ORGANIZATIONS.initech.id,
    text: "Initech: the quarterly report template is final.",
  },
];

/** Writes the example notes to the database at `url`, leaving any already there. */
export async function seedDatabase(url: string): Promise<void> {
  const db = drizzle({ connection: url, casing: "snake_case" });
  try {
    await db.insert(notes).values(EXAMPLE_NOTES).onConflictDoNothing();
  } finally {
    await db.$client.end();
  }
}

if (import.meta.main) {
  const url = Deno.env.get("DATABASE_URL");
  if (!url) throw new Error("DATABASE_URL is not set. See the README.");
  await seedDatabase(url);
  console.log("Example notes written.");
}
