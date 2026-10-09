# Making the MCP server starter yours

## Get a copy

This repository is private during beta. If you have access, clone it:

```bash
git clone https://github.com/udibo/mcp-server-starter.git my-app
```

Its `deno.json` already carries the two settings Deno accepts only at a
repository root. Keep them:

```json
"minimumDependencyAge": { "age": "P3D", "exclude": ["jsr:@udibo/*"] },
"nodeModulesDir": "auto"
```

The first refuses a third-party release in its first three days, which is when a
compromised one is most often caught; the second keeps npm packages in a local
`node_modules`, which `.gitignore` leaves out of your history.

Then, inside `my-app`, install it and check it:

```bash
deno install
```

```bash
deno task check
```

The repository's GitHub Actions workflow runs these two steps, the build and the
tests on every push to `main`, so they are what a copy can do.

Then try it with `deno task demo`, and follow the [README](README.md) to point
it at your tenant.

## Rename

- **The server name.**
  `new McpServer({ name: "team-notes", version:
  "1.0.0" })` in `app.ts` is
  what an AI client shows your customers.
- **Each tool's title and description** in its file under `tools/`. An AI client
  shows them to your customers, and the model reads the description to decide
  when to call the tool.
- **The local database.** `POSTGRES_DB` in `compose.yaml` and the database in
  `.env`'s `DATABASE_URL` are both `mcp_server`. Change them together. The demo
  uses the same name with `_demo` after it.
- **Your permissions.** `notes:read` and `notes:write` are the `permission` of
  `tools/team-notes.ts` and `tools/add-team-note.ts`, and appear in the README's
  tenant setup.
- **The service name** in logs and telemetry: `OTEL_SERVICE_NAME` in `.env` and
  the `Dockerfile`.

## Replace

- **`db/schema.ts`, `data/`, and `db/migrations/`.** The notes are examples.
  Write your tables, delete the committed migrations, and generate yours with
  `deno task db:generate initial`. Keep the one rule: every query carries the
  organization id from the caller's token, and every id a write creates is the
  server's, never the caller's.
- **The two tools.** Add a tool as a file under `tools/` that calls `defineTool`
  with its name, the permission it needs, its input and output schemas and its
  handler, and list it in `TOOLS` in `tools/mod.ts`. That is the only place: the
  server offers a tool exactly to callers whose token carries its permission.
  The handler gets the organization, the person, the AI client and the database;
  throw `ToolError` for a failure the caller should read.

## Delete once you have a tenant

- **The demo:** `demo.ts`, `demo.test.ts`, `db/seed.ts`, the `demo` and
  `db:seed` tasks and the `demo` permission set in `deno.json`, and
  `demo.test.ts` in the `test` task. Nothing else depends on them. The
  `UDIBO_ISSUER` message in `config.ts` still suggests `deno task demo`; drop
  that sentence, and the expectation for it in `app.test.ts`'s "names every
  missing setting in one line, with no stack trace".

## Keep

- **The resource server in `app.ts`.** Local token checks against your tenant's
  JWKS with no clock leeway, a refusal for a token that names no organization,
  and scoping by the organization's id, never its slug.
- **The per-POST server built from `TOOLS`.** Building the MCP server per
  request, from the one list of tools and their permissions, is what makes each
  tool exist only for a caller permitted to use it.
- **The Host and Origin checks**, and the probes and metadata document that sit
  where they do relative to them. `docs/why.md` says why each one is where it
  is.
- **`registerTool` in `tools/define.ts`.** It keeps a failure's cause in your
  logs and out of the AI client.
- **`config.ts`.** A missing value fails the boot.

## Tests

Keep `app.test.ts`: `deno task test` runs this starter's own tests, and they
come with the fork. They start the app against a stand-in tenant from
`@udibo/oauth2/testing`, on a throwaway database created on `DATABASE_URL`'s
server, and cover each tool's permission, the organization scope, the audience,
scope, expiry, Host, Origin and method checks, the body limit, paging, the error
answer and its log line, and the probes. One test walks `TOOLS`, so a tool you
add is covered by it the day you add it. They need a running Postgres —
`docker compose up -d` — and nothing else. Grow them with your tools.

The stand-in answers what an app asks a tenant for — sign-in, introspection,
UserInfo, memberships and `/api/check` — and Udibo runs one contract suite
against both it and the real identity service, so the two answer alike.

## Leaving

What your customers' AI clients rely on lives in two places:

- **In your tenant:** the people, the organizations and their members, the
  roles, the permissions `notes:read` and `notes:write`, and which roles each
  person holds in which organization. The dashboard's **Export** page,
  **Download directory export**, returns all of it in one NDJSON file: `user`,
  `organization`, `organization_membership`, `organization_role`, `permission`
  and `role_assignment` records, and your `application` records. It holds no
  password hashes; the
  [export guide](https://www.udibo.com/docs/identity/export) says what it does
  and does not carry, and what to plan for sign-in after a move.
- **In this server's own database:** every note, keyed by the tenant's
  organization id, with the person's subject and the client's id on the notes a
  tool wrote. It is your Postgres; `pg_dump` takes it.

A move keeps your notes and needs the new identity provider to issue tokens that
carry an organization id and the permissions, or a mapping from your tenant's
organization ids to its own.

## What is where

```text
config.ts            # the environment values, read once at startup
app.ts               # the Hono app: probes, Host and Origin, metadata, /mcp
main.ts              # serves app.ts                     -> deno task serve
log.ts               # the JSON error line a failed call writes to stderr
tools/
  define.ts          # defineTool, ToolError and how a tool is registered
  mod.ts             # TOOLS: every tool the server can offer
  team-notes.ts      # reads the caller's organization's notes, a page at a time
  add-team-note.ts   # adds a note to the caller's organization
data/
  notes.ts           # each organization's notes, on Postgres
db/
  schema.ts          # this server's own tables — replace them with yours
  mod.ts             # the Drizzle client on DATABASE_URL
  migrate.ts         # applies db/migrations            -> deno task db:migrate
  seed.ts            # the demo's example notes          -> deno task db:seed
  migrations/        # generated by `deno task db:generate <name>`
demo.ts              # the server against a stand-in tenant -> deno task demo
compose.yaml         # a local Postgres                  -> docker compose up -d
Dockerfile           # the production image              -> docker build
drizzle.config.ts    # where db:generate reads the schema and writes migrations
```
