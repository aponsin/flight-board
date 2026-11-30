// #C1441: the one way a script or the collector asks the board with the probe's own Access service token. Security found the same gap twice
// (#C1438's get-file, #C1440's put-file): a new fetch that carried the token had no test that it refuses a redirect, so a 3xx to another host
// could have taken the Access headers with it. Every such fetch now goes through probeFetch, which
//   - always sends the Access headers of `c` (from credentials() in scripts/put-file.mjs, or accessHeaders() for the collector); a caller's own
//     headers (a content-type, x-file-name) are added, but never one named cf-access-*, so a caller cannot drop or replace the token;
//   - always sets redirect: "error": there is no redirect option to pass, so no caller can override it;
//   - asks only `${c.base}${path}`, the address credentials() took from the owner's own files, with a path that starts with "/";
//   - always applies a timeout (FETCH_TIMEOUT_MS unless the caller names a longer one for a big file).
// tests/probe-fetch.test.mjs holds the one redirect-refusal test and the lint that fails when a file under scripts/ or collector/ fetches with
// headers outside this file (bar the two named there that never carry this token).

// The board's fetch timeout; collector/probe-board.mjs re-exports it, so the collector and the scripts keep one number.
export const FETCH_TIMEOUT_MS = 8_000;

// The probe's Access service token as request headers, from the env file's BOARD_SERVICE_TOKEN_ID and BOARD_SERVICE_TOKEN_SECRET.
// collector/probe-board.mjs re-exports it under the same name.
export const accessHeaders = (env) => ({ "cf-access-client-id": env.BOARD_SERVICE_TOKEN_ID, "cf-access-client-secret": env.BOARD_SERVICE_TOKEN_SECRET, "content-type": "application/json" });

const ACCESS = /^cf-access-/i;

// c is { base, headers } (credentials() returns both; the collector passes its base and accessHeaders(cfg)). Only the named init keys are read:
// method, body, headers (added to the Access headers), timeoutMs, fetchImpl (the tests' stand-in for fetch). Returns fetch's promise.
export function probeFetch(c, path, { method, body, headers = {}, timeoutMs = FETCH_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  if (!c || typeof c.base !== "string" || !c.base) throw new TypeError("probeFetch needs { base, headers } from credentials()");
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) throw new TypeError("probeFetch takes a path on the board, starting with one /");
  // c's headers carry the token; a caller's own header named cf-access-* (any case) is dropped, so none replaces or adds to it.
  // (A c with no Access headers carries no token to leak; the tests' stand-ins do that.)
  const own = c.headers && typeof c.headers === "object" ? c.headers : {};
  const extra = Object.fromEntries(Object.entries(headers ?? {}).filter(([k]) => !ACCESS.test(k)));
  const init = { headers: { ...own, ...extra }, redirect: "error", signal: AbortSignal.timeout(timeoutMs) };
  if (method !== undefined) init.method = method;
  if (body !== undefined) init.body = body;
  return fetchImpl(`${c.base}${path}`, init);
}
