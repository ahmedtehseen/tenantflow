/**
 * Turns a database or auth error into a message that is safe to show in the UI
 * (security review L2). Raw driver messages can reveal table names, constraint
 * names and policy details, so they are logged on the server and replaced with
 * the caller's fallback. A short allowlist keeps the messages our own
 * triggers raise on purpose, because those explain what the user can do.
 */
const USER_FACING_DATABASE_MESSAGES = new Set([
  "An organization must have at least one owner",
]);

export interface ErrorLike {
  message?: string | null;
  code?: string | null;
}

export function userFacingError(
  error: ErrorLike | null | undefined,
  fallback: string,
  context?: string,
): string {
  const message = error?.message?.trim() ?? "";
  if (message && USER_FACING_DATABASE_MESSAGES.has(message)) {
    return message;
  }
  if (error) {
    console.error(`[${context ?? "action"}] ${fallback}`, {
      code: error.code ?? null,
      message: message || null,
    });
  }
  return fallback;
}
