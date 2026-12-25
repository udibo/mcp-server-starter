import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";

import { createDpopProof, generateDpopKey } from "@udibo/oauth2/client";
import { Scope, Secret } from "@udibo/oauth2/server";
import {
  generateSigningKey,
  jwtTokenGenerator,
  StaticSigningKeyProvider,
} from "@udibo/oauth2/server/authorization";
import type { SigningKey } from "@udibo/oauth2/server/authorization";
import { createFakeTenant } from "@udibo/oauth2/testing";
import type { FakeTenant } from "@udibo/oauth2/testing";

import { createTasksApi } from "../test/api.ts";
import { serveOnLoopback } from "../test/serve.ts";
import type { LoopbackFetch, Served } from "../test/serve.ts";
import { apiCaller, NO_API } from "./api-client.ts";
import { createServerApp } from "./app.ts";
import { readConfig } from "./config.ts";
import { connect } from "./db/client.ts";
import type { Database } from "./db/client.ts";
import { rootCauseOf } from "./log.ts";
import { openTasks as openTasksTool } from "./tools/open-tasks.ts";

const CLIENT_ID = "ai-client";
const SERVER_CLIENT_ID = "mcp-server";
const SERVER_CLIENT_SECRET = "a secret:with%reserved+characters";
const PERMISSION = "tasks:read";
const TASK = { id: "task-a", title: "Renew the lease" };

interface Exchange {
  accept: string;
  authorization: string;
  proof: string;
  form: Record<string, string>;
}

interface ApiCall {
  accept: string;
  authorization: string;
  proof: string;
}

function thumbprintInput(proof: string): { x: string; y: string; htu: string; htm: string } {
  const [header = "", payload = ""] = proof.split(".");
  const read = (part: string) =>
    JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  const jwk = read(header).jwk as { x: string; y: string };
  const { htu, htm } = read(payload) as { htu: string; htm: string };
  return { x: jwk.x, y: jwk.y, htu, htm };
}

async function thumbprintOf(proof: string): Promise<string> {
  const { x, y } = thumbprintInput(proof);
  const canonical = JSON.stringify({ crv: "P-256", kty: "EC", x, y });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Buffer.from(digest).toString("base64url");
}

describe("calling your own API for the person asking", () => {
  let tenant: FakeTenant;
  let tenantServer: Served;
  let apiServer: Served;
  let mcp: Served;
  let withoutApi: Served;
  let db: Database;
  let signingKey: SigningKey;
  let tokenPath = "";
  let jwksPath = "";
  let apiUrl = "";
  let answerExchange: (exchange: Exchange) => Promise<Response>;
  const exchanges: Exchange[] = [];
  const apiCalls: ApiCall[] = [];
  const errors: string[] = [];

  async function issueForApi(
    exchange: Exchange,
    overrides: { actor?: string; bound?: boolean } = {},
  ): Promise<string> {
    const generator = jwtTokenGenerator({
      signingKeys: new StaticSigningKeyProvider([signingKey]),
      issuer: tenant.issuer,
      userClaims: () => ({
        username: "reader",
        permissions: [PERMISSION],
        org_id: "org-a",
        org_slug: "a",
        org_roles: [],
      }),
    });
    const actor = overrides.actor ?? SERVER_CLIENT_ID;
    const token = await generator.generateAccessToken({
      client: { id: SERVER_CLIENT_ID },
      user: { id: "reader" },
      scope: new Scope(exchange.form.scope ?? ""),
      expiresAt: new Date(Date.now() + 60_000),
      resource: exchange.form.resource,
      extensions: {
        actor: { sub: actor, client_id: actor },
        ...(overrides.bound === false
          ? {}
          : { confirmation: { jkt: await thumbprintOf(exchange.proof) } }),
      },
    });
    return typeof token === "string" ? token : token.expose();
  }

  const issue = async (exchange: Exchange): Promise<Response> =>
    Response.json({ access_token: await issueForApi(exchange), token_type: "DPoP" });

  beforeAll(async () => {
    signingKey = await generateSigningKey();
    tenantServer = await serveOnLoopback(async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === tokenPath && request.method === "POST") {
        const form = new URLSearchParams(await request.text());
        const exchange = {
          accept: request.headers.get("accept") ?? "",
          authorization: request.headers.get("authorization") ?? "",
          proof: request.headers.get("dpop") ?? "",
          form: Object.fromEntries(form),
        };
        exchanges.push(exchange);
        return await answerExchange(exchange);
      }
      const response = await tenant.fetch(request);
      if (pathname !== jwksPath) return response;
      const { keys } = (await response.json()) as { keys: unknown[] };
      return Response.json({ keys: [...keys, signingKey.publicJwk] });
    });
    tenant = await createFakeTenant({ issuer: tenantServer.origin });
    const discovery = (await (
      await tenant.fetch(new Request(`${tenant.issuer}/.well-known/openid-configuration`))
    ).json()) as { jwks_uri: string; token_endpoint: string };
    jwksPath = new URL(discovery.jwks_uri).pathname;
    tokenPath = new URL(discovery.token_endpoint).pathname;

    let api: LoopbackFetch = () => new Response("starting", { status: 503 });
    apiServer = await serveOnLoopback((request, env) => {
      apiCalls.push({
        accept: request.headers.get("accept") ?? "",
        authorization: request.headers.get("authorization") ?? "",
        proof: request.headers.get("dpop") ?? "",
      });
      return api(request, env);
    });
    apiUrl = `${apiServer.origin}/v1`;
    api = createTasksApi({
      issuer: tenant.issuer,
      resourceUrl: apiUrl,
      mcpServerClientId: SERVER_CLIENT_ID,
      tasks: new Map([["org-a", [TASK]]]),
    }).fetch;

    db = connect(inject("templateDatabaseUrl"));
    const serveMcp = async (env: Record<string, string>): Promise<Served> => {
      let handler: LoopbackFetch = () => new Response("starting", { status: 503 });
      const served = await serveOnLoopback((request, bindings) => handler(request, bindings));
      const resource = `${served.origin}/mcp`;
      await tenant.addClient({
        id: `${CLIENT_ID}-${served.port}`,
        redirectUris: ["http://127.0.0.1/callback"],
        accessTokenFormat: "jwt",
        audience: resource,
      });
      handler = createServerApp(
        readConfig({
          UDIBO_ISSUER: tenant.issuer,
          MCP_RESOURCE_URL: resource,
          DATABASE_URL: inject("templateDatabaseUrl"),
          ...env,
        }),
        db,
        {
          request: () => undefined,
          error: (_message, error) => errors.push(rootCauseOf(error)),
        },
      ).fetch;
      return served;
    };
    mcp = await serveMcp({
      API_RESOURCE_URL: apiUrl,
      UDIBO_CLIENT_ID: SERVER_CLIENT_ID,
      UDIBO_CLIENT_SECRET: SERVER_CLIENT_SECRET,
    });
    withoutApi = await serveMcp({});
    await tenant.addUser({ id: "reader", username: "reader" });
    tenant.addOrganization({ id: "org-a", slug: "a" });
    tenant.addMember("org-a", "reader", { permissions: [PERMISSION, "notes:read"] });
  });

  beforeEach(() => {
    exchanges.length = 0;
    apiCalls.length = 0;
    errors.length = 0;
    answerExchange = issue;
  });

  afterAll(async () => {
    await mcp?.close();
    await withoutApi?.close();
    await apiServer?.close();
    await tenantServer?.close();
    await db?.$client.end();
  });

  const tokenFor = (server: Served) =>
    tenant.issueAccessToken({
      clientId: `${CLIENT_ID}-${server.port}`,
      userId: "reader",
      organizationId: "org-a",
    });

  async function rpc(server: Served, token: string, method: string, params = {}) {
    const response = await fetch(`${server.origin}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { result: Record<string, unknown> }).result;
  }

  const openTasks = (token: string) => rpc(mcp, token, "tools/call", { name: "open_tasks" });

  async function toolNames(server: Served): Promise<string[]> {
    const { tools } = await rpc(server, await tokenFor(server), "tools/list");
    return (tools as { name: string }[]).map((tool) => tool.name).sort();
  }

  it("answers open_tasks with the API's tasks for the caller's organization", async () => {
    expect(await openTasks(await tokenFor(mcp))).toMatchObject({
      structuredContent: { tasks: [TASK] },
    });
  });

  it("exchanges the caller's token as this server's application, for the API alone", async () => {
    const token = await tokenFor(mcp);
    await openTasks(token);

    expect(exchanges).toHaveLength(1);
    const [exchange] = exchanges;
    expect(exchange?.form).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: token,
      subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
      resource: apiUrl,
      scope: "openid",
    });
    const credentials = atob(exchange?.authorization.replace(/^Basic /, "") ?? "").split(":");
    expect(credentials.map(decodeURIComponent)).toEqual([SERVER_CLIENT_ID, SERVER_CLIENT_SECRET]);
    expect(exchange?.accept).toBe("application/json");
    expect(thumbprintInput(exchange?.proof ?? "")).toMatchObject({
      htm: "POST",
      htu: `${tenantServer.origin}${tokenPath}`,
    });
  });

  it("never sends the caller's own token to the API, and proves the key on each call", async () => {
    const token = await tokenFor(mcp);
    await openTasks(token);

    expect(apiCalls).toHaveLength(1);
    const [call] = apiCalls;
    expect(call?.authorization).toMatch(/^DPoP /);
    expect(call?.authorization).not.toContain(token);
    expect(call?.accept).toBe("application/json");
    expect(thumbprintInput(call?.proof ?? "")).toMatchObject({
      htm: "GET",
      htu: `${apiUrl}/tasks`,
    });
    expect(await thumbprintOf(call?.proof ?? "")).toBe(
      await thumbprintOf(exchanges[0]?.proof ?? ""),
    );
  });

  it("gives a token copied off the wire no use without the key", async () => {
    await openTasks(await tokenFor(mcp));
    const stolen = apiCalls[0]?.authorization.replace(/^DPoP /, "") ?? "";
    const replayedProof = apiCalls[0]?.proof ?? "";
    const thief = await generateDpopKey();
    const thiefProof = await createDpopProof(thief, {
      method: "GET",
      url: `${apiUrl}/tasks`,
      accessToken: stolen,
    });
    const attempts: Record<string, Record<string, string>> = {
      "as a bearer token": { authorization: `Bearer ${stolen}` },
      "with no proof": { authorization: `DPoP ${stolen}` },
      "with another key's proof": { authorization: `DPoP ${stolen}`, dpop: thiefProof },
      "with the proof it was sent with": { authorization: `DPoP ${stolen}`, dpop: replayedProof },
    };
    for (const [attempt, headers] of Object.entries(attempts)) {
      const response = await fetch(`${apiUrl}/tasks`, { headers });
      await response.body?.cancel();
      expect(response.status, attempt).toBe(401);
    }
  });

  it("has the stand-in API refuse a party other than this server, and a token bound to no key", async () => {
    answerExchange = async (exchange) =>
      Response.json({
        access_token: await issueForApi(exchange, { actor: "another-server" }),
        token_type: "DPoP",
      });
    expect(await openTasks(await tokenFor(mcp))).toMatchObject({ isError: true });
    expect(errors.join()).toContain("the API answered GET tasks with 403");

    await openTasks(await tokenFor(mcp));
    const unbound = await issueForApi(exchanges[0]!, { bound: false });
    const response = await fetch(`${apiUrl}/tasks`, {
      headers: { authorization: `Bearer ${unbound}` },
    });
    await response.body?.cancel();
    expect(response.status).toBe(403);
  });

  it("exchanges once for all of a request's calls, and again for the next request", async () => {
    const callApiFor = apiCaller(tenant.issuer, {
      resourceUrl: `${apiUrl}/`,
      clientId: SERVER_CLIENT_ID,
      clientSecret: SERVER_CLIENT_SECRET,
    });
    answerExchange = async (exchange) =>
      await issue({ ...exchange, form: { ...exchange.form, resource: apiUrl } });
    const token = new Secret(await tokenFor(mcp));
    const first = callApiFor(token);
    const answers = await Promise.all([first("tasks"), first("tasks")]);
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(exchanges).toHaveLength(1);
    expect((await callApiFor(token)("tasks")).status).toBe(200);
    expect(exchanges).toHaveLength(2);
  });

  it("fails the tool without calling the API when the tenant refuses, logging the reason and no token", async () => {
    const token = await tokenFor(mcp);
    for (const [answer, reason] of [
      [
        () => Response.json({ error: "invalid_grant", error_description: token }, { status: 400 }),
        "the tenant refused the token exchange: 400 invalid_grant",
      ],
      [
        () => new Response("<p>down</p>", { status: 502 }),
        "the tenant refused the token exchange: 502 no error code",
      ],
      [
        () => Response.json({ access_token: "unbound", token_type: "Bearer" }),
        "the tenant issued no token bound to this server's key",
      ],
    ] as const) {
      errors.length = 0;
      answerExchange = () => Promise.resolve(answer());
      const result = await openTasks(token);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("The tool failed. Reference: ");
      expect(errors.join()).toContain(reason);
      expect(errors.join()).not.toContain(token);
    }
    expect(apiCalls).toEqual([]);
  });

  it("follows no redirect with the caller's token, its secret or the exchanged token", async () => {
    const received: string[] = [];
    const elsewhere = await serveOnLoopback((request) => {
      received.push(`${request.method} ${new URL(request.url).pathname}`);
      return Response.json({ tasks: [] });
    });
    const redirect = () =>
      new Response(null, { status: 307, headers: { location: `${elsewhere.origin}/taken` } });
    const redirectingApi = await serveOnLoopback(redirect);
    try {
      answerExchange = () => Promise.resolve(redirect());
      expect(await openTasks(await tokenFor(mcp))).toMatchObject({ isError: true });
      expect(apiCalls).toEqual([]);

      answerExchange = issue;
      const callApiFor = apiCaller(tenant.issuer, {
        resourceUrl: redirectingApi.origin,
        clientId: SERVER_CLIENT_ID,
        clientSecret: SERVER_CLIENT_SECRET,
      });
      await expect(callApiFor(new Secret(await tokenFor(mcp)))("tasks")).rejects.toThrow(
        "fetch failed",
      );
      expect(exchanges).toHaveLength(2);
      expect(received).toEqual([]);
    } finally {
      await redirectingApi.close();
      await elsewhere.close();
    }
  });

  it("fails before sending the caller's token when the tenant names no token endpoint", async () => {
    let requests = 0;
    const incomplete = await serveOnLoopback(async (request) => {
      requests++;
      const metadata = (await (await tenant.fetch(request)).json()) as Record<string, unknown>;
      return Response.json({ ...metadata, issuer: incomplete.origin, token_endpoint: undefined });
    });
    try {
      const callApiFor = apiCaller(incomplete.origin, {
        resourceUrl: apiUrl,
        clientId: SERVER_CLIENT_ID,
        clientSecret: SERVER_CLIENT_SECRET,
      });
      await expect(callApiFor(new Secret(await tokenFor(mcp)))("tasks")).rejects.toThrow(
        "the tenant's metadata names no token endpoint",
      );
      expect(requests).toBe(1);
    } finally {
      await incomplete.close();
    }
  });

  it("fails open_tasks with the status alone when the API answers with no body", async () => {
    await expect(
      openTasksTool.handler(
        {
          db,
          organizationId: "org-a",
          userId: "reader",
          clientId: CLIENT_ID,
          callApi: () => Promise.resolve(new Response(null, { status: 503 })),
          requestId: "request-a",
          log: { request: () => undefined, error: () => undefined },
        },
        {},
      ),
    ).rejects.toThrow("the API answered GET tasks with 503");
  });

  it("offers open_tasks only when an API is configured", async () => {
    expect(await toolNames(mcp)).toEqual(["open_tasks", "team_notes"]);
    expect(await toolNames(withoutApi)).toEqual(["team_notes"]);
    await expect(NO_API("tasks")).rejects.toThrow("API_RESOURCE_URL is not set");
  });

  it("describes open_tasks and its effects to an MCP client", async () => {
    const { tools } = await rpc(mcp, await tokenFor(mcp), "tools/list");
    expect(tools).toContainEqual(
      expect.objectContaining({
        name: "open_tasks",
        title: expect.stringMatching(/\S/),
        description: expect.stringMatching(/\S/),
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      }),
    );
  });
});
