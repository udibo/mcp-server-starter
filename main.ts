import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import { z } from "zod";

import { HonoResourceServer } from "@udibo/oauth2/hono/resource-server";
import { InsufficientPermissionsError } from "@udibo/oauth2/server";
import { JwksTokenReader } from "@udibo/oauth2/server/resource";

import {
  MCP_HOST,
  MCP_ORIGIN,
  MCP_RESOURCE_URL,
  RESOURCE_METADATA_URL,
  UDIBO_ISSUER,
} from "./config.ts";
import { addNote, notesFor } from "./data/notes.ts";

const clockSkewSeconds = 0;
const tokenService = new JwksTokenReader({
  issuer: UDIBO_ISSUER,
  audience: MCP_RESOURCE_URL,
  clockSkewSeconds,
  getClient: (claims) => ({ id: claims.client_id! }),
});
const resourceServer = new HonoResourceServer({
  clockSkewSeconds,
  resolve: () => ({ services: { tokenService } }),
});
const app = new Hono();

/**
 * The permission each tool requires. A caller sees and can call only the tools
 * whose permission their token carries, because each request builds its own
 * server with only those tools registered.
 */
const TOOL_PERMISSIONS = {
  team_notes: "notes:read",
  add_team_note: "notes:write",
} as const;

app.use("*", async (c, next) => {
  if (c.req.header("host") !== MCP_HOST) {
    return c.json({ error: "invalid_host" }, 403);
  }
  const origin = c.req.header("origin");
  if (origin !== undefined && origin !== MCP_ORIGIN) {
    return c.json({ error: "invalid_origin" }, 403);
  }
  await next();
});

app.get("/.well-known/oauth-protected-resource/mcp", (c) =>
  c.json({
    resource: MCP_RESOURCE_URL,
    authorization_servers: [UDIBO_ISSUER],
    scopes_supported: ["openid", "profile"],
    bearer_methods_supported: ["header"],
  }));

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
app.use("/mcp", resourceServer.protect("openid"));
app.use("/mcp", async (c, next) => {
  const { authorization } = resourceServer.getContext(c);
  const granted = Object.values(TOOL_PERMISSIONS).some((permission) =>
    authorization.permissions.has(permission)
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
      new InsufficientPermissionsError("Requires an organization"),
    );
  }
  await next();
});

app.post("/mcp", async (c) => {
  const { authorization } = resourceServer.getContext(c);
  const organizationId = authorization.organization!.id;
  const may = (tool: keyof typeof TOOL_PERMISSIONS) =>
    authorization.permissions.has(TOOL_PERMISSIONS[tool]);
  const server = new McpServer({ name: "udibo-team-notes", version: "1.0.0" });
  if (may("team_notes")) registerTeamNotes(server, organizationId);
  if (may("add_team_note")) registerAddTeamNote(server, organizationId);
  const transport = new WebStandardStreamableHTTPServerTransport({
    title: "Team notes",
    description: "Read the notes of the organization you signed in to.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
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
function registerTeamNotes(server: McpServer, organizationId: string): void {
  server.registerTool("team_notes", {
    title: "Team notes",
    description: "Read the notes of the organization you signed in to.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  }, async () => ({
    content: [{
      type: "text",
      text: JSON.stringify({
        organizationId,
        notes: await notesFor(organizationId),
      }),
    }],
  }));
}

function registerAddTeamNote(
  server: McpServer,
  organizationId: string,
): void {
  server.registerTool("add_team_note", {
    title: "Add a team note",
    description: "Add a note to the organization you signed in to.",
    inputSchema: { text: z.string().trim().min(1).max(2000) },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  }, async ({ text }: { text: string }) => ({
    content: [{
      type: "text",
      text: JSON.stringify({
        organizationId,
        note: await addNote(organizationId, text),
      }),
    }],
  }));
}

app.all("/mcp", (c) => {
  c.header("Allow", "POST");
  return c.json({ error: "method_not_allowed" }, 405);
});

Deno.serve(app.fetch);
