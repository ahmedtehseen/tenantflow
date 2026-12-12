/**
 * Post-auth redirect validation shared by the proxy, the auth callback and the
 * login/signup actions (security review M1).
 *
 * A `next` value is only accepted when it resolves to the same origin as the
 * app. Backslashes and control characters are rejected outright because URL
 * parsers treat `/\host`, `/\thost` and `/\nhost` as protocol-relative URLs.
 */

const PLACEHOLDER_ORIGIN = "https://tenantflow.invalid";

// C0 controls, DEL and C1 controls.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Returns a same-origin `pathname + search + hash` for `path`, or `fallback`
 * when `path` is missing or would leave the origin.
 */
export function safeRedirectPath(
  path: string | null | undefined,
  fallback = "/",
): string {
  if (typeof path !== "string" || path.length === 0) return fallback;
  if (!path.startsWith("/") || path.startsWith("//")) return fallback;
  if (path.includes("\\") || CONTROL_CHARACTERS.test(path)) return fallback;

  let url: URL;
  try {
    url = new URL(path, PLACEHOLDER_ORIGIN);
  } catch {
    return fallback;
  }
  if (url.origin !== PLACEHOLDER_ORIGIN) return fallback;

  const result = `${url.pathname}${url.search}${url.hash}`;
  // Normalization must not have produced a protocol-relative path.
  return result.startsWith("//") ? fallback : result;
}

/** Absolute same-origin redirect URL for `path`, or for `fallback`. */
export function safeRedirectUrl(
  path: string | null | undefined,
  origin: string,
  fallback = "/",
): URL {
  return new URL(safeRedirectPath(path, fallback), origin);
}
