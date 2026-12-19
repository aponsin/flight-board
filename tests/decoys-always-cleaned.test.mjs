// #C1468: the decoys of the browser cleanup test (tests/helpers/decoy.mjs) are stopped and removed whether the test that made them passes, fails, or is killed. On 2026-12-18 three decoy
// processes stayed on the Studio after mutation runs of #C1466 and failed later suite runs. Here a throw-away test file in a folder of its own makes a decoy and then passes, fails or is
// killed; afterwards no process and no folder it made is left. Whatever a broken cleanup leaves is stopped here by its process id (and its own folder), never by name.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pidsWithDir } from "./helpers/decoy.mjs";
import { findBrowser } from "./helpers/real-browser.mjs";
import { diedBySignal } from "../scripts/test-run.mjs";

const HELPER = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "helpers", "decoy.mjs")).href;
const REAL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "helpers", "real-browser.mjs")).href;
// #C1473: a run whose stop was taken out used to wait for the fixture for a minute (the decoy it left kept the fixture alive); it now fails within this limit.
const RUN_LIMIT_MS = 12000, TEST_LIMIT_MS = 45000;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// #C1473: the fixture is a throw-away run of its own, and it is killed on purpose. The suite's preload (scripts/test-tmp-clean.mjs) leaves a marker in SUITE_ALIVE_DIR for a test file that dies by a signal,
// and scripts/test-run.mjs runs such a file once more: a fixture that inherited the folder was listed as "failed on its second run" (its file was gone), and failed the suite. It gets no such folder.
const envFor = (out) => { const e = { ...process.env, FIXTURE_OUT: out }; delete e.NODE_TEST_CONTEXT; delete e.SUITE_ALIVE_DIR; return e; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fixture = (body) => `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { writeFileSync } from "node:fs";\nimport { makeDecoy, ownDir } from ${JSON.stringify(HELPER)};\n`
  + `test("fixture", async (t) => {\n  const d = makeDecoy(t), own = ownDir(t);\n  writeFileSync(process.env.FIXTURE_OUT, JSON.stringify({ dir: d.dir, pid: d.pid, own }));\n  await new Promise((r) => setTimeout(r, 300));\n${body}\n});\n`;

// ready: the run is killed only once the fixture has written FIXTURE_OUT + ".ready" (a browser that has really started).
async function run(body, { kill = false, ready = false } = {}) {
  const work = mkdtempSync(join(tmpdir(), "decoys-fixture-")), out = join(work, "out.json");
  writeFileSync(join(work, "f.test.mjs"), fixture(body));
  let made = null;
  try {
    if (kill) {
      const child = spawn(process.execPath, ["--test", join(work, "f.test.mjs")], { env: envFor(out), stdio: "ignore" });
      for (let i = 0; i < 100 && !existsSync(out); i++) await sleep(50);
      for (let i = 0; ready && i < 300 && !existsSync(`${out}.ready`); i++) await sleep(50);
      // the decoy's parent is the process running the test file (node --test starts it under the runner): kill that one, then the runner
      const decoyPid = JSON.parse(readFileSync(out, "utf8")).pid, parent = Number(spawnSync("ps", ["-o", "ppid=", "-p", String(decoyPid)], { encoding: "utf8" }).stdout.trim());
      if (Number.isInteger(parent) && parent > 1) { try { process.kill(parent, "SIGKILL"); } catch { /* gone */ } }
      child.kill("SIGKILL");
      await new Promise((r) => child.once("exit", r));
    } else spawnSync(process.execPath, ["--test", join(work, "f.test.mjs")], { env: envFor(out), encoding: "utf8", timeout: RUN_LIMIT_MS });
    made = JSON.parse(readFileSync(out, "utf8"));
    // a killed test process leaves the decoy to end by itself (it watches its parent): give it a moment
    for (let i = 0; kill && i < 40 && (alive(made.pid) || pidsWithDir(made.dir).length || pidsWithDir(made.own).length || existsSync(made.own)); i++) await sleep(100);
    return { made, left: { process: alive(made.pid) || pidsWithDir(made.dir).length > 0 || pidsWithDir(made.own).length > 0, folder: existsSync(made.dir), ownFolder: existsSync(made.own) } };
  } finally {
    if (made) {
      for (const pid of [made.pid, ...pidsWithDir(made.dir), ...pidsWithDir(made.own)]) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
      rmSync(made.dir, { recursive: true, force: true });
      rmSync(made.own, { recursive: true, force: true });
    }
    rmSync(work, { recursive: true, force: true });
  }
}

test("a test that passes leaves no decoy process and no decoy folder", { timeout: TEST_LIMIT_MS }, async () => {
  const { made, left } = await run("  assert.ok(true);");
  assert.ok(made.pid > 0);
  assert.deepEqual(left, { process: false, folder: false, ownFolder: false });
});

test("a test that fails leaves no decoy process and no decoy folder", { timeout: TEST_LIMIT_MS }, async () => {
  const { left } = await run("  assert.equal(1, 2, 'fails on purpose');");
  assert.deepEqual(left, { process: false, folder: false, ownFolder: false });
});

test("a test process that is killed leaves no decoy process running (it ends by itself)", { timeout: TEST_LIMIT_MS }, async () => {
  const { left } = await run("  await new Promise((r) => setTimeout(r, 30000));", { kill: true });
  assert.equal(left.process, false, "the decoy watches its parent and ends");
});

test("the own-folder helper stops a process a broken cleanup left on its folder, by process id", { timeout: TEST_LIMIT_MS }, async () => {
  const { left } = await run(`  const { spawn } = await import("node:child_process");\n  spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)", "--", "--user-data-dir=" + own], { stdio: "ignore" }).unref();\n  await new Promise((r) => setTimeout(r, 300));`);
  assert.deepEqual(left, { process: false, folder: false, ownFolder: false });
});

// #C1473: the line "a killed run leaves nothing on the machine" holds for a real browser too: a test file that starts the browser (tests/helpers/real-browser.mjs) and is killed midway leaves no Chrome
// process and no rb- folder of its own (the browser's guard stops it by its process id and removes its folder). Needs a Chrome on the machine; without one the test says so and skips.
test("a test file that starts a real browser and is killed midway leaves no browser process and no folder", { timeout: TEST_LIMIT_MS + 20000, skip: findBrowser() ? false : "no Chrome on this machine" }, async () => {
  const { left } = await run(`  const { startBrowser } = await import(${JSON.stringify(REAL)});\n  await startBrowser({ dir: own });\n  writeFileSync(process.env.FIXTURE_OUT + ".ready", "1");\n  await new Promise((r) => setTimeout(r, 30000));`, { kill: true, ready: true });
  assert.deepEqual({ process: left.process, ownFolder: left.ownFolder }, { process: false, ownFolder: false });
});

test("the killed fixture leaves no marker for the suite's signal retry: it is never listed as a failing test (#C1473)", { timeout: TEST_LIMIT_MS }, async () => {
  // As in the suite (scripts/test-run.mjs): the run has the alive folder and the preload that leaves a marker for a test file that dies by a signal.
  const alive = mkdtempSync(join(tmpdir(), "decoys-alive-")), before = { dir: process.env.SUITE_ALIVE_DIR, options: process.env.NODE_OPTIONS };
  process.env.SUITE_ALIVE_DIR = alive;
  process.env.NODE_OPTIONS = [before.options, `--import=${pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "test-tmp-clean.mjs")).href}`].filter(Boolean).join(" ");
  try {
    await run("  await new Promise((r) => setTimeout(r, 30000));", { kill: true });
    assert.deepEqual(readdirSync(alive), [], "no marker");
    assert.deepEqual(diedBySignal(alive), [], "no file counted as killed by a signal");
  } finally {
    if (before.dir === undefined) delete process.env.SUITE_ALIVE_DIR; else process.env.SUITE_ALIVE_DIR = before.dir;
    if (before.options === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = before.options;
    rmSync(alive, { recursive: true, force: true });
  }
});

// #C1473: with the decoy's stop taken out the fixture used to run for a minute (the decoy it left kept the fixture's node alive until the run's own limit). It is now reported within the limit: the
// run says a process was left, and the test (and so the suite) fails fast, not after a minute.
test("a fixture whose stop is taken out is reported within the run's limit, not after a minute", { timeout: TEST_LIMIT_MS }, async () => {
  const t0 = Date.now();
  const { left } = await run(`  const { spawn } = await import("node:child_process");\n  spawn(process.execPath, ["-e", "setTimeout(()=>{},100000)", "--", "--user-data-dir=" + d.dir], { stdio: "ignore" });\n  await new Promise((r) => setTimeout(r, 300));`);
  assert.equal(left.process, true, "the process a broken stop leaves is seen");
  assert.ok(Date.now() - t0 < 30000, `reported after ${Date.now() - t0} ms`);
});
