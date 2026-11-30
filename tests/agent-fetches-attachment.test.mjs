// #C1438 (agent-fetches-attachment): an agent saves a file the owner attached to the Mac with one command. Two halves: the Worker's route
// GET /api/probe/file/<id> (probe only; only a file the owner attached to a message or reply in the last 30 days, by id) and
// scripts/get-file.mjs (the probe's token; writes only into the inbox beside the owner's board config, new files only, mode 600, sha256 checked).
// read_inbox names the command on each file the owner added.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDb } from "./helpers/d1-sqlite.mjs";
import worker from "../worker/board-worker.mjs";
import { refuse, takeInbox, postMessage } from "../worker/board-store.mjs";
import { putFile, linkFiles, MAX_FILE_BYTES } from "../worker/file-store.mjs";
import { getFile, targetFor, nameFrom, main } from "../scripts/get-file.mjs";

const NOW = 1_800_000_000_000;
const DAY = 864e5;
const enc = (s) => new TextEncoder().encode(s);
const MP3 = Buffer.concat([Buffer.from("ID3"), Buffer.from([4, 0, 0, 0, 0, 0, 0]), Buffer.from("voice-over bytes")]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const SECRET = "s3cr3t-token-value-abcdefghij";
const scratch = [];
const dir = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "getf-"))); scratch.push(d); return d; };
test.after(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }); });

const fakeR2 = () => { const m = new Map(); return { m, put: async (k, v, o) => { m.set(k, { bytes: new Uint8Array(v), type: o?.httpMetadata?.contentType }); }, get: async (k) => (m.has(k) ? { body: m.get(k).bytes } : null), delete: async (k) => { m.delete(k); } }; };
const WHO = { manager: { who: "Manager", role: "agent" }, owner: { who: "owner", role: "owner" }, probe: { who: "probe", role: "probe" } };
const make = () => {
  const env = { DB: makeDb(), FILES: fakeR2() };
  const call = (as, path, init = {}) => worker.fetch(new Request(`https://board.test${path}`, { ...init, headers: { "x-as": as, ...init.headers } }), env, null, NOW, async (req) => WHO[req.headers.get("x-as")] ?? null);
  // The script's fetch, sent to the Worker as the probe (the token's role): only the path is taken from the URL it builds.
  const asProbe = async (url, init = {}) => { assert.equal(new URL(url).origin, "https://board.test", "only the configured board"); return call("probe", new URL(url).pathname, init); };
  return { env, call, asProbe };
};
async function attach(env, { bytes = MP3, type = "audio/mpeg", name = "voice-over es.mp3", who = "owner", link = true, at = NOW } = {}) {
  const r = await putFile({ db: env.DB, bucket: env.FILES, now: at, who, refuse }, { name, type, raw: new Uint8Array(bytes) });
  assert.equal(r.ok, true, JSON.stringify(r));
  if (link) await linkFiles(env.DB, at, "message", `msg-${r.id.slice(0, 8)}`, [r.id]);
  return r.id;
}
// The owner's board folder: a config the owner's hooks name, and the probe's env file (owner-only) beside it.
function board() {
  const root = dir(), config = join(root, "board.config.json"), env = join(root, "probe.env");
  writeFileSync(config, JSON.stringify({ storeUrl: "https://board.test" }));
  writeFileSync(env, `BOARD_SERVICE_TOKEN_ID=idvalue\nBOARD_SERVICE_TOKEN_SECRET=${SECRET}\n`); chmodSync(env, 0o600);
  const settingsText = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: `node '/x/gate/stop.mjs' --config '${config}'` }] }] } });
  return { root, config, env, settingsText, inbox: join(root, "inbox") };
}
const why = (r) => (r.ok ? "ok" : r.reason);
const never = () => assert.fail("nothing is fetched");

// ---- the route ----

test("the probe reads a file the owner attached in the last 30 days, whole, with its sha256, never cached", async () => {
  const { env, call } = make();
  const id = await attach(env);
  const r = await call("probe", `/api/probe/file/${id}`);
  assert.equal(r.status, 200);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), MP3);
  assert.equal(r.headers.get("x-file-sha256"), createHash("sha256").update(MP3).digest("hex"));
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.headers.get("content-type"), "audio/mpeg");
  const ranged = await call("probe", `/api/probe/file/${id}`, { headers: { range: "bytes=0-3" } });
  assert.equal(ranged.status, 200, "never a range: the script checks the whole file");
});

test("the probe gets nothing else: an agent's file, a file nothing links to, one older than 30 days, a bad id; no other role may ask", async () => {
  const { env, call } = make();
  const agents = await attach(env, { who: "Manager", bytes: PNG, type: "image/png", name: "a.png" });
  const unlinked = await attach(env, { link: false });
  const old = await attach(env, { at: NOW - 30 * DAY });
  const recent = await attach(env, { at: NOW - 30 * DAY + 1000 });
  for (const id of [agents, unlinked, old, "nosuchfileaaaaaa", "bad%20id", "short"]) assert.equal((await call("probe", `/api/probe/file/${id}`)).status, 404, `never ${id}`);
  assert.equal((await call("probe", `/api/probe/file/${recent}`)).status, 200, "inside 30 days");
  for (const as of ["owner", "manager"]) assert.equal((await call(as, `/api/probe/file/${recent}`)).status, 403, as);
  assert.equal((await call("probe", "/api/probe/file")).status, 404, "no list");
});

// ---- the script ----

test("get-file saves the owner's file into the inbox beside the board config: made if missing (700), the file new and owner-only (600), the same bytes", async () => {
  const { env, asProbe } = make(), b = board();
  const id = await attach(env);
  const r = await getFile({ id, envFile: b.env, configPath: b.config, fetchImpl: asProbe, settingsText: b.settingsText });
  assert.equal(r.ok, true, why(r));
  assert.equal(r.path, join(b.inbox, "voice-over es.mp3"));
  assert.deepEqual(readFileSync(r.path), MP3);
  assert.equal(statSync(r.path).mode & 0o777, 0o600);
  assert.equal(statSync(b.inbox).mode & 0o777, 0o700);
  const named = await getFile({ id, envFile: b.env, configPath: b.config, out: "es-home.mp3", fetchImpl: asProbe, settingsText: b.settingsText });
  assert.equal(named.path, join(b.inbox, "es-home.mp3"));
  mkdirSync(join(b.inbox, "site"));
  assert.equal((await getFile({ id, envFile: b.env, configPath: b.config, out: join(b.inbox, "site", "learn.mp3"), fetchImpl: asProbe, settingsText: b.settingsText })).path, join(b.inbox, "site", "learn.mp3"));
});

test("get-file refuses a bad id before anything is read or fetched", async () => {
  const b = board();
  for (const id of [undefined, "", "short", "has/slash/aaaaaaaaaaaa", "../../aaaaaaaaaaaaaaaa", "a".repeat(65)]) {
    assert.match(why(await getFile({ id, envFile: b.env, configPath: b.config, fetchImpl: never, settingsText: b.settingsText })), /give the file's id/, String(id));
  }
});

test("get-file writes nowhere but the inbox: no path outside it, no dot name or dot folder, never over an existing file or through a link", async () => {
  const { env, asProbe } = make(), b = board();
  const id = await attach(env);
  const get = (out, fetchImpl = asProbe) => getFile({ id, envFile: b.env, configPath: b.config, out, fetchImpl, settingsText: b.settingsText });
  const outside = dir();
  assert.match(why(await get(join(outside, "x.mp3"), never)), /outside the inbox/);
  assert.match(why(await get("../x.mp3", never)), /outside the inbox/);
  assert.match(why(await get(join(b.root, "probe.env"), never)), /outside the inbox/, "never beside the env file");
  assert.match(why(await get(".bashrc", never)), /not a name it writes/);
  mkdirSync(join(b.inbox, ".hidden"));
  assert.match(why(await get(join(".hidden", "x.mp3"), never)), /starts with a dot/);
  assert.match(why(await get(join("nope", "x.mp3"), never)), /does not exist/);
  symlinkSync(outside, join(b.inbox, "out"));
  assert.match(why(await get(join("out", "x.mp3"), never)), /outside the inbox/, "a folder link that leads out is judged where it leads");
  assert.equal((await get("kept.mp3")).ok, true);
  assert.match(why(await get("kept.mp3")), /already there/);
  const victim = join(outside, "victim.txt"); writeFileSync(victim, "keep me");
  symlinkSync(victim, join(b.inbox, "link.mp3"));
  assert.match(why(await get("link.mp3")), /already there/);
  assert.equal(readFileSync(victim, "utf8"), "keep me", "a link at the name is never written through");
  assert.equal(lstatSync(join(b.inbox, "link.mp3")).isSymbolicLink(), true);
  assert.deepEqual(readFileSync(join(b.inbox, "kept.mp3")), MP3);
});

test("get-file takes the inbox only from a board config the owner's hooks name", async () => {
  const b = board(), other = board();
  assert.match(why(await getFile({ id: "a".repeat(20), envFile: b.env, configPath: other.config, fetchImpl: never, settingsText: b.settingsText })), /not a board config the owner's hooks name/);
  assert.match(why(await getFile({ id: "a".repeat(20), envFile: b.env, configPath: undefined, fetchImpl: never, settingsText: b.settingsText })), /--config/);
  assert.equal(existsSync(other.inbox), false, "nothing made");
});

test("get-file saves nothing when the bytes are not what the board stored, or come short, or are over 90 MB", async () => {
  const b = board(), id = "a".repeat(20);
  const answer = (bytes, headers) => async () => new Response(bytes, { status: 200, headers: { "content-type": "audio/mpeg", "content-disposition": "attachment; filename*=UTF-8''x.mp3", ...headers } });
  const sha = createHash("sha256").update(MP3).digest("hex");
  const get = (fetchImpl) => getFile({ id, envFile: b.env, configPath: b.config, fetchImpl, settingsText: b.settingsText });
  assert.match(why(await get(answer(Buffer.from("tampered"), { "x-file-sha256": sha }))), /sha256 is not the one/);
  assert.match(why(await get(answer(MP3, {}))), /no sha256/);
  assert.match(why(await get(answer(MP3, { "x-file-sha256": sha, "content-length": String(MAX_FILE_BYTES + 1) }))), /over the/);
  assert.match(why(await get(answer(MP3, { "x-file-sha256": sha, "content-length": String(MP3.length + 5) }))), /came short/);
  assert.match(why(await get(async () => new Response(null, { status: 404 }))), /only a file the owner attached/);
  // Security's INFO on 3bd2e21c: with no content-length (a chunked answer), the size is judged on the bytes themselves.
  const huge = Buffer.alloc(MAX_FILE_BYTES + 1); MP3.copy(huge);
  assert.match(why(await get(answer(huge, { "x-file-sha256": createHash("sha256").update(huge).digest("hex") }))), /came as \d+ bytes/);
  assert.equal(existsSync(join(b.inbox, "x.mp3")), false);
  assert.equal((await get(answer(MP3, { "x-file-sha256": sha }))).ok, true);
});

// Security's R1 on 3bd2e21c: Node's fetch drops only authorization and cookie headers on a cross-origin redirect, not the probe's
// CF-Access-Client-Id/Secret. So get-file never follows a redirect: the board answering 302 to another host gets a refusal, and the token
// never goes there. The stand-in fetch follows a redirect as the real one does unless it is told redirect: "error".
test("a redirect is never followed: the probe's Access headers never reach another host, and nothing is saved", async () => {
  const b = board(), id = "a".repeat(20), sent = [];
  const fetchImpl = async (url, init = {}) => {
    sent.push({ host: new URL(url).host, headers: { ...init.headers } });
    if (new URL(url).host !== "board.test") return new Response(MP3, { status: 200 });
    if (init.redirect === "error") throw new TypeError("fetch failed: redirect mode is set to error");
    if (init.redirect === "manual") return new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/x" } });
    return fetchImpl("https://elsewhere.example.test/x", init); // "follow", fetch's default
  };
  const r = await getFile({ id, envFile: b.env, configPath: b.config, fetchImpl, settingsText: b.settingsText });
  assert.match(why(r), /could not be reached/);
  assert.deepEqual(sent.map((s) => s.host), ["board.test"], "only the board was asked");
  assert.ok(!sent.some((s) => s.host !== "board.test" && Object.values(s.headers).includes(SECRET)), "the token went nowhere else");
  assert.equal(existsSync(b.inbox) && existsSync(join(b.inbox, "x")), false);
});

test("a file up to the 90 MB limit is saved whole", async () => {
  const { env, asProbe } = make(), b = board();
  const big = Buffer.alloc(MAX_FILE_BYTES); MP3.copy(big);
  const id = await attach(env, { bytes: big, name: "long.mp3" });
  const r = await getFile({ id, envFile: b.env, configPath: b.config, fetchImpl: asProbe, settingsText: b.settingsText });
  assert.equal(r.ok, true, why(r));
  assert.equal(statSync(r.path).size, MAX_FILE_BYTES);
});

test("the saved name comes from the board, made safe: no folder, no dot first", () => {
  assert.equal(nameFrom("attachment; filename=\"x\"; filename*=UTF-8''voice%20es.mp3"), "voice es.mp3");
  assert.equal(nameFrom("attachment; filename*=UTF-8''..%2F..%2Fetc%2Fpasswd"), "_.._etc_passwd");
  assert.equal(nameFrom("attachment; filename*=UTF-8''.env"), "env");
  assert.equal(nameFrom(""), null);
  const root = dir();
  assert.match(why(targetFor(join(root, "inbox"), undefined, null)), /no name/);
});

test("the command line: SAVED with the path, or GET FAILED with why; no --base", async () => {
  const { env, asProbe } = make(), b = board();
  const id = await attach(env);
  const lines = [], errs = []; let code;
  const io = { fetchImpl: asProbe, out: (l) => lines.push(l), err: (l) => errs.push(l), exit: (c) => { code = c; }, settingsText: b.settingsText };
  await main(["--config", b.config, "--env", b.env, id, "--out", "es.mp3"], io);
  assert.equal(code, 0); assert.match(lines[0], /^SAVED .*\/inbox\/es\.mp3 audio\/mpeg \d+$/);
  await main(["--config", b.config, "--env", b.env, id, "--base", "https://elsewhere.example.test"], io);
  assert.equal(code, 1); assert.match(errs.at(-1), /^GET FAILED: there is no --base/);
  assert.ok(![...lines, ...errs].some((l) => l.includes(SECRET)), "the token is never printed");
});

// ---- read_inbox names the command ----

test("read_inbox gives each file the owner added the command that saves it; an agent's file has none", async () => {
  const { env } = make();
  const mine = await attach(env, { link: false });
  const agents = await attach(env, { who: "Manager", bytes: PNG, type: "image/png", name: "a.png", link: false });
  const m = await postMessage(env.DB, NOW + 1, "owner", { thread_id: "c-one", body: "the voice-over" });
  await linkFiles(env.DB, NOW + 1, "message", m.id, [mine, agents]);
  const files = Object.fromEntries((await takeInbox(env.DB, NOW + 10)).messages.find((x) => x.id === m.id).files.map((f) => [f.id, f]));
  assert.equal(files[mine].save, `node scripts/get-file.mjs --config <the board config> --env <the probe's env file> ${mine}`);
  assert.equal(files[agents].save, undefined);
  const desc = readFileSync(new URL("../worker/board-worker.mjs", import.meta.url), "utf8");
  assert.match(desc, /scripts\/get-file\.mjs/);
});
