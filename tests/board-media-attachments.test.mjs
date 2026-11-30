// #C1433 (board-media-attachments, the owner's B in the board thread): the board's attachments also take iPhone pictures (HEIC), video
// (MP4, MOV) and audio (M4A, MP3, WAV), up to 90 MB each as raw bytes; the page plays them in place; the Mac turns a voice note into
// words (whisper.cpp), a video into stills (ffmpeg) and a HEIC picture into a JPEG (sips), and read_inbox and the view carry them.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeDb } from "./helpers/d1-sqlite.mjs";
import worker from "../worker/board-worker.mjs";
import { refuse, takeInbox, postMessage } from "../worker/board-store.mjs";
import { sniffRefusal, putFile, linkFiles, parseRange, fileResponse, pendingMedia, putDerived, readFiles, applyFiles, bodyCap, FILE_TYPES, MEDIA_TYPES, MAX_FILE_BYTES, MAX_JSON_FILE_BYTES, MAX_BODY_BYTES, MAX_TOTAL_BYTES, MAX_DAY_BYTES_OWNER, MAX_DAY_BYTES_AGENTS, RAW_PATH, FRAMES_MAX, TRANSCRIPT_MAX } from "../worker/file-store.mjs";
import { cleanTranscript, deriveOne, runOnce, stillTimes, TOOLS } from "../scripts/media-text.mjs";
import { loadNames } from "./harness.mjs";

const NOW = 1_800_000_000_000;
const enc = (s) => new TextEncoder().encode(s);
const cat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let i = 0; for (const p of parts) { out.set(p, i); i += p.length; } return out; };
// The first bytes of each kind, as the real files have them: an ISO media file is a size, "ftyp" and its brand.
const iso = (brand) => cat(new Uint8Array([0, 0, 0, 0x18]), enc("ftyp"), enc(brand), new Uint8Array(12));
const SAMPLE = {
  "image/heic": iso("heic"),
  "video/mp4": iso("isom"),
  "video/quicktime": iso("qt  "),
  "audio/mp4": iso("M4A "),
  "audio/mpeg": cat(enc("ID3"), new Uint8Array([4, 0, 0, 0, 0, 0, 0])),
  "audio/wav": cat(enc("RIFF"), new Uint8Array([36, 0, 0, 0]), enc("WAVEfmt "), new Uint8Array(24)),
};
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const b64 = (b) => Buffer.from(b).toString("base64");
// R2 with ranges: get(key, { range: { offset, length } }) answers that span only.
const fakeR2 = () => {
  const m = new Map(), gets = [];
  return { m, gets, put: async (k, v, o) => { m.set(k, { bytes: v, type: o?.httpMetadata?.contentType }); }, delete: async (k) => { m.delete(k); },
    get: async (k, o) => { gets.push(o ?? null); if (!m.has(k)) return null; const b = m.get(k).bytes, r = o?.range; return { body: r ? b.slice(r.offset, r.offset + r.length) : b }; } };
};
const WHO = { manager: { who: "Manager", role: "agent" }, owner: { who: "owner", role: "owner" }, probe: { who: "probe", role: "probe" } };
const make = () => {
  const env = { DB: makeDb(), FILES: fakeR2() };
  const call = (as, path, init = {}) => worker.fetch(new Request(`https://board.test${path}`, { ...init, headers: { ...(init.method === "POST" && !init.raw ? { "content-type": "application/json" } : {}), "x-as": as, ...init.headers } }), env, null, NOW, async (req) => WHO[req.headers.get("x-as")] ?? null);
  const raw = (as, bytes, type, name, headers = {}) => call(as, RAW_PATH, { method: "POST", raw: true, body: bytes, headers: { "content-type": type, ...(name === null ? {} : { "x-file-name": encodeURIComponent(name) }), "content-length": String(bytes.length), ...headers } });
  return { env, call, raw };
};
const ctxOf = (env, who = "owner") => ({ db: env.DB, bucket: env.FILES, now: NOW, who, refuse });

// ---- (1) the new kinds: each by its first bytes, a spoofed one refused ----

test("each new kind is taken by its first bytes; a file that only says it is one is refused", () => {
  for (const [type, bytes] of Object.entries(SAMPLE)) assert.equal(sniffRefusal(type, bytes), null, type);
  assert.equal(sniffRefusal("audio/mpeg", new Uint8Array([0xff, 0xfb, 0x90, 0x64])), null, "an MP3 with no ID3 tag opens with a frame's sync bits");
  assert.equal(sniffRefusal("video/quicktime", cat(new Uint8Array([0, 0, 0, 8]), enc("wide"), new Uint8Array(8))), null, "an old MOV opens with a plain atom");
  assert.equal(sniffRefusal("image/heic", iso("mif1")), null, "a HEIF picture by its general brand");
  for (const brand of ["iso2", "mp41", "mp42", "avc1", "M4V "]) assert.equal(sniffRefusal("video/mp4", iso(brand)), null, brand);
  // Spoofs: the type says one thing, the bytes another.
  const html = enc("<html><script>alert(1)</script>");
  for (const type of MEDIA_TYPES.concat("image/heic")) assert.equal(sniffRefusal(type, html)?.rule, "file-content", `HTML as ${type}`);
  assert.equal(sniffRefusal("audio/mpeg", JPEG)?.rule, "file-content", "a JPEG's FF D8 is no MP3 frame");
  assert.equal(sniffRefusal("audio/wav", enc("RIFF1234WEBPVP8 "))?.rule, "file-content", "a WebP is RIFF too, but not WAVE");
  assert.equal(sniffRefusal("image/heic", iso("isom"))?.rule, "file-content", "an MP4 is no HEIC");
  assert.equal(sniffRefusal("audio/mp4", iso("qt  "))?.rule, "file-content", "a MOV is no M4A");
  assert.equal(sniffRefusal("video/quicktime", iso("heic"))?.rule, "file-content", "a HEIC is no MOV");
  assert.equal(sniffRefusal("video/mp4", enc("ftyp"))?.rule, "file-content", "too short to say");
  assert.deepEqual(FILE_TYPES.filter((t) => /^(audio|video)\/|heic/.test(t)), ["image/heic", "video/mp4", "video/quicktime", "audio/mp4", "audio/mpeg", "audio/wav"]);
});

test("the database takes the new kinds and 90 MB, and nothing over (migration 0042's CHECKs)", async () => {
  const db = makeDb();
  const ins = (id, type, size) => db.prepare("INSERT INTO files (id, name, type, size, sha256, added_by, added_at) VALUES (?, 'x', ?, ?, '', 'owner', 1)").bind(id, type, size).run();
  for (const [n, t] of MEDIA_TYPES.concat("image/heic").entries()) await ins(`media${String(n).padStart(12, "0")}`, t, MAX_FILE_BYTES);
  await assert.rejects(ins("toobigaaaaaaaaaa", "video/mp4", MAX_FILE_BYTES + 1), /CHECK/);
  await assert.rejects(ins("badtypeaaaaaaaaa", "video/webm", 10), /CHECK/);
  assert.equal(MAX_FILE_BYTES, 90 * 1024 * 1024, "the number in the migration's CHECK");
});

test("migration 0042 keeps every file and its links as they were", () => {
  const dir = fileURLToPath(new URL("../worker/migrations/", import.meta.url));
  const files = readdirSync(dir).filter((n) => n.endsWith(".sql")).sort();
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys = ON");
  for (const f of files.filter((n) => n < "0042")) sql.exec(readFileSync(dir + f, "utf8"));
  sql.prepare("INSERT INTO files (id, name, type, size, sha256, added_by, added_at) VALUES ('keepmeaaaaaaaaaa', 'shot.png', 'image/png', 11, 'ab', 'owner', 5)").run();
  sql.prepare("INSERT INTO file_links (file_id, ref_kind, ref_id, pos, at) VALUES ('keepmeaaaaaaaaaa', 'message', 'm1', 0, 6)").run();
  // As D1 runs a migration: one transaction, so the deferred foreign keys are checked at its end.
  sql.exec("BEGIN"); sql.exec(readFileSync(dir + "0042_media_files.sql", "utf8")); sql.exec("COMMIT");
  assert.deepEqual({ ...sql.prepare("SELECT * FROM files").get() }, { id: "keepmeaaaaaaaaaa", name: "shot.png", type: "image/png", size: 11, sha256: "ab", added_by: "owner", added_at: 5 });
  assert.deepEqual({ ...sql.prepare("SELECT file_id, ref_id FROM file_links").get() }, { file_id: "keepmeaaaaaaaaaa", ref_id: "m1" });
  assert.deepEqual(sql.prepare("PRAGMA foreign_key_check").all(), []);
  assert.throws(() => sql.prepare("INSERT INTO file_links (file_id, ref_kind, ref_id, pos, at) VALUES ('nosuchfileaaaaaa', 'message', 'm2', 0, 7)").run(), /FOREIGN KEY/, "file_links still points at files");
});

// ---- (2) 90 MB as raw bytes, 15 MB as base64; the store's total and the days ----

test("putFile: raw bytes up to 90 MB, base64 up to 15 MB, one byte over each refused", async () => {
  const env = make().env, ctx = ctxOf(env);
  const big = new Uint8Array(MAX_FILE_BYTES); big.set(SAMPLE["video/mp4"]);
  const ok = await putFile(ctx, { name: "trip.mp4", type: "video/mp4", raw: big });
  assert.equal(ok.ok, true); assert.equal(ok.sizeBytes, MAX_FILE_BYTES);
  const over = new Uint8Array(MAX_FILE_BYTES + 1); over.set(SAMPLE["video/mp4"]);
  assert.equal((await putFile(ctx, { name: "x.mp4", type: "video/mp4", raw: over })).refused.rule, "file-too-large");
  const j = new Uint8Array(MAX_JSON_FILE_BYTES); j.set(SAMPLE["audio/wav"]);
  assert.equal((await putFile(ctx, { name: "a.wav", type: "audio/wav", data: b64(j) })).ok, true);
  const j1 = new Uint8Array(MAX_JSON_FILE_BYTES + 1); j1.set(SAMPLE["audio/wav"]);
  assert.equal((await putFile(ctx, { name: "a.wav", type: "audio/wav", data: b64(j1) })).refused.rule, "file-too-large");
  assert.equal((await putFile(ctx, { name: "a.wav", type: "audio/wav", raw: new Uint8Array(0) })).refused.rule, "file-empty");
  assert.equal((await putFile(ctx, { name: "fake.mov", type: "video/quicktime", raw: enc("<html>") })).refused.rule, "file-content");
});

test("the store holds 8 GB; the owner may add 1 GB a day, all agents together 200 MB", async () => {
  assert.equal(MAX_TOTAL_BYTES, 8 * 1024 ** 3); assert.equal(MAX_DAY_BYTES_OWNER, 1024 ** 3); assert.equal(MAX_DAY_BYTES_AGENTS, 200 * 1024 ** 2);
  const seed = async (db, total, who, at) => { let n = 0; for (let left = total; left > 0; left -= MAX_FILE_BYTES) await db.prepare("INSERT INTO files (id, name, type, size, sha256, added_by, added_at) VALUES (?, 'x', 'video/mp4', ?, '', ?, ?)").bind(`seed${who}${String(n++).padStart(12, "0")}`, Math.min(left, MAX_FILE_BYTES), who, at).run(); };
  const clip = SAMPLE["video/mp4"];
  // The owner: up to 1 GB in 24 hours, then refused; the agents' own cap is untouched by it.
  const env = make().env;
  await seed(env.DB, MAX_DAY_BYTES_OWNER - clip.length, "owner", NOW - 60_000);
  assert.equal((await putFile(ctxOf(env), { name: "a.mp4", type: "video/mp4", raw: clip })).ok, true, "exactly at the owner's day");
  assert.equal((await putFile(ctxOf(env), { name: "b.mp4", type: "video/mp4", raw: clip })).refused.rule, "file-quota-daily");
  assert.equal((await putFile(ctxOf(env, "Manager"), { name: "f.jpg", type: "image/jpeg", raw: JPEG })).ok, true);
  // The agents: 200 MB together, the probe among them.
  const a = make().env;
  await seed(a.DB, MAX_DAY_BYTES_AGENTS, "Builder", NOW - 60_000);
  assert.equal((await putFile(ctxOf(a, "probe"), { name: "f.jpg", type: "image/jpeg", raw: JPEG })).refused.rule, "file-quota-daily");
  assert.equal((await putFile(ctxOf(a), { name: "a.mp4", type: "video/mp4", raw: clip })).ok, true, "the owner's day is his own");
  // The whole store.
  const full = make().env;
  await seed(full.DB, MAX_TOTAL_BYTES, "old", NOW - 30 * 864e5);
  assert.equal((await putFile(ctxOf(full), { name: "a.mp4", type: "video/mp4", raw: clip })).refused.rule, "file-quota");
});

// ---- (3) the raw route: owner only, same site, the file's own type, its name in x-file-name ----

test("POST /api/files/raw stores the owner's bytes under the name and type it says, up to 90 MB", async () => {
  const { env, raw } = make();
  const r = await raw("owner", SAMPLE["video/quicktime"], "video/quicktime", "Clip été.mov");
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.deepEqual([j.name, j.contentType, j.sizeBytes], ["Clip été.mov", "video/quicktime", SAMPLE["video/quicktime"].length]);
  assert.deepEqual([...env.FILES.m.get(j.id).bytes], [...SAMPLE["video/quicktime"]]);
  assert.equal((await raw("owner", SAMPLE["audio/mp4"], "audio/mp4; codecs=mp4a", "memo.m4a")).status, 200, "a parameter on the type is dropped");
  assert.equal(bodyCap(RAW_PATH), MAX_FILE_BYTES); assert.equal(bodyCap("/api/files"), MAX_BODY_BYTES);
});

test("POST /api/files/raw refuses: anyone but the owner, another site, no x-file-name, a type outside the list, a spoof, a body over 90 MB or of no stated length", async () => {
  const { env, raw, call } = make();
  const v = SAMPLE["video/mp4"];
  assert.equal((await raw("manager", v, "video/mp4", "a.mp4")).status, 403);
  assert.equal((await raw("probe", v, "video/mp4", "a.mp4")).status, 403);
  assert.equal((await raw("nobody", v, "video/mp4", "a.mp4")).status, 401);
  assert.equal((await raw("owner", v, "video/mp4", "a.mp4", { origin: "https://evil.test" })).status, 403);
  assert.equal((await raw("owner", v, "video/mp4", "a.mp4", { "sec-fetch-site": "cross-site" })).status, 403);
  // Without x-file-name it is not the raw upload: a non-JSON POST, refused as any other (a cross-site form cannot add the header).
  assert.equal((await raw("owner", enc("hello"), "text/plain", null)).status, 415);
  assert.equal((await raw("owner", v, "video/webm", "a.webm")).status, 415);
  assert.equal((await raw("owner", v, "application/x-msdownload", "a.exe")).status, 415);
  const spoof = await raw("owner", enc("<html><script>"), "video/mp4", "a.mp4");
  assert.equal(spoof.status, 422); assert.equal((await spoof.json()).refused.rule, "file-content");
  assert.equal((await raw("owner", v, "video/mp4", "a.mp4", { "x-file-name": "%E0%A4%A" })).status, 400, "a name that is not URI-encoded");
  assert.equal((await raw("owner", v, "video/mp4", "a.mp4", { "content-length": String(MAX_FILE_BYTES + 1) })).status, 413, "refused before it is read");
  assert.equal((await call("owner", RAW_PATH, { method: "POST", raw: true, body: v, headers: { "content-type": "video/mp4", "x-file-name": "a.mp4", "content-length": "0" } })).status, 411);
  // A JSON body is still capped at one base64 file's size everywhere else.
  assert.equal((await call("owner", "/api/files", { method: "POST", headers: { "content-length": String(MAX_BODY_BYTES + 1) }, body: "{}" })).status, 413);
  assert.equal((await call("owner", "/api/probe/media/abcdefghijklmnop", { method: "POST", headers: { "content-length": String(MAX_BODY_BYTES + 1) }, body: "{}" })).status, 413);
  assert.equal(env.FILES.m.size, 0, "nothing stored");
});

// ---- (4) /_blob: media in place, and ranges (Safari plays a video only from a server that answers them) ----

test("parseRange: one span, from the start, to the end or the last n bytes; past the end is unsatisfiable", () => {
  assert.equal(parseRange(null, 100), null); assert.equal(parseRange("", 100), null);
  assert.deepEqual(parseRange("bytes=0-1", 100), { offset: 0, length: 2 });
  assert.deepEqual(parseRange("bytes=10-", 100), { offset: 10, length: 90 });
  assert.deepEqual(parseRange("bytes=90-500", 100), { offset: 90, length: 10 });
  assert.deepEqual(parseRange("bytes=-5", 100), { offset: 95, length: 5 });
  assert.deepEqual(parseRange("bytes=-500", 100), { offset: 0, length: 100 });
  assert.equal(parseRange("bytes=100-", 100), "unsatisfiable"); assert.equal(parseRange("bytes=5-2", 100), "unsatisfiable"); assert.equal(parseRange("bytes=-0", 100), "unsatisfiable");
  assert.equal(parseRange("bytes=0-1,5-6", 100), null, "several spans: the whole file"); assert.equal(parseRange("items=0-1", 100), null); assert.equal(parseRange("bytes=-", 100), null);
});

test("GET /_blob plays a video, a voice note and a HEIC picture in place, answers a range with 206, and keeps its sandbox", async () => {
  const { env, call } = make();
  const ids = {};
  for (const [type, bytes] of Object.entries(SAMPLE)) ids[type] = (await putFile(ctxOf(env), { name: `a ${type.split("/")[1]}`, type, raw: bytes })).id;
  const pdf = (await putFile(ctxOf(env), { name: "doc.pdf", type: "application/pdf", raw: enc("%PDF-1.7 x") })).id;
  for (const [type, id] of Object.entries(ids)) {
    const r = await call("manager", `/_blob/${id}`);
    assert.equal(r.status, 200, type); assert.equal(r.headers.get("content-type"), type);
    assert.match(r.headers.get("content-disposition"), /^inline;/, type);
    assert.equal(r.headers.get("accept-ranges"), "bytes");
    assert.equal(r.headers.get("content-security-policy"), "default-src 'none'; sandbox"); assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  }
  assert.match((await call("manager", `/_blob/${pdf}`)).headers.get("content-disposition"), /^attachment;/, "anything but a picture, audio or video is still a download");
  const v = ids["video/mp4"], size = SAMPLE["video/mp4"].length;
  const part = await call("owner", `/_blob/${v}`, { headers: { range: "bytes=0-1" } });
  assert.equal(part.status, 206); assert.equal(part.headers.get("content-range"), `bytes 0-1/${size}`); assert.equal(part.headers.get("content-length"), "2");
  assert.deepEqual([...new Uint8Array(await part.arrayBuffer())], [...SAMPLE["video/mp4"].slice(0, 2)]);
  assert.deepEqual(env.FILES.gets.at(-1), { range: { offset: 0, length: 2 } }, "only the span is read from R2");
  const tail = await call("owner", `/_blob/${v}`, { headers: { range: "bytes=4-" } });
  assert.equal(tail.headers.get("content-range"), `bytes 4-${size - 1}/${size}`);
  const bad = await call("owner", `/_blob/${v}`, { headers: { range: `bytes=${size}-` } });
  assert.equal(bad.status, 416); assert.equal(bad.headers.get("content-range"), `bytes */${size}`);
  assert.equal((await call("probe", `/_blob/${v}`, { headers: { range: "bytes=0-1" } })).status, 403, "the probe still reads no file at /_blob");
});

test("the page's CSP lets it play media from the Worker itself and nowhere else", async () => {
  const { oldPageCsp } = await import("../worker/board-worker.mjs");
  const parts = oldPageCsp("n").split("; ");
  assert.ok(parts.includes("media-src 'self'")); assert.ok(parts.includes("default-src 'none'"));
});

// ---- (5) what the Mac makes of them: the probe's narrow routes, read_inbox and the view ----

async function sent(env, type, bytes, { who = "owner", link = true, at = NOW } = {}) {
  const r = await putFile({ ...ctxOf(env, who), now: at }, { name: `note.${type.split("/")[1]}`, type, raw: bytes });
  if (link) await linkFiles(env.DB, at, "message", `msg-${r.id.slice(0, 6)}`, [r.id]);
  return r.id;
}

test("the probe lists and reads only what waits: the owner's voice notes, videos and HEIC pictures sent this week, nothing made from them yet", async () => {
  const { env, call } = make();
  const memo = await sent(env, "audio/mp4", SAMPLE["audio/mp4"]);
  const clip = await sent(env, "video/quicktime", SAMPLE["video/quicktime"]);
  const pic = await sent(env, "image/heic", SAMPLE["image/heic"]);
  const png = await sent(env, "image/png", PNG);
  const unsent = await sent(env, "audio/mpeg", SAMPLE["audio/mpeg"], { link: false });
  const agents = await sent(env, "audio/wav", SAMPLE["audio/wav"], { who: "Manager" });
  const old = await sent(env, "audio/wav", SAMPLE["audio/wav"], { at: NOW - 8 * 864e5 });
  const list = await call("probe", "/api/probe/media");
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).files.map((f) => f.id).sort(), [memo, clip, pic].sort());
  const bytes = await call("probe", `/api/probe/media/${memo}`);
  assert.equal(bytes.status, 200); assert.deepEqual([...new Uint8Array(await bytes.arrayBuffer())], [...SAMPLE["audio/mp4"]]);
  for (const id of [png, unsent, agents, old, "nosuchfileaaaaaa", "bad id"]) assert.equal((await call("probe", `/api/probe/media/${encodeURIComponent(id)}`)).status, 404, `never ${id}`);
  for (const as of ["owner", "manager"]) { assert.equal((await call(as, "/api/probe/media")).status, 403); assert.equal((await call(as, `/api/probe/media/${memo}`)).status, 403); }
  assert.equal((await pendingMedia(env.DB, NOW, 1)).length, 1, "a run takes a few at a time");
});

test("the Mac's result is stored once: words in the row, each still a stored JPEG; then the file no longer waits and its bytes are shut", async () => {
  const { env, call } = make();
  const clip = await sent(env, "video/mp4", SAMPLE["video/mp4"]);
  const post = (id, body) => call("probe", `/api/probe/media/${id}`, { method: "POST", body: JSON.stringify(body) });
  const r = await post(clip, { transcript: "  Here is the bug on the phone.  ", frames: [b64(JPEG), b64(JPEG)] });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.frames.length, 2); assert.equal(j.transcript, "Here is the bug on the phone.".length);
  const rows = await env.DB.prepare("SELECT kind, pos, file_id, text FROM file_derived WHERE source_id = ? ORDER BY kind, pos").bind(clip).all();
  assert.deepEqual(rows.results.map((x) => [x.kind, x.pos, x.text]), [["frame", 0, null], ["frame", 1, null], ["transcript", 0, "Here is the bug on the phone."]]);
  const still = await env.DB.prepare("SELECT name, type, added_by FROM files WHERE id = ?").bind(j.frames[0]).first();
  assert.deepEqual(still, { name: "note frame 1.jpg", type: "image/jpeg", added_by: "probe" });
  assert.equal((await post(clip, { transcript: "again" })).status, 422, "once only");
  assert.equal((await call("probe", `/api/probe/media/${clip}`)).status, 404, "its bytes are shut once done");
  assert.deepEqual((await (await call("probe", "/api/probe/media")).json()).files, []);
});

test("the Mac's result is refused when it is not one: frames that are not JPEGs, too many, a transcript too long, nothing at all, another role", async () => {
  const { env, call } = make();
  const memo = await sent(env, "audio/wav", SAMPLE["audio/wav"]);
  const post = (body, as = "probe") => call(as, `/api/probe/media/${memo}`, { method: "POST", body: JSON.stringify(body) });
  const rule = async (body) => (await (await post(body)).json()).refused?.rule;
  assert.equal(await rule({}), "media-shape");
  assert.equal(await rule({ frames: "x" }), "media-shape");
  assert.equal(await rule({ frames: Array(FRAMES_MAX + 1).fill(b64(JPEG)) }), "media-shape");
  assert.equal(await rule({ transcript: "x".repeat(TRANSCRIPT_MAX + 1) }), "media-shape");
  assert.equal(await rule({ frames: [b64(PNG)] }), "file-content", "a still is a JPEG");
  assert.equal(await rule({ frames: [b64(enc("<html>"))] }), "file-content");
  assert.equal((await post({ transcript: "x" }, "owner")).status, 403);
  assert.equal((await post({ transcript: "x" }, "manager")).status, 403);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM file_derived").first()).n, 0, "nothing half-stored");
  assert.equal((await post({ failed: "no words were heard" })).status, 200, "a failure is said once, so it is not tried again");
  assert.equal((await env.DB.prepare("SELECT text FROM file_derived WHERE kind = 'failed'").first()).text, "no words were heard");
});

test("read_inbox carries a voice note's words, a video's stills, pending until the Mac has run, and why it failed", async () => {
  const env = make().env;
  const memo = await sent(env, "audio/mp4", SAMPLE["audio/mp4"], { link: false });
  const clip = await sent(env, "video/mp4", SAMPLE["video/mp4"], { link: false });
  const quiet = await sent(env, "audio/wav", SAMPLE["audio/wav"], { link: false });
  const png = await sent(env, "image/png", PNG, { link: false });
  const m = await postMessage(env.DB, NOW + 1, "owner", { thread_id: "c-one", body: "see these" });
  await linkFiles(env.DB, NOW + 1, "message", m.id, [memo, clip, quiet, png]);
  await putDerived(ctxOf(env, "probe"), memo, { transcript: "Ship it on Friday." });
  await putDerived(ctxOf(env, "probe"), quiet, { failed: "no words were heard" });
  const got = await takeInbox(env.DB, NOW + 10);
  const byId = Object.fromEntries(got.messages.find((x) => x.id === m.id).files.map((f) => [f.id, f]));
  assert.equal(byId[memo].transcript, "Ship it on Friday."); assert.equal(byId[memo].pending, undefined);
  assert.equal(byId[clip].pending, true);
  assert.equal(byId[quiet].failed, "no words were heard");
  // Restated by #C1438: a file the owner added also carries save (the command that saves it on the Mac); a PNG still carries no transcript, frames or pending.
  assert.deepEqual(Object.keys(byId[png]).sort(), ["fetch", "id", "name", "save", "size", "type"], "a PNG carries nothing of the media run");
  const desc = (await import("../worker/board-worker.mjs")).TOOLS?.find?.((t) => t.name === "read_inbox")?.description ?? readFileSync(new URL("../worker/board-worker.mjs", import.meta.url), "utf8");
  assert.match(desc, /transcript/); assert.match(desc, /scripts\/media-text\.mjs/);
});

test("the view's files carry a transcript, so the page can show it under the player", async () => {
  const env = make().env;
  const memo = await sent(env, "audio/mpeg", SAMPLE["audio/mpeg"]);
  await putDerived(ctxOf(env, "probe"), memo, { transcript: "Two words." });
  const files = await readFiles(env.DB);
  const link = files.links.find((l) => l.id === memo);
  assert.equal(link.transcript, "Two words.");
  const out = applyFiles({ messages: [{ id: link.ref_id }] }, { files });
  assert.equal(out.messages[0].assets[0].transcript, "Two words.");
});

// ---- (6) the Mac script, with a fixed sample and its own stand-in commands ----

// A fixed sample: a real 16 kHz mono WAV of a tenth of a second of silence. The stand-in whisper-cli "hears" fixed words in it.
const WAV = (() => { const n = 1600, b = Buffer.alloc(44 + n * 2); b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40); return b; })();
function standIn({ words = "\n Ship it on Friday. \n[BLANK_AUDIO]\n", probe = { format: { duration: "8.0" }, streams: [{ codec_type: "video" }, { codec_type: "audio" }] }, fail = null } = {}) {
  const calls = [];
  const run = (file, args) => {
    calls.push([file.split("/").pop(), args]);
    const tool = file.split("/").pop();
    if (fail === tool) return { status: 1, stderr: `${tool}: something broke\n` };
    const out = (flag) => args[args.indexOf(flag) + 1];
    if (tool === "ffmpeg") writeFileSync(args.at(-1), args.includes("-frames:v") ? Buffer.from(JPEG) : WAV);
    if (tool === "whisper-cli") writeFileSync(out("-of") + ".txt", words);
    if (tool === "sips") writeFileSync(out("--out"), Buffer.from(JPEG));
    if (tool === "ffprobe") return { status: 0, stdout: JSON.stringify(probe) };
    return { status: 0, stdout: "" };
  };
  return { run, calls };
}
const withDir = (fn) => { const dir = mkdtempSync(join(tmpdir(), "media-test-")); try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); } };
const installed = () => true;

test("a voice note becomes its words: ffmpeg makes the 16 kHz WAV, whisper-cli reads it, its marks and blank lines dropped", () => withDir((dir) => {
  const input = join(dir, "in.m4a"); writeFileSync(input, WAV);
  const s = standIn();
  const got = deriveOne({ type: "audio/mp4", input, dir, run: s.run, exists: installed, model: "/m/ggml-small.bin" });
  assert.deepEqual(got, { transcript: "Ship it on Friday." });
  assert.deepEqual(s.calls.map((c) => c[0]), ["ffmpeg", "whisper-cli"]);
  const [ff, wh] = s.calls.map((c) => c[1]);
  assert.deepEqual(ff.slice(ff.indexOf("-ar"), ff.indexOf("-ar") + 4), ["-ar", "16000", "-ac", "1"]);
  assert.deepEqual(wh.slice(0, 6), ["-m", "/m/ggml-small.bin", "-f", join(dir, "sound.wav"), "-l", "auto"]);
  assert.deepEqual(deriveOne({ type: "audio/wav", input, dir, run: standIn({ words: "[BLANK_AUDIO]\n" }).run, exists: installed }), { failed: "no words were heard" });
  assert.match(deriveOne({ type: "audio/mpeg", input, dir, run: standIn({ fail: "whisper-cli" }).run, exists: installed }).failed, /^whisper-cli failed: whisper-cli: something broke/);
}));

test("a video becomes four stills from the middle of each quarter and the words of its sound; a silent one only stills", () => withDir((dir) => {
  const input = join(dir, "in.mov"); writeFileSync(input, SAMPLE["video/quicktime"]);
  const s = standIn();
  const got = deriveOne({ type: "video/quicktime", input, dir, run: s.run, exists: installed });
  assert.equal(got.frames.length, 4); assert.equal(got.frames[0], b64(JPEG)); assert.equal(got.transcript, "Ship it on Friday.");
  assert.deepEqual(s.calls.filter((c) => c[1].includes("-frames:v")).map((c) => c[1][c[1].indexOf("-ss") + 1]), ["1", "3", "5", "7"]);
  const silent = deriveOne({ type: "video/mp4", input, dir, run: standIn({ probe: { format: { duration: "0.4" }, streams: [{ codec_type: "video" }] } }).run, exists: installed });
  assert.deepEqual(Object.keys(silent), ["frames"]); assert.equal(silent.frames.length, 1);
  assert.deepEqual(stillTimes(8), [1, 3, 5, 7]); assert.deepEqual(stillTimes(0.5), [0]); assert.deepEqual(stillTimes(NaN), [0]);
  assert.match(deriveOne({ type: "video/mp4", input, dir, run: standIn({ fail: "ffprobe" }).run, exists: installed }).failed, /^ffprobe failed/);
}));

test("a HEIC picture becomes one JPEG (sips), with or without whisper.cpp; a voice note waits until whisper.cpp and its model are there", () => withDir((dir) => {
  const input = join(dir, "in.heic"); writeFileSync(input, SAMPLE["image/heic"]);
  const s = standIn();
  assert.deepEqual(deriveOne({ type: "image/heic", input, dir, run: s.run, exists: () => false }), { frames: [b64(JPEG)] });
  assert.equal(s.calls[0][0], "sips"); assert.deepEqual(s.calls[0][1].slice(0, 2), ["-s", "format"]);
  const none = standIn();
  assert.match(deriveOne({ type: "audio/mp4", input, dir, run: none.run, exists: () => false }).wait, /whisper\.cpp is not installed/);
  assert.match(deriveOne({ type: "video/mp4", input, dir, run: none.run, exists: (p) => p === TOOLS.whisper }).wait, /no whisper model/);
  assert.deepEqual(none.calls, [], "nothing run while it waits");
  assert.match(deriveOne({ type: "image/png", input, dir }).failed, /not a voice note/);
  assert.equal(cleanTranscript("a\n\n  b  \n[MUSIC]"), "a\nb"); assert.equal(cleanTranscript("x".repeat(TRANSCRIPT_MAX + 5)).length, TRANSCRIPT_MAX);
}));

test("runOnce: lists what waits, reads each one's bytes into a private folder it removes, posts what it made, and talks to the env file's host only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "media-run-"));
  try {
    const env = join(dir, "probe.env");
    writeFileSync(env, "BOARD_SERVICE_TOKEN_ID=id.access\nBOARD_SERVICE_TOKEN_SECRET=s3cr3t\nBOARD_BASE_URL=https://board.test\n", { mode: 0o600 });
    const id = "abcdefghijklmnopqrstuvwx", seen = [], folders = [];
    const fetchImpl = async (url, init = {}) => {
      seen.push([init.method ?? "GET", url, init.headers?.["CF-Access-Client-Secret"] ?? init.headers?.["cf-access-client-secret"]]);
      if (url.endsWith("/api/probe/media")) return new Response(JSON.stringify({ files: [{ id, name: "memo.m4a", type: "audio/mp4" }, { id: "bad id", type: "audio/mp4" }] }));
      if (init.method === "POST") { seen.push(JSON.parse(init.body)); return new Response(JSON.stringify({ ok: true })); }
      return new Response(WAV);
    };
    const derive = ({ input, dir: d }) => { folders.push(d); assert.equal(statSync(d).mode & 0o077, 0, "only this user reads the bytes"); assert.deepEqual(readFileSync(input), WAV); return { transcript: "Ship it." }; };
    const r = await runOnce({ envFile: env, configPath: undefined, fetchImpl, derive, tmp: dir, waitOf: () => null });
    assert.equal(r.ok, true); assert.deepEqual(r.lines, [`MEDIA ${id} memo.m4a: 8 characters of words, 0 still(s)`]);
    assert.deepEqual(seen.filter(Array.isArray).map((x) => [x[0], x[1]]), [["GET", "https://board.test/api/probe/media"], ["GET", `https://board.test/api/probe/media/${id}`], ["POST", `https://board.test/api/probe/media/${id}`]]);
    assert.deepEqual(seen.find((x) => !Array.isArray(x)), { transcript: "Ship it." });
    assert.equal(folders.length, 1); assert.throws(() => statSync(folders[0]), /ENOENT/, "the bytes' folder is removed");
    // A voice note that must wait is not posted at all, so it is made on a later run.
    const w = await runOnce({ envFile: env, fetchImpl, derive: () => ({ wait: "whisper.cpp is not installed" }), tmp: dir, waitOf: () => null });
    assert.match(w.lines[0], /waits \(whisper\.cpp is not installed\)/);
    assert.equal(JSON.stringify(r.lines + w.lines).includes("s3cr3t"), false, "never the token");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- (7) the page: what it takes, and what it draws for a sent video, voice note and HEIC picture ----

test("the page takes the iPhone's kinds and video and audio, under their usual names, up to 90 MB", () => {
  const b = loadNames(["fileCheck", "ACCEPT"]);
  const fc = (name, type, size = 1000) => ({ ...b.fileCheck({ name, type, size }) });
  assert.deepEqual(fc("IMG_0001.HEIC", ""), { type: "image/heic" });
  assert.deepEqual(fc("clip.MOV", "video/quicktime"), { type: "video/quicktime" });
  assert.deepEqual(fc("clip.mp4", "video/mp4"), { type: "video/mp4" });
  assert.deepEqual(fc("New Recording.m4a", "audio/x-m4a"), { type: "audio/mp4" });
  assert.deepEqual(fc("song", "audio/mp3"), { type: "audio/mpeg" }, "no extension: the browser's word for it");
  assert.deepEqual(fc("take", "audio/x-wav"), { type: "audio/wav" });
  assert.deepEqual(fc("a.wav", "audio/wav", 90 * 1024 * 1024), { type: "audio/wav" });
  assert.match(fc("a.mov", "video/quicktime", 90 * 1024 * 1024 + 1).error, /over 90 MB/);
  assert.match(fc("a.webm", "video/webm").error, /can't take/);
  for (const x of [".heic", ".mov", ".m4a", ".mp3", ".wav", "video/mp4"]) assert.ok(b.ACCEPT.split(",").includes(x), x);
});

test("a sent video and voice note play in place (controls, no autoplay), the transcript folded under; a HEIC picture is a thumbnail, and a save button where it can't be drawn", () => {
  const b = loadNames(["fileLinks", "setDownloads", "heicFailed"]);
  b.setDownloads({ save() {} });
  const v = "aaaaaaaaaaaaaaaaaaaaaaaa", a = "bbbbbbbbbbbbbbbbbbbbbbbb", h = "cccccccccccccccccccccccc";
  const html = b.fileLinks([{ id: v, name: "bug.mov", type: "video/quicktime" }, { id: a, name: "memo.m4a", type: "audio/mp4", transcript: "Ship <it> Friday" }, { id: h, name: "IMG.HEIC", type: "image/heic" }]);
  // Designer's nit: #t=0.1, so Safari draws the first frame instead of a black box.
  assert.match(html, new RegExp(`<video controls preload="metadata" playsinline src="/_blob/${v}#t=0\\.1" aria-label="bug.mov"></video>`));
  // Designer's F1: the transcript sits directly under its own player, before the save button.
  assert.match(html, new RegExp(`<audio [^>]*src="/_blob/${a}"[^>]*></audio><details class="ftrans">.*?</details><span class="fsave"><button type="button" class="filesave" data-save="${a}"`));
  assert.match(html, new RegExp(`<audio controls preload="metadata" src="/_blob/${a}" aria-label="memo.m4a"></audio>`));
  assert.doesNotMatch(html, /autoplay/);
  assert.match(html, /<details class="ftrans"><summary>Transcript<\/summary><p>Ship &lt;it&gt; Friday<\/p><\/details>/, "escaped");
  assert.match(html, new RegExp(`data-full="/_blob/${h}"[^>]*><img src="/_blob/${h}"[^>]*data-heic="${h}"`));
  assert.match(html, new RegExp(`data-save="${v}"`), "a video can be saved too");
  b.heicFailed.add(h);
  const after = b.fileLinks([{ id: h, name: "IMG.HEIC", type: "image/heic" }]);
  assert.doesNotMatch(after, /<img/); assert.match(after, new RegExp(`class="filesave" data-save="${h}"`));
  assert.equal(b.fileLinks([{ id: '"><video autoplay src=x>', name: "a.mp4", type: "video/mp4" }]), "", "an id that is not a stored file's is dropped");
});

test("a redraw of a changed row keeps a player that has started: the playing one moves into the new row in place of its twin", () => {
  const b = loadNames(["carryMedia"]);
  const src = "/_blob/aaaaaaaaaaaaaaaaaaaaaaaa#t=0.1"; // a video's src carries the first-frame fragment (Designer's nit)
  const player = (tagName, playing) => ({ tagName, paused: !playing, currentTime: playing ? 12 : 0, getAttribute: () => src });
  const twin = { parentNode: null }, replaced = [];
  const holder = { replaceChild: (m, t) => replaced.push([m, t]) };
  twin.parentNode = holder;
  const old = { nodeType: 1, querySelectorAll: () => [player("VIDEO", true)] };
  const asked = [], fresh = { nodeType: 1, querySelector: (sel) => { asked.push(sel); return twin; } };
  b.carryMedia(old, fresh);
  assert.equal(replaced.length, 1); assert.equal(replaced[0][1], twin); assert.equal(replaced[0][0].currentTime, 12); assert.deepEqual(asked, [`video[src="${src}"]`], "its twin by tag and source");
  replaced.length = 0;
  b.carryMedia({ nodeType: 1, querySelectorAll: () => [player("AUDIO", false)] }, fresh);
  assert.equal(replaced.length, 0, "one never started is drawn fresh");
  b.carryMedia({ nodeType: 1, querySelectorAll: () => [{ ...player("VIDEO", true), getAttribute: () => "https://evil.test/x" }] }, fresh);
  assert.equal(replaced.length, 0, "only a /_blob source");
  const page = readFileSync(new URL("../page/board.template.html", import.meta.url), "utf8");
  assert.match(page, /const moved=o\?carryBoxes\(o,n\):\[\];\n\s*if\(o\)carryMedia\(o,n\);/, "patchHtml calls it for every changed row");
});

test("Designer's F1: between two media items there is clearly more space than inside one, so a transcript reads as its own note's", () => {
  const page = readFileSync(new URL("../page/board.template.html", import.meta.url), "utf8");
  const rule = page.match(/\.fmedia\{([^}]*)\}/)[1];
  const gap = Number(rule.match(/gap:(\d+)px/)[1]), below = Number(rule.match(/margin:\d+px 0 (\d+)px/)[1]);
  assert.equal(gap, 4); assert.ok(below >= 4 * gap, `${below}px between items against ${gap}px inside one`);
});
