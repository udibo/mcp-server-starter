/**
 * The entry `pnpm start` runs: reads the configuration, connects to Postgres,
 * and serves the app on `PORT`. A configuration that cannot start the server
 * prints its one `Cannot start:` line and exits with code 1.
 *
 * @module
 */

import { serve } from "@hono/node-server";

import { createServerApp } from "./app.ts";
import { ConfigError, readConfig } from "./config.ts";
import type { Config } from "./config.ts";
import { connect } from "./db/client.ts";
import { requestTimeoutServerOptions } from "./request-timeout.ts";

function configOrExit(): Config {
  try {
    return readConfig(process.env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    process.stderr.write(`${error.message}\n`);
    return process.exit(1);
  }
}

const config = configOrExit();
const db = connect(config.databaseUrl);
const server = serve(
  {
    fetch: createServerApp(config, db).fetch,
    port: config.port,
    serverOptions: requestTimeoutServerOptions(),
  },
  (info) => {
    process.stdout.write(`Listening on http://localhost:${info.port}\n`);
  },
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close();
    void db.$client.end().finally(() => process.exit(0));
  });
}
