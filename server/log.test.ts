import { describe, expect, it, vi } from "vitest";

import { DEFAULT_LOG, logError, rootCauseOf } from "./log.ts";

describe("rootCauseOf", () => {
  it("names the innermost cause, never a wrapping error's message", () => {
    const cause = new Error('relation "notes" does not exist');
    const wrapped = new Error("Failed query: select ... params: secret-text", { cause });
    const reported = rootCauseOf(new Error("outer", { cause: wrapped }));
    expect(reported).toContain('relation "notes" does not exist');
    expect(reported).not.toContain("Failed query");
    expect(reported).not.toContain("secret-text");
  });

  it("names a thrown value that is not an Error", () => {
    expect(rootCauseOf("plain")).toBe("plain");
  });

  it("falls back to the name and message of an error without a stack", () => {
    const error = new Error("no stack");
    error.stack = undefined;
    expect(rootCauseOf(error)).toBe("Error: no stack");
  });
});

describe("logError", () => {
  it("writes one JSON line carrying the message, the fields and the root cause", () => {
    using write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    logError("tool call failed", new Error("boom"), { requestId: "r1", tool: "team_notes" });
    expect(write).toHaveBeenCalledTimes(1);
    const line = String(write.mock.calls[0]?.[0]);
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line)).toMatchObject({
      level: "error",
      message: "tool call failed",
      requestId: "r1",
      tool: "team_notes",
    });
    expect(JSON.parse(line).error).toContain("Error: boom");
  });

  it("sends request lines to stdout by default", () => {
    using write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    DEFAULT_LOG.request("--> POST /mcp 200");
    expect(write).toHaveBeenCalledWith("--> POST /mcp 200\n");
  });
});
