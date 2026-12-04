// #C1455 (12-04: Demos' watch from pin f1362bba ran on through three installs and two app restarts, and each re-arm said "already running; nothing to arm"): when the watch already running
// for a role is from another install than the pinned one, a re-arm from the pinned copy stops it and takes over, and says so in one line. The same pin is still "already running"; with
// none running one starts. Real processes under a scratch HOME: the real code in the pinned install, an old watch that does what old code does (beats its pid file until told to stop).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, cpSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { oldPinOf, stopOldWatch, replacedLine, stuckLine } from "../scripts/wake-watch.mjs";
import { dispatchPidFile } from "../gate/reset.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OLD = "1".repeat(8) + "a".repeat(32), NEW = "2".repeat(8) + "b".repeat(32);
const settings = (sha) => JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: `'/n/node' '/h/.flight-board/install/${sha}/gate/stop.mjs' --config '/c/board.config.json' --store` }] }] } });
const line = (sha, role) => `/opt/homebrew/bin/node /Users/x/.flight-board/install/${sha}/scripts/wake-watch.mjs --config /c/board.config.json --role ${role} --once`;

test("oldPinOf: only a node wake-watch of this role from another install is old; the same pin, another role, a checkout, current or no pin is not", () => {
  assert.equal(oldPinOf(line(OLD, "Demos"), "Demos", NEW), OLD);
  assert.equal(oldPinOf(line(OLD, "Checker 2") + "\n", "Checker 2", NEW), OLD);
  assert.equal(oldPinOf(line(NEW, "Demos"), "Demos", NEW), null, "the same pin");
  assert.equal(oldPinOf(line(OLD, "Checker 2"), "Checker", NEW), null, "another role");
  assert.equal(oldPinOf(line(OLD, "Demos"), "Demos", null), null, "no pin");
  assert.equal(oldPinOf("node /Users/x/.flight-board/current/scripts/wake-watch.mjs --role Demos --once", "Demos", NEW), null);
  assert.equal(oldPinOf("node /Users/x/code/flight-board/scripts/wake-watch.mjs --role Demos --once", "Demos", NEW), null);
  assert.equal(oldPinOf(`grep /Users/x/.flight-board/install/${OLD}/scripts/wake-watch.mjs --role Demos`, "Demos", NEW), null, "not a node process");
  assert.equal(oldPinOf(`node /x/.flight-board/install/${OLD}/scripts/other.mjs wake-watch.mjs --role Demos`, "Demos", NEW), null, "the install's wake-watch itself");
  for (const t of ["", null, undefined]) assert.equal(oldPinOf(t, "Demos", NEW), null);
});

test("stopOldWatch: it signals only an old watch, and only when the arming copy is the pinned install", async () => {
  const sent = [];
  let alive = true;
  const kill = (pid, sig) => { if (sig === 0) { if (!alive) throw Object.assign(new Error("gone"), { code: "ESRCH" }); return; } sent.push([pid, sig]); alive = false; };
  const base = { pid: 4242, role: "Demos", own: NEW, settingsText: settings(NEW), argsOf: () => line(OLD, "Demos"), kill };
  for (const [why, o] of [["the arming copy is not the pin", { own: OLD }], ["the arming copy is no install", { own: null }], ["no pin", { settingsText: "{}" }], ["the running watch is on the pin", { argsOf: () => line(NEW, "Demos") }], ["the ps line is unreadable", { argsOf: () => "" }], ["pid 1", { pid: 1 }], ["no pid", { pid: undefined }]]) {
    assert.equal(await stopOldWatch({ ...base, ...o }), null, why);
  }
  assert.deepEqual(sent, [], "nothing was signalled");
  assert.deepEqual(await stopOldWatch(base), { old: OLD, pin: NEW, stopped: true });
  assert.deepEqual(sent, [[4242, "SIGTERM"]]);
});

test("stopOldWatch: it waits for the old watch to end, and says when it does not", async () => {
  let checks = 0;
  const slow = (pid, sig) => { if (sig === 0 && ++checks > 3) throw Object.assign(new Error("gone"), { code: "ESRCH" }); };
  const base = { pid: 4242, role: "Demos", own: NEW, settingsText: settings(NEW), argsOf: () => line(OLD, "Demos") };
  assert.equal((await stopOldWatch({ ...base, kill: slow })).stopped, true);
  assert.ok(checks > 3, "it looked again until the process was gone");
  assert.equal((await stopOldWatch({ ...base, kill: () => {}, waitMs: 120 })).stopped, false);
  assert.equal((await stopOldWatch({ ...base, kill: (p, s) => { throw Object.assign(new Error("not ours"), { code: "EPERM" }); }, waitMs: 120 })).stopped, false, "a process that may not be signalled is still there");
  assert.match(stuckLine("Demos", OLD, NEW), /did not stop; nothing armed$/);
});

function world({ stubborn = false } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "rearm-")));
  const installs = join(home, ".flight-board", "install");
  for (const d of ["scripts", "gate", "collector", "worker"]) cpSync(join(ROOT, d), join(installs, NEW, d), { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), settings(NEW));
  const cfg = join(home, "board.config.json");
  writeFileSync(cfg, JSON.stringify({ artifactUrl: "https://claude.ai/" + "artifact/TestBoard01", roster: ["Manager", "Demos"], gate: { stateDir: join(home, "state") } }));
  const dir = join(home, "state", "TestBoard01");
  mkdirSync(dir, { recursive: true });
  const pidFile = join(dir, dispatchPidFile("Demos"));
  // The old watch: old code does not know it is old. It beats the pid file until it is told to stop.
  mkdirSync(join(installs, OLD, "scripts"), { recursive: true });
  writeFileSync(join(installs, OLD, "scripts", "wake-watch.mjs"), `
import { writeFileSync, unlinkSync } from "node:fs";
const file = ${JSON.stringify(pidFile)};
const beat = () => writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }));
process.on("SIGTERM", () => { ${stubborn ? "" : "try { unlinkSync(file); } catch {} process.exit(0);"} });
beat(); setInterval(beat, 100);
`);
  const children = [];
  const start = (sha, ...extra) => {
    const child = spawn(process.execPath, [join(installs, sha, "scripts", "wake-watch.mjs"), ...extra, "--config", cfg, "--role", "Demos", "--once"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: home, WAKE_WATCH_FOLLOW: "" } });
    const got = { child, out: "", code: undefined };
    child.stdout.on("data", (d) => { got.out += d; });
    child.stderr.on("data", (d) => { got.out += d; });
    child.on("close", (c, sig) => { got.code = c ?? sig; });
    children.push(got);
    return got;
  };
  const beat = () => { try { return JSON.parse(readFileSync(pidFile, "utf8")); } catch { return null; } };
  const until = async (what, ok, ms = 8000) => { const t = Date.now(); while (!ok()) { assert.ok(Date.now() - t < ms, `${what}: ${children.map((c) => c.out).join(" | ")}`); await new Promise((r) => setTimeout(r, 40)); } };
  const end = async () => { for (const c of children) if (c.code === undefined) c.child.kill(stubborn ? "SIGKILL" : "SIGTERM"); await until("every watch ends", () => children.every((c) => c.code !== undefined)); rmSync(home, { recursive: true, force: true }); };
  return { start, beat, until, end };
}

test("as a role runs it: a re-arm with --pinned stops the watch from an older pin, starts the pinned one and says so in one line", async () => {
  const w = world();
  try {
    const old = w.start(OLD);
    await w.until("the old watch beats", () => w.beat()?.pid === old.child.pid);
    const next = w.start(NEW, "--pinned");
    await w.until("the old watch ends", () => old.code !== undefined);
    await w.until("the new watch beats", () => w.beat() && w.beat().pid !== old.child.pid);
    assert.equal(next.out, `${replacedLine("Demos", OLD, NEW)}\n`);
    assert.match(next.out, /^wake-watch: Demos's running watch was on install 11111111aaaa, not the pinned 22222222bbbb: stopped it/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(next.code, undefined, "the new watch keeps running");
  } finally { await w.end(); }
});

test("as a role runs it: with none running one starts quietly, and a second on the same pin has nothing to arm", async () => {
  const w = world();
  try {
    const first = w.start(NEW);
    await w.until("the first watch beats", () => w.beat()?.pid === first.child.pid);
    const second = w.start(NEW);
    await w.until("the second ends", () => second.code !== undefined);
    assert.equal(second.code, 0);
    assert.equal(second.out, "wake-watch: Demos's watch is already running; nothing to arm\n");
    assert.equal(first.code, undefined, "the running watch is left alone");
    assert.equal(w.beat().pid, first.child.pid);
    assert.equal(first.out, "", "started with nothing to replace: no line");
  } finally { await w.end(); }
});

// #C1456 (Checker 2's INFO on #C1455: taking the "did not stop" exit out of the command failed no test): an old watch that ignores SIGTERM must leave the role with that one watch and a line saying so.
test("as a role runs it: an old watch that does not stop gets one line and exit 1, and no second watch is armed beside it", async () => {
  const w = world({ stubborn: true });
  try {
    const old = w.start(OLD);
    await w.until("the old watch beats", () => w.beat()?.pid === old.child.pid);
    const next = w.start(NEW);
    await w.until("the re-arm gives up and ends", () => next.code !== undefined, 15000);
    assert.equal(next.code, 1);
    assert.equal(next.out, `${stuckLine("Demos", OLD, NEW)}\n`, "the one line, and never the replaced line");
    assert.match(next.out, /^wake-watch: Demos's running watch is on install 11111111aaaa, not the pinned 22222222bbbb, and did not stop; nothing armed\n$/);
    assert.equal(old.code, undefined, "the old watch is still running");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(w.beat().pid, old.child.pid, "nothing else beats the pid file");
  } finally { await w.end(); }
});
