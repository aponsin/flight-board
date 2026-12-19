// #C1473: the guard of a real browser (tests/helpers/browser-guard.mjs). A browser a test starts is stopped, and its profile folder removed, when the test process is gone, and only then;
// it touches only the process whose command line still carries its folder (by process id) and only a folder named rb-… under the temp folder. Stand-ins are plain node processes whose
// command line carries --user-data-dir=<folder>, as a browser's does: no browser is needed.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardBrowser, guardIsRunning } from "./helpers/browser-guard.mjs";
import { pidsWithDir, stopDir } from "./helpers/decoy.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(fn, ms = 6000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; }

// A stand-in browser (carries the folder in its command line, or not), and a stand-in test process that ends when asked.
const browser = (dir, carry = true) => spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)", "--", ...(carry ? [`--user-data-dir=${dir}`] : [])], { stdio: "ignore" });
const testProcess = () => spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], { stdio: "ignore" });

test("when the test process is gone the browser is stopped and its folder removed; while it lives, nothing is touched", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rb-guard-")), b = browser(dir), parent = testProcess();
  t.after(() => { try { b.kill("SIGKILL"); } catch { /* gone */ } try { parent.kill("SIGKILL"); } catch { /* gone */ } stopDir(dir); });
  guardBrowser({ pid: b.pid, dir, parent: parent.pid });
  await sleep(1200);
  assert.equal(alive(b.pid), true, "the test process is alive: the browser runs");
  assert.equal(existsSync(dir), true, "and its folder stays");
  parent.kill("SIGKILL");
  assert.equal(await until(() => !alive(b.pid) && !existsSync(dir)), true, "the test process was killed: the browser is stopped and the folder removed");
  assert.deepEqual(pidsWithDir(dir), []);
});

test("a process id that something else now holds is left alone: only a process carrying the folder is stopped", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rb-guard-")), other = browser(dir, false), parent = testProcess();
  t.after(() => { try { other.kill("SIGKILL"); } catch { /* gone */ } try { parent.kill("SIGKILL"); } catch { /* gone */ } stopDir(dir); });
  guardBrowser({ pid: other.pid, dir, parent: parent.pid });
  parent.kill("SIGKILL");
  assert.equal(await until(() => !existsSync(dir)), true, "the folder is removed");
  assert.equal(alive(other.pid), true, "a process whose command line has no --user-data-dir=<folder> is not stopped");
});

test("only a folder named rb-… under the temp folder is removed", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keep-me-")), b = browser(dir), parent = testProcess();
  t.after(() => { try { b.kill("SIGKILL"); } catch { /* gone */ } try { parent.kill("SIGKILL"); } catch { /* gone */ } stopDir(dir); });
  guardBrowser({ pid: b.pid, dir, parent: parent.pid });
  parent.kill("SIGKILL");
  assert.equal(await until(() => !alive(b.pid)), true, "the browser carrying the folder is stopped");
  await sleep(1000);
  assert.equal(existsSync(dir), true, "a folder that is not an rb- folder stays");
});

test("the guard ends by itself once the folder is gone AND nothing carries it any more (the normal stop removed both), and touches nothing", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rb-guard-")), b = browser(dir), parent = testProcess();
  t.after(() => { try { b.kill("SIGKILL"); } catch { /* gone */ } try { parent.kill("SIGKILL"); } catch { /* gone */ } stopDir(dir); });
  const g = guardBrowser({ pid: b.pid, dir, parent: parent.pid });
  assert.equal(guardIsRunning(g), true);
  rmSync(dir, { recursive: true, force: true });
  await sleep(1500);
  assert.equal(guardIsRunning(g), true, "the folder alone going does not end it: the browser still carries it");
  assert.equal(alive(b.pid), true, "and while the test process lives the browser is not touched");
  b.kill("SIGKILL");
  assert.equal(await until(() => !guardIsRunning(g)), true, "the guard is gone once the folder and the browser both are");
});

test("the folder removed FIRST and then the test process gone: the browser that still carries the folder is stopped, and the folder removed again if it was written back (Checker 2 F1)", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rb-guard-")), b = browser(dir), parent = testProcess();
  t.after(() => { try { b.kill("SIGKILL"); } catch { /* gone */ } try { parent.kill("SIGKILL"); } catch { /* gone */ } stopDir(dir); });
  const g = guardBrowser({ pid: b.pid, dir, parent: parent.pid });
  rmSync(dir, { recursive: true, force: true }); // as the suite's own cleanup does at its end
  parent.kill("SIGKILL");
  assert.equal(await until(() => !alive(b.pid)), true, "the browser is stopped although its folder was already gone");
  assert.deepEqual(pidsWithDir(dir), []);
  assert.equal(await until(() => !guardIsRunning(g)), true, "and the guard ends");
  assert.equal(existsSync(dir), false);
});
