/**
 * This server's own tests, run with `deno task test` against a fake
 * tenant from `@udibo/oauth2/testing`. They start the server as a subprocess
 * configured the way the README configures it, on a throwaway database created
 * on `DATABASE_URL`'s server, and call its tools with tokens the fake tenant
 * mints.
 *
 * @module
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";
import { Client } from "pg";

import { createFakeTenant, type FakeTenant } from "@udibo/oauth2/testing";

import { migrateDatabase } from "./db/migrate.ts";

const CLIENT_ID = "mcp-client";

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
 * Echoes a child's stderr and resolves with the port named by the
 * `Listening on` line `Deno.serve` prints once it has bound, or rejects if the
 * child exits or `timeoutMs` passes before it prints one.
 */
function listeningPort(
  child: Deno.ChildProcess,
  timeoutMs: number,
): { port: Promise<number>; echoed: Promise<void> } {
  const { promise: port, resolve, reject } = Promise.withResolvers<number>();
  AbortSignal.timeout(timeoutMs).addEventListener("abort", () =>
    reject(
      new Error(`the app did not print Listening on within ${timeoutMs}ms`),
    ));
  const [echo, scan] = child.stderr.tee();
  const echoed = echo.pipeTo(Deno.stderr.writable, { preventClose: true });
  (async () => {
    let text = "";
    for await (const chunk of scan.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      const listening = text.match(
        /Listening on http:\/\/127\.0\.0\.1:(\d+)\//,
      );
      if (listening) return resolve(Number(listening[1]));
    }
    reject(new Error("the app exited before it listened; see its stderr"));
  })();
  return { port, echoed };
}

async function stop(child: Deno.ChildProcess): Promise<void> {
  try {
    child.kill();
  } catch (error) {
    const exited = error instanceof TypeError ||
      error instanceof Deno.errors.NotFound;
    if (!exited) throw error;
  }
  await child.status;
}

async function onDatabaseServer(sql: string): Promise<void> {
  const maintenance = new URL(Deno.env.get("DATABASE_URL")!);
  maintenance.pathname = "/postgres";
  const client = new Client({ connectionString: maintenance.href });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

describe("the MCP server", () => {
  let tenant: FakeTenant;
  let tenantServer: Deno.HttpServer<Deno.NetAddr>;
  let app: Deno.ChildProcess;
  let appStderr: Promise<void>;
  let heldOrigin: HeldOrigin;
  let resource: string;
  let databaseUrl: URL;
  const databaseName = `mcp_server_test_${crypto.randomUUID().slice(0, 8)}`;

  async function setUp(): Promise<void> {
    tenantServer = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (request) => tenant.fetch(request),
    );
    tenant = await createFakeTenant({
      issuer: `http://127.0.0.1:${tenantServer.addr.port}`,
    });
    heldOrigin = new HeldOrigin();
    resource = `${heldOrigin.origin}/mcp`;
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
      audience: "http://127.0.0.1/another-api",
    });
    for (const id of ["reader", "writer", "stranger", "roamer"]) {
      await tenant.addUser({ id, username: id });
    }
    tenant.addOrganization({ id: "org-a", slug: "a" });
    tenant.addOrganization({ id: "org-b", slug: "b" });
    tenant.addMember("org-a", "reader", { permissions: ["notes:read"] });
    tenant.addMember("org-a", "writer", {
      permissions: ["notes:read", "notes:write"],
    });
    tenant.addMember("org-b", "writer", { permissions: ["notes:read"] });
    tenant.addMember("org-a", "stranger");
    tenant.addMember("org-a", "roamer", { permissions: ["notes:read"] });
    tenant.addMember("org-b", "roamer", { permissions: ["notes:read"] });

    databaseUrl = new URL(Deno.env.get("DATABASE_URL")!);
    await onDatabaseServer(`CREATE DATABASE "${databaseName}"`);
    databaseUrl.pathname = `/${databaseName}`;
    await migrateDatabase(databaseUrl.href);

    app = new Deno.Command(Deno.execPath(), {
      args: ["run", "-P=serve", "main.ts"],
      cwd: import.meta.dirname,
      env: {
        UDIBO_ISSUER: tenant.issuer,
        MCP_RESOURCE_URL: resource,
        DATABASE_URL: databaseUrl.href,
        DENO_SERVE_ADDRESS: "tcp:127.0.0.1:0",
      },
      stdout: "null",
      stderr: "piped",
    }).spawn();
    const listening = listeningPort(app, 10_000);
    appStderr = listening.echoed;
    heldOrigin.relayTo(await listening.port);
  }

  async function tearDown(): Promise<void> {
    await heldOrigin?.close();
    if (app) await stop(app);
    await appStderr;
    await tenantServer?.shutdown();
    await onDatabaseServer(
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
  ) => tenant.issueAccessToken({ clientId, userId, organizationId });

  async function rpc(
    token: string | undefined,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Response> {
    const headers = new Headers({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    });
    if (token) headers.set("authorization", `Bearer ${token}`);
    return await fetch(resource, {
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

  async function callTool(
    token: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const response = await rpc(token, "tools/call", { name, arguments: args });
    assertEquals(response.status, 200);
    const body = await response.json();
    assert(!body.error, JSON.stringify(body.error));
    return JSON.parse(body.result.content[0].text);
  }

  it("challenges a caller with no token toward its resource metadata", async () => {
    const response = await rpc(undefined, "tools/list");
    await response.body?.cancel();
    assertEquals(response.status, 401);
    assertStringIncludes(
      response.headers.get("www-authenticate") ?? "",
      "resource_metadata=",
    );
  });

  it("refuses a token issued for another resource", async () => {
    const response = await rpc(
      await tokenFor("reader", "org-a", "another-api"),
      "tools/list",
    );
    await response.body?.cancel();
    assertEquals(response.status, 401);
  });

  it("refuses a token that names no organization", async () => {
    const response = await rpc(await tokenFor("roamer"), "tools/list");
    await response.body?.cancel();
    assertEquals(response.status, 403);
  });

  it("refuses a member holding no tool's permission", async () => {
    const response = await rpc(await tokenFor("stranger"), "tools/list");
    await response.body?.cancel();
    assertEquals(response.status, 403);
  });

  it("offers each tool only to a caller whose token carries its permission", async () => {
    assertEquals(await toolNames(await tokenFor("reader")), ["team_notes"]);
    assertEquals(await toolNames(await tokenFor("writer", "org-a")), [
      "add_team_note",
      "team_notes",
    ]);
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
});
