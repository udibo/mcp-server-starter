import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { setTimeout } from "node:timers/promises";

import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

import { Secret, Scope } from "@udibo/oauth2/server";
import {
  generateSigningKey,
  jwtTokenGenerator,
  StaticSigningKeyProvider,
} from "@udibo/oauth2/server/authorization";
import type { SigningKey } from "@udibo/oauth2/server/authorization";
import { createFakeTenant } from "@udibo/oauth2/testing";
import type { FakeTenant } from "@udibo/oauth2/testing";

import { serveOnLoopback } from "../test/serve.ts";
import type { LoopbackFetch, Served } from "../test/serve.ts";
import { createServerApp, MAX_BODY_BYTES, SERVER_INFO } from "./app.ts";
import { readConfig, RESOURCE_METADATA_PATH } from "./config.ts";
import { connect } from "./db/client.ts";
import type { Database } from "./db/client.ts";
import { rootCauseOf } from "./log.ts";
import type { LogFields, ServerLog } from "./log.ts";
import { ToolError } from "./tools/define.ts";
import { TOOLS } from "./tools/mod.ts";

const CLIENT_ID = "mcp-client";
const TEST_DATABASE_URL = inject("templateDatabaseUrl");
/** Longer than the 500 ms `@hono/node-server` waits for an unread body before it closes the connection. */
const PAST_THE_ADAPTER_DRAIN_MS = 750;
const ANSWER_WAIT_MS = 10_000;
const FIRST_PART_BYTES = 16 * 1024;

interface LoggedError {
  message: string;
  error: unknown;
  fields: LogFields;
}

interface McpUnderTest {
  served: Served;
  resource: string;
  db: Database;
  requests: string[];
  errors: LoggedError[];
}

function withParams(url: string, params: Record<string, string>): string {
  const parsed = new URL(url);
  for (const [name, value] of Object.entries(params)) parsed.searchParams.set(name, value);
  return parsed.toString();
}

async function serveMcp(
  issuer: string,
  databaseUrl: string,
  overrides: Partial<ServerLog> = {},
): Promise<McpUnderTest> {
  const requests: string[] = [];
  const errors: LoggedError[] = [];
  const log: ServerLog = {
    request: (line) => requests.push(line),
    error: (message, error, fields = {}) => errors.push({ message, error, fields }),
    ...overrides,
  };
  let handler: LoopbackFetch = () => new Response("starting", { status: 503 });
  const served = await serveOnLoopback((request, env) => handler(request, env));
  const resource = `${served.origin}/mcp`;
  const config = readConfig({
    UDIBO_ISSUER: issuer,
    MCP_RESOURCE_URL: resource,
    DATABASE_URL: databaseUrl,
    API_RESOURCE_URL: "http://127.0.0.1:9/unused",
    UDIBO_CLIENT_ID: "unused",
    UDIBO_CLIENT_SECRET: "unused",
  });
  const db = connect(databaseUrl, log.error);
  handler = createServerApp(config, db, log).fetch;
  return { served, resource, db, requests, errors };
}

async function onDatabase(
  sql: string,
  params: unknown[] = [],
  url: string = TEST_DATABASE_URL,
): Promise<Record<string, unknown>[]> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows;
  } finally {
    await client.end();
  }
}

interface RawAnswer {
  status: number;
  headers: Record<string, string>;
  body: string;
}

class RawConnection {
  readonly #socket: Socket;
  #buffered = Buffer.alloc(0);
  #closed = false;
  #wake: (() => void) | undefined;

  private constructor(socket: Socket) {
    this.#socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.#buffered = Buffer.concat([this.#buffered, chunk]);
      this.#wake?.();
    });
    socket.on("close", () => {
      this.#closed = true;
      this.#wake?.();
    });
    socket.on("error", () => undefined);
  }

  static async open(port: number): Promise<RawConnection> {
    const socket = createConnection(port, "127.0.0.1");
    await once(socket, "connect");
    return new RawConnection(socket);
  }

  write(data: string): void {
    if (!this.#socket.destroyed) this.#socket.write(data);
  }

  async response(): Promise<RawAnswer | "closed" | "no answer"> {
    const stop = new AbortController();
    try {
      return await Promise.race([
        this.#next(),
        setTimeout(ANSWER_WAIT_MS, "no answer" as const, { signal: stop.signal }),
      ]);
    } finally {
      stop.abort();
    }
  }

  destroy(): void {
    this.#socket.destroy();
  }

  async #next(): Promise<RawAnswer | "closed"> {
    for (;;) {
      const answer = this.#take();
      if (answer !== undefined) return answer;
      if (this.#closed) return "closed";
      const { promise, resolve } = Promise.withResolvers<void>();
      this.#wake = resolve;
      await promise;
    }
  }

  #take(): RawAnswer | undefined {
    const end = this.#buffered.indexOf("\r\n\r\n");
    if (end < 0) return undefined;
    const [statusLine = "", ...lines] = this.#buffered
      .subarray(0, end)
      .toString("latin1")
      .split("\r\n");
    const headers = Object.fromEntries(
      lines.map((line) => {
        const colon = line.indexOf(":");
        return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
      }),
    );
    const length = Number(headers["content-length"]);
    if (!Number.isInteger(length)) throw new Error(`no Content-Length on: ${statusLine}`);
    if (this.#buffered.byteLength < end + 4 + length) return undefined;
    const body = this.#buffered.subarray(end + 4, end + 4 + length).toString("utf8");
    this.#buffered = this.#buffered.subarray(end + 4 + length);
    return { status: Number(statusLine.split(" ")[1]), headers, body };
  }
}

function withHost(
  url: string,
  host: string,
  method = "GET",
): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(url, { method, headers: { host } }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        body += chunk;
      });
      response.on("end", () =>
        resolve({ status: response.statusCode ?? 0, body, headers: response.headers }),
      );
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}

describe("the MCP server", () => {
  let tenant: FakeTenant;
  let tenantServer: Served;
  let rotatedInKey: SigningKey;
  let app: McpUnderTest;
  let unready: McpUnderTest;
  let resource = "";
  const idleApplication = `mcp_idle_${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    rotatedInKey = await generateSigningKey();
    let jwksPath = "";
    tenantServer = await serveOnLoopback(async (request) => {
      const response = await tenant.fetch(request);
      if (new URL(request.url).pathname !== jwksPath) return response;
      const { keys } = (await response.json()) as { keys: unknown[] };
      return Response.json({ keys: [...keys, rotatedInKey.publicJwk] });
    });
    tenant = await createFakeTenant({ issuer: tenantServer.origin });
    const discovery = await tenant.fetch(
      new Request(`${tenant.issuer}/.well-known/openid-configuration`),
    );
    jwksPath = new URL(((await discovery.json()) as { jwks_uri: string }).jwks_uri).pathname;

    app = await serveMcp(
      tenant.issuer,
      withParams(TEST_DATABASE_URL, { application_name: idleApplication }),
    );
    const absent = new URL(TEST_DATABASE_URL);
    absent.pathname = `/mcp_absent_${randomUUID().slice(0, 8)}`;
    unready = await serveMcp(tenant.issuer, absent.toString());
    resource = app.resource;

    await tenant.addClient({
      id: CLIENT_ID,
      redirectUris: ["http://127.0.0.1/callback"],
      accessTokenFormat: "jwt",
      audience: resource,
    });
    await tenant.addClient({
      id: "another-api",
      redirectUris: ["http://127.0.0.1/callback"],
      accessTokenFormat: "jwt",
      audience: new URL("/another-api", resource).href,
    });
    await tenant.addClient({
      id: "unready-client",
      redirectUris: ["http://127.0.0.1/callback"],
      accessTokenFormat: "jwt",
      audience: unready.resource,
    });
    for (const id of ["reader", "writer", "stranger", "pager", "quiet"]) {
      await tenant.addUser({ id, username: id });
    }
    await tenant.addUser({ id: "roamer", username: "roamer", permissions: ["notes:read"] });
    for (const id of ["org-a", "org-b", "org-pages", "org-quiet"]) {
      tenant.addOrganization({ id, slug: id.slice(4) });
    }
    tenant.addMember("org-a", "reader", { permissions: ["notes:read"] });
    tenant.addMember("org-a", "writer", { permissions: ["notes:read", "notes:write"] });
    tenant.addMember("org-b", "writer", { permissions: ["notes:read"] });
    tenant.addMember("org-a", "stranger");
    tenant.addMember("org-a", "roamer");
    tenant.addMember("org-b", "roamer");
    tenant.addMember("org-pages", "pager", { permissions: ["notes:read", "notes:write"] });
    tenant.addMember("org-quiet", "quiet", { permissions: ["notes:read"] });
  });

  afterAll(async () => {
    await app?.served.close();
    await unready?.served.close();
    await app?.db.$client.end();
    await unready?.db.$client.end();
    await tenantServer?.close();
    await onDatabase("DELETE FROM notes WHERE organization_id LIKE 'org-%'");
  });

  const tokenFor = (
    userId: string,
    organizationId?: string,
    clientId = CLIENT_ID,
    scope?: string,
  ) =>
    tenant.issueAccessToken({
      clientId,
      userId,
      ...(organizationId ? { organizationId } : {}),
      ...(scope ? { scope } : {}),
    });

  async function rpc(
    token: string | undefined,
    method: string,
    params: Record<string, unknown> = {},
    options: { headers?: Record<string, string>; to?: string } = {},
  ): Promise<Response> {
    const headers = new Headers(options.headers);
    headers.set("content-type", "application/json");
    headers.set("accept", "application/json, text/event-stream");
    if (token) headers.set("authorization", `Bearer ${token}`);
    return await fetch(options.to ?? resource, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  }

  async function toolNames(token: string): Promise<string[]> {
    const response = await rpc(token, "tools/list");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { result: { tools: { name: string }[] } };
    return body.result.tools.map((tool) => tool.name).sort();
  }

  interface ToolResult {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
  }

  async function callToolResult(
    token: string,
    name: string,
    args: Record<string, unknown> = {},
    to?: string,
  ): Promise<ToolResult> {
    const response = await rpc(token, "tools/call", { name, arguments: args }, to ? { to } : {});
    expect(response.status).toBe(200);
    const body = (await response.json()) as { result?: ToolResult; error?: unknown };
    expect(body.error).toBeUndefined();
    return body.result ?? { content: [] };
  }

  async function callTool(
    token: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const result = await callToolResult(token, name, args);
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    expect(
      JSON.parse(result.content[0]?.text ?? "null"),
      "the text block carries the structured result for clients that read only text",
    ).toEqual(result.structuredContent);
    return result.structuredContent ?? {};
  }

  async function refusal(response: Response): Promise<{
    status: number;
    challenge: string;
    body: Record<string, unknown>;
  }> {
    return {
      status: response.status,
      challenge: response.headers.get("www-authenticate") ?? "",
      body: (await response.json()) as Record<string, unknown>,
    };
  }

  it("challenges a caller with no token toward its resource metadata", async () => {
    const response = await rpc(undefined, "tools/list");
    await response.body?.cancel();
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("www-authenticate")).toContain(
      `resource_metadata="${app.served.origin}${RESOURCE_METADATA_PATH}"`,
    );
  });

  it("serves its resource metadata to any origin, naming itself and its tenant", async () => {
    for (const origin of ["https://client.example", "null"]) {
      const response = await fetch(`${app.served.origin}${RESOURCE_METADATA_PATH}`, {
        headers: { origin },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(await response.json()).toEqual({
        resource,
        authorization_servers: [tenant.issuer],
        scopes_supported: ["openid", "profile"],
        bearer_methods_supported: ["header"],
      });
    }
    const preflight = await fetch(`${app.served.origin}${RESOURCE_METADATA_PATH}`, {
      method: "OPTIONS",
      headers: {
        origin: "https://client.example",
        "access-control-request-method": "GET",
        "access-control-request-headers": "mcp-protocol-version, x-unadvertised",
      },
    });
    await preflight.body?.cancel();
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-methods")).toBe("GET");
    expect(preflight.headers.get("access-control-allow-headers")).toBe("mcp-protocol-version");
    expect(preflight.headers.get("access-control-max-age")).toBe("600");
    expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("refuses a token issued for another resource on the same origin", async () => {
    const response = await rpc(await tokenFor("reader", "org-a", "another-api"), "tools/list");
    await response.body?.cancel();
    expect(response.status).toBe(401);
  });

  it("refuses a token without openid even when it carries a tool's permission", async () => {
    const withOpenid = await rpc(
      await tokenFor("reader", "org-a", CLIENT_ID, "openid profile"),
      "tools/list",
    );
    await withOpenid.body?.cancel();
    expect(withOpenid.status).toBe(200);
    const { status, challenge } = await refusal(
      await rpc(await tokenFor("reader", "org-a", CLIENT_ID, "profile"), "tools/list"),
    );
    expect(status).toBe(403);
    expect(challenge).toContain('error="insufficient_scope"');
  });

  it("refuses a token that names no organization, and names a remedy that works for any application setting", async () => {
    const { status, challenge, body } = await refusal(
      await rpc(await tokenFor("roamer"), "tools/list"),
    );
    expect(status).toBe(403);
    expect(challenge).toContain("resource_metadata=");
    expect(body.error).toBe("insufficient_permissions");
    expect(
      String(body.error_description),
      "roamer holds notes:read tenant-wide, so this refusal is the organization guard's and not the permission check's",
    ).toBe(
      "Requires an organization. Authorize again with the organization parameter set to your organization's slug, or ask an administrator to set this client's application to Remember last used with Allow personal use off.",
    );
  });

  it("refuses a token whose organization id is empty, which names no customer", async () => {
    const withOrganization = (organizationId: string) =>
      jwtTokenGenerator({
        signingKeys: new StaticSigningKeyProvider([rotatedInKey]),
        issuer: tenant.issuer,
        audience: resource,
        userClaims: () => ({
          username: "reader",
          permissions: ["notes:read"],
          org_id: organizationId,
          org_slug: "a",
          org_roles: [],
        }),
      }).generateAccessToken({
        client: { id: CLIENT_ID },
        user: { id: "reader" },
        scope: new Scope("openid"),
        expiresAt: new Date(Date.now() + 60_000),
      });

    const named = await rpc(Secret.from(await withOrganization("org-a")).expose(), "tools/list");
    await named.body?.cancel();
    expect(named.status, "the same token naming an organization is admitted").toBe(200);
    const { status, body } = await refusal(
      await rpc(Secret.from(await withOrganization("")).expose(), "tools/list"),
    );
    expect(
      status,
      "an empty org_id is still a claim, so the guard must test the id and not the organization object",
    ).toBe(403);
    expect(String(body.error_description)).toMatch(/^Requires an organization\./);
  });

  it("refuses a member holding no tool's permission", async () => {
    const { status, body } = await refusal(await rpc(await tokenFor("stranger"), "tools/list"));
    expect(status).toBe(403);
    expect(body.error_description).toBe("Requires the permission of at least one tool");
  });

  it("refuses a token at its signed expiry, allowing no clock leeway", async () => {
    const mint = (expiresAt: Date) =>
      jwtTokenGenerator({
        signingKeys: new StaticSigningKeyProvider([rotatedInKey]),
        issuer: tenant.issuer,
        audience: resource,
        userClaims: () => ({
          username: "reader",
          permissions: ["notes:read"],
          org_id: "org-a",
          org_slug: "a",
          org_roles: [],
        }),
      }).generateAccessToken({
        client: { id: CLIENT_ID },
        user: { id: "reader" },
        scope: new Scope("openid"),
        expiresAt,
      });

    const live = await rpc(
      Secret.from(await mint(new Date(Date.now() + 60_000))).expose(),
      "tools/list",
    );
    await live.body?.cancel();
    expect(live.status, "the tenant publishes this key, so the refusal below is the expiry's").toBe(
      200,
    );
    const expired = await rpc(
      Secret.from(await mint(new Date(Date.now() - 5_000))).expose(),
      "tools/list",
    );
    await expired.body?.cancel();
    expect(expired.status).toBe(401);
  });

  it("refuses an unexpected Host before authentication, while probes answer any Host", async () => {
    const refused = await withHost(resource, "attacker.example", "POST");
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body)).toEqual({ error: "invalid_host" });

    const metadata = await withHost(
      `${app.served.origin}${RESOURCE_METADATA_PATH}`,
      "attacker.example",
    );
    expect(metadata.status, "the metadata is exempt from the Origin check only").toBe(403);
    expect(JSON.parse(metadata.body)).toEqual({ error: "invalid_host" });

    for (const [path, text] of [
      ["/healthz", "ok"],
      ["/readyz", "ready"],
    ] as const) {
      const probe = await withHost(`${app.served.origin}${path}`, "10.0.0.5:8010");
      expect(probe.status, path).toBe(200);
      expect(probe.body).toBe(text);
      expect(probe.headers["cache-control"]).toBe("no-store");
    }
  });

  it("refuses a foreign or null Origin before authentication, and admits its own", async () => {
    for (const origin of ["https://attacker.example", "null"]) {
      const response = await rpc(undefined, "initialize", {}, { headers: { origin } });
      expect(response.status, origin).toBe(403);
      expect(await response.json()).toEqual({ error: "invalid_origin" });
    }
    const own = await rpc(
      await tokenFor("reader"),
      "tools/list",
      {},
      { headers: { origin: app.served.origin } },
    );
    await own.body?.cancel();
    expect(own.status).toBe(200);
  });

  it("refuses streaming GET and session DELETE with 405 and Allow: POST", async () => {
    const token = await tokenFor("reader");
    for (const method of ["GET", "DELETE"]) {
      const response = await fetch(resource, {
        method,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect(await response.json()).toEqual({ error: "method_not_allowed" });
    }
  });

  it("refuses a body over the limit before reading it, token or not", async () => {
    const oversized = "x".repeat(MAX_BODY_BYTES + 1);
    const withToken = await fetch(resource, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await tokenFor("reader")}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: oversized,
    });
    expect(withToken.status).toBe(413);
    expect(await withToken.json()).toEqual({ error: "payload_too_large" });
    const formWithoutToken = await fetch(resource, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `access_token=${oversized}`,
    });
    await formWithoutToken.body?.cancel();
    expect(
      formWithoutToken.status,
      "the resource server reads a form body looking for a token, so the limit must come first",
    ).toBe(413);
  });

  it("keeps the connection it promised after refusing an over-limit body that arrives slowly", async () => {
    const connection = await RawConnection.open(app.served.port);
    try {
      const total = MAX_BODY_BYTES + 1;
      connection.write(
        `POST /mcp HTTP/1.1\r\nhost: ${new URL(resource).host}\r\ncontent-type: application/json\r\ncontent-length: ${total}\r\n\r\n`,
      );
      connection.write("x".repeat(FIRST_PART_BYTES));
      await setTimeout(PAST_THE_ADAPTER_DRAIN_MS);
      connection.write("x".repeat(total - FIRST_PART_BYTES));
      expect(await connection.response()).toMatchObject({
        status: 413,
        headers: { connection: "keep-alive" },
        body: '{"error":"payload_too_large"}',
      });

      connection.write(`GET /healthz HTTP/1.1\r\nhost: ${new URL(resource).host}\r\n\r\n`);
      expect(
        await connection.response(),
        "a client reuses the connection it was told to keep",
      ).toMatchObject({ status: 200, body: "ok" });
    } finally {
      connection.destroy();
    }
  });

  it("says it will close the connection after refusing an over-limit body still arriving when the server stops waiting", async () => {
    const connection = await RawConnection.open(app.served.port);
    try {
      const total = MAX_BODY_BYTES + 1;
      connection.write(
        `POST /mcp HTTP/1.1\r\nhost: ${new URL(resource).host}\r\ncontent-type: application/json\r\ncontent-length: ${total}\r\n\r\n`,
      );
      connection.write("x".repeat(FIRST_PART_BYTES));
      expect(await connection.response()).toMatchObject({
        status: 413,
        headers: { connection: "close" },
        body: '{"error":"payload_too_large"}',
      });
      await setTimeout(PAST_THE_ADAPTER_DRAIN_MS);
      connection.write("x".repeat(total - FIRST_PART_BYTES));
      expect(await connection.response()).toBe("closed");
    } finally {
      connection.destroy();
    }
  });

  it("refuses a token in the query string, and logs the request without it", async () => {
    const token = await tokenFor("reader");
    app.requests.length = 0;
    const url = new URL(resource);
    url.searchParams.set("access_token", token);
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    await response.body?.cancel();
    expect(response.status).toBe(401);
    expect(app.requests.join("\n")).toContain("/mcp");
    expect(app.requests.join("\n")).not.toContain(token);
  });

  it("offers each tool only to a caller whose token carries its permission", async () => {
    expect(await toolNames(await tokenFor("reader"))).toEqual(["team_notes"]);
    expect(await toolNames(await tokenFor("writer", "org-a"))).toEqual([
      "add_team_note",
      "team_notes",
    ]);
  });

  it("closes each stateless server after serving its request", async () => {
    using close = vi.spyOn(McpServer.prototype, "close");
    await toolNames(await tokenFor("quiet"));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("gives author-facing tool errors a distinct diagnostic name", () => {
    expect(String(new ToolError("invalid cursor"))).toBe("ToolError: invalid cursor");
  });

  it("describes the note tools, their effects and their data shapes to an MCP client", async () => {
    const response = await rpc(await tokenFor("writer", "org-a"), "tools/list");
    expect(response.status).toBe(200);
    expect(response.headers.get("www-authenticate")).toBeNull();
    const body = await response.json();
    const note = {
      type: "object",
      properties: { id: { type: "string" }, text: { type: "string" } },
      required: expect.arrayContaining(["id", "text"]),
    };
    expect(body.result.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "team_notes",
          title: expect.stringMatching(/\S/),
          description: expect.stringContaining("nextCursor"),
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          inputSchema: expect.objectContaining({
            properties: expect.objectContaining({
              limit: expect.objectContaining({
                description: expect.stringMatching(/\S/),
                maximum: 200,
              }),
              cursor: expect.objectContaining({
                description: expect.stringContaining("nextCursor"),
              }),
            }),
          }),
          outputSchema: expect.objectContaining({
            properties: expect.objectContaining({
              organizationId: expect.objectContaining({ type: "string" }),
              notes: expect.objectContaining({ items: expect.objectContaining(note) }),
            }),
          }),
        }),
        expect.objectContaining({
          name: "add_team_note",
          title: expect.stringMatching(/\S/),
          description: expect.stringMatching(/\S/),
          annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
          },
          inputSchema: expect.objectContaining({
            properties: expect.objectContaining({
              text: expect.objectContaining({ minLength: 1, maxLength: 2000 }),
            }),
          }),
          outputSchema: expect.objectContaining({
            properties: expect.objectContaining({
              organizationId: expect.objectContaining({ type: "string" }),
              note: expect.objectContaining(note),
            }),
          }),
        }),
      ]),
    );
  });

  it("offers every registered tool to exactly the callers holding its permission", async () => {
    expect(TOOLS.length).toBeGreaterThan(0);
    for (const tool of TOOLS) {
      const holder = `holds-${tool.name}`;
      await tenant.addUser({ id: holder, username: holder });
      tenant.addMember("org-a", holder, { permissions: [tool.permission] });
      const expected = TOOLS.filter((other) => other.permission === tool.permission)
        .map((other) => other.name)
        .sort();
      expect(
        await toolNames(await tokenFor(holder, "org-a")),
        `a caller holding only ${tool.permission} is offered ${tool.name} and nothing that needs another permission`,
      ).toEqual(expected);
    }
  });

  it("refuses a tool the caller's permissions do not cover, and writes nothing", async () => {
    const text = `refused ${randomUUID()}`;
    const response = await rpc(await tokenFor("reader"), "tools/call", {
      name: "add_team_note",
      arguments: { text },
    });
    const body = (await response.json()) as { result?: ToolResult; error?: unknown };
    expect(body.error !== undefined || body.result?.isError === true).toBe(true);
    expect(await onDatabase("SELECT id FROM notes WHERE text = $1", [text])).toEqual([]);
  });

  it("initializes and calls a tool through the SDK's client without a server-side session", async () => {
    const client = new McpClient({ name: "own-suite", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: { headers: { authorization: `Bearer ${await tokenFor("quiet")}` } },
    });
    try {
      await client.connect(transport);
      expect(transport.sessionId).toBeUndefined();
      expect(client.getServerVersion()).toMatchObject(SERVER_INFO);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["team_notes"]);
      const result = await client.callTool({ name: "team_notes", arguments: {} });
      expect(result.structuredContent).toEqual({ organizationId: "org-quiet", notes: [] });
    } finally {
      await client.close();
    }
  });

  it("writes a note into the caller's organization, where only its members read it", async () => {
    const text = `note ${randomUUID()}`;
    const written = await callTool(await tokenFor("writer", "org-a"), "add_team_note", {
      text: `  ${text}  `,
    });
    expect(written.note).toMatchObject({ text });
    expect(written.organizationId).toBe("org-a");

    const own = await callTool(await tokenFor("reader"), "team_notes");
    expect(own.organizationId).toBe("org-a");
    expect(
      (own.notes as { text: string }[]).some((note) => note.text === text),
      "a member of the organization should read the new note",
    ).toBe(true);

    const other = await callTool(await tokenFor("writer", "org-b"), "team_notes");
    expect(other.organizationId).toBe("org-b");
    expect(
      (other.notes as { text: string }[]).some((note) => note.text === text),
      "another organization must never read it",
    ).toBe(false);
  });

  it("records who wrote a note and through which client", async () => {
    const written = await callTool(await tokenFor("writer", "org-a"), "add_team_note", {
      text: "Recorded",
    });
    const id = (written.note as { id: string }).id;
    expect(
      await onDatabase("SELECT organization_id, created_by, client_id FROM notes WHERE id = $1", [
        id,
      ]),
    ).toEqual([{ organization_id: "org-a", created_by: "writer", client_id: CLIENT_ID }]);
  });

  it("reads without writing: listing an organization's notes adds no row", async () => {
    const count = async () =>
      (
        await onDatabase("SELECT count(*)::int AS n FROM notes WHERE organization_id LIKE 'org-%'")
      )[0]?.n as number;
    const before = await count();
    expect(await callTool(await tokenFor("quiet"), "team_notes")).toEqual({
      organizationId: "org-quiet",
      notes: [],
    });
    expect(await count()).toBe(before);
  });

  it("pages through an organization's notes with limit and cursor", async () => {
    const token = await tokenFor("pager");
    for (const text of ["first", "second", "third", "fourth"]) {
      await callTool(token, "add_team_note", { text });
    }
    const page = await callTool(token, "team_notes", { limit: 3 });
    expect((page.notes as { text: string }[]).map((note) => note.text)).toEqual([
      "first",
      "second",
      "third",
    ]);
    expect(typeof page.nextCursor).toBe("string");
    const rest = await callTool(token, "team_notes", { limit: 1, cursor: page.nextCursor });
    expect((rest.notes as { text: string }[]).map((note) => note.text)).toEqual(["fourth"]);
    expect(rest.nextCursor).toBeUndefined();
  });

  it("caps a page at 200 notes, so one call cannot read an organization's whole table", async () => {
    const token = await tokenFor("quiet");
    expect(await callTool(token, "team_notes", { limit: 200 })).toEqual({
      organizationId: "org-quiet",
      notes: [],
    });
    const refused = await callToolResult(token, "team_notes", { limit: 201 });
    expect(refused.isError, JSON.stringify(refused)).toBe(true);
    expect(refused.structuredContent).toBeUndefined();
  });

  it("refuses a cursor from another organization exactly like an unknown one", async () => {
    const written = await callTool(await tokenFor("writer", "org-a"), "add_team_note", {
      text: "Org A's, never a position in org B's list",
    });
    const foreignId = (written.note as { id: string }).id;
    const inOrgB = await tokenFor("writer", "org-b");
    const foreign = await callToolResult(inOrgB, "team_notes", { cursor: foreignId });
    const unknown = await callToolResult(inOrgB, "team_notes", { cursor: "no-such-note" });
    expect(foreign).toEqual(unknown);
    expect(unknown).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: "That cursor is not from this list. Call team_notes without a cursor to start from the first page.",
        },
      ],
    });
  });

  it("keeps a page after a cursor inside the caller's organization", async () => {
    await tenant.addUser({ id: "cursor-holder", username: "cursor-holder" });
    tenant.addOrganization({ id: "org-cursor", slug: "cursor" });
    tenant.addMember("org-cursor", "cursor-holder", {
      permissions: ["notes:read", "notes:write"],
    });
    const inOrgCursor = await tokenFor("cursor-holder", "org-cursor");
    const last = await callTool(inOrgCursor, "add_team_note", {
      text: "The last note in org-cursor's list",
    });
    const later = await callTool(await tokenFor("writer", "org-a"), "add_team_note", {
      text: "Org A's, written after org-cursor's last note",
    });
    expect(later.organizationId).toBe("org-a");
    expect(
      await callTool(inOrgCursor, "team_notes", { cursor: (last.note as { id: string }).id }),
      "a page after a cursor still reads the caller's organization alone, never the notes another organization wrote after that position",
    ).toEqual({ organizationId: "org-cursor", notes: [] });
  });

  it("answers a failing tool with a generic error and logs the cause under the same reference", async () => {
    const result = await callToolResult(
      await tokenFor("reader", "org-a", "unready-client"),
      "team_notes",
      {},
      unready.resource,
    );
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    const reference = /^The tool failed\. Reference: ([0-9a-f-]{36})$/.exec(text)?.[1];
    expect(reference, `the caller reads nothing of the cause: ${text}`).toBeDefined();
    const logged = unready.errors.find((entry) => entry.fields.requestId === reference);
    expect(logged, "the failure is logged under the reference the caller got").toBeDefined();
    expect({ message: logged?.message, ...logged?.fields }).toEqual({
      message: "tool call failed",
      requestId: reference,
      tool: "team_notes",
      organizationId: "org-a",
      sub: "reader",
    });
    const cause = rootCauseOf(logged?.error);
    expect(cause).toContain("does not exist");
    expect(
      cause,
      "the log names the cause, not the query and the parameters it carried",
    ).not.toContain("Failed query");
  });

  it("keeps serving after Postgres terminates an idle pooled connection", async () => {
    const ready = await fetch(`${app.served.origin}/readyz`);
    expect([ready.status, await ready.text()]).toEqual([200, "ready"]);
    const before = app.errors.length;
    const terminated = await onDatabase(
      "SELECT pg_terminate_backend(pid, 5000) AS gone FROM pg_stat_activity WHERE application_name = $1",
      [idleApplication],
    );
    expect(
      terminated.length > 0 && terminated.every(({ gone }) => gone === true),
      `the server's pool held no idle connection to terminate: ${JSON.stringify(terminated)}`,
    ).toBe(true);
    await expect
      .poll(() => app.errors.slice(before).map((entry) => entry.message))
      .toContain("idle database connection closed; the next query opens a new one");
    const alive = await fetch(`${app.served.origin}/healthz`);
    expect([alive.status, await alive.text()]).toEqual([200, "ok"]);
    const again = await fetch(`${app.served.origin}/readyz`);
    expect([again.status, await again.text()], "the next query opens a new connection").toEqual([
      200,
      "ready",
    ]);
    const { notes } = await callTool(await tokenFor("reader", "org-a"), "team_notes");
    expect(Array.isArray(notes)).toBe(true);
  });

  it("reports ready only while its database answers", async () => {
    const ready = await fetch(`${app.served.origin}/readyz`);
    expect([ready.status, await ready.text()]).toEqual([200, "ready"]);
    const notReady = await fetch(`${unready.served.origin}/readyz`);
    expect([notReady.status, await notReady.text()]).toEqual([503, "not ready"]);
    expect(unready.errors.map((entry) => entry.message)).toContain("readiness check failed");
    const alive = await fetch(`${unready.served.origin}/healthz`);
    expect([alive.status, await alive.text()], "liveness never touches the database").toEqual([
      200,
      "ok",
    ]);
  });

  it("answers an unexpected failure with a bare 500, logging the error and showing none of it", async () => {
    const failing = await serveMcp(tenant.issuer, TEST_DATABASE_URL, {
      request: () => {
        throw new Error("connect ECONNREFUSED 10.0.0.7:5432 password=hunter2");
      },
    });
    try {
      const response = await fetch(failing.resource, { method: "POST" });
      const body = await response.text();
      expect(response.status).toBe(500);
      expect(JSON.parse(body)).toEqual({
        error: "server_error",
        detail: "The server could not complete the request.",
      });
      expect(body).not.toContain("hunter2");
      expect(failing.errors.map((entry) => entry.message)).toEqual(["request failed"]);
      expect(String(failing.errors[0]?.error)).toContain("ECONNREFUSED");
      expect(failing.errors[0]?.fields).toMatchObject({ method: "POST", path: "/mcp" });
    } finally {
      await failing.served.close();
      await failing.db.$client.end();
    }
  });
});
