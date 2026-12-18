// #C1468: the decoys of the browser cleanup test (tests/helpers/decoy.mjs) are stopped and removed whether the test that made them passes, fails, or is killed. On 2026-12-18 three decoy
// processes stayed on the Studio after mutation runs of #C1466 and failed later suite runs. Here a throw-away test file in a folder of its own makes a decoy and then passes, fails or is
// killed; afterwards no process and no folder it made is left. Whatever a broken cleanup leaves is stopped here by its process id (and its own folder), never by name.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pidsWithDir } from "./helpers/decoy.mjs";

const HELPER = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "helpers", "decoy.mjs")).href;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const envFor = (out) => { const e = { ...process.env, FIXTURE_OUT: out }; delete e.NODE_TEST_CONTEXT; return e; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fixture = (body) => `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { writeFileSync } from "node:fs";\nimport { makeDecoy, ownDir } from ${JSON.stringify(HELPER)};\n`
  + `test("fixture", async (t) => {\n  const d = makeDecoy(t), own = ownDir(t);\n  writeFileSync(process.env.FIXTURE_OUT, JSON.stringify({ dir: d.dir, pid: d.pid, own }));\n  await new Promise((r) => setTimeout(r, 300));\n${body}\n});\n`;

async function run(body, { kill = false } = {}) {
  const work = mkdtempSync(join(tmpdir(), "decoys-fixture-")), out = join(work, "out.json");
  writeFileSync(join(work, "f.test.mjs"), fixture(body));
  let made = null;
  try {
    if (kill) {
      const child = spawn(process.execPath, ["--test", join(work, "f.test.mjs")], { env: envFor(out), stdio: "ignore" });
      for (let i = 0; i < 100 && !existsSync(out); i++) await sleep(50);
      // the decoy's parent is the process running the test file (node --test starts it under the runner): kill that one, then the runner
      const decoyPid = JSON.parse(readFileSync(out, "utf8")).pid, parent = Number(spawnSync("ps", ["-o", "ppid=", "-p", String(decoyPid)], { encoding: "utf8" }).stdout.trim());
      if (Number.isInteger(parent) && parent > 1) { try { process.kill(parent, "SIGKILL"); } catch { /* gone */ } }
      child.kill("SIGKILL");
      await new Promise((r) => child.once("exit", r));
    } else spawnSync(process.execPath, ["--test", join(work, "f.test.mjs")], { env: envFor(out), encoding: "utf8", timeout: 60000 });
    made = JSON.parse(readFileSync(out, "utf8"));
    // a killed test process leaves the decoy to end by itself (it watches its parent): give it a moment
    for (let i = 0; kill && i < 40 && (alive(made.pid) || pidsWithDir(made.dir).length || pidsWithDir(made.own).length); i++) await sleep(100);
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

test("a test that passes leaves no decoy process and no decoy folder", async () => {
  const { made, left } = await run("  assert.ok(true);");
  assert.ok(made.pid > 0);
  assert.deepEqual(left, { process: false, folder: false, ownFolder: false });
});

test("a test that fails leaves no decoy process and no decoy folder", async () => {
  const { left } = await run("  assert.equal(1, 2, 'fails on purpose');");
  assert.deepEqual(left, { process: false, folder: false, ownFolder: false });
});

test("a test process that is killed leaves no decoy process running (it ends by itself)", async () => {
  const { left } = await run("  await new Promise((r) => setTimeout(r, 30000));", { kill: true });
  assert.equal(left.process, false, "the decoy watches its parent and ends");
});

test("the own-folder helper stops a process a broken cleanup left on its folder, by process id", async () => {
  const { left } = await run(`  const { spawn } = await import("node:child_process");\n  spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)", "--", "--user-data-dir=" + own], { stdio: "ignore" }).unref();\n  await new Promise((r) => setTimeout(r, 300));`);
  assert.deepEqual(left, { process: false, folder: false, ownFolder: false });
});
