# MCP server starter

A stateless MCP server on Deno and Hono that one Udibo Identity tenant offers
**all of its customers**. Each customer is an organization in your tenant; its
members connect their own AI client, sign in to their organization, and the
tools answer with that organization's notes and nobody else's: `team_notes`
reads them a page at a time and `add_team_note` writes one. Replace the notes
with your product's data, keeping the two rules that make it safe: every query
is scoped by the organization id the caller's token names, and each tool is
offered only to a caller whose token carries its permission.

```text
$ deno task demo
The MCP server is running against a stand-in Udibo Identity tenant.

  MCP server  http://127.0.0.1:<port>/mcp
  Tenant      http://127.0.0.1:<tenant-port> (from @udibo/oauth2/testing)
  Database    mcp_server_demo (deno task demo --reset starts it over)

People:
  reader    Acme member holding notes:read
  writer    Acme member holding notes:read and notes:write
  roamer    holds notes:read tenant-wide; member of Acme and Initech
  outsider  signed in, in no organization, holding no permission

# 401  No token. The challenge's resource_metadata names the next URL.
curl -si -X POST 'http://127.0.0.1:<port>/mcp' …

# 200  reader is offered team_notes alone.
curl -si -X POST 'http://127.0.0.1:<port>/mcp' … -H 'authorization: Bearer eyJ…' …
…
```

## What you get

- **A demo that needs no account.** `deno task demo` runs the server against a
  stand-in identity tenant on your machine, with four people. It prints a
  ready-to-run curl for each thing worth trying, with the status it answers.
- **Tools offered by permission.** Each request builds its own MCP server
  holding only the tools whose permission the caller's token carries, so
  `tools/list` is exactly what the caller may call. A tool is one file in
  `tools/` and one entry in `TOOLS`; the server derives the rest.
- **Each customer's data kept apart.** Every query carries the organization id
  from the caller's token, never a slug, and every id a write creates is the
  server's.
- **Discovery for MCP clients.** A call with no token gets a `401` pointing at
  this server's RFC 9728 metadata, which names your tenant as the authorization
  server.
- **Failures that tell the caller nothing internal.** An unexpected failure in a
  tool answers with a reference. Your logs get the cause with the request id,
  tool, organization and person, and never the arguments.
- **A record of who wrote what.** A note a tool writes records the person and
  the AI client whose token wrote it.
- **Production pieces.** `/healthz` and `/readyz` for probes, request logs,
  OpenTelemetry through Deno, a request size limit, and a Docker image that runs
  unprivileged with a health check.
- **Tested.** `deno task test` runs this server's own suite against a stand-in
  identity tenant and throwaway Postgres databases, with Docker and no account.
  This repository's GitHub Actions workflow runs `deno task check`,
  `deno task build` and `deno task test` on every push to `main` and every pull
  request; the runs are at
  [github.com/udibo/mcp-server-starter/actions](https://github.com/udibo/mcp-server-starter/actions).
  Upstream, where the starter is developed, its access checks are also
  mutation-tested: each listed check is broken on purpose, and the build fails
  unless a named test catches the break.

Limit to know before you build: tokens are checked locally, so a person you
remove keeps access until their token expires. Set the client application's
access token lifetime to the longest you would accept (see
[`docs/why.md`](docs/why.md#revocation)).

## Try it without an account

`deno task demo` runs the server against a stand-in tenant from
`@udibo/oauth2/testing`, with the people above in two example organizations. It
keeps its data in a database of its own, `mcp_server_demo`, and never touches
the one `.env` names. With Docker and Deno installed:

```bash
docker compose up -d
```

```bash
deno task demo
```

It prints a ready-to-run curl for each thing worth trying, each under the status
it returns: the challenge an AI client starts from, the metadata document, a
person offered one tool and refused the other, a person whose token names no
organization, and a person reading a second organization's notes and none of the
first's. `deno task demo --reset` starts the demo database over. The configured
database name must be 1–58 UTF-8 bytes so its `_demo` suffix fits without
truncation; longer names are refused before connecting. The server and the
stand-in tenant each listen on a port the operating system picks for that run,
so use the URLs and curls the run prints. An MCP client that takes a bearer
token connects to the printed URL with one of the printed tokens.

The stand-in tenant has no sign-in page and no consent screen; it mints tokens
for the people above. Everything the server does with those tokens is what it
does in production.

## Run against your tenant

You need a Udibo Identity tenant. [udibo.com](https://www.udibo.com) shows
whether sign-up is open and how to get an account. Until you have one,
`deno task demo` runs this server against a stand-in on your machine.

Get a copy of this repository as [`FORK.md`](FORK.md) describes, and install
Deno.

1. In your tenant, register `notes:read` and `notes:write`, create roles
   carrying them, and assign them to the intended people inside each customer's
   organization. Invite each person from the organization's **Invitations** tab;
   only an account that has verified the invited address can accept, by signing
   in on your tenant's host and opening `/organization-invite`. Membership alone
   carries no permission, so give each person their role inside the
   organization: **Directory → Organizations**, the organization, **Members**,
   then **App roles** beside the person, where you select a role under **Assign
   a role** and choose **Assign**. The Management API does the same with
   `POST /api/identity/<tenant-id>/users/<user-id>/roles` and
   `{"roleId":"…","organizationId":"…"}`. A person holding only `notes:read` is
   offered only the read tool.
2. Manually register your MCP client's application as **third-party**,
   **public** (`confidential: false`), with the authorization-code grant,
   **JWT** access tokens, and audience equal to your server's exact URL ending
   in `/mcp`. Register the client's IP-loopback callback including its path and
   any fixed query parameters. Production applications accept HTTP IP-loopback
   callbacks and permit the client to select an ephemeral port. Use `127.0.0.1`
   or `[::1]` rather than a `localhost` callback hostname. Set the application's
   **access token lifetime** as short as your customers' AI clients tolerate: it
   is how long a person keeps access after you remove them (see
   [`docs/why.md`](docs/why.md#revocation)).
3. Give the client its registered client ID, request `openid profile`, and use
   PKCE S256. The client must generate and verify OAuth state. The TypeScript
   SDK's OAuth provider supports `state()`, but makes it optional; configure it
   because Udibo requires it. Approve the displayed consent.
4. Start a database and create the tables. `compose.yaml` runs Postgres locally,
   and `DATABASE_URL` in `.env` already points at it:

   ```bash
   docker compose up -d
   ```

   ```bash
   deno task db:migrate
   ```

5. Put your values in `.env.local`, which Git ignores and which overrides
   `.env`, then run `deno task serve`:

   | Value              | Source                                                      |
   | ------------------ | ----------------------------------------------------------- |
   | `UDIBO_ISSUER`     | Your tenant origin, such as `https://<tenant-id>.udibo.com` |
   | `MCP_RESOURCE_URL` | This server's canonical external URL ending in `/mcp`       |
   | `DATABASE_URL`     | The Postgres this server keeps its customers' notes in      |

`.env` holds only development defaults that are safe to commit. The committed
development listener binds `127.0.0.1:8010`; set `DENO_SERVE_ADDRESS` for
deployment. Terminate HTTPS at your proxy and preserve the canonical Host
header. HTTP URLs are accepted only for loopback development.

## Connect a client

Check the server before you connect a client to it. A call with no token is
refused with a pointer to the metadata document:

```bash
curl -si -X POST http://127.0.0.1:8010/mcp -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

It answers `401` with
`WWW-Authenticate: Bearer realm="Service", resource_metadata="http://127.0.0.1:8010/.well-known/oauth-protected-resource/mcp"`.
Fetch that URL:

```bash
curl -s http://127.0.0.1:8010/.well-known/oauth-protected-resource/mcp
```

Its `resource` must be your `MCP_RESOURCE_URL`, and its `authorization_servers`
must be exactly your tenant origin. An MCP client takes the same two steps, then
reads your tenant's own metadata for its authorization and token endpoints. The
metadata document answers any Origin, so a browser-based client can read it;
every other path but the probes refuses a foreign Origin.

**A person in several organizations names one.** The server acts for the
organization the token names. A person who belongs to exactly one organization
gets it without asking. A person in several gets the one they picked in their
sign-in session with your tenant, if they picked one; otherwise the token names
none, and this server refuses it with `403` and an `error_description` beginning
`Requires an organization`. The authorization request's `organization`
parameter, set to the organization's slug, names it; a client that cannot send
it leaves such a person refused until they pick one.

## Telemetry

`.env` turns on Deno's built-in
[OpenTelemetry](https://docs.deno.com/runtime/fundamentals/open_telemetry/)
export (`OTEL_DENO=true`). It sends traces, metrics and logs over OTLP/HTTP to
the `OTEL_EXPORTER_OTLP_ENDPOINT` it sets, `http://localhost:4318`. This starter
bundles no collector, so nothing receives them until you run one. To see them
locally, start Grafana's all-in-one collector, then open Grafana at
<http://localhost:3000>:

```bash
docker run -p 3000:3000 -p 4317:4317 -p 4318:4318 grafana/otel-lgtm:0.8.1
```

Set `OTEL_DENO=false` in `.env.local` to turn it off. `deno task demo` always
runs with it off.

## Deploy it

Two paths, documented. Both take their configuration from the environment and
apply migrations as a release step, before the new version serves traffic.
`MCP_RESOURCE_URL` must be the server's HTTPS URL ending in `/mcp`, and it is
also the audience you registered on your MCP client's application.

`/healthz` answers `200` whenever the process is serving, and `/readyz` answers
`200` only while the database does; neither reads a token or returns data, and
both answer any Host, so point your platform's probes at them. Requests other
than these probes are logged without their query values.

`serve:prod` reads no env file, so production takes every `OTEL_*` value from
its environment, not from `.env`, and the image does not set `OTEL_DENO`. Set
`OTEL_DENO=true` and `OTEL_EXPORTER_OTLP_ENDPOINT` to your collector's OTLP/HTTP
URL to export traces, metrics and logs; `OTEL_SERVICE_NAME` names the service.
Leave `OTEL_DENO` unset to export none.

### With Docker

The `Dockerfile` builds an image that serves on port 8010 as an unprivileged
user and reports its health from `/healthz`:

```bash
docker build -t mcp-server .
```

Apply migrations against the production database, then start it:

```bash
docker run --rm -e DATABASE_URL=<postgres url> mcp-server deno task db:migrate
```

```bash
docker run -p 8010:8010 \
  -e UDIBO_ISSUER=https://<your-tenant-id>.udibo.com \
  -e MCP_RESOURCE_URL=https://mcp.example.com/mcp \
  -e DATABASE_URL=<postgres url> \
  mcp-server
```

`.dockerignore` keeps `.env` and `.env.local` out of the image, and the image
runs `serve:prod`'s command, which reads no env file, so a value you forget to
set fails the boot rather than falling back to a development default. The build
caches every dependency, and the container starts with `--cached-only`, so it
boots without network access to a package registry.

### With Deno Deploy

1. Create an app in your Deno Deploy organization and set the values above in
   its environment. `DATABASE_URL` must be a Postgres that Deno Deploy can
   reach.
2. Apply migrations:

   ```bash
   DATABASE_URL=<postgres url> deno task db:migrate
   ```

3. Deploy:

   ```bash
   deno run -A jsr:@deno/deploy@0.0.9904 --org <your org> --app <your app> --prod
   ```

The `db:generate` task fetches its pinned schema generator when you invoke it.
Normal installation and the server image do not install that development tool.
The import map names only the oauth2 entrypoints this server uses, keeping React
and its types out of a normal install.

## Next

- [`docs/why.md`](docs/why.md) — why it is built this way: authentication,
  per-tool permissions, revocation, the limits of local token checks. Read it
  before you change the parts it covers; delete it whenever you like.
- [`FORK.md`](FORK.md) — making it yours: what to rename, what to delete, and
  what to keep.
