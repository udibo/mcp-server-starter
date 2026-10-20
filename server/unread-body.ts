/**
 * Keeps a connection usable for the client's next request after the server
 * answers one without reading its body.
 *
 * @module
 */

import { IncomingMessage } from "node:http";
import { setTimeout } from "node:timers/promises";

import type { MiddlewareHandler } from "hono";

/** The largest unread request body the server takes in and discards before answering. */
export const MAX_UNREAD_BODY_BYTES = 64 * 1024 * 1024;

/** How long the server waits for the rest of an unread body before it answers anyway. */
export const MAX_UNREAD_BODY_WAIT_MS = 3000;

/** Bounds for {@linkcode receiveUnreadBody}; each defaults to the constant of the same name. */
export interface UnreadBodyOptions {
  maxBytes?: number;
  maxWaitMs?: number;
}

type Discarded = "received" | "gave-up";

function nodeRequestOf(env: unknown): IncomingMessage | undefined {
  if (typeof env !== "object" || env === null || !("incoming" in env)) return undefined;
  return env.incoming instanceof IncomingMessage ? env.incoming : undefined;
}

async function discardAll(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  giveUp: () => void,
): Promise<Discarded> {
  const stopAt = Math.max(maxBytes, MAX_UNREAD_BODY_BYTES);
  let received = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      received += chunk.value.byteLength;
      if (received > maxBytes) giveUp();
      if (received > stopAt) return "gave-up";
    }
    return "received";
  } catch {
    return "gave-up";
  } finally {
    reader.releaseLock();
  }
}

async function discard(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  maxWaitMs: number,
): Promise<Discarded> {
  const gaveUp = Promise.withResolvers<Discarded>();
  const stop = new AbortController();
  try {
    return await Promise.race([
      discardAll(body.getReader(), maxBytes, () => gaveUp.resolve("gave-up")),
      gaveUp.promise,
      setTimeout(maxWaitMs, "gave-up" as const, { signal: stop.signal }),
    ]);
  } finally {
    stop.abort();
  }
}

/**
 * Middleware for an answer that goes out before its request has fully
 * arrived, such as a refusal by size, token, origin or route. It first takes
 * in the rest of the body and discards it, so the connection stays open for
 * the client's next request. A body declared over `maxBytes` it never
 * touches, leaving `@hono/node-server` to drain it as if this middleware were
 * absent. A body found to run past `maxBytes`, or still arriving after
 * `maxWaitMs`, it answers anyway and goes on discarding, up to
 * {@linkcode MAX_UNREAD_BODY_BYTES} as the adapter would, so a body that ends
 * shortly after keeps the connection. A body the app read part of cannot be
 * finished, so that answer carries `Connection: close`. Register it before
 * every other middleware and route. It acts only on requests served by
 * `@hono/node-server`; under `app.request()` it does nothing.
 */
export function receiveUnreadBody(options: UnreadBodyOptions = {}): MiddlewareHandler {
  const maxBytes = options.maxBytes ?? MAX_UNREAD_BODY_BYTES;
  const maxWaitMs = options.maxWaitMs ?? MAX_UNREAD_BODY_WAIT_MS;
  return async (c, next) => {
    await next();
    const incoming = nodeRequestOf(c.env);
    if (incoming === undefined || incoming.complete) return;
    if (Number(incoming.headers["content-length"] ?? 0) > maxBytes) return;
    const body = c.req.raw.body;
    if (body === null) return;
    if (body.locked) {
      c.header("Connection", "close");
      return;
    }
    const discarded = await discard(body, maxBytes, maxWaitMs);
    if (discarded === "received" && !incoming.complete) c.header("Connection", "close");
  };
}
