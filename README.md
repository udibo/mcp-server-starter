# MCP server starter

A stateless MCP server on Hono and Postgres that one Udibo Identity tenant
offers **all of its customers**. Each customer is an organization in your
tenant; its members connect their own AI client, sign in to their organization,
and the tools answer with that organization's notes and nobody else's:
`team_notes` reads them a page at a time and `add_team_note` writes one.
Replace the notes with your product's data, keeping the two rules that make it
safe: every query is scoped by the organization id the caller's token names,
and each tool is offered only to a caller whose token carries its permission.

[Set up your tenant](#set-up-your-tenant) · [Run locally](#run-it) · [Make it yours](#make-it-yours) · [Walkthrough](https://www.udibo.com/docs/identity/mcp-server-template)

## What you get

- **Tools offered by permission.** Each request builds its own MCP server
  holding only the tools whose permission the caller's token carries, so
  `tools/list` is exactly what the caller may call, and calling any other tool
  fails because, for that caller, it does not exist. A tool is one file in
  `server/tools/` and one entry in `TOOLS`; the server derives the rest.
- **Each customer's data kept apart.** Every query carries the organization id
  from the caller's token, never its slug (whoever creates an organization
  picks its slug, so one could spell another's id), and every id a write
  creates is the server's. A token that names no organization is refused,
  because there is no customer to scope the answer to. With the client
  application set up as below, your tenant settles an organization while the
  person signs in, so a token naming none comes only from an older
  application's settings (_Connect a client_).
- **Discovery for MCP clients.** A call with no token gets a `401` whose
  `WWW-Authenticate` challenge points at this server's protected resource
  metadata (RFC 9728), which names your tenant as the authorization server.
- **Tokens bound to this server.** You register the server as a protected
  resource of your tenant, and the client names it as `resource`, so every
  token it gets is a JWT whose audience is this server's URL and whose
  permissions stay inside the ones the resource declares. A token your tenant
  minted for another of its resources, or for no resource, is refused.
- **Local token checks.** Access tokens are checked against your tenant's
  public keys: signature, token type, issuer, audience (this server's URL) and
  expiry, with no clock leeway. The `openid` scope is required, so a machine
  credential cannot call these person-facing tools.
- **Failures that tell the caller nothing internal.** An unexpected failure in
  a tool answers with a reference. Your logs get the cause with the request id,
  tool, organization and person, and never the arguments.
- **A record of who wrote what.** A note a tool writes records the person and
  the AI client whose token wrote it.
- **Your own API, called for the person asking.** Optional: the `open_tasks`
  tool reads from an API you already run. The server never passes on the token
  it received. Your tenant trades it for one bound to your API, naming this
  server as the party acting and carrying no more than the person's token does,
  and bound to a key only the running server holds, so a copy of that token
  alone calls nothing (_Call your own API_).
- **Production pieces.** `/healthz` and `/readyz` for probes, request logs with
  query values redacted, a 1 MiB request limit enforced before anything reads
  the body, and Host and Origin checks against DNS rebinding.

Limit to know before you build: tokens are checked locally, so a person you
remove keeps access until their token expires. Set the protected resource's
access token lifetime to the longest window you would accept (below).

## What you need

- Node.js 26 and pnpm.
- A Postgres database. With Postgres running locally, use
  `createdb -h localhost -U postgres mcp_server` once or point `DATABASE_URL`
  at an existing empty database. The example uses `postgres:postgres@localhost:5432`.
- A Udibo Identity tenant. [Create an account](https://www.udibo.com/create-account),
  then create a tenant from the dashboard.

## Set up your tenant

Choose this server's canonical external URL, ending in `/mcp`, such as
`https://notes.example.com/mcp`. In your tenant's dashboard
(`/identity/{tenantId}`):

1. **Access → Permissions**: register `notes:read` and `notes:write`.
2. **Access → Roles**: create roles carrying them.
3. **People → Organizations**: for each customer, open the organization,
   then **Members**, then **App roles** beside each person, and assign the role
   they should hold there. Membership alone carries no permission. A person
   holding only `notes:read` is offered only the read tool.
4. **Build → Your APIs → Register API**: the identifier is this
   server's exact URL ending in `/mcp`, and its permissions are `notes:read`
   and `notes:write`, the ones its tools need. A token for this server carries
   only the person's permissions that the resource declares, so a permission
   left off here is never offered a tool. Set the **access token lifetime** as
   short as your customers' AI clients tolerate (10 minutes by default, at
   most an hour): it is how long a person keeps access after you remove them.
   Registering your tenant's first resource turns on checking for every
   `resource` its clients send: one your tenant does not hold is refused with
   `invalid_target`.
5. **Build → Applications → Create application** for your MCP client:
   third-party (the person approves a consent screen, on every sign-in because
   the client is public), public (no client secret), grant
   `authorization_code`, and the client's IP-loopback callback as its redirect
   URI, including its path and any fixed query parameters. Production
   applications accept an HTTP callback on `127.0.0.1` or `[::1]` on any port;
   a `localhost` callback is not accepted there. Leave its audience empty and
   its token format as it is: the resource decides both for this server's
   tokens. Under **Who signs in?**, choose **Only members of an
   organization**: this server answers only for an
   organization, so nobody should connect as Personal.

Give your MCP client its client ID and the scopes `openid profile`. It must use
PKCE S256 and generate and verify OAuth state; the TypeScript SDK's OAuth
provider supports `state()` but makes it optional, so configure it.

### Call your own API

Skip this and the server runs with its two notes tools. To offer `open_tasks`
as well, which reads `GET {API_RESOURCE_URL}/tasks` for the person asking:

1. **Access → Permissions**: register `tasks:read`, add it to a role
   and to this server's permissions in **Your APIs**.
2. **Build → Your APIs → Register API**: your API, with its exact URL as the
   identifier and the permission `tasks:read`. A token for it carries only
   permissions both resources declare.
3. **Build → Applications → Create application** for this server: choose
   **Server web app**, first-party and confidential. Under **More settings**,
   leave **Token exchange** as the only grant and set the access token format
   to **Opaque**, because an application whose own tokens are JWTs can't
   exchange. Then create a secret on its **Credentials** tab.
4. Edit this server's page in **Your APIs** and choose that application under
   **Token introspection**. No other application can exchange this server's
   tokens.
5. Set `API_RESOURCE_URL` to the API's identifier, and `UDIBO_CLIENT_ID` and
   `UDIBO_CLIENT_SECRET` to the application's. Set all three or none.

Your API must check what it receives: that the token is your tenant's and
bound to the API, that the request carries a proof from the key the token is
bound to (DPoP), that `act` names this server's application, and that its
`permissions` include the one the route needs. Scope every query to the token's
`org_id`, never its slug: the token answers for one customer. `test/api.ts` is a
working one on Hono in a few lines, which the tests run against. Give it a
replay store its instances share before you run more than one.

Your API accepts a token until it expires, no later than the one the person's
AI client holds. Disconnecting that client ends both at your tenant, so the
next exchange is refused.

## Run it

```bash
pnpm install --frozen-lockfile
pnpm env:init
```

`pnpm env:init` creates `.env` from `.env.example` and leaves an existing
file untouched. Check `DATABASE_URL` and fill in the tenant
settings below before starting the server. Keep `.env` out of Git.

```bash
pnpm db:migrate
pnpm dev                # http://127.0.0.1:8010/mcp
```

| Variable              | Value                                                                  |
| --------------------- | ---------------------------------------------------------------------- |
| `UDIBO_ISSUER`        | Your tenant's origin, `https://<tenant-id>.udibo.com`                  |
| `MCP_RESOURCE_URL`    | This server's canonical URL ending in `/mcp`, and its tokens' audience |
| `DATABASE_URL`        | The Postgres this server keeps its customers' notes in                 |
| `API_RESOURCE_URL`    | Optional. Your own API, as registered under **Your APIs**              |
| `UDIBO_CLIENT_ID`     | With `API_RESOURCE_URL`: this server's own application                 |
| `UDIBO_CLIENT_SECRET` | With `API_RESOURCE_URL`: that application's secret                     |
| `PORT`                | Optional. Where the server listens; `8010` by default                  |

Every value is checked at startup; a missing or invalid one stops the boot with
one `Cannot start:` line naming each of them. Plain HTTP URLs are accepted only
on a loopback host, for local development.

## Connect a client

Check the server before you connect a client to it. A call with no token is
refused with a pointer to the metadata document:

```bash
curl -si -X POST http://127.0.0.1:8010/mcp -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

It answers `401` with a `WWW-Authenticate` header carrying
`resource_metadata="http://127.0.0.1:8010/.well-known/oauth-protected-resource/mcp"`.
Fetch that URL: its `resource` must be your `MCP_RESOURCE_URL`, and its
`authorization_servers` must be exactly your tenant's origin. An MCP client
takes the same two steps, then reads your tenant's own metadata for its
authorization and token endpoints. The metadata document answers any Origin, so
a browser-based client can read it; every other path but the probes refuses a
foreign Origin.

Connect over Streamable HTTP. Each POST gets a fresh MCP server and transport,
with JSON responses and no server-side session; a streaming GET and a session
DELETE answer `405`. Each request carries its own bearer token in the
`Authorization` header; a token in the query string is refused.

**Your tenant settles the organization at sign-in.** The server acts for the
organization the token names, and an MCP client never names one, so your
tenant decides it while the person signs in, before the consent screen:

- **One organization:** the person connects acting in it, without being asked.
- **Several organizations:** your tenant asks which one, the first time they
  connect through this client, and reuses that answer each time they connect
  again. If the remembered organization stops being available to them (they
  left it, or it was deleted), they are asked again. The consent screen names
  the organization, and **Change** there lets them pick another, which is
  remembered from then on.
- **No organization:** your tenant shows a page saying this application needs
  an organization and asking them to get an invitation from one. Its button
  returns them to the client with `access_denied`.

A client can still name the organization: the authorization request's
`organization` parameter, set to its slug or id, is used without asking.

**An application created before this setting existed** reads **Use the
session's organization** and **Allow personal use** on. There a person in
several organizations connects with a token that names none, and this server
refuses it with `403` and the `error_description`
`Requires an organization. Authorize again with the organization parameter set to your organization's slug, or ask an administrator to set this client's application to Remember last used with Allow personal use off.`
Reconnecting through the same application changes nothing: it never asks.
Switch the application to **Remember last used** and turn **Allow personal use**
off, and that person is asked the next time they connect. The same `403`
reaches someone who once chose Personal on an application that allows it, since
that answer is remembered. Turning **Allow personal use** off makes their next
connection ask again, and so does the person disconnecting the client under
**Connected apps** on your tenant, which clears what was remembered; an MCP
client is third-party, so it is listed there.

**The client names this server as its `resource`.** MCP clients send it on the
authorization and token requests, taken from this server's metadata, and your
tenant binds the token to it. One client application can connect to each of
your tenant's resources this way: a token for one is refused by the others. A
client that sends no `resource` gets a token not bound to this server, and
this server refuses it. Never pass this server's token onward to UserInfo,
`/api/check` or another API: exchange it, as `server/api-client.ts` does.

## Deploy it

Any host that runs Node 26 and reaches Postgres works:

```bash
pnpm install --frozen-lockfile --prod
DATABASE_URL=<postgres url> pnpm db:migrate   # a release step, before traffic
node server/index.ts                          # with the variables above set
```

`MCP_RESOURCE_URL` must be the server's HTTPS URL ending in `/mcp`. Terminate
HTTPS at your proxy and preserve the canonical Host header: every path but the
probes refuses another Host. `/healthz` answers `200` whenever the process is
serving and `/readyz` only while the database answers; neither reads a token or
returns data, and both answer any Host, so point your platform's probes at
them.

**Revocation.** Local token checks do no revocation lookup: a person you remove
from an organization, or whose role you change, keeps what their token says
until it expires, at most the protected resource's access token lifetime (10
minutes by default, an hour at most). Keep host clocks synchronized: the server
allows no clock leeway.

If a disconnect or a removal must apply at once, introspect the token as well.
Create a confidential application in your tenant for this server, name it under
**Token introspection** on the server's page in **Your APIs** (or set
`introspectionClientId` through the Management API), and ask your tenant about
each token before you trust it:

```bash
curl -s https://<tenant-host>/api/oauth2/introspect \
  -u "<introspection-client-id>:<introspection-client-secret>" \
  -d token="<access-token>"
```

An active answer carries the token's `aud`, `permissions` and `connection_id`;
a token that was revoked, has expired or is bound to another resource answers
`{ "active": false }`. That is a call to your tenant on every request, so cache
an active answer for no longer than you can tolerate a stale one.

## Test it

```bash
pnpm test
```

The tests create a throwaway `test_<hex>` schema in the Postgres
`TEST_DATABASE_URL` (else `DATABASE_URL`) names, apply the migrations, and drop
it afterwards. They run the server against a stand-in tenant from
`@udibo/oauth2/testing` and cover each tool's permission, the organization
scope, the audience, scope, expiry, Host, Origin and method checks, the body
limit, paging, the error answer and its log line, the probes, and the calls to
your own API, with a stand-in for it. One test
walks `TOOLS`, so a tool you add is covered the day you add it. `pnpm check`
runs the linter, the formatter check and the type checker.

## Make it yours

- **The server name** an AI client shows your customers, `team-notes`, is set
  in `server/app.ts`; each tool's title and description live in its file under
  `server/tools/`, and the model reads the description to decide when to call
  it.
- **`server/db/schema.ts`, `server/data/` and `server/db/migrations/`** hold the
  example notes. Write your tables, keep an organization id on every row, and
  run `pnpm db:generate` for a migration. Every query carries the organization
  id from the caller's token, and every id a write creates is the server's.
  Tools marked read-only write nothing: some clients approve them without
  asking.
- **Add a tool** as a file under `server/tools/` that calls `defineTool` with
  its name, the permission it needs, its input and output schemas and its
  handler, and list it in `TOOLS` in `server/tools/mod.ts`. The handler gets
  the organization, the person, the AI client and the database; throw
  `ToolError` for a failure the caller should read.
- **Call your API from a tool** by setting `callsApi: true` and reading a path
  with `callApi("tasks")`, as `server/tools/open-tasks.ts` does. The token is
  exchanged once per request and never kept for another person's.
- **Keep** the resource server and the organization guard in `server/app.ts`,
  the per-request MCP server built from `TOOLS`, the Host and Origin checks with
  the probes and metadata where they sit relative to them, the body limit ahead
  of authentication (the resource server reads a form body looking for a
  token), and `registerTool` in `server/tools/define.ts`, which keeps a
  failure's cause in your logs and out of the AI client.
- `pnpm-workspace.yaml` refuses any dependency version published less than
  three days ago, `@udibo/oauth2` included: when you raise a version, pick a
  release at least that old, then commit the updated `pnpm-lock.yaml`.
- Delete `LICENSE`, or replace it with your own if you plan to open-source
  your project. This starter is MIT-0, so you owe Udibo no attribution, and a
  private project needs no license file: without one, your code stays all
  rights reserved.
