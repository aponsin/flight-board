// #C1468: a decoy "browser" for the cleanup tests: a folder named rb-decoy-… and a process whose command line carries --user-data-dir=<that folder>, the way a real browser's does.
// Its stop and its removal are registered the moment each is made (t.after), so they happen whether the test passes or fails; they stop only that process, by its process id, never by name.
// The process also ends by itself if the test process is killed before the hook runs (it watches its parent), and after two minutes at the latest, so none is left on the machine.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The process ids of the processes whose command line has --user-data-dir=<dir> (dir is a folder made for one test, so nothing else matches).
export const pidsWithDir = (dir) => spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout.split("\n")
  .filter((l) => l.includes(`--user-data-dir=${dir}`)).map((l) => Number(l.trim().split(/\s+/)[0])).filter((n) => Number.isInteger(n) && n !== process.pid);
export const running = (dir) => pidsWithDir(dir).length > 0;

const WATCH = "const p=process.ppid;setInterval(()=>{try{process.kill(p,0)}catch{process.exit()}},500);setTimeout(()=>process.exit(),120000)";
export function makeDecoy(t, prefix = "rb-decoy-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, ["-e", WATCH, "--", "--headless=new", `--user-data-dir=${dir}`], { stdio: "ignore" });
  t.after(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } });
  return { dir, pid: child.pid };
}
// A folder for a start that is meant to clean up after itself: if the code under test leaves a process with that folder behind, it is stopped here, by its process id.
// Stops every process that has --user-data-dir=<dir>, by its process id, and removes the folder. dir is a folder made for one test, so nothing else matches.
export function stopDir(dir) {
  for (const pid of pidsWithDir(dir)) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
  rmSync(dir, { recursive: true, force: true });
}
export function ownDir(t, prefix = "rb-own-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => stopDir(dir));
  return dir;
}
