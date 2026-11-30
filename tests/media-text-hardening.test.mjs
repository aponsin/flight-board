// #C1437 (media-text-hardening): the last gaps the board-media-files reviews named. ffmpeg and ffprobe read an owner-sent file only with
// the demuxer its type allows, through the file protocol (Security's INFO 3); a result that is not kept leaves no stored still behind,
// including a second run for the same file (INFO 4); a still over 2 MB is refused by putDerived itself (Checker 2's M14); and the
// Mac's commands never run through a shell (INFO 2).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync as spawnReal } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDb } from "./helpers/d1-sqlite.mjs";
import { refuse } from "../worker/board-store.mjs";
import { putFile, linkFiles, putDerived, FRAME_MAX_BYTES } from "../worker/file-store.mjs";
import { deriveOne, inputArgs, DEMUXER, TOOLS } from "../scripts/media-text.mjs";

const NOW = 1_800_000_000_000;
const enc = (s) => new TextEncoder().encode(s);
const iso = (brand) => { const b = new Uint8Array(24); b.set([0, 0, 0, 0x18]); b.set(enc("ftyp"), 4); b.set(enc(brand), 8); return b; };
const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0];
const jpeg = (n) => { const b = new Uint8Array(n); b.set(JPEG_HEAD); return b; };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const b64 = (b) => Buffer.from(b).toString("base64");
const fakeR2 = () => { const m = new Map(); return { m, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); }, get: async (k) => (m.has(k) ? { body: m.get(k) } : null) }; };
const make = () => ({ DB: makeDb(), FILES: fakeR2() });
const ctxOf = (env, who = "owner") => ({ db: env.DB, bucket: env.FILES, now: NOW, who, refuse });
async function sentClip(env) {
  const r = await putFile(ctxOf(env), { name: "clip.mp4", type: "video/mp4", raw: iso("isom") });
  await linkFiles(env.DB, NOW, "message", "msg-one", [r.id]);
  return r.id;
}
const stills = async (env) => (await env.DB.prepare("SELECT id FROM files WHERE type = 'image/jpeg'").all()).results.map((x) => x.id);

// ---- (4) a result that is not kept leaves no still behind ----

test("two runs for the same file at once: one is kept, the other is refused and its stills are removed again", async () => {
  const env = make(), clip = await sentClip(env);
  const body = { transcript: "Here it is.", frames: [b64(jpeg(64)), b64(jpeg(64))] };
  const [a, b] = await Promise.all([putDerived(ctxOf(env, "probe"), clip, body), putDerived(ctxOf(env, "probe"), clip, body)]);
  const kept = [a, b].filter((r) => r.ok), lost = [a, b].filter((r) => !r.ok);
  assert.equal(kept.length, 1); assert.equal(lost.length, 1);
  assert.equal(lost[0].refused.rule, "media-not-pending");
  assert.deepEqual((await stills(env)).sort(), [...kept[0].frames].sort(), "only the kept run's stills are stored");
  assert.deepEqual([...env.FILES.m.keys()].filter((k) => k !== clip).sort(), [...kept[0].frames].sort(), "and only theirs are in the bucket");
});

test("a later still refused: the stills stored before it are removed, and the file still waits", async () => {
  const env = make(), clip = await sentClip(env);
  const r = await putDerived(ctxOf(env, "probe"), clip, { frames: [b64(jpeg(64)), b64(PNG)] });
  assert.equal(r.refused.rule, "file-content");
  assert.deepEqual(await stills(env), []);
  assert.deepEqual([...env.FILES.m.keys()], [clip]);
  assert.equal((await putDerived(ctxOf(env, "probe"), clip, { frames: [b64(jpeg(64))] })).ok, true, "it can still be made");
});

// ---- M14: putDerived's own 2 MB limit for a still ----

test("a still of exactly 2 MB is taken; one byte over is refused by putDerived, though putFile alone would take 15 MB", async () => {
  const env = make(), clip = await sentClip(env);
  const over = await putDerived(ctxOf(env, "probe"), clip, { frames: [b64(jpeg(FRAME_MAX_BYTES + 1))] });
  assert.equal(over.refused?.rule, "file-too-large");
  assert.deepEqual(await stills(env), []);
  assert.equal((await putFile(ctxOf(env, "probe"), { name: "x.jpg", type: "image/jpeg", data: b64(jpeg(FRAME_MAX_BYTES + 1)) })).ok, true, "putFile alone takes it: the 2 MB rule is putDerived's");
  const at = await putDerived(ctxOf(env, "probe"), clip, { frames: [b64(jpeg(FRAME_MAX_BYTES))] });
  assert.equal(at.ok, true);
});

// ---- (3) ffmpeg and ffprobe never guess what a file is ----

const withDir = (fn) => { const dir = mkdtempSync(join(tmpdir(), "media-hard-")); try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); } };
function recorder(probe = { format: { duration: "8.0" }, streams: [{ codec_type: "video" }, { codec_type: "audio" }] }) {
  const calls = [];
  const run = (file, args, opts) => {
    const tool = file.split("/").pop();
    calls.push({ tool, args, opts });
    const out = (flag) => args[args.indexOf(flag) + 1];
    if (tool === "ffmpeg") writeFileSync(args.at(-1), args.includes("-frames:v") ? Buffer.from(jpeg(16)) : Buffer.alloc(44));
    if (tool === "whisper-cli") writeFileSync(out("-of") + ".txt", "Words.");
    if (tool === "sips") writeFileSync(out("--out"), Buffer.from(jpeg(16)));
    if (tool === "ffprobe") return { status: 0, stdout: JSON.stringify(probe) };
    return { status: 0, stdout: "" };
  };
  return { run, calls };
}

test("every ffmpeg and ffprobe call names the demuxer of the file's type and allows only the file protocol, before the input", () => withDir((dir) => {
  const input = join(dir, "in.bin"); writeFileSync(input, "x");
  for (const type of Object.keys(DEMUXER)) {
    const s = recorder();
    deriveOne({ type, input, dir, run: s.run, exists: () => true });
    const reads = s.calls.filter((c) => c.tool === "ffmpeg" || c.tool === "ffprobe").filter((c) => c.args.includes(input));
    assert.ok(reads.length >= (type.startsWith("video/") ? 3 : 1), `${type}: its reads were seen`);
    for (const c of reads) {
      const at = c.args.indexOf(input);
      const f = c.args.indexOf("-f"), w = c.args.indexOf("-protocol_whitelist");
      assert.ok(f >= 0 && f < at && c.args[f + 1] === DEMUXER[type], `${type} ${c.tool}: -f ${DEMUXER[type]} before the input`);
      assert.ok(w >= 0 && w < at && c.args[w + 1] === "file", `${type} ${c.tool}: only the file protocol`);
    }
  }
  assert.deepEqual(inputArgs("audio/wav", "/x.wav"), ["-protocol_whitelist", "file", "-f", "wav", "-i", "/x.wav"]);
  assert.match(deriveOne({ type: "video/webm", input, dir, run: recorder().run, exists: () => true }).failed, /not a voice note/, "no demuxer, nothing run");
}));

// A crafted sample, with the real ffprobe when this Mac has it: an ffconcat list named .mp4 that points at another file beside it.
// Left to guess, ffprobe opens it as concat and reads that other file; with the demuxer named, it refuses the file.
test("a crafted .mp4 that is really an ffconcat list is refused, and the file it points at is never read", { skip: !existsSync(TOOLS.ffprobe) && "no ffprobe on this machine" }, () => withDir((dir) => {
  const wav = Buffer.alloc(44 + 3200); wav.write("RIFF", 0); wav.writeUInt32LE(36 + 3200, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(3200, 40);
  writeFileSync(join(dir, "other.wav"), wav);
  const input = join(dir, "in.mp4"); writeFileSync(input, "ffconcat version 1.0\nfile other.wav\n");
  const seen = [];
  const run = (file, args, opts) => { seen.push(file.split("/").pop()); return file === TOOLS.ffprobe ? spawnReal(file, args, opts) : { status: 0, stdout: "" }; };
  const got = deriveOne({ type: "video/mp4", input, dir, run, exists: () => true });
  assert.match(got.failed ?? "", /^ffprobe failed/, "the list is not taken as a video");
  assert.deepEqual(seen, ["ffprobe"], "nothing else ran on it");
}));

// ---- (2) never through a shell ----

test("the Mac's commands run without a shell: no shell option reaches spawnSync for any tool", () => withDir((dir) => {
  const input = join(dir, "in.bin"); writeFileSync(input, "x");
  const all = [];
  for (const type of ["video/mp4", "audio/mp4", "image/heic"]) { const s = recorder(); deriveOne({ type, input, dir, run: s.run, exists: () => true }); all.push(...s.calls); }
  assert.deepEqual([...new Set(all.map((c) => c.tool))].sort(), ["ffmpeg", "ffprobe", "sips", "whisper-cli"]);
  for (const c of all) {
    assert.ok(!("shell" in c.opts) || c.opts.shell === false, `${c.tool} runs with no shell`);
    assert.ok(Array.isArray(c.args), `${c.tool} gets its arguments as a list`);
  }
}));
