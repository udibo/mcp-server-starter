# MCP server starter

A stateless Hono MCP server that one Udibo Identity tenant offers **all of its
customers**. Each customer is an organization in your tenant; its members
connect their own AI client, sign in to their organization, and the tools answer
with that organization's notes and nobody else's: `team_notes` reads them and
`add_team_note` writes one. Replace the notes with your product's data, keeping
the two rules that make it safe: every query is scoped by the organization id
the caller's token names, and each tool is offered only to a caller whose token
carries its permission.

## Run against a tenant

Get a copy of this directory as [`FORK.md`](FORK.md) describes, and install
Deno.

1. In your tenant, register `notes:read` and `notes:write`, create organization
   roles carrying them, and grant them to the intended people inside each
   customer's organization. A person holding only `notes:read` is offered only
   the read tool.
2. Manually register your MCP client's application as **third-party**,
   **public** (`confidential: false`), with the authorization-code grant,
   **JWT** access tokens, and audience equal to your server's exact URL ending
   in `/mcp`. Register the client's IP-loopback callback including its path and
   any fixed query parameters. Production applications accept HTTP IP-loopback
   callbacks and permit the client to select an ephemeral port. Use `127.0.0.1`
   or `[::1]` rather than a `localhost` callback hostname.
3. Give the client its registered client ID, request `openid profile`, and use
   PKCE S256. The client must generate and verify OAuth state. The TypeScript
   SDK's OAuth provider supports `state()`, but makes it optional; configure it
   because Udibo requires it. Select the organization with the hosted authorize
   request's `organization` slug parameter. Approve the displayed consent.
4. Start a database and create the tables. `compose.yaml` runs Postgres locally,
   and `DATABASE_URL` in `.env` already points at it:

   ```bash
   docker compose up -d
   ```

   ```bash
   deno task db:migrate
   ```

5. Set these three values in `.env`, then run `deno task serve`:

   | Value              | Source                                                      |
   | ------------------ | ----------------------------------------------------------- |
   | `UDIBO_ISSUER`     | Your tenant origin, such as `https://<tenant-id>.udibo.com` |
   | `MCP_RESOURCE_URL` | This server's canonical external URL ending in `/mcp`       |
   | `DATABASE_URL`     | The Postgres this server keeps its customers' notes in      |

The committed development listener binds `127.0.0.1:8010`. Set
`DENO_SERVE_ADDRESS` for deployment. Terminate HTTPS at your proxy and preserve
the canonical Host header. HTTP URLs are accepted only for loopback development.
The server permits requests without Origin and requests from its own origin;
cross-origin browser clients are outside this starter's scope.

## Deploy it

Two paths, documented. Both take their configuration from the environment and
apply migrations as a release step, before the new version serves traffic.
`MCP_RESOURCE_URL` must be the server's HTTPS URL ending in `/mcp`, and it is
also the audience you registered on your MCP client's application.

### With Docker

The `Dockerfile` builds an image that serves on port 8010:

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

`.dockerignore` keeps `.env` out of the image, so a value you forget to set
fails the boot rather than falling back to the development default in `.env`.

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

## Next

- [`docs/why.md`](docs/why.md) — why it is built this way: authentication,
  per-tool permissions, the limits of local token checks. Read it before you
  change the parts it covers; delete it whenever you like.
- [`FORK.md`](FORK.md) — making it yours: what to rename, what to delete, and
  what to keep.
