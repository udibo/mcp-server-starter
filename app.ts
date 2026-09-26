/**
 * The MCP server as a Hono app: health probes, the Host and Origin checks, the
 * RFC 9728 metadata document, and `/mcp`, where each request gets its own MCP
 * server holding only the tools its token permits. `main.ts` serves it.
 *
 * @module
 */

// @ts-types="@modelcontextprotocol/sdk/server/mcp"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
// @ts-types="@modelcontextprotocol/sdk/server/webStandardStreamableHttp"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";

import { requestLogger } from "@udibo/oauth2/hono/log";
import { HonoResourceServer } from "@udibo/oauth2/hono/resource-server";
import { InsufficientPermissionsError } from "@udibo/oauth2/server";
import { JwksTokenReader } from "@udibo/oauth2/server/resource";

import {
  MCP_HOST,
  MCP_ORIGIN,
  MCP_RESOURCE_URL,
  RESOURCE_METADATA_PATH,
  RESOURCE_METADATA_URL,
  UDIBO_ISSUER,
} from "./config.ts";
import { db } from "./db/mod.ts";
import { logError } from "./log.ts";
import { registerTool } from "./tools/define.ts";
import { TOOLS } from "./tools/mod.ts";

const clockSkewSeconds = 0;
const tokenService = new JwksTokenReader({
  issuer: UDIBO_ISSUER,
  audience: MCP_RESOURCE_URL,
  clockSkewSeconds,
  getClient: (claims) => ({ id: claims.client_id! }),
  getUser: (claims) => claims.sub ? { id: claims.sub } : undefined,
});
const resourceServer = new HonoResourceServer({
  clockSkewSeconds,
  resolve: () => ({ services: { tokenService } }),
});

const MAX_BODY_BYTES = 1024 * 1024;

/**
 * The server. Probes answer first, for any Host or Origin; every other path is
 * refused unless its Host is this server's, and all of those but the public
 * metadata document are refused for a foreign Origin.
 */
export const app: Hono = new Hono();

app.get("/healthz", (c) => c.text("ok", 200, { "Cache-Control": "no-store" }));

app.get("/readyz", async (c) => {
  c.header("Cache-Control", "no-store");
  try {
    await db.execute(sql`select 1`);
    return c.text("ready");
  } catch (error) {
    logError("readiness check failed", error);
    return c.text("not ready", 503);
  }
});

app.use(requestLogger());

app.use("*", async (c, next) => {
  if (c.req.header("host") !== MCP_HOST) {
    return c.json({ error: "invalid_host" }, 403);
  }
  await next();
});

app.use(
  RESOURCE_METADATA_PATH,
  cors({
    origin: "*",
    allowMethods: ["GET"],
    allowHeaders: ["mcp-protocol-version"],
    credentials: false,
    maxAge: 600,
  }),
);
app.get(RESOURCE_METADATA_PATH, (c) =>
  c.json({
    resource: MCP_RESOURCE_URL,
    authorization_servers: [UDIBO_ISSUER],
    scopes_supported: ["openid", "profile"],
    bearer_methods_supported: ["header"],
  }));

app.use("*", async (c, next) => {
  const origin = c.req.header("origin");
  if (origin !== undefined && origin !== MCP_ORIGIN) {
    return c.json({ error: "invalid_origin" }, 403);
  }
  await next();
});

app.use("/mcp", async (c, next) => {
  await next();
  if (c.res.status === 401 || c.res.status === 403) {
    const challenge = c.res.headers.get("WWW-Authenticate") ?? "Bearer";
    c.header(
      "WWW-Authenticate",
      `${challenge}, resource_metadata="${RESOURCE_METADATA_URL}"`,
    );
  }
  c.header("Cache-Control", "no-store");
});
app.use(
  "/mcp",
  bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ error: "payload_too_large" }, 413),
  }),
);
app.use("/mcp", resourceServer.protect("openid"));
app.use("/mcp", async (c, next) => {
  const { authorization } = resourceServer.getContext(c);
  const granted = TOOLS.some((tool) =>
    authorization.permissions.has(tool.permission)
  );
  if (!granted) {
    return resourceServer.handleAuthError(
      new InsufficientPermissionsError(
        "Requires the permission of at least one tool",
      ),
    );
  }
  await next();
});

app.use("/mcp", async (c, next) => {
  const { authorization } = resourceServer.getContext(c);
  if (!authorization.organization?.id) {
    return resourceServer.handleAuthError(
      new InsufficientPermissionsError(
        "Requires an organization. Authorize again with the organization parameter set to your organization's slug; a person in only one organization gets it without one.",
      ),
    );
  }
  await next();
});

app.post("/mcp", async (c) => {
  const { authorization, client, user } = resourceServer.getContext(c);
  const organizationId = authorization.organization!.id;
  const context = {
    db,
    organizationId,
    userId: user!.id,
    clientId: client.id,
    requestId: crypto.randomUUID(),
  };
  const server = new McpServer({ name: "team-notes", version: "1.0.0" });
  for (const tool of TOOLS) {
    if (authorization.permissions.has(tool.permission)) {
      registerTool(server, tool, context);
    }
  }
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(c.req.raw);
    const body = response.body ? await response.arrayBuffer() : null;
    return new Response(body, response);
  } finally {
    await server.close();
  }
});

app.all("/mcp", (c) => {
  c.header("Allow", "POST");
  return c.json({ error: "method_not_allowed" }, 405);
});
