import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "mcp-server-server",
    environment: "node",
    include: ["server/**/*.test.ts"],
    globalSetup: ["./test/database.ts"],
    unstubEnvs: true,
    unstubGlobals: true,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
