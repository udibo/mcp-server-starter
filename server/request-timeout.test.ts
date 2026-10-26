import { once } from "node:events";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { setTimeout } from "node:timers/promises";

import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { REQUEST_TIMEOUT_MS, requestTimeoutServerOptions } from "./request-timeout.ts";

const BOUND_MS = 400;
const CUT_SLACK_MS = 1_000;

async function trickleBody(
  port: number,
): Promise<{ closed: boolean; elapsedMs: number; received: string }> {
  const socket = connect(port, "127.0.0.1");
  await once(socket, "connect");
  const started = performance.now();
  let received = "";
  let closedAt: number | undefined;
  socket.on("data", (chunk: Buffer) => (received += chunk.toString()));
  socket.on("error", () => undefined);
  socket.on("close", () => (closedAt = performance.now()));
  socket.write(
    `POST / HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\ncontent-type: text/plain\r\ncontent-length: 1000000\r\n\r\n`,
  );
  const deadline = started + BOUND_MS + CUT_SLACK_MS * 2;
  while (!socket.destroyed && performance.now() < deadline) {
    await setTimeout(50);
    if (!socket.destroyed) socket.write("a");
  }
  if (socket.destroyed && closedAt === undefined) await once(socket, "close");
  socket.destroy();
  return {
    closed: closedAt !== undefined,
    elapsedMs: (closedAt ?? performance.now()) - started,
    received,
  };
}

describe("requestTimeoutServerOptions", () => {
  it("bounds a request at 60 seconds by default, headers included", () => {
    expect(REQUEST_TIMEOUT_MS).toBe(60_000);
    expect(requestTimeoutServerOptions()).toStrictEqual({
      requestTimeout: 60_000,
      headersTimeout: 60_000,
      connectionsCheckingInterval: 1_000,
    });
  });

  describe("on a server bounded at 400 ms", () => {
    let server: ServerType;
    let port = 0;

    beforeAll(async () => {
      const app = new Hono();
      app.onError((_error, c) => c.body(null, 500));
      app.post("/", async (c) => c.text(`received ${(await c.req.text()).length} bytes`));
      app.get("/stream", () => {
        let sent = 0;
        return new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              await setTimeout(250);
              controller.enqueue(new TextEncoder().encode(`chunk ${sent}\n`));
              if (++sent === 4) controller.close();
            },
          }),
        );
      });
      server = serve({
        fetch: app.fetch,
        port: 0,
        hostname: "127.0.0.1",
        serverOptions: requestTimeoutServerOptions(BOUND_MS),
      });
      await once(server, "listening");
      port = (server.address() as AddressInfo).port;
    });

    afterAll(async () => {
      if ("closeAllConnections" in server) server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("answers 408 and closes a connection whose body is still arriving when the bound passes", async () => {
      const outcome = await trickleBody(port);

      expect(outcome.closed, "the server still held the connection").toBe(true);
      expect(outcome.received).toMatch(/^HTTP\/1\.1 408 /);
      expect(outcome.elapsedMs).toBeLessThan(BOUND_MS + CUT_SLACK_MS);
    });

    it("serves a request whose body arrives within the bound", async () => {
      const response = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "hello" });

      expect(await response.text()).toBe("received 5 bytes");
    });

    it("lets a response stream for longer than the bound", async () => {
      const response = await fetch(`http://127.0.0.1:${port}/stream`);

      expect(await response.text()).toBe("chunk 0\nchunk 1\nchunk 2\nchunk 3\n");
    });
  });
});
