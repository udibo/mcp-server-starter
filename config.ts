/**
 * Everything this server reads from the environment, checked once at startup.
 * A start with any value missing or invalid names every one of them in a
 * single `Cannot start:` line on stderr and exits with code 1. The README
 * documents where each value comes from.
 *
 * @module
 */

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

interface Settings {
  issuer: URL;
  resource: URL;
  databaseUrl: string;
}

function read(): Settings {
  const missing: string[] = [];
  const invalid: string[] = [];

  function required(name: string): string {
    const value = Deno.env.get(name);
    if (!value) missing.push(name);
    return value ?? "";
  }

  function httpUrl(
    name: string,
    path: string,
    problem: string,
  ): URL | undefined {
    const value = required(name);
    let url: URL | undefined;
    try {
      url = new URL(value);
    } catch {
      url = undefined;
    }
    const loopback = url !== undefined &&
      (LOOPBACK_HOSTS.includes(url.hostname) ||
        url.hostname.endsWith(".localhost"));
    const valid = url !== undefined &&
      (url.protocol === "https:" || (url.protocol === "http:" && loopback)) &&
      !url.username && !url.password && !url.search && !url.hash &&
      url.pathname === path;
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

  const problems = [...invalid];
  if (missing.length > 0) problems.unshift(`missing ${missing.join(", ")}`);
  if (problems.length > 0) {
    const demo = missing.includes("UDIBO_ISSUER")
      ? " To try this server against a local stand-in tenant, run deno task demo."
      : "";
    console.error(
      `Cannot start: ${problems.join("; ")}. See README.md.${demo}`,
    );
    Deno.exit(1);
  }
  return { issuer: issuer!, resource: resource!, databaseUrl };
}

const { issuer, resource, databaseUrl } = read();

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
export const DATABASE_URL: string = databaseUrl;
