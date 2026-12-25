/**
 * The MCP server as one Hono app: health probes, the Host and Origin checks,
 * the RFC 9728 metadata document, and `/mcp`, where each request gets its own
 * MCP server holding only the tools its token permits. `server/index.ts`
 * serves it; tests drive it directly.
 *
 * @module
 */

import { randomUUID } from "node:crypto";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";

import { requestLogger } from "@udibo/oauth2/hono/log";
import { HonoResourceServer } from "@udibo/oauth2/hono/resource-server";
import { InsufficientPermissionsError } from "@udibo/oauth2/server";
import { JwksTokenReader } from "@udibo/oauth2/server/resource";

import { apiCaller, NO_API } from "./api-client.ts";
import { RESOURCE_METADATA_PATH } from "./config.ts";
import type { Config } from "./config.ts";
import type { Database } from "./db/client.ts";
import { DEFAULT_LOG } from "./log.ts";
import type { ServerLog } from "./log.ts";
import { registerTool } from "./tools/define.ts";
import { TOOLS } from "./tools/mod.ts";
import { receiveUnreadBody } from "./unread-body.ts";

/** The largest `/mcp` body read, in bytes; a larger one answers 413 before anything reads it. */
export const MAX_BODY_BYTES = 1024 * 1024;

const CLOCK_SKEW_SECONDS = 0;

/** The name and version an MCP client shows for this server. */
export const SERVER_INFO = { name: "team-notes", version: "1.0.0" } as const;

/**
 * Builds the server for `config` on `db`. Probes answer first, for any Host or
 * Origin; every other path is refused unless its Host is this server's, and
 * all of those but the public metadata document are refused for a foreign
 * Origin. Requests are logged with their query values redacted, and an
 * unexpected error answers a bare 500 and is logged, never shown.
 */
export function createServerApp(config: Config, db: Database, log: ServerLog = DEFAULT_LOG): Hono {
  const tokenService = new JwksTokenReader<{ client: { id: string }; user: { id: string } }>({
    issuer: config.issuer,
    audience: config.resourceUrl,
    clockSkewSeconds: CLOCK_SKEW_SECONDS,
    getClient: (claims) => ({ id: String(claims.client_id) }),
    getUser: (claims) => ({ id: claims.sub }),
  });
  const resourceServer = new HonoResourceServer<{ client: { id: string }; user: { id: string } }>({
    clockSkewSeconds: CLOCK_SKEW_SECONDS,
    resolve: () => ({ services: { tokenService } }),
  });

  const callApiFor = config.api && apiCaller(config.issuer, config.api);
  const tools = TOOLS.filter((tool) => config.api !== undefined || !tool.callsApi);

  const app = new Hono();
  app.use(receiveUnreadBody());

  app.onError((error, c) => {
    log.error("request failed", error, { method: c.req.method, path: c.req.path });
    return c.json(
      { error: "server_error", detail: "The server could not complete the request." },
      500,
    );
  });

  app.get("/healthz", (c) => c.text("ok", 200, { "Cache-Control": "no-store" }));

  app.get("/readyz", async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      await db.execute(sql`select 1`);
      return c.text("ready");
    } catch (error) {
      log.error("readiness check failed", error);
      return c.text("not ready", 503);
    }
  });

  app.use(requestLogger(log.request));

  app.use("*", async (c, next) => {
    if (c.req.header("host") !== config.host) {
      return c.json({ error: "invalid_host" }, 403);
    }
    return await next();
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
      resource: config.resourceUrl,
      authorization_servers: [config.issuer],
      scopes_supported: ["openid", "profile"],
      bearer_methods_supported: ["header"],
    }),
  );

  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== config.origin) {
      return c.json({ error: "invalid_origin" }, 403);
    }
    return await next();
  });

  app.use("/mcp", async (c, next) => {
    await next();
    if (c.res.status === 401 || c.res.status === 403) {
      const challenge = c.res.headers.get("WWW-Authenticate") ?? "Bearer";
      c.header(
        "WWW-Authenticate",
        `${challenge}, resource_metadata="${config.resourceMetadataUrl}"`,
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
    const granted = tools.some((tool) => authorization.permissions.has(tool.permission));
    if (!granted) {
      return resourceServer.handleAuthError(
        new InsufficientPermissionsError("Requires the permission of at least one tool"),
      );
    }
    return await next();
  });
  app.use("/mcp", async (c, next) => {
    const { authorization } = resourceServer.getContext(c);
    if (!authorization.organization?.id) {
      return resourceServer.handleAuthError(
        new InsufficientPermissionsError(
          "Requires an organization. Authorize again with the organization parameter set to your organization's slug, or ask an administrator to set this client's application to Remember last used with Allow personal use off.",
        ),
      );
    }
    return await next();
  });

  app.post("/mcp", async (c) => {
    const { authorization, client, token, user } = resourceServer.getContext(c);
    const context = {
      db,
      organizationId: authorization.organization?.id ?? "",
      userId: user?.id ?? "",
      clientId: client.id,
      callApi: callApiFor?.(token.accessToken) ?? NO_API,
      requestId: randomUUID(),
      log,
    };
    const server = new McpServer(SERVER_INFO);
    for (const tool of tools) {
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

  return app;
}
