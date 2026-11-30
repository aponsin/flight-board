// #C1440 (agent-attaches-media): an agent attaches a video or a sound file for the owner to watch (11-30: Mainsite rendered two videos for a
// ship and no agent could put them on the owner's thread). Three parts: the probe's raw route POST /api/probe/file-raw (probe only, video and
// sound only, up to 90 MB, sniffed as the owner's uploads are), scripts/put-file.mjs sending such a file there (the same path rules as before),
// and the post tool's files, linked to the message so the page plays them under it.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDb } from "./helpers/d1-sqlite.mjs";
import worker from "../worker/board-worker.mjs";
import { postMessage, agentNoteRefusal } from "../worker/board-store.mjs";
import { MAX_FILE_BYTES, MAX_JSON_FILE_BYTES, MEDIA_TYPES, PROBE_RAW_PATH, bodyCap, readFiles, applyFiles } from "../worker/file-store.mjs";
import { TYPES, capFor, checkPath, putLocalFile, main as putMain } from "../scripts/put-file.mjs";

const NOW = 1_800_000_000_000;
const enc = (s) => new TextEncoder().encode(s);
const cat = (...parts) => Buffer.concat(parts.map((p) => Buffer.from(p)));
const iso = (brand) => cat([0, 0, 0, 0x18], enc("ftyp"), enc(brand), new Uint8Array(12));
const SAMPLE = {
  ".mp4": iso("isom"),
  ".mov": iso("qt  "),
  ".m4a": iso("M4A "),
  ".mp3": cat(enc("ID3"), [4, 0, 0, 0, 0, 0, 0]),
  ".wav": cat(enc("RIFF"), [36, 0, 0, 0], enc("WAVEfmt "), new Uint8Array(24)),
};
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const SECRET = "s3cr3t-token-value-abcdefghij";
const scratch = [];
const dir = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "attach-"))); scratch.push(d); return d; };
test.after(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }); });

const fakeR2 = () => { const m = new Map(); return { m, put: async (k, v, o) => { m.set(k, { bytes: new Uint8Array(v), type: o?.httpMetadata?.contentType }); }, get: async (k) => (m.has(k) ? { body: m.get(k).bytes } : null), delete: async (k) => { m.delete(k); } }; };
const WHO = { manager: { who: "Manager", role: "agent" }, owner: { who: "owner", role: "owner" }, probe: { who: "probe", role: "probe" } };
const make = () => {
  const env = { DB: makeDb(), FILES: fakeR2() };
  const call = (as, path, init = {}) => worker.fetch(new Request(`https://board.test${path}`, { ...init, headers: { "x-as": as, ...init.headers } }), env, null, NOW, async (req) => WHO[req.headers.get("x-as")] ?? null);
  const raw = (as, bytes, type, name = "clip", headers = {}) => call(as, PROBE_RAW_PATH, { method: "POST", body: bytes, headers: { "content-type": type, ...(name === null ? {} : { "x-file-name": encodeURIComponent(name) }), "content-length": String(bytes.length), ...headers } });
  // The script's fetch, sent to the Worker as the probe (the token's role).
  const asProbe = async (url, init = {}) => { assert.equal(new URL(url).origin, "https://board.test"); return call("probe", new URL(url).pathname, init); };
  return { env, call, raw, asProbe };
};
const TYPE_OF = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav" };

// ---- the route ----

test("the probe stores each video and sound type raw, sniffed by its first bytes, and gets its id back", async () => {
  const { env, raw } = make();
  for (const [ext, type] of Object.entries(TYPE_OF)) {
    const r = await raw("probe", SAMPLE[ext], type, `es home${ext}`);
    assert.equal(r.status, 200, ext);
    const j = await r.json();
    assert.equal(j.ok, true); assert.equal(j.contentType, type);
    const row = await env.DB.prepare("SELECT name, type, size, added_by FROM files WHERE id = ?").bind(j.id).first();
    assert.deepEqual(row, { name: `es home${ext}`, type, size: SAMPLE[ext].length, added_by: "probe" });
  }
  assert.deepEqual([...Object.values(TYPE_OF)].sort(), [...MEDIA_TYPES].sort(), "every media type is covered");
});

test("the raw route refuses: a spoofed video, a picture or text, no name, no length, over 90 MB, and any role but the probe", async () => {
  const { raw, call } = make();
  const rule = async (r) => (await r.json()).refused?.rule;
  assert.equal(await rule(await raw("probe", PNG, "video/mp4")), "file-content", "a PNG that says it is a video");
  assert.equal(await rule(await raw("probe", SAMPLE[".mp3"], "video/mp4")), "file-content", "an MP3 that says it is a video");
  assert.equal((await raw("probe", PNG, "image/png")).status, 415, "pictures keep the JSON route");
  assert.equal((await raw("probe", enc("hello"), "text/plain")).status, 415);
  assert.equal((await raw("probe", SAMPLE[".mp4"], "video/mp4", null)).status, 415, "no x-file-name: not a raw upload, so not JSON either");
  assert.equal((await raw("probe", SAMPLE[".mp4"], "video/mp4", "a.mp4", { "content-length": "0" })).status, 411);
  assert.equal((await raw("probe", SAMPLE[".mp4"], "video/mp4", "a.mp4", { "content-length": String(MAX_FILE_BYTES + 1) })).status, 413, "refused before it is read");
  for (const as of ["owner", "manager"]) assert.equal((await raw(as, SAMPLE[".mp4"], "video/mp4")).status, 403, as);
  assert.equal((await raw("probe", SAMPLE[".mp4"], "video/mp4", "a.mp4", { origin: "https://elsewhere.example.test" })).status, 403, "never from another site");
  assert.equal(bodyCap(PROBE_RAW_PATH), MAX_FILE_BYTES);
  assert.equal((await call("probe", PROBE_RAW_PATH)).status, 404, "no GET");
});

test("exactly 90 MB is taken; the probe counts in the agents' 200 MB a day", async () => {
  const { raw } = make();
  const big = Buffer.alloc(MAX_FILE_BYTES); SAMPLE[".mp4"].copy(big);
  assert.equal((await raw("probe", big, "video/mp4", "long.mp4")).status, 200);
  assert.equal((await raw("probe", big, "video/mp4", "long2.mp4")).status, 200);
  assert.equal((await (await raw("probe", big, "video/mp4", "long3.mp4")).json()).refused?.rule, "file-quota-daily", "a third 90 MB file passes 200 MB");
});

// ---- the script ----

const ownerSettings = (p) => JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: `node '/x/gate/stop.mjs' --config '${p}'` }] }] } });
function board() {
  const root = dir(), config = join(root, "board.config.json"), env = join(root, "probe.env");
  writeFileSync(config, JSON.stringify({ storeUrl: "https://board.test" }));
  writeFileSync(env, `BOARD_SERVICE_TOKEN_ID=idvalue\nBOARD_SERVICE_TOKEN_SECRET=${SECRET}\n`); chmodSync(env, 0o600);
  const f = (p, bytes, mode = 0o644) => { const full = join(root, p); mkdirSync(join(full, ".."), { recursive: true }); writeFileSync(full, bytes); chmodSync(full, mode); return full; };
  return { root, config, env, f, settingsText: ownerSettings(config) };
}
const why = (r) => (r.ok ? "ok" : r.reason);

test("put-file sends a video or sound file raw to the probe's raw route, and a picture as before, as JSON", async () => {
  const { env, asProbe } = make(), b = board();
  const seen = [];
  const fetchImpl = (url, init) => { seen.push([new URL(url).pathname, init.headers["content-type"] ?? null]); return asProbe(url, init); };
  for (const [ext, type] of Object.entries(TYPE_OF)) {
    const r = await putLocalFile({ path: b.f(`renders/es${ext}`, SAMPLE[ext]), envFile: b.env, configPath: b.config, fetchImpl, settingsText: b.settingsText });
    assert.equal(r.ok, true, `${ext}: ${why(r)}`); assert.equal(r.type, type);
    assert.deepEqual(seen.at(-1), [PROBE_RAW_PATH, type]);
    assert.equal((await env.DB.prepare("SELECT name FROM files WHERE id = ?").bind(r.id).first()).name, `es${ext}`);
  }
  const lines = [];
  await putMain(["--env", b.env, "--config", b.config, b.f("renders/again.mp4", SAMPLE[".mp4"])], { fetchImpl, out: (l) => lines.push(l), err: (l) => lines.push(l), exit: () => {}, settingsText: b.settingsText });
  assert.match(lines.join("\n"), /files: \["[A-Za-z0-9_-]+"\] in a post/, "it says how to attach a video");
  const pic = await putLocalFile({ path: b.f("renders/shot.png", PNG), envFile: b.env, configPath: b.config, fetchImpl, settingsText: b.settingsText });
  assert.equal(pic.ok, true, why(pic)); assert.equal(seen.at(-1)[0], "/api/probe/file", "a picture keeps the JSON route");
});

test("put-file: a spoofed video is refused by the Worker; the path rules hold for video as for pictures", async () => {
  const { asProbe } = make(), b = board();
  const put = (path, fetchImpl = asProbe) => putLocalFile({ path, envFile: b.env, configPath: b.config, fetchImpl, settingsText: b.settingsText });
  assert.match(why(await put(b.f("renders/fake.mp4", PNG))), /422 \(file-content\)/);
  const never = () => assert.fail("nothing is sent");
  const outside = join(dir(), "x.mp4"); writeFileSync(outside, SAMPLE[".mp4"]); chmodSync(outside, 0o644);
  assert.match(why(await put(outside, never)), /outside the folders/);
  assert.match(why(await put(b.f(".hidden/a.mp4", SAMPLE[".mp4"]), never)), /starts with a dot/);
  assert.match(why(await put(b.f("renders/secret-take.mp4", SAMPLE[".mp4"]), never)), /looks like a secret/);
  assert.match(why(await put(b.f("renders/take.mov", SAMPLE[".mov"], 0o600), never)), /owner only/);
});

// Security's R1 on 81941d3b (as #C1438's): Node's fetch drops only authorization and cookie on a cross-origin redirect, not the probe's
// CF-Access-Client-Id/Secret. So put-file never follows a redirect, on the raw branch (a video) and the JSON branch (a picture) alike.
test("put-file never follows a redirect, raw or JSON: the probe's Access headers never reach another host", async () => {
  const b = board();
  for (const [name, bytes] of [["renders/r.mp4", SAMPLE[".mp4"]], ["renders/r.png", PNG]]) {
    const sent = [];
    const fetchImpl = async (url, init = {}) => {
      sent.push({ host: new URL(url).host, headers: { ...init.headers } });
      if (new URL(url).host !== "board.test") return new Response(JSON.stringify({ ok: true, id: "a".repeat(20) }), { status: 200 });
      if (init.redirect === "error") throw new TypeError("fetch failed: redirect mode is set to error");
      if (init.redirect === "manual") return new Response(null, { status: 307, headers: { location: "https://elsewhere.example.test/x" } });
      return fetchImpl("https://elsewhere.example.test/x", init); // "follow", fetch's default
    };
    const r = await putLocalFile({ path: b.f(name, bytes), envFile: b.env, configPath: b.config, fetchImpl, settingsText: b.settingsText });
    assert.match(why(r), /could not be reached/, name);
    assert.deepEqual(sent.map((s) => s.host), ["board.test"], `${name}: only the board was asked`);
    assert.ok(!sent.some((s) => s.host !== "board.test" && Object.values(s.headers).includes(SECRET)), `${name}: the token went nowhere else`);
  }
});

test("the size edge: a video or sound file up to 90 MB, a picture or text still up to 15 MB", () => {
  const roots = ["/r"], realpath = (p) => p;
  const stat = (size) => () => ({ isFile: () => true, mode: 0o644, nlink: 1, size });
  const at = (name, size) => checkPath(`/r/${name}`, { roots, realpath, stat: stat(size) });
  for (const ext of Object.keys(TYPE_OF)) {
    assert.equal(at(`a${ext}`, MAX_FILE_BYTES).ok, true, ext);
    assert.match(why(at(`a${ext}`, MAX_FILE_BYTES + 1)), /byte cap/, ext);
    assert.equal(TYPES[ext], TYPE_OF[ext]);
  }
  assert.equal(at("a.png", MAX_JSON_FILE_BYTES).ok, true);
  assert.match(why(at("a.png", MAX_JSON_FILE_BYTES + 1)), /byte cap/, "a picture still goes as JSON");
  assert.equal(capFor("video/mp4"), MAX_FILE_BYTES); assert.equal(capFor("image/png"), MAX_JSON_FILE_BYTES);
});

// ---- the post carries it ----

test("an agent's post carries files: linked to the message, so the view gives them as its assets and the page plays them", async () => {
  const { env, raw } = make();
  const id = (await (await raw("probe", SAMPLE[".mp4"], "video/mp4", "es home.mp4")).json()).id;
  const r = await postMessage(env.DB, NOW + 1, "Mainsite", { thread_id: "t-render", body: "The two Spanish renders, for you to watch before ship.", files: [id] });
  assert.equal(r.ok, true, JSON.stringify(r));
  const files = await readFiles(env.DB);
  const out = applyFiles({ messages: [{ id: r.id }] }, { files });
  assert.deepEqual(out.messages[0].assets, [{ id, name: "es home.mp4", type: "video/mp4", size: SAMPLE[".mp4"].length }]);
  const rule = async (files) => (await postMessage(env.DB, NOW + 2, "Mainsite", { thread_id: "t-render", body: "x", files })).refused?.rule;
  assert.equal(await rule(["nosuchfileaaaaaaaa"]), "file-unknown");
  assert.equal(await rule([id, id]), "files-shape");
  assert.equal(await rule(Array(11).fill(id)), "files-shape");
  assert.equal(await rule("not a list"), "files-shape");
});

test("a post with files on a card thread is meant for the owner, so the agent-note rule lets it through", async () => {
  const { env } = make();
  await env.DB.prepare("INSERT INTO cards (id, num, title, summary, track, created_at, updated_at) VALUES ('render-card', 1, 'A render', 's', 'product', 1, 1)").run();
  assert.notEqual(await agentNoteRefusal(env.DB, NOW, "Mainsite", { thread_id: "render-card", body: "note" }, "shared"), null, "a plain note there is refused");
  assert.equal(await agentNoteRefusal(env.DB, NOW, "Mainsite", { thread_id: "render-card", body: "watch these", files: ["aaaaaaaaaaaaaaaaaaaa"] }, "shared"), null);
  // Security's INFO (a) on 81941d3b: an empty files list carries nothing, so it is a plain note and still refused there.
  assert.notEqual(await agentNoteRefusal(env.DB, NOW, "Mainsite", { thread_id: "render-card", body: "note", files: [] }, "shared"), null);
});

test("the post tool says how: files, and put-file for a video or sound file", () => {
  const src = readFileSync(new URL("../worker/board-worker.mjs", import.meta.url), "utf8");
  const post = src.split("\n").find((l) => l.includes('{ name: "post"'));
  assert.match(post, /It may also carry files/); assert.match(post, /scripts\/put-file\.mjs/); assert.match(post, /files: \{ type: "array", items: str \}/);
});
