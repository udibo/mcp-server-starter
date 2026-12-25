/**
 * Calls your own API for the person an AI client acts for. The caller's token
 * is bound to this server, so it is never passed on: your tenant trades it for
 * one bound to your API, which names this server as the party acting (RFC 8693)
 * and is bound to a key only this process holds (RFC 9449), so a copy of the
 * token alone calls nothing.
 *
 * @module
 */

import { z } from "zod";

import {
  createDpopProof,
  DirectClient,
  generateDpopKey,
  MemoryTokenStorage,
} from "@udibo/oauth2/client";
import { Secret } from "@udibo/oauth2/server";

import type { ApiConfig } from "./config.ts";

const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN = "urn:ietf:params:oauth:token-type:access_token";
const TIMEOUT_MS = 10_000;

const exchanged = z.object({ access_token: z.string().min(1), token_type: z.literal("DPoP") });
const refused = z.object({ error: z.string() });

/** Reads `path`, relative to `API_RESOURCE_URL`, as the person whose request is being answered. */
export type CallApi = (path: string) => Promise<Response>;

/** A {@linkcode CallApi} for a server with no API configured: every call fails. */
export const NO_API: CallApi = () => Promise.reject(new Error("API_RESOURCE_URL is not set"));

/**
 * Builds what turns one request's access token into its {@linkcode CallApi}.
 * Make one per request: the token is exchanged on the first call, once, and
 * never kept for another request. A call rejects when your tenant refuses the
 * exchange, and resolves with whatever your API answers.
 */
export function apiCaller(issuer: string, api: ApiConfig): (accessToken: Secret) => CallApi {
  const key = generateDpopKey();
  const tenant = new DirectClient({ issuer, clientId: api.clientId, timeoutMs: TIMEOUT_MS });

  async function exchange(accessToken: Secret): Promise<Secret> {
    const { token_endpoint: tokenEndpoint } = await tenant.discover();
    if (!tokenEndpoint) throw new Error("the tenant's metadata names no token endpoint");
    const response = await fetch(tokenEndpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        accept: "application/json",
        authorization: `Basic ${btoa(`${encodeURIComponent(api.clientId)}:${encodeURIComponent(api.clientSecret)}`)}`,
        dpop: await createDpopProof(await key, { method: "POST", url: tokenEndpoint }),
      },
      body: new URLSearchParams({
        grant_type: TOKEN_EXCHANGE,
        subject_token: accessToken.expose(),
        subject_token_type: ACCESS_TOKEN,
        resource: api.resourceUrl,
        scope: "openid",
      }),
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code = refused.safeParse(body).data?.error ?? "no error code";
      throw new Error(`the tenant refused the token exchange: ${response.status} ${code}`);
    }
    const token = exchanged.safeParse(body);
    if (!token.success) throw new Error("the tenant issued no token bound to this server's key");
    return new Secret(token.data.access_token);
  }

  async function connect(accessToken: Secret): Promise<DirectClient> {
    const tokenStorage = new MemoryTokenStorage();
    tokenStorage.set({ accessToken: await exchange(accessToken), tokenType: "DPoP" });
    return new DirectClient({
      issuer,
      clientId: api.clientId,
      dpop: { key: await key },
      tokenStorage,
      timeoutMs: TIMEOUT_MS,
    });
  }

  return (accessToken) => {
    let client: Promise<DirectClient> | undefined;
    return async (path) => {
      client ??= connect(accessToken);
      return await (
        await client
      ).fetch(`${api.resourceUrl.replace(/\/$/, "")}/${path}`, {
        redirect: "error",
        headers: { accept: "application/json" },
      });
    };
  };
}
