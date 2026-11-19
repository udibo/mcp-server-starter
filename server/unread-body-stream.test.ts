import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { setTimeout } from "node:timers/promises";

import { Hono } from "hono";
import { expect, it, vi } from "vitest";

import { MAX_UNREAD_BODY_BYTES, receiveUnreadBody } from "./unread-body.ts";

vi.mock("node:timers/promises", { spy: true });

function serve(body: ReadableStream<Uint8Array>, maxBytes: number, length?: number) {
  const incoming = new IncomingMessage(new Socket());
  if (length !== undefined) incoming.headers["content-length"] = String(length);
  const app = new Hono();
  app.use(receiveUnreadBody({ maxBytes, maxWaitMs: 100 }));
  app.post("/", (c) => c.text("ok"));
  const request = new Request("http://localhost", {
    method: "POST",
    body,
    duplex: "half",
  } as RequestInit);
  return app.fetch(request, { incoming });
}

it("reads through the exact declared limit, releases the reader and cancels its pending timer", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(1, 2, 3));
      controller.close();
    },
  });
  const response = await serve(body, 3, 3);
  expect(response.headers.get("connection")).toBe("close");
  expect(body.locked).toBe(false);
  expect(vi.mocked(setTimeout).mock.lastCall?.[2]?.signal?.aborted).toBe(true);
});

it("continues reading at the absolute cap and releases the reader at the end of the stream", async () => {
  const chunk = new Uint8Array(1024 * 1024);
  let remaining = MAX_UNREAD_BODY_BYTES;
  let reachedEnd = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (remaining === 0) {
          reachedEnd = true;
          controller.close();
        } else {
          controller.enqueue(chunk);
          remaining -= chunk.byteLength;
        }
      },
    },
    { highWaterMark: 0 },
  );
  await serve(body, MAX_UNREAD_BODY_BYTES);
  expect(reachedEnd).toBe(true);
  expect(body.locked).toBe(false);
});

it("releases a failed reader and returns the route response", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error("stream closed"));
    },
  });
  const response = await serve(body, 8);
  expect([response.status, await response.text(), response.headers.get("connection")]).toEqual([
    200,
    "ok",
    "close",
  ]);
  expect(body.locked).toBe(false);
});

it.each([null, undefined])("allows fetch without Node bindings (%s)", async (env) => {
  const app = new Hono();
  app.use(receiveUnreadBody());
  app.get("/", (c) => c.text("ok"));
  const response = await app.fetch(new Request("http://localhost"), env);
  expect([response.status, await response.text()]).toEqual([200, "ok"]);
});
