/**
 * Bounds how long a client may take to send a request, so a slow client cannot
 * hold a connection open by trickling its headers or body.
 *
 * @module
 */

/** The longest a client may take to send one whole request, headers and body, before the server answers 408 and closes the connection. */
export const REQUEST_TIMEOUT_MS = 60_000;

/** The Node server options {@linkcode requestTimeoutServerOptions} returns. */
export interface RequestTimeoutServerOptions {
  requestTimeout: number;
  headersTimeout: number;
  connectionsCheckingInterval: number;
}

/**
 * Node server options that answer 408 and close a connection whose request is
 * not fully received within `timeoutMs` of its first byte. Pass them as
 * `serverOptions` to `@hono/node-server`'s `serve`, or as
 * `customNodeServer: { serverOptions }` to `createHonoServer`. A response may
 * still stream for as long as it needs.
 */
export function requestTimeoutServerOptions(
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): RequestTimeoutServerOptions {
  return {
    requestTimeout: timeoutMs,
    headersTimeout: timeoutMs,
    connectionsCheckingInterval: Math.min(1_000, Math.ceil(timeoutMs / 10)),
  };
}
