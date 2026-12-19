// #C1455 (12-04: Demos' watch from pin f1362bba ran on through three installs and two app restarts, and each re-arm said "already running; nothing to arm"): when the watch already running
// for a role is from another install than the pinned one, a re-arm from the pinned copy stops it and takes over, and says so in one line. The same pin is still "already running"; with
// none running one starts. Real processes under a scratch HOME: the real code in the pinned install, an old watch that does what old code does (beats its pid file until told to stop).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, cpSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { oldPinOf, oldWrapperOf, stopOldWatch, replacedLine, stuckLine } from "../scripts/wake-watch.mjs";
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

function world({ stubborn = false, realOld = false } = {}) {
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
  if (realOld) for (const d of ["scripts", "gate", "collector", "worker"]) cpSync(join(ROOT, d), join(installs, OLD, d), { recursive: true });
  else writeFileSync(join(installs, OLD, "scripts", "wake-watch.mjs"), `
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
  const until = async (what, ok, ms = 60000) => { const t = Date.now(); while (!ok()) { assert.ok(Date.now() - t < ms, `${what}: ${children.map((c) => c.out).join(" | ")}`); await new Promise((r) => setTimeout(r, 40)); } };
  const end = async () => { for (const c of children) if (c.code === undefined) c.child.kill(stubborn ? "SIGKILL" : "SIGTERM"); await until("every watch ends", () => children.every((c) => c.code !== undefined)); rmSync(home, { recursive: true, force: true }); };
  const setPin = (sha) => writeFileSync(join(home, ".claude", "settings.json"), settings(sha));
  return { start, beat, until, end, setPin };
}

test("as a role runs it: a re-arm with --pinned stops the watch from an older pin, starts the pinned one and says so in one line", async () => {
  const w = world();
  try {
    const old = w.start(OLD);
    await w.until("the old watch beats", () => w.beat()?.pid === old.child.pid);
    const next = w.start(NEW, "--pinned");
    // A real fault in the re-arm shows at once, not after the fence: the re-arm giving up (it ended before the old watch did) is a failure now.
    await w.until("the old watch ends", () => old.code !== undefined || next.code !== undefined);
    assert.notEqual(old.code, undefined, `the re-arm ended (${next.code}) before the old watch did: ${next.out}`);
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

// #C1457 (12-04, after pc150: five roles re-armed and read "already running" while their old --pinned launcher was alive): the pid file names the launcher's child, which has already
// followed the pin, so the launcher's own pin is judged too.
const wrapper = (sha, role) => `node /Users/x/.flight-board/install/${sha}/scripts/wake-watch.mjs --config /c/board.config.json --role ${role} --once --pinned`;

test("oldWrapperOf: only a --pinned wake-watch of this role from another install is an old launcher", () => {
  assert.equal(oldWrapperOf(wrapper(OLD, "Demos"), "Demos", NEW), OLD);
  assert.equal(oldWrapperOf(wrapper(OLD, "Checker 2") + "\n", "Checker 2", NEW), OLD);
  assert.equal(oldWrapperOf(wrapper(NEW, "Demos"), "Demos", NEW), null, "the same pin");
  assert.equal(oldWrapperOf(wrapper(OLD, "Reviewer"), "Demos", NEW), null, "another role");
  assert.equal(oldWrapperOf(line(OLD, "Demos"), "Demos", NEW), null, "no --pinned: not a launcher");
  assert.equal(oldWrapperOf(`${line(OLD, "Demos")} --pinnedx`, "Demos", NEW), null);
  for (const t of ["", null, "zsh -c something --pinned"]) assert.equal(oldWrapperOf(t, "Demos", NEW), null);
});

test("stopOldWatch: an old launcher over a child already on the pin is the one stopped, and both must end", async () => {
  const sent = [], dead = new Set();
  const kill = (pid, sig) => { if (sig === 0) { if (dead.has(pid)) throw Object.assign(new Error("gone"), { code: "ESRCH" }); return; } sent.push([pid, sig]); dead.add(pid); if (pid === 100) dead.add(200); };
  const argsOf = (pid) => (pid === 100 ? wrapper(OLD, "Demos") : line(NEW, "Demos"));
  const base = { pid: 200, role: "Demos", own: NEW, settingsText: settings(NEW), argsOf, parentOf: () => 100, self: [900, 901], kill };
  assert.deepEqual(await stopOldWatch(base), { old: OLD, pin: NEW, stopped: true });
  assert.deepEqual(sent, [[100, "SIGTERM"]], "the launcher, which passes it on");
  sent.length = 0; dead.clear();
  const orphan = (pid, sig) => { if (sig === 0) { if (dead.has(pid)) throw Object.assign(new Error("gone"), { code: "ESRCH" }); return; } sent.push([pid, sig]); dead.add(pid); };
  assert.equal((await stopOldWatch({ ...base, kill: orphan, waitMs: 120 })).stopped, false, "the launcher ended but its child still runs: nothing is armed beside it");
  sent.length = 0; dead.clear();
  for (const [why, o] of [["the launcher is on the pin", { argsOf: (pid) => (pid === 100 ? wrapper(NEW, "Demos") : line(NEW, "Demos")) }], ["the parent is no wake-watch", { argsOf: (pid) => (pid === 100 ? "/bin/zsh -l" : line(NEW, "Demos")) }], ["no parent read", { parentOf: () => null }], ["the parent is pid 1", { parentOf: () => 1, argsOf: (pid) => (pid === 1 ? wrapper(OLD, "Demos") : line(NEW, "Demos")) }], ["the parent is this watch's own launcher", { self: [900, 100] }], ["the arming copy is not the pin", { own: OLD }]]) {
    assert.equal(await stopOldWatch({ ...base, ...o }), null, why);
  }
  assert.deepEqual(sent, [], "nothing was signalled");
  // an old child under a launcher that is not old is stopped itself, as before
  assert.equal((await stopOldWatch({ ...base, argsOf: (pid) => (pid === 100 ? "/bin/zsh -l" : line(OLD, "Demos")) })).old, OLD);
  assert.deepEqual(sent, [[200, "SIGTERM"]]);
});

// #C1458 (Checker 2's INFO on #C1457): the old launcher ignores SIGTERM while its child ends. The pair is not gone, so nothing is armed.
test("stopOldWatch: an old launcher that ignores SIGTERM while its child exits is not stopped, so nothing is armed beside it", async () => {
  const sent = [], dead = new Set();
  const kill = (pid, sig) => { if (sig === 0) { if (dead.has(pid)) throw Object.assign(new Error("gone"), { code: "ESRCH" }); return; } sent.push([pid, sig]); dead.add(200); };
  const argsOf = (pid) => (pid === 100 ? wrapper(OLD, "Demos") : line(NEW, "Demos"));
  const base = { pid: 200, role: "Demos", own: NEW, settingsText: settings(NEW), argsOf, parentOf: () => 100, self: [900, 901], kill, waitMs: 120 };
  assert.deepEqual(await stopOldWatch(base), { old: OLD, pin: NEW, stopped: false }, "the child ended, the launcher did not");
  assert.deepEqual(sent, [[100, "SIGTERM"]], "only the launcher was signalled");
});

test("as a role runs it: after an install, a re-arm replaces the older --pinned launcher whose child already runs the new pin, then a second re-arm has nothing to arm", async () => {
  const w = world({ realOld: true });
  const argsOf = (pid) => { try { return execFileSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8" }); } catch { return ""; } };
  try {
    w.setPin(OLD);
    const old = w.start(OLD, "--pinned");
    await w.until("the old launcher's child beats", () => w.beat() && argsOf(w.beat().pid).includes(OLD));
    w.setPin(NEW);
    await w.until("the old launcher respawns its child on the new pin", () => w.beat() && argsOf(w.beat().pid).includes(NEW), 20000);
    const followed = w.beat().pid;
    assert.equal(old.code, undefined, "the old launcher is still up");
    const next = w.start(NEW, "--pinned");
    await w.until("the old launcher ends", () => old.code !== undefined);
    await w.until("the new watch beats", () => w.beat() && w.beat().pid !== followed && next.out.length > 0);
    assert.equal(next.out, `${replacedLine("Demos", OLD, NEW)}\n`);
    assert.throws(() => process.kill(followed, 0), "the old launcher's child went with it");
    const again = w.start(NEW, "--pinned");
    await w.until("the second re-arm ends", () => again.code !== undefined);
    assert.equal(again.out, "wake-watch: Demos's watch is already running; nothing to arm\n", "a launcher on the pin is left alone");
    assert.equal(next.code, undefined);
  } finally { await w.end(); }
});
