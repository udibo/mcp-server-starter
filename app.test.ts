/**
 * This server's own tests, run with `deno task test` against a stand-in
 * tenant from `@udibo/oauth2/testing`. They start the server as a subprocess
 * configured the way the README configures it, on a throwaway database created
 * on `DATABASE_URL`'s server, and call its tools with tokens the stand-in
 * tenant mints.
 *
 * @module
 */

import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "@std/assert";
import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";
import { Client } from "pg";

import {
  createJwtAccessTokenGenerator,
  generateSigningKey,
  type SigningKey,
  StaticSigningKeyProvider,
} from "@udibo/oauth2/server/authorization";
import { createFakeTenant, type FakeTenant } from "@udibo/oauth2/testing";

import { migrateDatabase } from "./db/migrate.ts";
import { TOOLS } from "./tools/mod.ts";

const CLIENT_ID = "mcp-client";
const METADATA_PATH = "/.well-known/oauth-protected-resource/mcp";

const PASSTHROUGH_ENV = [
  "PATH",
  "HOME",
  "DENO_DIR",
  "TMPDIR",
  "SystemRoot",
  "USERPROFILE",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
];

function hostEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of PASSTHROUGH_ENV) {
    const value = Deno.env.get(name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function closeQuietly(connection: Deno.Conn): void {
  try {
    connection.close();
  } catch (error) {
    if (!(error instanceof Deno.errors.BadResource)) throw error;
  }
}

async function pump(from: Deno.TcpConn, to: Deno.TcpConn): Promise<void> {
  const buffer = new Uint8Array(64 * 1024);
  for (let read; (read = await from.read(buffer)) !== null;) {
    for (let written = 0; written < read;) {
      written += await to.write(buffer.subarray(written, read));
    }
  }
  await to.closeWrite();
}

/**
 * A loopback origin this suite holds for its whole run, relaying each
 * connection byte for byte to the port the app listens on. The app's origin
 * has to exist before the app starts, and a port found free and released for
 * the app to bind can be taken first by any process on the machine, which then
 * answers as this app.
 */
class HeldOrigin {
  readonly #listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  readonly #connections = new Set<Deno.Conn>();
  readonly #relays: Promise<void>[] = [];
  #accepting: Promise<void> = Promise.resolve();

  readonly origin = `http://127.0.0.1:${this.#listener.addr.port}`;

  relayTo(port: number): void {
    this.#accepting = (async () => {
      for await (const client of this.#listener) {
        this.#relays.push(this.#relay(client, port));
      }
    })();
  }

  async #relay(client: Deno.TcpConn, port: number): Promise<void> {
    this.#connections.add(client);
    const app = await Deno.connect({ hostname: "127.0.0.1", port }).catch(
      () => null,
    );
    if (!app) return closeQuietly(client);
    this.#connections.add(app);
    try {
      await Promise.all([pump(client, app), pump(app, client)]).catch(() =>
        undefined
      );
    } finally {
      closeQuietly(client);
      closeQuietly(app);
    }
  }

  async close(): Promise<void> {
    this.#listener.close();
    await this.#accepting;
    this.#connections.forEach(closeQuietly);
    await Promise.allSettled(this.#relays);
    this.#connections.forEach(closeQuietly);
  }
}

/**
 * The app as a subprocess on a held origin. Its stderr is echoed and kept, so
 * a test can read what it logged.
 */
class AppProcess {
  readonly held = new HeldOrigin();
  readonly resource = `${this.held.origin}/mcp`;
  readonly #child: Deno.ChildProcess;
  readonly #scanned: Promise<void>;
  readonly #port = Promise.withResolvers<number>();
  readonly #waiters = new Set<() => void>();
  #stderr = "";

  constructor(env: Record<string, string>) {
    const child = new Deno.Command(Deno.execPath(), {
      args: ["run", "-P=serve", "main.ts"],
      cwd: import.meta.dirname,
      env: {
        ...env,
        MCP_RESOURCE_URL: this.resource,
        DENO_SERVE_ADDRESS: "tcp:127.0.0.1:0",
        OTEL_DENO: "false",
      },
      stdout: "null",
      stderr: "piped",
    }).spawn();
    this.#child = child;
    this.#scanned = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stderr) {
        await Deno.stderr.write(chunk);
        this.#stderr += decoder.decode(chunk, { stream: true });
        const listening = this.#stderr.match(
          /Listening on http:\/\/127\.0\.0\.1:(\d+)\//,
        );
        if (listening) this.#port.resolve(Number(listening[1]));
        this.#waiters.forEach((check) => check());
      }
      this.#port.reject(
        new Error("the app exited before it listened; see its stderr"),
      );
    })();
  }

  /** What the app has written to stderr so far. */
  get stderr(): string {
    return this.#stderr;
  }

  /**
   * Resolves `"logged"` once the app writes `text` to stderr after `from`
   * characters, or says how it ended if it exits or `timeoutMs` passes first.
   */
  async logs(text: string, from: number, timeoutMs = 10_000): Promise<string> {
    const { promise, resolve } = Promise.withResolvers<string>();
    const check = () => {
      if (this.#stderr.slice(from).includes(text)) resolve("logged");
    };
    this.#waiters.add(check);
    check();
    this.#child.status.then(({ code }) => resolve(`exited with code ${code}`));
    const timeout = AbortSignal.timeout(timeoutMs);
    timeout.addEventListener(
      "abort",
      () => resolve(`neither logged nor exited within ${timeoutMs}ms`),
    );
    try {
      return await promise;
    } finally {
      this.#waiters.delete(check);
    }
  }

  /**
   * Relays the held origin to the app once it prints `Listening on`, or
   * rejects if it exits or `timeoutMs` passes first.
   */
  async listen(timeoutMs = 10_000): Promise<void> {
    AbortSignal.timeout(timeoutMs).addEventListener(
      "abort",
      () =>
        this.#port.reject(
          new Error(`the app did not print Listening on within ${timeoutMs}ms`),
        ),
    );
    this.held.relayTo(await this.#port.promise);
  }

  async stop(): Promise<void> {
    await this.held.close();
    try {
      this.#child.kill();
    } catch (error) {
      const exited = error instanceof TypeError ||
        error instanceof Deno.errors.NotFound;
      if (!exited) throw error;
    }
    await this.#child.status;
    await this.#scanned;
  }
}

async function onDatabase(
  url: URL,
  sql: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  const client = new Client({ connectionString: url.href });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows;
  } finally {
    await client.end();
  }
}

function databaseNamed(name: string): URL {
  const url = new URL(Deno.env.get("DATABASE_URL")!);
  url.pathname = `/${name}`;
  return url;
}

describe("the MCP server", () => {
  let tenant: FakeTenant;
  let tenantServer: Deno.HttpServer<Deno.NetAddr>;
  let rotatedInKey: SigningKey;
  let app: AppProcess;
  let unready: AppProcess;
  let resource: string;
  const databaseName = `mcp_server_test_${crypto.randomUUID().slice(0, 8)}`;
  const maintenance = databaseNamed("postgres");
  const databaseUrl = databaseNamed(databaseName);

  async function setUp(): Promise<void> {
    rotatedInKey = await generateSigningKey();
    let jwksPath = "";
    tenantServer = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        const response = await tenant.fetch(request);
        if (new URL(request.url).pathname !== jwksPath) return response;
        const { keys } = await response.json();
        return Response.json({ keys: [...keys, rotatedInKey.publicJwk] });
      },
    );
    tenant = await createFakeTenant({
      issuer: `http://127.0.0.1:${tenantServer.addr.port}`,
    });
    const discovery = await tenant.fetch(
      new Request(`${tenant.issuer}/.well-known/openid-configuration`),
    );
    jwksPath = new URL((await discovery.json()).jwks_uri).pathname;

    await onDatabase(maintenance, `CREATE DATABASE "${databaseName}"`);
    await migrateDatabase(databaseUrl.href);

    const env = { UDIBO_ISSUER: tenant.issuer };
    app = new AppProcess({ ...env, DATABASE_URL: databaseUrl.href });
    unready = new AppProcess({
      ...env,
      DATABASE_URL: databaseNamed(`${databaseName}_absent`).href,
    });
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
    await tenant.addUser({
      id: "roamer",
      username: "roamer",
      permissions: ["notes:read"],
    });
    for (const id of ["org-a", "org-b", "org-pages", "org-quiet"]) {
      tenant.addOrganization({ id, slug: id.slice(4) });
    }
    tenant.addMember("org-a", "reader", { permissions: ["notes:read"] });
    tenant.addMember("org-a", "writer", {
      permissions: ["notes:read", "notes:write"],
    });
    tenant.addMember("org-b", "writer", { permissions: ["notes:read"] });
    tenant.addMember("org-a", "stranger");
    tenant.addMember("org-a", "roamer");
    tenant.addMember("org-b", "roamer");
    tenant.addMember("org-pages", "pager", {
      permissions: ["notes:read", "notes:write"],
    });
    tenant.addMember("org-quiet", "quiet", { permissions: ["notes:read"] });

    await Promise.all([app.listen(), unready.listen()]);
  }

  async function tearDown(): Promise<void> {
    await app?.stop();
    await unready?.stop();
    await tenantServer?.shutdown();
    await onDatabase(
      maintenance,
      `DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`,
    );
  }

  beforeAll(async () => {
    try {
      await setUp();
    } catch (error) {
      await tearDown();
      throw error;
    }
  });

  afterAll(tearDown);

  const tokenFor = (
    userId: string,
    organizationId?: string,
    clientId = CLIENT_ID,
    scope?: string,
  ) => tenant.issueAccessToken({ clientId, userId, organizationId, scope });

  async function rpc(
    token: string | undefined,
    method: string,
    params: Record<string, unknown> = {},
    options: { headers?: HeadersInit; to?: string } = {},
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
    assertEquals(response.status, 200);
    const body = await response.json();
    return body.result.tools.map((tool: { name: string }) => tool.name).sort();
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
    const response = await rpc(token, "tools/call", { name, arguments: args }, {
      to,
    });
    assertEquals(response.status, 200);
    const body = await response.json();
    assert(!body.error, JSON.stringify(body.error));
    return body.result;
  }

  async function callTool(
    token: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const result = await callToolResult(token, name, args);
    assert(!result.isError, result.content[0]?.text);
    assertEquals(
      JSON.parse(result.content[0].text),
      result.structuredContent,
      "the text block carries the structured result for clients that read only text",
    );
    return result.structuredContent!;
  }

  async function refusal(response: Response): Promise<{
    status: number;
    challenge: string;
    body: Record<string, unknown>;
  }> {
    return {
      status: response.status,
      challenge: response.headers.get("www-authenticate") ?? "",
      body: await response.json(),
    };
  }

  it("challenges a caller with no token toward its resource metadata", async () => {
    const response = await rpc(undefined, "tools/list");
    await response.body?.cancel();
    assertEquals(response.status, 401);
    assertEquals(response.headers.get("cache-control"), "no-store");
    assertStringIncludes(
      response.headers.get("www-authenticate") ?? "",
      `resource_metadata="${app.held.origin}${METADATA_PATH}"`,
    );
  });

  it("serves its resource metadata to any origin, naming itself and its tenant", async () => {
    for (const origin of ["https://client.example", "null"]) {
      const response = await fetch(`${app.held.origin}${METADATA_PATH}`, {
        headers: { origin },
      });
      assertEquals(response.status, 200);
      assertEquals(response.headers.get("access-control-allow-origin"), "*");
      assertEquals(await response.json(), {
        resource,
        authorization_servers: [tenant.issuer],
        scopes_supported: ["openid", "profile"],
        bearer_methods_supported: ["header"],
      });
    }
    const preflight = await fetch(`${app.held.origin}${METADATA_PATH}`, {
      method: "OPTIONS",
      headers: {
        origin: "https://client.example",
        "access-control-request-method": "GET",
        "access-control-request-headers": "mcp-protocol-version",
      },
    });
    await preflight.body?.cancel();
    assertEquals(preflight.status, 204);
    assertEquals(preflight.headers.get("access-control-allow-origin"), "*");
    assertStringIncludes(
      preflight.headers.get("access-control-allow-headers") ?? "",
      "mcp-protocol-version",
    );
    assertEquals(
      preflight.headers.get("access-control-allow-credentials"),
      null,
    );
  });

  it("refuses a token issued for another resource on the same origin", async () => {
    const response = await rpc(
      await tokenFor("reader", "org-a", "another-api"),
      "tools/list",
    );
    await response.body?.cancel();
    assertEquals(response.status, 401);
  });

  it("refuses a token without openid even when it carries a tool's permission", async () => {
    const withOpenid = await rpc(
      await tokenFor("reader", "org-a", CLIENT_ID, "openid profile"),
      "tools/list",
    );
    await withOpenid.body?.cancel();
    assertEquals(withOpenid.status, 200);
    const { status, challenge } = await refusal(
      await rpc(
        await tokenFor("reader", "org-a", CLIENT_ID, "profile"),
        "tools/list",
      ),
    );
    assertEquals(status, 403);
    assertStringIncludes(challenge, 'error="insufficient_scope"');
  });

  it("refuses a token that names no organization, and says how to name one", async () => {
    const { status, challenge, body } = await refusal(
      await rpc(await tokenFor("roamer"), "tools/list"),
    );
    assertEquals(status, 403);
    assertStringIncludes(challenge, "resource_metadata=");
    assertEquals(body.error, "insufficient_permissions");
    assertMatch(
      String(body.error_description),
      /^Requires an organization\. .*organization parameter/,
      "roamer holds notes:read tenant-wide, so this refusal is the organization guard's and not the permission check's",
    );
  });

  it("refuses a member holding no tool's permission", async () => {
    const { status, body } = await refusal(
      await rpc(await tokenFor("stranger"), "tools/list"),
    );
    assertEquals(status, 403);
    assertEquals(
      body.error_description,
      "Requires the permission of at least one tool",
    );
  });

  it("refuses a token at its signed expiry, allowing no clock leeway", async () => {
    const mint = (expiresAt: Date) =>
      createJwtAccessTokenGenerator({
        signingKeys: new StaticSigningKeyProvider(rotatedInKey),
        issuer: tenant.issuer,
        audience: resource,
        userClaims: () => ({
          username: "reader",
          permissions: ["notes:read"],
          org_id: "org-a",
          org_slug: "a",
          org_roles: [],
        }),
      })({ id: CLIENT_ID }, { id: "reader" }, "openid", undefined, expiresAt);

    const live = await rpc(
      await mint(new Date(Date.now() + 60_000)),
      "tools/list",
    );
    await live.body?.cancel();
    assertEquals(
      live.status,
      200,
      "the tenant publishes this key, so the refusal below is the expiry's",
    );
    const expired = await rpc(
      await mint(new Date(Date.now() - 5_000)),
      "tools/list",
    );
    await expired.body?.cancel();
    assertEquals(expired.status, 401);
  });

  it("refuses an unexpected Host before authentication, while probes answer any Host", async () => {
    const client = Deno.createHttpClient({ proxy: { url: app.held.origin } });
    const asRequestedHost = (url: string, method = "GET") => {
      const init = { method, client };
      return fetch(url, init);
    };
    try {
      const refused = await asRequestedHost(
        "http://attacker.example/mcp",
        "POST",
      );
      assertEquals(refused.status, 403);
      assertEquals(await refused.json(), { error: "invalid_host" });

      const metadata = await asRequestedHost(
        `http://attacker.example${METADATA_PATH}`,
      );
      assertEquals(
        metadata.status,
        403,
        "the metadata is exempt from the Origin check only",
      );
      assertEquals(await metadata.json(), { error: "invalid_host" });

      for (const [path, text] of [["/healthz", "ok"], ["/readyz", "ready"]]) {
        const probe = await asRequestedHost(`http://10.0.0.5:8010${path}`);
        assertEquals(probe.status, 200, path);
        assertEquals(await probe.text(), text);
        assertEquals(probe.headers.get("cache-control"), "no-store");
      }
    } finally {
      client.close();
    }
  });

  it("refuses a foreign or null Origin before authentication, and admits its own", async () => {
    for (const origin of ["https://attacker.example", "null"]) {
      const response = await rpc(undefined, "initialize", {}, {
        headers: { origin },
      });
      assertEquals(response.status, 403, origin);
      assertEquals(await response.json(), { error: "invalid_origin" });
    }
    const own = await rpc(await tokenFor("reader"), "tools/list", {}, {
      headers: { origin: app.held.origin },
    });
    await own.body?.cancel();
    assertEquals(own.status, 200);
  });

  it("refuses streaming GET and session DELETE with 405 and Allow: POST", async () => {
    const token = await tokenFor("reader");
    for (const method of ["GET", "DELETE"]) {
      const response = await fetch(resource, {
        method,
        headers: { authorization: `Bearer ${token}` },
      });
      assertEquals(response.status, 405, method);
      assertEquals(response.headers.get("allow"), "POST");
      assertEquals(await response.json(), { error: "method_not_allowed" });
    }
  });

  it("refuses a body over the limit before reading it, token or not", async () => {
    const oversized = "x".repeat(1024 * 1024 + 1);
    const withToken = await fetch(resource, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await tokenFor("reader")}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: oversized,
    });
    assertEquals(withToken.status, 413);
    assertEquals(await withToken.json(), { error: "payload_too_large" });
    const formWithoutToken = await fetch(resource, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `access_token=${oversized}`,
    });
    assertEquals(
      formWithoutToken.status,
      413,
      "the resource server reads a form body looking for a token, so the limit must come first",
    );
    await formWithoutToken.body?.cancel();
  });

  it("offers each tool only to a caller whose token carries its permission", async () => {
    assertEquals(await toolNames(await tokenFor("reader")), ["team_notes"]);
    assertEquals(await toolNames(await tokenFor("writer", "org-a")), [
      "add_team_note",
      "team_notes",
    ]);
  });

  it("offers every registered tool to exactly the callers holding its permission", async () => {
    assert(TOOLS.length > 0);
    for (const tool of TOOLS) {
      const holder = `holds-${tool.name}`;
      await tenant.addUser({ id: holder, username: holder });
      tenant.addMember("org-a", holder, { permissions: [tool.permission] });
      const expected = TOOLS.filter((other) =>
        other.permission === tool.permission
      ).map((other) => other.name).sort();
      assertEquals(
        await toolNames(await tokenFor(holder, "org-a")),
        expected,
        `a caller holding only ${tool.permission} is offered ${tool.name} and nothing that needs another permission`,
      );
    }
  });

  it("writes a note into the caller's organization, where only its members read it", async () => {
    const text = `note ${crypto.randomUUID()}`;
    const written = await callTool(
      await tokenFor("writer", "org-a"),
      "add_team_note",
      { text },
    );
    assertEquals(written.organizationId, "org-a");

    const own = await callTool(await tokenFor("reader"), "team_notes");
    assertEquals(own.organizationId, "org-a");
    assert(
      (own.notes as { text: string }[]).some((note) => note.text === text),
      "a member of the organization should read the new note",
    );

    const other = await callTool(
      await tokenFor("writer", "org-b"),
      "team_notes",
    );
    assertEquals(other.organizationId, "org-b");
    assert(
      !(other.notes as { text: string }[]).some((note) => note.text === text),
      "another organization must never read it",
    );
  });

  it("records who wrote a note and through which client", async () => {
    const written = await callTool(
      await tokenFor("writer", "org-a"),
      "add_team_note",
      { text: "Recorded" },
    );
    const id = (written.note as { id: string }).id;
    assertEquals(
      await onDatabase(
        databaseUrl,
        "SELECT organization_id, created_by, client_id FROM notes WHERE id = $1",
        [id],
      ),
      [{
        organization_id: "org-a",
        created_by: "writer",
        client_id: CLIENT_ID,
      }],
    );
  });

  it("reads without writing: listing an organization's notes adds no row", async () => {
    const count = async () =>
      (await onDatabase(databaseUrl, "SELECT count(*)::int AS n FROM notes"))[0]
        .n;
    const before = await count();
    assertEquals(await callTool(await tokenFor("quiet"), "team_notes"), {
      organizationId: "org-quiet",
      notes: [],
    });
    assertEquals(await count(), before);
  });

  it("pages through an organization's notes with limit and cursor", async () => {
    const token = await tokenFor("pager");
    for (const text of ["first", "second", "third"]) {
      await callTool(token, "add_team_note", { text });
    }
    const page = await callTool(token, "team_notes", { limit: 2 });
    assertEquals(
      (page.notes as { text: string }[]).map((note) => note.text),
      ["first", "second"],
    );
    assert(typeof page.nextCursor === "string");
    const rest = await callTool(token, "team_notes", {
      limit: 2,
      cursor: page.nextCursor,
    });
    assertEquals(
      (rest.notes as { text: string }[]).map((note) => note.text),
      ["third"],
    );
    assertEquals(rest.nextCursor, undefined);
  });

  it("refuses a cursor from another organization exactly like an unknown one", async () => {
    const written = await callTool(
      await tokenFor("writer", "org-a"),
      "add_team_note",
      { text: "Org A's, never a position in org B's list" },
    );
    const foreignId = (written.note as { id: string }).id;
    const inOrgB = await tokenFor("writer", "org-b");
    const foreign = await callToolResult(inOrgB, "team_notes", {
      cursor: foreignId,
    });
    const unknown = await callToolResult(inOrgB, "team_notes", {
      cursor: "no-such-note",
    });
    assertEquals(foreign, unknown);
    assertEquals(unknown, {
      isError: true,
      content: [{
        type: "text",
        text:
          "That cursor is not from this list. Call team_notes without a cursor to start from the first page.",
      }],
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
    const later = await callTool(
      await tokenFor("writer", "org-a"),
      "add_team_note",
      { text: "Org A's, written after org-cursor's last note" },
    );
    assertEquals(later.organizationId, "org-a");
    assertEquals(
      await callTool(inOrgCursor, "team_notes", {
        cursor: (last.note as { id: string }).id,
      }),
      { organizationId: "org-cursor", notes: [] },
      "a page after a cursor still reads the caller's organization alone, never the notes another organization wrote after that position",
    );
  });

  it("answers a failing tool with a generic error and logs the cause under the same reference", async () => {
    const result = await callToolResult(
      await tokenFor("reader", "org-a", "unready-client"),
      "team_notes",
      {},
      unready.resource,
    );
    assertEquals(result.isError, true);
    const text = result.content[0].text;
    const reference = text.match(
      /^The tool failed\. Reference: ([0-9a-f-]{36})$/,
    )?.[1];
    assert(reference, `the caller reads nothing of the cause: ${text}`);
    const logged = unready.stderr.split("\n").flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    }).find((entry) => entry.requestId === reference);
    assert(logged, "the failure is logged under the reference the caller got");
    assertEquals(
      {
        message: logged.message,
        tool: logged.tool,
        organizationId: logged.organizationId,
        sub: logged.sub,
      },
      {
        message: "tool call failed",
        tool: "team_notes",
        organizationId: "org-a",
        sub: "reader",
      },
    );
    assertStringIncludes(logged.error, "does not exist");
    assert(
      !logged.error.includes("Failed query"),
      "the log names the cause, not the query and the parameters it carried",
    );
  });

  it("keeps serving after Postgres terminates an idle pooled connection", async () => {
    const ready = await fetch(`${app.held.origin}/readyz`);
    assertEquals([ready.status, await ready.text()], [200, "ready"]);
    const outcome = app.logs(
      "idle database connection closed",
      app.stderr.length,
    );
    const terminated = await onDatabase(
      maintenance,
      "SELECT pg_terminate_backend(pid, 5000) AS gone FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [databaseName],
    );
    assert(
      terminated.length > 0 && terminated.every(({ gone }) => gone === true),
      `the server's pool held no idle connection to terminate: ${
        JSON.stringify(terminated)
      }`,
    );
    assertEquals(await outcome, "logged");
    const alive = await fetch(`${app.held.origin}/healthz`);
    assertEquals([alive.status, await alive.text()], [200, "ok"]);
    const again = await fetch(`${app.held.origin}/readyz`);
    assertEquals(
      [again.status, await again.text()],
      [200, "ready"],
      "the next query opens a new connection",
    );
    const { notes } = await callTool(
      await tokenFor("reader", "org-a"),
      "team_notes",
    );
    assert(Array.isArray(notes), JSON.stringify(notes));
  });

  it("reports ready only while its database answers", async () => {
    const ready = await fetch(`${app.held.origin}/readyz`);
    assertEquals([ready.status, await ready.text()], [200, "ready"]);
    const notReady = await fetch(`${unready.held.origin}/readyz`);
    assertEquals([notReady.status, await notReady.text()], [503, "not ready"]);
    const alive = await fetch(`${unready.held.origin}/healthz`);
    assertEquals(
      [alive.status, await alive.text()],
      [200, "ok"],
      "liveness never touches the database",
    );
  });
});

describe("starting the server", () => {
  async function start(env: Record<string, string>): Promise<{
    code: number;
    stderr: string;
  }> {
    const { code, stderr } = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-P=serve", "main.ts"],
      cwd: import.meta.dirname,
      clearEnv: true,
      env: { ...hostEnvironment(), ...env },
      stdout: "null",
      stderr: "piped",
    }).output();
    return { code, stderr: new TextDecoder().decode(stderr) };
  }

  const reported = (stderr: string) =>
    stderr.split("\n").filter((line) => line.startsWith("Cannot start:"));

  function assertNoStack(stderr: string): void {
    assert(!/^\s+at /m.test(stderr), stderr);
    assert(!stderr.includes("Uncaught"), stderr);
  }

  it("names every missing setting in one line, with no stack trace", async () => {
    const { code, stderr } = await start({});
    assertEquals(code, 1);
    assertEquals(reported(stderr), [
      "Cannot start: missing UDIBO_ISSUER, MCP_RESOURCE_URL, DATABASE_URL. See README.md. To try this server against a local stand-in tenant, run deno task demo.",
    ]);
    assertNoStack(stderr);
  });

  it("names each invalid setting alongside the missing ones, and offers the demo only when the issuer is missing", async () => {
    for (
      const [env, expected] of [
        [
          {
            UDIBO_ISSUER: "http://tenant.example.com",
            MCP_RESOURCE_URL: "https://mcp.example.com/other",
            DATABASE_URL: "postgres://nobody@127.0.0.1:9/unused",
          },
          "Cannot start: UDIBO_ISSUER must be your tenant's HTTPS origin, such as https://<tenant-id>.udibo.com (HTTP only on a loopback host); MCP_RESOURCE_URL must be this server's HTTPS URL ending in /mcp, such as https://mcp.example.com/mcp (HTTP only on a loopback host). See README.md.",
        ],
        [
          {
            UDIBO_ISSUER: "https://tenant.example.com/tenant",
            MCP_RESOURCE_URL: "not a url",
          },
          "Cannot start: missing DATABASE_URL; UDIBO_ISSUER must be your tenant's HTTPS origin, such as https://<tenant-id>.udibo.com (HTTP only on a loopback host); MCP_RESOURCE_URL must be this server's HTTPS URL ending in /mcp, such as https://mcp.example.com/mcp (HTTP only on a loopback host). See README.md.",
        ],
        [
          {
            UDIBO_ISSUER: "https://user:secret@tenant.example.com",
            MCP_RESOURCE_URL: "https://mcp.example.com/mcp?tenant=a",
            DATABASE_URL: "postgres://nobody@127.0.0.1:9/unused",
          },
          "Cannot start: UDIBO_ISSUER must be your tenant's HTTPS origin, such as https://<tenant-id>.udibo.com (HTTP only on a loopback host); MCP_RESOURCE_URL must be this server's HTTPS URL ending in /mcp, such as https://mcp.example.com/mcp (HTTP only on a loopback host). See README.md.",
        ],
      ] as const
    ) {
      const { code, stderr } = await start(env);
      assertEquals(code, 1, JSON.stringify(env));
      assertEquals(reported(stderr), [expected], JSON.stringify(env));
      assertNoStack(stderr);
    }
  });
});
