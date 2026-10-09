/**
 * `deno task demo`: this server against a stand-in Udibo Identity tenant from
 * `@udibo/oauth2/testing`, with example people and organizations, on a
 * database of its own (`<your database>_demo`, never the one `.env` names). It
 * prints one ready-to-run curl per person with the status each returns. No
 * account is needed and nothing leaves your machine. `--reset` starts the demo
 * database over.
 *
 * Delete this file, `demo.test.ts` and `db/seed.ts` once you have a tenant.
 *
 * @module
 */

import { Client } from "pg";

import { createFakeTenant } from "@udibo/oauth2/testing";

import { migrateDatabase } from "./db/migrate.ts";
import { DEMO_ORGANIZATIONS, seedDatabase } from "./db/seed.ts";

const CLIENT_ID = "demo-mcp-client";
const { acme, initech } = DEMO_ORGANIZATIONS;

interface Persona {
  id: string;
  name: string;
  summary: string;
  permissions?: string[];
  memberships: { organizationId: string; permissions: string[] }[];
}

const PERSONAS: Persona[] = [
  {
    id: "reader",
    name: "Riley Reader",
    summary: "Acme member holding notes:read",
    memberships: [{ organizationId: acme.id, permissions: ["notes:read"] }],
  },
  {
    id: "writer",
    name: "Wren Writer",
    summary: "Acme member holding notes:read and notes:write",
    memberships: [{
      organizationId: acme.id,
      permissions: ["notes:read", "notes:write"],
    }],
  },
  {
    id: "roamer",
    name: "Robin Roamer",
    summary: "holds notes:read tenant-wide; member of Acme and Initech",
    permissions: ["notes:read"],
    memberships: [
      { organizationId: acme.id, permissions: [] },
      { organizationId: initech.id, permissions: [] },
    ],
  },
  {
    id: "outsider",
    name: "Oakley Outsider",
    summary: "signed in, in no organization, holding no permission",
    memberships: [],
  },
];

interface DemoRequest {
  status: number;
  says: string;
  url: string;
  token?: string;
  rpc?: { method: string; params?: Record<string, unknown> };
}

const CONNECT_TIMEOUT_MS = 10_000;

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

async function prepareDatabase(configured: URL, reset: boolean): Promise<URL> {
  const baseName = decodeURIComponent(configured.pathname.slice(1));
  const name = `${baseName}_demo`;
  if (!baseName || new TextEncoder().encode(name).length > 63) {
    throw new Error(
      "DATABASE_URL must name a database of 1 to 58 UTF-8 bytes, leaving room for the isolated _demo database.",
    );
  }
  const maintenance = new URL(configured);
  maintenance.pathname = "/postgres";
  const admin = new Client({
    connectionString: maintenance.href,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  try {
    await admin.connect();
  } catch (error) {
    throw new Error(
      `Cannot reach Postgres at ${configured.host}. Start it with \`docker compose up -d\`, then run the demo again.`,
      { cause: error },
    );
  }
  try {
    if (reset) {
      await admin.query(
        `DROP DATABASE IF EXISTS ${quoteIdentifier(name)} WITH (FORCE)`,
      );
    }
    const existing = await admin.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [name],
    );
    if (existing.rowCount === 0) {
      await admin.query(`CREATE DATABASE ${quoteIdentifier(name)}`);
    }
  } finally {
    await admin.end();
  }
  const url = new URL(configured);
  url.pathname = `/${encodeURIComponent(name)}`;
  await migrateDatabase(url.href);
  await seedDatabase(url.href);
  return url;
}

function asCurl(request: DemoRequest): string {
  const words = ["curl", "-si"];
  if (request.rpc) {
    words.push("-X", "POST", `'${request.url}'`);
    words.push("-H", "'content-type: application/json'");
    words.push("-H", "'accept: application/json, text/event-stream'");
  } else {
    words.push(`'${request.url}'`);
  }
  if (request.token) {
    words.push("-H", `'authorization: Bearer ${request.token}'`);
  }
  if (request.rpc) {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, ...request.rpc });
    words.push("--data", `'${body}'`);
  }
  const line = words.join(" ");
  if ((line.match(/'/g)?.length ?? 0) % 2 !== 0) {
    throw new Error(`a demo request cannot be quoted for a shell: ${line}`);
  }
  return line;
}

const configuredUrl = Deno.env.get("DATABASE_URL");
if (!configuredUrl) {
  throw new Error("DATABASE_URL is not set. See the README.");
}
const databaseUrl = await prepareDatabase(
  new URL(configuredUrl),
  Deno.args.includes("--reset"),
);

const tenantServer = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  (request) => tenant.fetch(request),
);
const tenant = await createFakeTenant({
  issuer: `http://127.0.0.1:${tenantServer.addr.port}`,
});

let handle = (_request: Request): Response | Promise<Response> =>
  new Response("Starting", { status: 503 });
const appServer = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  (request) => handle(request),
);
const resource = `http://127.0.0.1:${appServer.addr.port}/mcp`;
const metadata = new URL(
  "/.well-known/oauth-protected-resource/mcp",
  resource,
).href;

await tenant.addClient({
  id: CLIENT_ID,
  redirectUris: ["http://127.0.0.1/callback"],
  accessTokenFormat: "jwt",
  audience: resource,
});
for (const organization of Object.values(DEMO_ORGANIZATIONS)) {
  tenant.addOrganization(organization);
}
for (const persona of PERSONAS) {
  await tenant.addUser({
    id: persona.id,
    username: persona.id,
    name: persona.name,
    permissions: persona.permissions,
  });
  for (const { organizationId, permissions } of persona.memberships) {
    tenant.addMember(organizationId, persona.id, { permissions });
  }
}

Deno.env.set("UDIBO_ISSUER", tenant.issuer);
Deno.env.set("MCP_RESOURCE_URL", resource);
Deno.env.set("DATABASE_URL", databaseUrl.href);
const { app } = await import("./app.ts");
handle = app.fetch;

const tokenFor = (userId: string, organizationId?: string) =>
  tenant.issueAccessToken({
    clientId: CLIENT_ID,
    userId,
    organizationId,
    scope: "openid profile",
  });
const listTools = { method: "tools/list" };
const requests: DemoRequest[] = [
  {
    status: 401,
    says: "No token. The challenge's resource_metadata names the next URL.",
    url: resource,
    rpc: listTools,
  },
  {
    status: 200,
    says:
      "The metadata document: this server, and the tenant that signs its tokens.",
    url: metadata,
  },
  {
    status: 200,
    says: "reader is offered team_notes alone.",
    url: resource,
    token: await tokenFor("reader", acme.id),
    rpc: listTools,
  },
  {
    status: 200,
    says:
      "reader calls add_team_note anyway: isError, the tool does not exist for them.",
    url: resource,
    token: await tokenFor("reader", acme.id),
    rpc: {
      method: "tools/call",
      params: { name: "add_team_note", arguments: { text: "From reader" } },
    },
  },
  {
    status: 200,
    says: "writer adds a note to Acme, recorded as theirs.",
    url: resource,
    token: await tokenFor("writer", acme.id),
    rpc: {
      method: "tools/call",
      params: { name: "add_team_note", arguments: { text: "From writer" } },
    },
  },
  {
    status: 403,
    says: "roamer's token names no organization: Requires an organization.",
    url: resource,
    token: await tokenFor("roamer"),
    rpc: listTools,
  },
  {
    status: 200,
    says:
      "roamer, signed in to Initech, reads Initech's notes and none of Acme's.",
    url: resource,
    token: await tokenFor("roamer", initech.id),
    rpc: {
      method: "tools/call",
      params: { name: "team_notes", arguments: {} },
    },
  },
  {
    status: 403,
    says: "outsider holds no tool's permission.",
    url: resource,
    token: await tokenFor("outsider"),
    rpc: listTools,
  },
];

const lines = [
  "",
  "The MCP server is running against a stand-in Udibo Identity tenant.",
  "",
  `  MCP server  ${resource}`,
  `  Tenant      ${tenant.issuer} (from @udibo/oauth2/testing)`,
  `  Database    ${
    databaseUrl.pathname.slice(1)
  } (deno task demo --reset starts it over)`,
  "",
  "People:",
  ...PERSONAS.map((persona) => `  ${persona.id.padEnd(9)} ${persona.summary}`),
  "",
  "Each request below follows the status it returns. The tokens expire;",
  "restart the demo for new ones.",
  "",
  ...requests.flatMap((request) => [
    `# ${request.status}  ${request.says}`,
    asCurl(request),
    "",
  ]),
  `An MCP client that takes a bearer token connects to ${resource}`,
  "with the header Authorization: Bearer <one of the tokens above>.",
  "",
  "Ctrl-C stops the demo.",
];
console.log(lines.join("\n"));
