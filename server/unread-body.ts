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

/** How long the server waits for the rest of an unread body before it answers anyway, saying it will close the connection. */
export const MAX_UNREAD_BODY_WAIT_MS = 3000;

/** Bounds for {@linkcode receiveUnreadBody}; each defaults to the constant of the same name. */
export interface UnreadBodyOptions {
  maxBytes?: number;
  maxWaitMs?: number;
}

type Discarded = "received" | "over-limit" | "stopped" | "timed-out" | "failed";

function nodeRequestOf(env: unknown): IncomingMessage | undefined {
  if (typeof env !== "object" || env === null || !("incoming" in env)) return undefined;
  return env.incoming instanceof IncomingMessage ? env.incoming : undefined;
}

async function discardAll(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  overLimit: () => void,
): Promise<Discarded> {
  const stopAt = Math.max(maxBytes, MAX_UNREAD_BODY_BYTES);
  let received = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      received += chunk.value.byteLength;
      if (received > stopAt) return "stopped";
      if (received > maxBytes) overLimit();
    }
    return "received";
  } catch {
    return "failed";
  } finally {
    reader.releaseLock();
  }
}

async function discard(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  maxWaitMs: number,
): Promise<Discarded> {
  const overLimit = Promise.withResolvers<Discarded>();
  const stop = new AbortController();
  try {
    return await Promise.race([
      discardAll(body.getReader(), maxBytes, () => overLimit.resolve("over-limit")),
      overLimit.promise,
      setTimeout(maxWaitMs, "timed-out" as const, { signal: stop.signal }),
    ]);
  } finally {
    stop.abort();
  }
}

/**
 * Middleware for an answer that goes out before its request has fully
 * arrived, such as a refusal by size, token, origin or route. It first takes
 * in the rest of the body and discards it, so the connection stays open for
 * the client's next request. It discards the body the connection carries,
 * even when the app replaced `c.req.raw`. A body declared over `maxBytes` it
 * never touches, leaving `@hono/node-server` to drain it as if this
 * middleware were absent. A body found to run past a `maxBytes` under
 * {@linkcode MAX_UNREAD_BODY_BYTES} it answers at once and goes on
 * discarding, up to that cap, as the adapter would. A body that runs past the
 * cap itself, a body still arriving after `maxWaitMs`, and one the app read
 * part of get their answer with `Connection: close`: the adapter closes a
 * connection whose body has not ended 500 ms after the answer, so a promise to
 * keep it would fail the client's next request. Register it before every
 * other middleware and route. It acts only on requests served by
 * `@hono/node-server`; under `app.request()` it does nothing.
 */
export function receiveUnreadBody(options: UnreadBodyOptions = {}): MiddlewareHandler {
  const maxBytes = options.maxBytes ?? MAX_UNREAD_BODY_BYTES;
  const maxWaitMs = options.maxWaitMs ?? MAX_UNREAD_BODY_WAIT_MS;
  return async (c, next) => {
    const request = c.req.raw;
    await next();
    const incoming = nodeRequestOf(c.env);
    if (incoming === undefined || incoming.complete) return;
    if (Number(incoming.headers["content-length"] ?? 0) > maxBytes) return;
    const body = request.body;
    if (body === null) return;
    if (body.locked) {
      c.header("Connection", "close");
      return;
    }
    const discarded = await discard(body, maxBytes, maxWaitMs);
    if (discarded !== "over-limit" && !incoming.complete) c.header("Connection", "close");
  };
}
