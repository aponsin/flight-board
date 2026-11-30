// #C1434 (board-media-text-in-probe): voice notes and videos the owner sends become words and stills with nobody running a script.
// The probe's dispatch job (every minute, collector/probe-board.mjs) calls kickMedia after its own work: it asks the board what waits
// (GET /api/probe/media, the probe's own token) and, when this Mac can make something of one of them, starts scripts/media-text.mjs
// DETACHED and returns at once, so the job's minute is never held by a long video. One run at a time: the lock file holds the run's pid
// and start, and the run removes it when it ends; a lock whose pid is gone, or older than any run could be, no longer counts. The run
// gives each file mediaFileLimitSec and marks one that runs past it failed, so nothing is tried again in a loop. Its lines go to
// media-text.log beside the lock, kept to about a megabyte.
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { waitsFor } from "../scripts/media-tools.mjs";
import { resolveKnobs } from "../worker/knobs.mjs";
import { probeFetch } from "../scripts/probe-fetch.mjs";

export const MEDIA_SCRIPT = fileURLToPath(new URL("../scripts/media-text.mjs", import.meta.url));

// Whether process `pid` is still running (EPERM: it is, under another user).
export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

// The lock as written ({ pid, at }), or null when there is none or it is unreadable.
export function readLock(path, read = (p) => readFileSync(p, "utf8")) {
  try { const l = JSON.parse(read(path)); return Number.isSafeInteger(l?.pid) && Number.isFinite(l?.at) ? l : null; } catch { return null; }
}

// One minute's check. Returns { started, why } (and the pid when it started one); throws nothing the dispatch would have to handle
// except a failed read of the board, which the caller logs.
export async function kickMedia({ base, headers, fetchImpl = fetch, dir, configPath, envFile, fetchTimeoutMs, spawnImpl = spawn, isAlive = alive, canMake = (type) => waitsFor(type) === null,
  now = Date.now, read = (p) => readFileSync(p, "utf8"), log = () => {} }) {
  if (!dir || !configPath || !envFile) return { started: false, why: "no state folder, config or env file" };
  const lockPath = join(dir, "media-text.lock"), logPath = join(dir, "media-text.log");
  let ops; try { ops = JSON.parse(read(configPath))?.ops; } catch { ops = undefined; }
  const limitMs = resolveKnobs(ops).values.mediaFileLimitSec * 1000;
  // A run lists at most five files (the Worker's pendingMedia), each within its limit, plus its reads and posts.
  const lock = readLock(lockPath, read);
  if (lock && isAlive(lock.pid) && now() - lock.at < 5 * limitMs + 120_000) return { started: false, why: `a run is going (pid ${lock.pid})` };
  const r = await probeFetch({ base, headers }, "/api/probe/media", { method: "GET", ...(fetchTimeoutMs ? { timeoutMs: fetchTimeoutMs } : {}), fetchImpl });
  if (!r.ok) throw new Error(`media list answered ${r.status}`);
  const files = (await r.json())?.files;
  const ready = (Array.isArray(files) ? files : []).filter((f) => typeof f?.type === "string" && canMake(f.type));
  if (!ready.length) return { started: false, why: Array.isArray(files) && files.length ? `${files.length} wait for whisper.cpp` : "nothing waits" };
  // Keep the log to about a megabyte: past it, the next run starts it again.
  try { if (statSync(logPath).size > 1_000_000) rmSync(logPath, { force: true }); } catch { /* no log yet */ }
  const fd = openSync(logPath, "a", 0o600);
  let child;
  try {
    child = spawnImpl(process.execPath, [MEDIA_SCRIPT, "--config", configPath, "--env", envFile, "--lock", lockPath], { detached: true, stdio: ["ignore", fd, fd] });
  } finally { closeSync(fd); }
  child.unref?.();
  writeFileSync(lockPath, JSON.stringify({ pid: child.pid, at: now() }), { mode: 0o600 });
  log(`media: started a run for ${ready.length} file(s), pid ${child.pid}`);
  return { started: true, pid: child.pid, why: `${ready.length} file(s)` };
}
