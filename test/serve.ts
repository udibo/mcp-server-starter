/**
 * Serves a fetch handler on an OS-assigned loopback port for a test, so every
 * call crosses a real socket with a real `Host` header.
 *
 * @module
 */

import type { AddressInfo } from "node:net";

import { serve } from "@hono/node-server";

/** A handler served on `127.0.0.1`. */
export interface Served {
  /** `http://127.0.0.1:<port>`. */
  origin: string;
  port: number;
  close(): Promise<void>;
}

/** Serves `fetch` on `127.0.0.1` at a port the OS picks. Close it in `afterAll`. */
export async function serveOnLoopback(
  fetch: (request: Request) => Response | Promise<Response>,
): Promise<Served> {
  const { promise, resolve } = Promise.withResolvers<AddressInfo>();
  const server = serve({ fetch, port: 0, hostname: "127.0.0.1" }, resolve);
  const { port } = await promise;
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise<void>((done) => {
        if ("closeAllConnections" in server) server.closeAllConnections();
        server.close(() => done());
      }),
  };
}
