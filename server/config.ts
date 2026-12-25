/**
 * Everything this server reads from its environment, checked once at startup.
 * A start with any value missing or invalid names every one of them in one
 * `Cannot start:` line on stderr and exits with code 1. The README says where
 * each value comes from.
 *
 * @module
 */

/** The port `pnpm start` listens on when `PORT` is unset. */
export const DEFAULT_PORT = 8010;

/** Where this server publishes its RFC 9728 protected resource metadata. */
export const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource/mcp";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Your own API, and the application this server calls it as. */
export interface ApiConfig {
  /** `API_RESOURCE_URL`: the API's identifier under Your APIs, and the URL its paths follow. */
  resourceUrl: string;
  /** `UDIBO_CLIENT_ID`: the confidential application that exchanges callers' tokens. */
  clientId: string;
  /** `UDIBO_CLIENT_SECRET`: that application's secret. */
  clientSecret: string;
}

/** This server's configuration, read by {@linkcode readConfig}. */
export interface Config {
  /** `UDIBO_ISSUER`: your tenant's origin, the only issuer whose tokens this server accepts. */
  issuer: string;
  /** `MCP_RESOURCE_URL`: this server's canonical URL ending in `/mcp`, and its tokens' audience. */
  resourceUrl: string;
  /** The origin of `MCP_RESOURCE_URL`: the only `Origin` header `/mcp` accepts. */
  origin: string;
  /** The host of `MCP_RESOURCE_URL`: the only `Host` header any path but the probes accepts. */
  host: string;
  /** Where the protected resource metadata is served, on this server's origin. */
  resourceMetadataUrl: string;
  /** `DATABASE_URL`: the Postgres this server keeps its customers' notes in. */
  databaseUrl: string;
  /** Your own API, or `undefined` when no `API_RESOURCE_URL` is set and no tool calls one. */
  api: ApiConfig | undefined;
  /** `PORT`: where `pnpm start` listens. */
  port: number;
}

/** A configuration that cannot start the server; its message is the whole `Cannot start:` line. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

function isLoopback(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname) || hostname.endsWith(".localhost");
}

/**
 * Reads and checks this server's configuration from `env`.
 *
 * @throws ConfigError naming every missing and every invalid value at once
 */
export function readConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const missing: string[] = [];
  const invalid: string[] = [];

  function required(name: string): string {
    const value = env[name]?.trim() ?? "";
    if (!value) missing.push(name);
    return value;
  }

  function optional(name: string): string {
    return env[name]?.trim() ?? "";
  }

  function httpUrl(name: string, path: string | undefined, problem: string): URL | undefined {
    const value = required(name);
    const url = URL.parse(value);
    const valid =
      url !== null &&
      (url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname))) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (path === undefined || url.pathname === path);
    if (value && !valid) invalid.push(`${name} must be ${problem}`);
    return valid ? url : undefined;
  }

  const issuer = httpUrl(
    "UDIBO_ISSUER",
    "/",
    "your tenant's HTTPS origin, such as https://<tenant-id>.udibo.com (HTTP only on a loopback host)",
  );
  const resource = httpUrl(
    "MCP_RESOURCE_URL",
    "/mcp",
    "this server's HTTPS URL ending in /mcp, such as https://mcp.example.com/mcp (HTTP only on a loopback host)",
  );
  const databaseUrl = required("DATABASE_URL");
  const usesApi = ["API_RESOURCE_URL", "UDIBO_CLIENT_ID", "UDIBO_CLIENT_SECRET"].some(optional);
  if (usesApi) {
    httpUrl(
      "API_RESOURCE_URL",
      undefined,
      "your API's HTTPS URL, as registered under Your APIs, such as https://api.example.com/v1 (HTTP only on a loopback host)",
    );
  }
  const api = usesApi
    ? {
        resourceUrl: optional("API_RESOURCE_URL"),
        clientId: required("UDIBO_CLIENT_ID"),
        clientSecret: required("UDIBO_CLIENT_SECRET"),
      }
    : undefined;
  const portValue = env.PORT?.trim() ?? "";
  const port = portValue === "" ? DEFAULT_PORT : Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    invalid.push(`PORT must be a port number from 1 to 65535`);
  }

  const problems = [...invalid];
  if (missing.length > 0) problems.unshift(`missing ${missing.join(", ")}`);
  if (problems.length > 0 || !issuer || !resource) {
    throw new ConfigError(`Cannot start: ${problems.join("; ")}. See README.md.`);
  }
  return {
    issuer: issuer.origin,
    resourceUrl: resource.href,
    origin: resource.origin,
    host: resource.host,
    resourceMetadataUrl: `${resource.origin}${RESOURCE_METADATA_PATH}`,
    databaseUrl,
    api,
    port,
  };
}
