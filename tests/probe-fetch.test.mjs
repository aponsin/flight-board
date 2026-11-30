// #C1441 (probe-fetch-helper): every fetch that carries the probe's Access service token goes through scripts/probe-fetch.mjs's probeFetch,
// which always sends the Access headers, always sets redirect: "error" and always applies a timeout. Security found the same gap twice
// (#C1438, #C1440): a new script fetched with the token and nothing tested that a redirect was refused. This file holds the one shared
// redirect-refusal test (against real local servers, with Node's real fetch) and the lint that keeps every token fetch inside the helper.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { probeFetch, accessHeaders, FETCH_TIMEOUT_MS } from "../scripts/probe-fetch.mjs";
import * as board from "../collector/probe-board.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SECRET = "s3cr3t-probe-token-value-abcdef";
const C = { base: "https://board.test", headers: accessHeaders({ BOARD_SERVICE_TOKEN_ID: "id-1.access", BOARD_SERVICE_TOKEN_SECRET: SECRET }) };
const record = () => { const calls = []; return { calls, fetchImpl: async (url, init) => { calls.push({ url, init }); return new Response("{}", { status: 200 }); } }; };

const listen = (handler) => new Promise((ok) => { const s = createServer(handler); s.listen(0, "127.0.0.1", () => ok(s)); });
const close = (s) => new Promise((ok) => s.close(() => ok()));

test("a redirect is refused with the real fetch: the board's 302 to another host never carries the Access headers there", async () => {
  const seen = [];
  const elsewhere = await listen((req, res) => { seen.push({ ...req.headers }); res.end("taken"); });
  const to = `http://127.0.0.1:${elsewhere.address().port}/x`;
  const boardSrv = await listen((req, res) => { res.writeHead(302, { location: to }); res.end(); });
  try {
    const c = { ...C, base: `http://127.0.0.1:${boardSrv.address().port}` };
    for (const init of [{}, { method: "POST", body: "{}" }, { method: "GET", timeoutMs: 2_000 }]) {
      await assert.rejects(probeFetch(c, "/api/view", init), TypeError, "fetch fails instead of following");
    }
    assert.equal(seen.length, 0, "the other host was never asked");
  } finally { await close(boardSrv); await close(elsewhere); }
});

test("no caller can turn the redirect refusal off, drop the timeout, or replace the Access headers", async () => {
  const { calls, fetchImpl } = record();
  await probeFetch(C, "/api/probe/file", { method: "POST", body: "x", fetchImpl, redirect: "follow", signal: null,
    headers: { "content-type": "audio/mpeg", "CF-Access-Client-Secret": "other", "cf-access-client-id": "other" } });
  const { url, init } = calls[0];
  assert.equal(url, "https://board.test/api/probe/file");
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal, "a timeout is always set");
  assert.equal(init.headers["cf-access-client-secret"], SECRET);
  assert.equal(init.headers["cf-access-client-id"], "id-1.access");
  assert.equal(init.headers["CF-Access-Client-Secret"], undefined, "a caller's cf-access-* header is dropped");
  assert.equal(init.headers["content-type"], "audio/mpeg", "a caller's own content-type still goes");
  assert.equal(init.method, "POST");
  assert.equal(init.body, "x");
});

test("the timeout fires: a board that never answers is given up on", async () => {
  const hang = await listen(() => { /* never answers */ });
  try {
    const c = { ...C, base: `http://127.0.0.1:${hang.address().port}` };
    await assert.rejects(probeFetch(c, "/api/view", { timeoutMs: 150 }), (e) => e.name === "TimeoutError" || e.name === "AbortError");
  } finally { hang.closeAllConnections?.(); await close(hang); }
});

test("only a path on the board: no other host, no protocol-relative path, and never without the board's address", () => {
  const { fetchImpl } = record();
  for (const p of ["https://elsewhere.test/x", "//elsewhere.test/x", "api/view", "", null]) assert.throws(() => probeFetch(C, p, { fetchImpl }), TypeError, String(p));
  assert.throws(() => probeFetch({ base: "", headers: C.headers }, "/api/view", { fetchImpl }), TypeError);
  assert.throws(() => probeFetch({ headers: C.headers }, "/api/view", { fetchImpl }), TypeError);
  assert.throws(() => probeFetch(null, "/api/view", { fetchImpl }), TypeError);
});

test("the collector and the scripts keep one timeout and one Access-header builder", () => {
  assert.equal(board.FETCH_TIMEOUT_MS, FETCH_TIMEOUT_MS);
  assert.equal(board.accessHeaders, accessHeaders);
});

// The lint. Under scripts/ and collector/, a fetch call (fetch, fetchImpl, or any other name holding fetch/Fetch but probeFetch) that passes headers is
// a token fetch outside the helper and fails, as does any file but the helper that writes the Access header names. Three files fetch with headers
// that are never the probe's token; they are named here with why, and their calls must still refuse redirects.
const NOT_THE_PROBE_TOKEN = new Map([
  ["collector/state.mjs", "the board's own bearer token to the gate (/b/<id>/state and /wake), not the probe's Access token"],
  ["scripts/approvals-check.mjs", "the local MCP connector with a content-type only, no secret"],
  ["scripts/self-deploy-gate.mjs", "the owner's Cloudflare API token to api.cloudflare.com (the Worker's BUILD_SHA), not the probe's Access token"],
]);
const HELPER = "scripts/probe-fetch.mjs";
const files = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? (n === "node_modules" ? [] : files(p)) : p.endsWith(".mjs") ? [p] : []; });
const argsAt = (src, open) => { let depth = 0; for (let i = open; i < src.length; i++) { if (src[i] === "(") depth++; else if (src[i] === ")" && --depth === 0) return src.slice(open + 1, i); } return src.slice(open + 1); };
export function tokenFetchFindings(srcByFile) {
  const out = [];
  for (const [file, src] of srcByFile) {
    if (file === HELPER) continue;
    if (/cf-access-client/i.test(src)) out.push(`${file}: writes the Access header names; only ${HELPER} may`);
    for (const m of src.matchAll(/(?<![\w.$])([\w$]*[fF]etch[\w$]*)\s*\(/g)) {
      if (m[1] === "probeFetch" || /function\s*$/.test(src.slice(Math.max(0, m.index - 12), m.index))) continue;
      const args = argsAt(src, m.index + m[0].length - 1);
      if (!/\bheaders\b/.test(args)) continue;
      const line = src.slice(0, m.index).split("\n").length;
      if (!NOT_THE_PROBE_TOKEN.has(file)) out.push(`${file}:${line}: ${m[1]}(...) passes headers outside ${HELPER}: use probeFetch`);
      else if (!/redirect:\s*"error"/.test(args)) out.push(`${file}:${line}: ${m[1]}(...) passes headers without redirect: "error"`);
    }
  }
  return out;
}
const tree = () => new Map(["scripts", "collector"].flatMap((d) => files(join(ROOT, d))).map((p) => [relative(ROOT, p).split("\\").join("/"), readFileSync(p, "utf8")]));

test("lint: no file under scripts/ or collector/ fetches with headers outside probeFetch", () => {
  assert.deepEqual(tokenFetchFindings(tree()), []);
});

test("lint: the files named as not carrying the probe token still exist, so the list cannot go stale", () => {
  const t = tree();
  for (const f of NOT_THE_PROBE_TOKEN.keys()) assert.ok(t.has(f), f);
});

test("lint catches a token fetch outside the helper, in either folder, however the call is named", () => {
  const bad = new Map([
    ["collector/new-job.mjs", "export const go = ({ base, headers, fetchImpl }) => fetchImpl(`${base}/api/x`, { headers, redirect: \"error\" });"],
    ["scripts/new-tool.mjs", "const c = credentials(env);\nawait fetch(`${c.base}/api/y`, {\n  headers: c.headers,\n});"],
    ["scripts/other.mjs", "const r = await liveFetch(u, { method: \"POST\", headers: h });"],
    ["collector/inline.mjs", "const h = { \"cf-access-client-id\": a };"],
    ["collector/state.mjs", "await fetchImpl(u, { headers: { authorization: t } });"],
  ]);
  const found = tokenFetchFindings(bad);
  assert.equal(found.length, 5, found.join("\n"));
  assert.deepEqual(tokenFetchFindings(new Map([
    ["collector/ok.mjs", "const r = await probeFetch({ base, headers }, \"/api/view\", { fetchImpl });\nconst v = await fetchImpl(`${u}/version.json`, { redirect: \"error\" });"],
    [HELPER, "return fetchImpl(`${c.base}${path}`, { headers: {}, redirect: \"error\" });"],
  ])), []);
});
