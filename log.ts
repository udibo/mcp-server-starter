/**
 * Writes one JSON line to stderr for a failure the caller is not told about.
 * The line carries `fields` and the error's root cause — never a wrapping
 * database error's message, which repeats the query and the values it bound.
 * Pass only fields safe to keep in logs: no tokens, no tool arguments.
 */
export function logError(
  message: string,
  error: unknown,
  fields: Record<string, unknown> = {},
): void {
  console.error(JSON.stringify({
    level: "error",
    message,
    ...fields,
    error: rootCauseOf(error),
  }));
}

function rootCauseOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  let cause: Error = error;
  while (cause.cause instanceof Error) cause = cause.cause;
  return cause.stack ?? `${cause.name}: ${cause.message}`;
}
