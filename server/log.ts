/**
 * Where the server writes its request log and the failures a caller is not
 * told about. `createServerApp` takes a {@linkcode ServerLog}; tests pass one
 * that keeps what it is given.
 *
 * @module
 */

/** Fields safe to keep in logs: never a token, never a tool's arguments. */
export type LogFields = Record<string, unknown>;

/** The server's two outputs: one line per request, and one per failure it hides from the caller. */
export interface ServerLog {
  request: (line: string) => void;
  error: (message: string, error: unknown, fields?: LogFields) => void;
}

/**
 * The error's root cause: never a wrapping database error's message, which
 * repeats the query and the values it bound.
 */
export function rootCauseOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  let cause: Error = error;
  while (cause.cause instanceof Error) cause = cause.cause;
  return cause.stack ?? `${cause.name}: ${cause.message}`;
}

/** Writes one JSON line to stderr: `message`, `fields` and the error's root cause. */
export function logError(message: string, error: unknown, fields: LogFields = {}): void {
  process.stderr.write(
    `${JSON.stringify({ level: "error", message, ...fields, error: rootCauseOf(error) })}\n`,
  );
}

/** Requests to stdout, failures to stderr as JSON lines. */
export const DEFAULT_LOG: ServerLog = {
  request: (line) => process.stdout.write(`${line}\n`),
  error: logError,
};
