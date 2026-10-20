import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const INHERITED = ["PATH", "HOME", "TMPDIR", "SYSTEMROOT"] as const;

async function start(env: Record<string, string>): Promise<{ code: number; stderr: string }> {
  const inherited = Object.fromEntries(
    INHERITED.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
  try {
    await execFileAsync(process.execPath, ["server/index.ts"], {
      cwd: ROOT,
      env: { ...inherited, ...env },
      timeout: 20_000,
    });
    return { code: 0, stderr: "" };
  } catch (error) {
    const failure = error as { code?: number; stderr?: string };
    return { code: failure.code ?? -1, stderr: failure.stderr ?? "" };
  }
}

function reported(stderr: string): string[] {
  return stderr.split("\n").filter((line) => line.startsWith("Cannot start:"));
}

describe("starting the server", () => {
  it("names every missing setting in one line, with no stack trace", async () => {
    const { code, stderr } = await start({});
    expect(code).toBe(1);
    expect(reported(stderr)).toEqual([
      "Cannot start: missing UDIBO_ISSUER, MCP_RESOURCE_URL, DATABASE_URL. See README.md.",
    ]);
    expect(stderr).not.toMatch(/^\s+at /m);
  });

  it("names an invalid setting the same way", async () => {
    const { code, stderr } = await start({
      UDIBO_ISSUER: "https://tenant.example.com",
      MCP_RESOURCE_URL: "https://mcp.example.com/mcp",
      DATABASE_URL: "postgres://nobody@127.0.0.1:9/unused",
      PORT: "not-a-port",
    });
    expect(code).toBe(1);
    expect(reported(stderr)).toEqual([
      "Cannot start: PORT must be a port number from 1 to 65535. See README.md.",
    ]);
    expect(stderr).not.toMatch(/^\s+at /m);
  });
});
