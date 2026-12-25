import { describe, expect, it } from "vitest";

import { ConfigError, DEFAULT_PORT, readConfig } from "./config.ts";

const ISSUER_PROBLEM =
  "UDIBO_ISSUER must be your tenant's HTTPS origin, such as https://<tenant-id>.udibo.com (HTTP only on a loopback host)";
const RESOURCE_PROBLEM =
  "MCP_RESOURCE_URL must be this server's HTTPS URL ending in /mcp, such as https://mcp.example.com/mcp (HTTP only on a loopback host)";

function refusal(env: Record<string, string>): string {
  let thrown: unknown;
  try {
    readConfig(env);
  } catch (error) {
    thrown = error;
  }
  expect(thrown, `readConfig accepted ${JSON.stringify(env)}`).toBeInstanceOf(ConfigError);
  return thrown instanceof ConfigError ? thrown.message : "";
}

describe("readConfig", () => {
  it("names every missing setting in one line", () => {
    expect(refusal({})).toBe(
      "Cannot start: missing UDIBO_ISSUER, MCP_RESOURCE_URL, DATABASE_URL. See README.md.",
    );
  });

  it("names each invalid setting alongside the missing ones", () => {
    expect(
      refusal({
        UDIBO_ISSUER: "http://tenant.example.com",
        MCP_RESOURCE_URL: "https://mcp.example.com/other",
        DATABASE_URL: "postgres://nobody@127.0.0.1:9/unused",
      }),
    ).toBe(`Cannot start: ${ISSUER_PROBLEM}; ${RESOURCE_PROBLEM}. See README.md.`);
    expect(
      refusal({
        UDIBO_ISSUER: "https://tenant.example.com/tenant",
        MCP_RESOURCE_URL: "not a url",
      }),
    ).toBe(
      `Cannot start: missing DATABASE_URL; ${ISSUER_PROBLEM}; ${RESOURCE_PROBLEM}. See README.md.`,
    );
    expect(
      refusal({
        UDIBO_ISSUER: "https://user:secret@tenant.example.com",
        MCP_RESOURCE_URL: "https://mcp.example.com/mcp?tenant=a",
        DATABASE_URL: "postgres://nobody@127.0.0.1:9/unused",
      }),
    ).toBe(`Cannot start: ${ISSUER_PROBLEM}; ${RESOURCE_PROBLEM}. See README.md.`);
    expect(
      refusal({
        UDIBO_ISSUER: "https://tenant.example.com",
        MCP_RESOURCE_URL: "https://mcp.example.com/mcp#top",
        DATABASE_URL: "postgres://nobody@127.0.0.1:9/unused",
        PORT: "80000",
      }),
    ).toBe(
      `Cannot start: ${RESOURCE_PROBLEM}; PORT must be a port number from 1 to 65535. See README.md.`,
    );
  });

  it("accepts plain HTTP only on a loopback host", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]", "tenant.localhost"]) {
      const config = readConfig({
        UDIBO_ISSUER: `http://${host}:8000`,
        MCP_RESOURCE_URL: `http://${host}:8010/mcp`,
        DATABASE_URL: "postgres://localhost/mcp_server",
      });
      expect(config.issuer).toBe(`http://${host}:8000`);
    }
    expect(
      refusal({
        UDIBO_ISSUER: "http://10.0.0.5:8000",
        MCP_RESOURCE_URL: "http://mcp.example.com/mcp",
        DATABASE_URL: "postgres://localhost/mcp_server",
      }),
    ).toBe(`Cannot start: ${ISSUER_PROBLEM}; ${RESOURCE_PROBLEM}. See README.md.`);
  });

  it("reports a configuration error for non-HTTP loopback URLs", () => {
    expect(() =>
      readConfig({
        UDIBO_ISSUER: "ftp://localhost",
        MCP_RESOURCE_URL: "https://mcp.example.com/mcp",
        DATABASE_URL: "postgres://localhost/mcp_server",
      }),
    ).toThrow(
      expect.objectContaining({
        name: "ConfigError",
        message: expect.stringContaining("UDIBO_ISSUER"),
      }),
    );
  });

  it("derives the origin, host and metadata URL from the resource URL", () => {
    expect(
      readConfig({
        UDIBO_ISSUER: "https://tenant.udibo.com/",
        MCP_RESOURCE_URL: "https://mcp.example.com/mcp",
        DATABASE_URL: " postgres://db/mcp_server ",
        PORT: "9000",
      }),
    ).toEqual({
      issuer: "https://tenant.udibo.com",
      resourceUrl: "https://mcp.example.com/mcp",
      origin: "https://mcp.example.com",
      host: "mcp.example.com",
      resourceMetadataUrl: "https://mcp.example.com/.well-known/oauth-protected-resource/mcp",
      databaseUrl: "postgres://db/mcp_server",
      api: undefined,
      port: 9000,
    });
  });

  it("reads the API this server calls exactly as registered, and needs all of its settings or none", () => {
    const base = {
      UDIBO_ISSUER: "https://tenant.udibo.com",
      MCP_RESOURCE_URL: "https://mcp.example.com/mcp",
      DATABASE_URL: "postgres://db/mcp_server",
    };
    const api = {
      API_RESOURCE_URL: "https://api.example.com",
      UDIBO_CLIENT_ID: "mcp-server",
      UDIBO_CLIENT_SECRET: "secret",
    };
    expect(readConfig({ ...base, ...api }).api).toEqual({
      resourceUrl: "https://api.example.com",
      clientId: "mcp-server",
      clientSecret: "secret",
    });
    expect(
      readConfig({ ...base, API_RESOURCE_URL: "", UDIBO_CLIENT_ID: " ", UDIBO_CLIENT_SECRET: "" })
        .api,
    ).toBeUndefined();
    for (const [name, value] of Object.entries(api)) {
      const missing = Object.keys(api).filter((other) => other !== name);
      expect(refusal({ ...base, [name]: value })).toBe(
        `Cannot start: missing ${missing.join(", ")}. See README.md.`,
      );
    }
    for (const url of ["http://api.example.com", "https://api.example.com/v1?a=b", "not a url"]) {
      expect(refusal({ ...base, ...api, API_RESOURCE_URL: url })).toContain(
        "API_RESOURCE_URL must be your API's HTTPS URL",
      );
    }
  });

  it("accepts both port boundaries and rejects malformed ports on an otherwise usable configuration", () => {
    const env = {
      UDIBO_ISSUER: "https://tenant.example.com",
      MCP_RESOURCE_URL: "https://mcp.example.com/mcp",
      DATABASE_URL: "postgres://localhost/mcp_server",
    };
    for (const port of [1, 65_535]) {
      expect(readConfig({ ...env, PORT: String(port) }).port).toBe(port);
    }
    for (const port of ["0", "1.5", "65536", "port"]) {
      expect(refusal({ ...env, PORT: port })).toContain("PORT must be a port number");
    }
  });

  it("listens on the default port when PORT is unset or blank", () => {
    const base = {
      UDIBO_ISSUER: "https://tenant.udibo.com",
      MCP_RESOURCE_URL: "https://mcp.example.com/mcp",
      DATABASE_URL: "postgres://db/mcp_server",
    };
    expect(readConfig(base).port).toBe(DEFAULT_PORT);
    expect(readConfig({ ...base, PORT: " " }).port).toBe(DEFAULT_PORT);
  });
});
