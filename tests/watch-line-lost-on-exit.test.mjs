// #C1435 (watch-line-lost-on-exit, 11-30): Designer's --pinned watch wrote dispatch-seen and dispatch-woken, then console.log(line) and
// process.exit(0). On macOS a write to a pipe is asynchronous, so the line was dropped: the task output was empty and the #C1433 review
// request never reached Designer. Every line the watch and its --pinned launcher print before they exit now goes through sayLine, a
// synchronous write of the whole line that waits out a full pipe.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sayLine, sayErr } from "../scripts/wake-watch.mjs";

const WATCH = new URL("../scripts/wake-watch.mjs", import.meta.url).href;
const BIG = 4_000_000; // far past a pipe's 64 KB buffer: the old console.log-then-exit delivered 65536 bytes of it on macOS

// A child prints one line with `call` and exits at once; the parent holds its reading back for a moment, so the pipe is full when the
// child exits. Returns how many bytes the parent got on that stream.
async function piped(call, stream = "stdout") {
  const code = `import(${JSON.stringify(WATCH)}).then((m) => { ${call}; process.exit(0); });`;
  const c = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
  let n = 0, tail = "";
  const done = new Promise((r) => c.on("close", r));
  c[stream].on("data", (d) => { n += d.length; tail = (tail + d.toString("latin1")).slice(-8); });
  c[stream].pause();
  await new Promise((r) => setTimeout(r, 300));
  c[stream].resume();
  assert.equal(await done, 0);
  return { n, tail };
}

test("a line printed just before exit reaches a piped reader whole, every time, even one far bigger than the pipe", async () => {
  for (let i = 0; i < 3; i++) {
    const got = await piped(`m.sayLine("x".repeat(${BIG - 1}) + "E")`);
    assert.equal(got.n, BIG + 1, `run ${i + 1}: every byte and the newline`);
    assert.equal(got.tail.slice(-2), "E\n");
  }
  const err = await piped(`m.sayErr("y".repeat(${BIG}))`, "stderr");
  assert.equal(err.n, BIG + 1, "the error lines too, on stderr");
});

test("a short DISPATCH line is one write of the line and its newline", () => {
  const writes = [];
  assert.equal(sayLine("DISPATCH #C1433 at design: look", 1, (fd, buf, off, len) => { writes.push([fd, buf.toString("utf8", off, off + len)]); return len; }), true);
  assert.deepEqual(writes, [[1, "DISPATCH #C1433 at design: look\n"]]);
  const errs = [];
  assert.equal(sayLine("é", 2, (fd, buf, off, len) => { errs.push([fd, buf.length]); return len; }), true);
  assert.deepEqual(errs, [[2, 3]], "bytes, not characters");
});

test("a full pipe (EAGAIN) is waited out and a part-write goes on from where it stopped; any other error, or a pipe that stays full, gives up", () => {
  let calls = 0;
  const got = [];
  const flaky = (fd, buf, off, len) => {
    calls++;
    if (calls === 1 || calls === 3) throw Object.assign(new Error("again"), { code: "EAGAIN" });
    const n = Math.min(len, 4); got.push(buf.toString("utf8", off, off + n)); return n;
  };
  assert.equal(sayLine("abcdefghij", 1, flaky), true);
  assert.equal(got.join(""), "abcdefghij\n");
  assert.equal(sayLine("x", 1, () => { throw Object.assign(new Error("gone"), { code: "EPIPE" }); }), false, "a closed reader: no wait");
  let tries = 0;
  assert.equal(sayLine("x", 1, () => { tries++; throw Object.assign(new Error("again"), { code: "EAGAIN" }); }, 3), false);
  assert.equal(tries, 4, "the first try and three waits");
});

test("the watch and its --pinned launcher print only through sayLine and sayErr: no console.log or console.error is left before an exit", () => {
  const src = readFileSync(fileURLToPath(WATCH), "utf8");
  const main = src.slice(src.indexOf("if (process.argv[1] && realpathSync(process.argv[1])"));
  assert.ok(main.length > 1000, "the main block is found");
  assert.doesNotMatch(main, /console\.(log|error|warn|info)\(/);
  assert.match(main, /if \(got\) \{ sayLine\(got\.line\); stop\(\); process\.exit\(0\); \}/, "the DISPATCH line Designer lost");
  assert.match(main, /if \(launch\.why\) \{ sayErr\(/, "the launcher's own lines too");
  assert.match(main, /if \(!step\.again\) \{ if \(step\.why\) sayErr\(/);
});
