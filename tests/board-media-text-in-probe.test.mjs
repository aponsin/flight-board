// #C1434 (board-media-text-in-probe): the probe's dispatch job starts the Mac's media run on its own when a voice note, video or HEIC
// picture waits, detached so its minute is never held; one run at a time (a lock with the run's pid); each file gets mediaFileLimitSec,
// and one that runs past it is marked failed, so it is picked up once and never tried again in a loop.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDb } from "./helpers/d1-sqlite.mjs";
import worker from "../worker/board-worker.mjs";
import { refuse } from "../worker/board-store.mjs";
import { putFile, linkFiles } from "../worker/file-store.mjs";
import { KNOBS, resolveKnobs } from "../worker/knobs.mjs";
import { kickMedia, readLock, alive, MEDIA_SCRIPT } from "../collector/media-kick.mjs";
import { waitsFor, TOOLS } from "../scripts/media-tools.mjs";
import { deriveOne, runOnce, limitOf, main } from "../scripts/media-text.mjs";

const NOW = 1_800_000_000_000;
const temp = () => mkdtempSync(join(tmpdir(), "media-probe-"));
const listing = (files, status = 200) => async () => new Response(JSON.stringify({ files }), { status });
const child = (pid = 4242) => { const c = { pid, unrefd: false, unref() { c.unrefd = true; } }; return c; };
const kick = (dir, over = {}) => {
  const spawned = [];
  const cfg = join(dir, "board.config.json");
  if (!existsSync(cfg)) writeFileSync(cfg, JSON.stringify({ ops: { mediaFileLimitSec: 600 } }));
  return { spawned, run: () => kickMedia({ base: "https://board.test", headers: { "cf-access-client-id": "x" }, dir, configPath: cfg, envFile: join(dir, "probe.env"), fetchTimeoutMs: 8000,
    fetchImpl: listing([{ id: "a".repeat(24), name: "memo.m4a", type: "audio/mp4" }]), canMake: () => true, isAlive: () => false, now: () => NOW,
    spawnImpl: (cmd, args, opts) => { const c = child(); spawned.push({ cmd, args, opts, c }); return c; }, ...over }) };
};

test("a file waits: the run is started detached with the board config, the env file and the lock, and the lock holds its pid", async () => {
  const dir = temp();
  try {
    const k = kick(dir);
    const r = await k.run();
    assert.deepEqual([r.started, r.pid], [true, 4242]);
    assert.equal(k.spawned.length, 1);
    const s = k.spawned[0];
    assert.equal(s.cmd, process.execPath);
    assert.deepEqual(s.args, [MEDIA_SCRIPT, "--config", join(dir, "board.config.json"), "--env", join(dir, "probe.env"), "--lock", join(dir, "media-text.lock")]);
    assert.equal(s.opts.detached, true); assert.equal(s.c.unrefd, true, "the job does not wait for it");
    assert.equal(s.opts.stdio[0], "ignore");
    assert.deepEqual(readLock(join(dir, "media-text.lock")), { pid: 4242, at: NOW });
    assert.equal(statSync(join(dir, "media-text.lock")).mode & 0o077, 0);
    assert.match(MEDIA_SCRIPT, /scripts\/media-text\.mjs$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("one run at a time: a live, fresh lock starts nothing and reads nothing; a dead pid or a lock older than any run could be does not count", async () => {
  const dir = temp();
  try {
    writeFileSync(join(dir, "media-text.lock"), JSON.stringify({ pid: 99, at: NOW - 60_000 }));
    let reads = 0;
    const going = await kick(dir, { isAlive: (p) => p === 99, fetchImpl: async () => { reads++; return new Response("{}"); } }).run();
    assert.equal(going.started, false); assert.match(going.why, /a run is going \(pid 99\)/); assert.equal(reads, 0, "the minute is not even spent on a read");
    assert.equal((await kick(dir, { isAlive: () => false }).run()).started, true, "the pid is gone: the lock is left over");
    // 5 files x the 600 s limit + 120 s: older than that, a live pid is not this run's any more.
    writeFileSync(join(dir, "media-text.lock"), JSON.stringify({ pid: 99, at: NOW - (5 * 600_000 + 120_001) }));
    assert.equal((await kick(dir, { isAlive: () => true }).run()).started, true);
    writeFileSync(join(dir, "media-text.lock"), JSON.stringify({ pid: 99, at: NOW - (5 * 600_000 + 119_000) }));
    assert.equal((await kick(dir, { isAlive: () => true }).run()).started, false);
    writeFileSync(join(dir, "media-text.lock"), "not json");
    assert.equal((await kick(dir, { isAlive: () => true }).run()).started, true, "an unreadable lock is none");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("nothing is started when nothing waits, or when what waits needs whisper.cpp that is not installed; a refused list read throws for the job to log", async () => {
  const dir = temp();
  try {
    const none = kick(dir, { fetchImpl: listing([]) });
    assert.deepEqual(await none.run(), { started: false, why: "nothing waits" }); assert.equal(none.spawned.length, 0);
    const deaf = kick(dir, { canMake: () => false });
    assert.match((await deaf.run()).why, /1 wait for whisper\.cpp/); assert.equal(deaf.spawned.length, 0);
    await assert.rejects(kick(dir, { fetchImpl: listing([], 403) }).run(), /media list answered 403/);
    assert.equal(existsSync(join(dir, "media-text.lock")), false, "no lock without a run");
    assert.deepEqual(await kickMedia({ dir: "", configPath: "x", envFile: "y" }), { started: false, why: "no state folder, config or env file" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the probe's minute is not blocked: with a real child that runs on, kickMedia returns at once", async () => {
  const dir = temp();
  let pid = null;
  try {
    const t0 = Date.now();
    const r = await kick(dir, { now: Date.now, spawnImpl: (cmd, args, opts) => spawn(cmd, ["-e", "setTimeout(() => {}, 20000)"], opts) }).run();
    pid = r.pid;
    assert.ok(Date.now() - t0 < 2000, "returned while the run goes on");
    assert.equal(alive(pid), true);
    assert.equal(alive(-1), false); assert.equal(alive(0), false);
  } finally { if (pid) try { process.kill(pid); } catch { /* gone */ } rmSync(dir, { recursive: true, force: true }); }
});

test("the dispatch job starts it after its own work, and a failure there never fails the dispatch", () => {
  const src = readFileSync(new URL("../collector/probe-board.mjs", import.meta.url), "utf8");
  assert.match(src, /await run\.step\("write the dispatch files"[^\n]*\n[^\n]*\n[^\n]*\n\s*try \{ await run\.step\("start the media run", \(\) => kickMedia\(\{ base, headers, fetchImpl, dir: team\.dir, configPath: get\("--config"\), envFile: get\("--env"\), fetchTimeoutMs: FETCH_TIMEOUT_MS, log: run\.log \}\)\); \}\n\s*catch \(e\) \{ run\.log\(`media: not started/);
});

// ---- the run itself: the limit, what it skips, and the lock ----

test("mediaFileLimitSec is a setting: 15 minutes by default, 2 to 60 minutes, read from the board config's ops", () => {
  assert.deepEqual({ ...KNOBS.mediaFileLimitSec, label: undefined }, { default: 900, min: 120, max: 3600, label: undefined });
  assert.equal(resolveKnobs({ mediaFileLimitSec: 30 }).values.mediaFileLimitSec, 900, "too low: the default stands");
  const dir = temp();
  try {
    writeFileSync(join(dir, "c.json"), JSON.stringify({ ops: { mediaFileLimitSec: 300 } }));
    assert.equal(limitOf(join(dir, "c.json")), 300);
    assert.equal(limitOf(join(dir, "missing.json")), 900);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a file gets its limit for all its commands together: each command no more than what is left, and past it the file fails", () => {
  let clock = 0;
  const seen = [];
  // Each command "takes" 40 s of the 100 s limit; the third finds 20 s left and is cut at that.
  const run = (file, args, opts) => { seen.push([file.split("/").pop(), opts.timeout]); clock += 40_000; if (opts.timeout < 40_000) return { error: { code: "ETIMEDOUT" } };
    if (file.endsWith("ffprobe")) return { status: 0, stdout: JSON.stringify({ format: { duration: "8" }, streams: [{ codec_type: "audio" }] }) }; writeFileSync(args.at(-1), "x"); return { status: 0, stdout: "" }; };
  const dir = temp();
  try {
    const got = deriveOne({ type: "video/mp4", input: join(dir, "in.mp4"), dir, run, exists: () => true, read: () => Buffer.from([0xff, 0xd8, 0xff]), limitMs: 100_000, now: () => clock });
    assert.deepEqual(got, { failed: "ffmpeg ran past its time limit" });
    assert.deepEqual(seen, [["ffprobe", 100_000], ["ffmpeg", 60_000], ["ffmpeg", 20_000]]);
    // Its words run out of time after its stills: it fails, rather than being kept with stills only (it would run past again).
    clock = 0; seen.length = 0;
    // Every command takes 1 s but whisper-cli, which would take 200 s: the stills are made, then its words are cut at what is left.
    const slowWords = (file, args, opts) => {
      const tool = file.split("/").pop(), cost = tool === "whisper-cli" ? 200_000 : 1_000;
      seen.push([tool, opts.timeout]); clock += Math.min(cost, opts.timeout);
      if (cost > opts.timeout) return { error: { code: "ETIMEDOUT" } };
      if (tool === "ffprobe") return { status: 0, stdout: JSON.stringify({ format: { duration: "8" }, streams: [{ codec_type: "audio" }] }) };
      writeFileSync(tool === "whisper-cli" ? args[args.indexOf("-of") + 1] + ".txt" : args.at(-1), "x"); return { status: 0, stdout: "" };
    };
    const w = deriveOne({ type: "video/mp4", input: join(dir, "in.mp4"), dir, run: slowWords, exists: () => true, read: () => Buffer.from([0xff, 0xd8, 0xff]), limitMs: 100_000, now: () => clock });
    assert.deepEqual(w, { failed: "whisper-cli ran past its time limit" });
    assert.deepEqual(seen.at(-1), ["whisper-cli", 94_000], "1 s each for ffprobe, four stills and the sound's WAV: 94 s left");
    // Spent before it starts: nothing runs.
    seen.length = 0;
    assert.deepEqual(deriveOne({ type: "audio/mp4", input: "x", dir, run, exists: () => true, limitMs: 0, now: () => 0 }), { failed: "ran past its time limit" });
    assert.deepEqual(seen, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a run does not even download what this Mac cannot make yet (no whisper.cpp), so a run every minute costs one list read", async () => {
  const dir = temp();
  try {
    const env = join(dir, "probe.env");
    writeFileSync(env, "BOARD_SERVICE_TOKEN_ID=id.access\nBOARD_SERVICE_TOKEN_SECRET=s\nBOARD_BASE_URL=https://board.test\n", { mode: 0o600 });
    const urls = [];
    const fetchImpl = async (url) => { urls.push(url); return new Response(JSON.stringify({ files: [{ id: "a".repeat(24), name: "memo.m4a", type: "audio/mp4" }] })); };
    const r = await runOnce({ envFile: env, fetchImpl, waitOf: (t) => waitsFor(t, { exists: (p) => p === TOOLS.sips }), derive: () => assert.fail("not made"), tmp: dir });
    assert.deepEqual(urls, ["https://board.test/api/probe/media"]);
    assert.match(r.lines[0], /waits \(whisper\.cpp is not installed/);
    assert.equal(waitsFor("image/heic", { exists: (p) => p === TOOLS.sips }), null, "a HEIC picture needs only sips");
    assert.equal(waitsFor("video/mp4", { exists: () => true }), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the run removes its lock when it ends, whatever happened", async () => {
  const dir = temp();
  try {
    const lock = join(dir, "media-text.lock");
    writeFileSync(lock, JSON.stringify({ pid: 1, at: 1 }));
    let code = null;
    await main(["--config", join(dir, "none.json"), "--env", join(dir, "none.env"), "--lock", lock], { out: () => {}, err: () => {}, exit: (c) => { code = c; } });
    assert.equal(code, 1); assert.equal(existsSync(lock), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- picked up once, end to end: the run against the real Worker routes ----

test("a waiting file is picked up once: the first run makes and posts it, the next finds nothing; a failure is said once and not tried again", async () => {
  const env = { DB: makeDb(), FILES: (() => { const m = new Map(); return { m, put: async (k, v) => { m.set(k, v); }, get: async (k) => (m.has(k) ? { body: m.get(k) } : null), delete: async (k) => { m.delete(k); } }; })() };
  const fetchImpl = (url, init = {}) => worker.fetch(new Request(url, init), env, null, NOW, async () => ({ who: "probe", role: "probe" }));
  const iso = (brand) => new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode("ftyp" + brand), ...new Uint8Array(12)]);
  const ids = [];
  for (const [type, brand] of [["audio/mp4", "M4A "], ["video/mp4", "isom"]]) {
    const r = await putFile({ db: env.DB, bucket: env.FILES, now: NOW, who: "owner", refuse }, { name: `n.${brand.trim()}`, type, raw: iso(brand) });
    await linkFiles(env.DB, NOW, "message", `m-${ids.length}`, [r.id]); ids.push(r.id);
  }
  const dir = temp();
  try {
    const envFile = join(dir, "probe.env");
    writeFileSync(envFile, "BOARD_SERVICE_TOKEN_ID=id.access\nBOARD_SERVICE_TOKEN_SECRET=s\nBOARD_BASE_URL=https://board.test\n", { mode: 0o600 });
    let made = 0;
    const derive = ({ type }) => { made++; return type === "audio/mp4" ? { transcript: "Ship it." } : { failed: "ffmpeg ran past its time limit" }; };
    const first = await runOnce({ envFile, fetchImpl, derive, waitOf: () => null, tmp: dir, limitMs: 1000 });
    assert.equal(first.ok, true, first.lines.join("\n")); assert.equal(made, 2);
    const second = await runOnce({ envFile, fetchImpl, derive, waitOf: () => null, tmp: dir, limitMs: 1000 });
    assert.deepEqual(second.lines, ["MEDIA nothing waits"]); assert.equal(made, 2, "nothing made twice");
    const rows = (await env.DB.prepare("SELECT source_id, kind, text FROM file_derived ORDER BY kind").all()).results;
    assert.deepEqual(rows.map((r) => [r.source_id, r.kind, r.text]), [[ids[1], "failed", "ffmpeg ran past its time limit"], [ids[0], "transcript", "Ship it."]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
