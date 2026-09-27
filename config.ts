function requiredEnv(name: string, source = "See README.md."): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`${name} is required. ${source}`);
  return value;
}

function httpUrl(name: string, source?: string): URL {
  const url = new URL(requiredEnv(name, source));
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.hostname.endsWith(".localhost");
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username || url.password || url.search || url.hash
  ) {
    throw new Error(
      `${name} must be an HTTPS URL (HTTP loopback for development).`,
    );
  }
  return url;
}

const issuer = httpUrl(
  "UDIBO_ISSUER",
  "Set it to your Udibo Identity tenant's origin (see README.md), or run `deno task demo` to try this server against a local stand-in tenant.",
);
if (issuer.pathname !== "/") throw new Error("UDIBO_ISSUER must be an origin.");

const resource = httpUrl("MCP_RESOURCE_URL");
if (resource.pathname !== "/mcp") {
  throw new Error("MCP_RESOURCE_URL must end in /mcp.");
}

export const UDIBO_ISSUER: string = issuer.origin;
export const MCP_RESOURCE_URL: string = resource.href;
export const MCP_ORIGIN: string = resource.origin;
export const MCP_HOST: string = resource.host;
export const RESOURCE_METADATA_PATH =
  "/.well-known/oauth-protected-resource/mcp";
export const RESOURCE_METADATA_URL: string =
  `${MCP_ORIGIN}${RESOURCE_METADATA_PATH}`;

/**
 * The Postgres database this server keeps its customers' data in. `compose.yaml`
 * runs one locally; apply the schema with `deno task db:migrate` before first
 * start.
 */
export const DATABASE_URL: string = requiredEnv("DATABASE_URL");
