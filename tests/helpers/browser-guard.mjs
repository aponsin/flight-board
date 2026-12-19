// #C1473: a guard for a real browser a test starts (tests/helpers/real-browser.mjs). When the test process is killed (the runner is killed, a mutation run is stopped) nothing runs its
// cleanup, and the headless Chrome and its rb-… profile folder stayed on the machine for hours (2026-12-18). The guard is a small process of its own that watches the test process:
// the moment that one is gone it stops the browser, by its process id, and removes the browser's profile folder, and no other process or folder.
// It stops only processes whose command line carries --user-data-dir=<this folder> (the browser and its helpers; a process id that was reused by something else is left alone), and it
// removes only a folder whose name starts with rb- under the temp folder. While the test process lives it ends by itself once the folder is gone and no process carries it (the normal stop removed both); once the test process is gone it always sweeps, whether or not the folder is still there; ten minutes at the latest.
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";

const GUARD = `
const { spawnSync } = require("node:child_process");
const { existsSync, rmSync, realpathSync } = require("node:fs");
const { basename, dirname } = require("node:path");
const [parent, pid, dir, temp] = process.argv.slice(1);
const alive = (p) => { try { process.kill(Number(p), 0); return true; } catch (e) { return e.code === "EPERM"; } };
const withDir = () => spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout.split(String.fromCharCode(10)).filter((l) => l.includes("--user-data-dir=" + dir)).map((l) => Number(l.trim().split(" ")[0])).filter((n) => Number.isInteger(n) && n !== process.pid);
const mine = () => { try { return basename(dir).startsWith("rb-") && realpathSync(dirname(dir)) === realpathSync(temp); } catch (e) { return false; } };
const end = Date.now() + 600000;
const tick = setInterval(() => {
  if (Date.now() > end) { process.exit(0); }
  // While the test process lives nothing is touched. The guard then ends only when the folder is gone AND no process carries it any more (the normal stop removed both); a folder removed first,
  // with the browser still running, is watched on, because the browser writes it again and the test process can still be killed (Checker 2).
  if (alive(parent)) { if (!existsSync(dir) && !withDir().length) process.exit(0); return; }
  clearInterval(tick);
  // The browser and its helper processes (each carries the folder) are stopped by process id, then the folder is removed; a browser that is still dying can write into it, so this is tried again.
  let tries = 0;
  const sweep = () => {
    for (const p of withDir()) { try { process.kill(p, "SIGKILL"); } catch (e) { /* gone */ } }
    if (mine()) { try { rmSync(dir, { recursive: true, force: true }); } catch (e) { /* tried again */ } }
    if ((!existsSync(dir) && !withDir().length) || ++tries >= 15) process.exit(0);
    setTimeout(sweep, 300);
  };
  sweep();
}, 400);
`;

// Starts the guard for the browser process \`pid\` whose profile folder is \`dir\`. \`parent\` is the process it watches (the test process). Returns the guard's process id.
export function guardBrowser({ pid, dir, parent = process.pid }) {
  const g = spawn(process.execPath, ["-e", GUARD, "--", String(parent), String(pid), dir, realpathSync(tmpdir())], { stdio: "ignore", detached: true });
  g.unref();
  return g.pid;
}
export const guardIsRunning = (gpid) => { try { process.kill(gpid, 0); return true; } catch { return false; } };
