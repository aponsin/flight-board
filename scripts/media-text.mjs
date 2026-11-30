#!/usr/bin/env node
// #C1433 (board-media-attachments, the owner's B in the board thread): what agents can understand of a voice note, a video or an
// iPhone picture the owner sent on the board. For each one waiting (GET /api/probe/media: the owner's, sent this week, nothing made
// from it yet), this script on the Mac reads its bytes, makes
//   a voice note (M4A, MP3, WAV)  its transcript   (ffmpeg to 16 kHz WAV, then whisper.cpp's whisper-cli)
//   a video (MP4, MOV)            up to 4 stills   (ffmpeg, evenly through it) and the transcript of its sound, when it has some
//   a HEIC picture                one JPEG copy    (sips, which every Mac has; only Safari draws HEIC)
// and gives them back (POST /api/probe/media/<id>). read_inbox and the board's view then carry them beside the file.
//   node scripts/media-text.mjs --config <the board config> --env <the probe's env file> [--model <whisper model>] [--lock <file>]
// #C1434: the probe's dispatch job starts it on its own when a file waits (collector/media-kick.mjs), detached, so the probe's minute is
// never held. Each file gets mediaFileLimitSec (the board config's ops, worker/knobs.mjs) for all its commands together; a file that runs
// past it is marked failed, so it is never tried again in a loop. --lock names the file the job wrote with this run's pid; it is removed at the end.
// Auth and address as scripts/put-file.mjs: the probe's own Access token, only to the address the owner's own files name. The probe
// can read only the files that wait for this, never any other. The bytes go to a fresh folder only this user can read, removed after.
// Until whisper.cpp is installed (the owner's install step), voice notes and videos stay waiting and are made on the first run after.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configAddress, credentials } from "./put-file.mjs";
import { TOOLS, MODEL, kindOf, waitsFor } from "./media-tools.mjs";
import { FETCH_TIMEOUT_MS } from "../collector/probe-board.mjs";
import { FRAMES_MAX, FRAME_MAX_BYTES, TRANSCRIPT_MAX } from "../worker/file-store.mjs";
import { resolveKnobs } from "../worker/knobs.mjs";

export { TOOLS, MODEL };
export const STILLS = 4;
const EXT = { "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/wav": "wav", "video/mp4": "mp4", "video/quicktime": "mov", "image/heic": "heic" };
const short = (s) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
// #C1437 (Security's INFO 3 on #C1433): ffmpeg and ffprobe never guess what an owner-sent file is. Left to guess, a file named .mp4 that
// is really an ffconcat list or a playlist makes them open other files on this Mac and read them into the stills or the words. So each
// input is read with the one demuxer its sniffed type allows, and only through the file protocol.
export const DEMUXER = { "video/mp4": "mov", "video/quicktime": "mov", "audio/mp4": "mov", "audio/mpeg": "mp3", "audio/wav": "wav" };
export const inputArgs = (type, input) => ["-protocol_whitelist", "file", "-f", DEMUXER[type], "-i", input];

// A command, never through a shell: { ok, out, why }. `run` is spawnSync's shape, so a test passes its own. #C1434: `left` is what is left of
// the file's time limit (ms); the command gets no more than that, and none at all once it is spent.
function call(run, file, args, timeoutMs, left = Infinity) {
  if (!(left > 0)) return { ok: false, why: "ran past its time limit" };
  const cut = left < timeoutMs, t = Math.ceil(Math.min(timeoutMs, left));
  const r = run(file, args, { encoding: "utf8", ...(Number.isFinite(t) ? { timeout: t } : {}), maxBuffer: 8 * 1024 * 1024 });
  if (r.error) return { ok: false, why: r.error.code === "ETIMEDOUT" ? (cut ? `${file.split("/").pop()} ran past its time limit` : `${file.split("/").pop()} ran past ${Math.round(t / 1000)} s`) : `${file.split("/").pop()} could not start` };
  if (r.status !== 0) return { ok: false, why: `${file.split("/").pop()} failed: ${short(String(r.stderr ?? "").split("\n").filter(Boolean).pop())}` };
  return { ok: true, out: String(r.stdout ?? "") };
}

// whisper-cli's text, as the transcript: its own blank lines and the [BLANK_AUDIO] marks dropped, at most TRANSCRIPT_MAX characters.
export function cleanTranscript(text) {
  const t = String(text ?? "").replace(/\[(BLANK_AUDIO|MUSIC|NOISE|SILENCE)\]/gi, " ").split("\n").map((l) => l.trim()).filter(Boolean).join("\n").trim();
  return t.length > TRANSCRIPT_MAX ? t.slice(0, TRANSCRIPT_MAX - 1) + "…" : t;
}

// Where in a video of `seconds` the stills are taken: STILLS times, each in the middle of its stretch, so neither the black first
// frame nor the last one. A clip under a second gives one still at its start.
export function stillTimes(seconds, n = STILLS) {
  if (!(seconds >= 1)) return [0];
  return Array.from({ length: n }, (_, k) => Math.round(((k + 0.5) * seconds * 1000) / n) / 1000);
}

// The words of a sound file: ffmpeg makes the 16 kHz mono WAV whisper-cli reads, whisper-cli writes <dir>/words.txt.
function transcribe({ cmd, read, tools, model, dir, input, type }) {
  const wav = join(dir, "sound.wav");
  const a = cmd(tools.ffmpeg, ["-nostdin", "-v", "error", "-y", ...inputArgs(type, input), "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav]);
  if (!a.ok) return a;
  const w = cmd(tools.whisper, ["-m", model, "-f", wav, "-l", "auto", "-nt", "-otxt", "-of", join(dir, "words")]);
  if (!w.ok) return w;
  let text; try { text = read(join(dir, "words.txt"), "utf8"); } catch { return { ok: false, why: "whisper-cli wrote no text" }; }
  return { ok: true, transcript: cleanTranscript(text) };
}

// What to send for one file: { transcript?, frames?, failed? }, or { wait: why } when it should stay waiting (whisper.cpp not
// installed yet). Pure apart from what is passed in, so a test runs it with a fixed sample and its own commands. #C1434: `limitMs` is the
// file's time limit for all its commands together (`now` the clock); past it the file fails, so it is not tried again.
export function deriveOne({ type, input, dir, run = spawnSync, read = readFileSync, exists = existsSync, tools = TOOLS, model = MODEL, limitMs = Infinity, now = Date.now }) {
  const kind = kindOf(type);
  const deadline = now() + limitMs;
  const cmd = (file, args) => call(run, file, args, limitMs, deadline - now());
  if (!kind || (kind !== "picture" && !DEMUXER[type])) return { failed: `not a voice note, video or HEIC picture (${short(type)})` };
  if (kind === "picture") {
    const out = join(dir, "picture.jpg");
    const s = cmd(tools.sips, ["-s", "format", "jpeg", "-s", "formatOptions", "80", "--resampleHeightWidthMax", "2048", input, "--out", out]);
    if (!s.ok) return { failed: s.why };
    const jpg = read(out);
    return jpg.length > FRAME_MAX_BYTES ? { failed: "the JPEG copy is over 2 MB" } : { frames: [Buffer.from(jpg).toString("base64")] };
  }
  const wait = waitsFor(type, { exists, tools, model });
  if (wait) return { wait };
  if (kind === "audio") {
    const t = transcribe({ cmd, read, tools, model, dir, input, type });
    if (!t.ok) return { failed: t.why };
    return t.transcript ? { transcript: t.transcript } : { failed: "no words were heard" };
  }
  // A video: how long it is and whether it has sound, then its stills and (with sound) its words.
  const p = cmd(tools.ffprobe, ["-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", "-protocol_whitelist", "file", "-f", DEMUXER[type], input]);
  if (!p.ok) return { failed: p.why };
  let info = {}; try { info = JSON.parse(p.out); } catch { return { failed: "ffprobe gave no reading" }; }
  const seconds = Number(info?.format?.duration), sound = (info?.streams ?? []).some((s) => s?.codec_type === "audio");
  const frames = [];
  for (const [k, at] of stillTimes(seconds).slice(0, FRAMES_MAX).entries()) {
    const out = join(dir, `still-${k + 1}.jpg`);
    const f = cmd(tools.ffmpeg, ["-nostdin", "-v", "error", "-y", "-ss", String(at), ...inputArgs(type, input), "-frames:v", "1", "-vf", "scale='min(1280,iw)':-2", "-q:v", "4", out]);
    if (!f.ok) return { failed: f.why };
    const jpg = read(out);
    if (jpg.length && jpg.length <= FRAME_MAX_BYTES) frames.push(Buffer.from(jpg).toString("base64"));
  }
  const got = {};
  if (frames.length) got.frames = frames;
  if (sound) {
    const t = transcribe({ cmd, read, tools, model, dir, input, type });
    if (t.ok && t.transcript) got.transcript = t.transcript;
    // Out of time on its words: the stills are not enough to call it done, and trying again would run past the limit again, so it fails.
    else if (!t.ok && /time limit/.test(t.why)) return { failed: t.why };
  }
  return got.frames || got.transcript ? got : { failed: "no still and no words could be made" };
}

// One run: every waiting file, oldest first. Returns the lines to print and whether all went.
export async function runOnce({ envFile, configPath, fetchImpl = fetch, derive = deriveOne, model = MODEL, tmp = tmpdir(), settingsText, limitMs = Infinity, waitOf = (type) => waitsFor(type, { model }) }) {
  const address = configAddress(configPath, settingsText === undefined ? {} : { settingsText });
  if (!address.ok) return { ok: false, lines: [`MEDIA FAILED: ${address.reason}`] };
  const c = credentials(envFile, { address });
  if (!c.ok) return { ok: false, lines: [`MEDIA FAILED: ${c.reason}`] };
  const get = (path, init = {}) => fetchImpl(`${c.base}${path}`, { ...init, headers: { ...c.headers, ...init.headers }, redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS * 8) });
  let list;
  try { const r = await get("/api/probe/media"); if (!r.ok) return { ok: false, lines: [`MEDIA FAILED: the board answered ${r.status}`] }; list = (await r.json())?.files; }
  catch (e) { return { ok: false, lines: [`MEDIA FAILED: the board could not be reached (${short(e?.name)})`] }; }
  if (!Array.isArray(list) || !list.length) return { ok: true, lines: ["MEDIA nothing waits"] };
  const lines = [];
  let ok = true;
  for (const f of list) {
    if (typeof f?.id !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(f.id) || !EXT[f.type]) continue;
    // #C1434: a file this Mac cannot make anything of yet (no whisper.cpp) is not even downloaded, so a run every minute costs one list read.
    const wait = waitOf(f.type);
    if (wait) { lines.push(`MEDIA ${f.id} ${short(f.name)}: waits (${wait})`); continue; }
    const dir = mkdtempSync(join(tmp, "board-media-")); // mode 700: only this user reads the bytes
    try {
      let bytes;
      try { const r = await get(`/api/probe/media/${f.id}`); if (!r.ok) { ok = false; lines.push(`MEDIA ${f.id}: the board answered ${r.status} for its bytes`); continue; } bytes = new Uint8Array(await r.arrayBuffer()); }
      catch (e) { ok = false; lines.push(`MEDIA ${f.id}: its bytes could not be read (${short(e?.name)})`); continue; }
      const input = join(dir, `in.${EXT[f.type]}`);
      writeFileSync(input, bytes, { mode: 0o600 });
      const made = derive({ type: f.type, input, dir, model, limitMs });
      if (made.wait) { lines.push(`MEDIA ${f.id} ${short(f.name)}: waits (${made.wait})`); continue; }
      let r;
      try { r = await get(`/api/probe/media/${f.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(made) }); }
      catch (e) { ok = false; lines.push(`MEDIA ${f.id}: the board could not be reached (${short(e?.name)})`); continue; }
      let body = null; try { body = await r.json(); } catch { /* not JSON */ }
      if (!r.ok || body?.ok !== true) { ok = false; const w = body?.refused?.rule; lines.push(`MEDIA ${f.id}: the board answered ${r.status}${typeof w === "string" && /^[a-z0-9 -]{1,60}$/i.test(w) ? ` (${w})` : ""}`); continue; }
      lines.push(made.failed ? `MEDIA ${f.id} ${short(f.name)}: failed, said so (${short(made.failed)})` : `MEDIA ${f.id} ${short(f.name)}: ${made.transcript ? `${made.transcript.length} characters of words` : "no words"}, ${made.frames?.length ?? 0} still(s)`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  return { ok, lines };
}

export async function main(argv, { out = (l) => console.log(l), err = (l) => console.error(l), exit = (c) => process.exit(c), ...rest } = {}) {
  const get = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv.some((a) => a === "--base" || a.startsWith("--base="))) { err("MEDIA FAILED: there is no --base: the board's address is storeUrl in the board config (or BOARD_BASE_URL in the env file)"); return exit(1); }
  const model = get("--model") ?? MODEL;
  if (!statOk(model) && get("--model")) { err(`MEDIA FAILED: no whisper model at ${model}`); return exit(1); }
  const configPath = get("--config") ?? process.env.BOARD_CONFIG, lock = get("--lock");
  let r;
  try { r = await runOnce({ envFile: get("--env") ?? process.env.BOARD_ENV_FILE, configPath, model, limitMs: limitOf(configPath) * 1000, ...(get("--model") ? { waitOf: (type) => waitsFor(type, { model }) } : {}), ...rest }); }
  finally { if (lock) rmSync(lock, { force: true }); }
  for (const l of r.lines) (r.ok ? out : err)(l);
  return exit(r.ok ? 0 : 1);
}
// One file's time limit, in seconds: mediaFileLimitSec from the board config's ops (its default when the config can't be read).
export function limitOf(configPath, read = (p) => readFileSync(p, "utf8")) {
  let ops; try { ops = JSON.parse(read(configPath))?.ops; } catch { ops = undefined; }
  return resolveKnobs(ops).values.mediaFileLimitSec;
}
const statOk = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main(process.argv.slice(2));
