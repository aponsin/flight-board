// #C1452: on 12-02 the watchdog passed 0 tokens for all 16 roles without reading get_usage, and pickup-watch listed a /pickup for
// every one. A pass whose token read looks missing (every row reads 0, or every role is below its own last count) sends nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tokenReadMissing, MISSING_LINE } from "../scripts/pickup-watch.mjs";

const row = (role, state, tokens) => ({ role, state, tokens, remoteControl: "on" });
const ROLES = ["Manager", "Checker", "Security", "Designer", "Release", "Steward"];

test("tokenReadMissing: every row at 0 is a missing read; one real reset among normal rows is not", () => {
  assert.match(tokenReadMissing(ROLES.map((r) => row(r, "idle", 0))), /every row reads 0/);
  assert.equal(tokenReadMissing([row("Checker", "idle", 0), ...ROLES.slice(2).map((r) => row(r, "working", 90_000))]), null);
  assert.equal(tokenReadMissing([row("Checker", "idle", 0), row("Security", "idle", 1)]), null, "one row above 0 is a read");
});

test("tokenReadMissing: one row alone (or none) is never refused: a lone 0 is a real reset", () => {
  assert.equal(tokenReadMissing([row("Checker", "idle", 0)]), null);
  assert.equal(tokenReadMissing([]), null);
  assert.equal(tokenReadMissing("nope"), null);
});

test("tokenReadMissing: every role below its own last count is a missing read; one at or above it, or with no last count, is not", () => {
  const st = { Checker: { last: 90_000 }, Security: { last: 50_000 }, Designer: { last: 4_000 } };
  const drop = [row("Checker", "idle", 10), row("Security", "idle", 3), row("Designer", "idle", 1)];
  assert.match(tokenReadMissing(drop, st), /every role dropped/);
  assert.equal(tokenReadMissing([row("Checker", "idle", 10), row("Security", "working", 50_000), row("Designer", "idle", 1)], st), null, "Security did not drop");
  assert.equal(tokenReadMissing([row("Checker", "idle", 10), row("Security", "idle", 3), row("Designer", "idle", 1)], { ...st, Designer: {} }), null, "Designer has no last count");
  assert.equal(tokenReadMissing([row("Checker", "idle", 10), row("Security", "idle", 3), row("Designer", "idle", 1)], { ...st, Designer: { last: 0 } }), null, "a last count of 0 cannot drop");
});

test("tokenReadMissing: a row off the roster does not count toward the pass", () => {
  const roster = new Set(["Checker", "Security"]);
  assert.match(tokenReadMissing([row("Checker", "idle", 0), row("Security", "idle", 0), row("Zed Probe", "working", 70_000)], {}, roster), /every row reads 0/);
  assert.equal(tokenReadMissing([row("Checker", "idle", 0), row("Zed Probe", "working", 70_000)], {}, roster), null, "one row on the roster is a lone row");
});

// The command, with its own home folder (--pass writes only under ~/.flight-board).
const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), "pickup-zero-")), cfg = join(dir, "board.config.json"), file = join(dir, ".flight-board", "pickup-pass.json");
  writeFileSync(cfg, JSON.stringify({ roster: ROLES }));
  const pass = (rows) => {
    const r = spawnSync("node", ["scripts/pickup-watch.mjs", "--pass", "x", "--rows", rows.map((x) => `${x.role},${x.state},${x.tokens},on`).join(";"), "--config", cfg], { cwd: new URL("..", import.meta.url), encoding: "utf8", env: { ...process.env, HOME: dir } });
    return { out: JSON.parse(r.stdout), err: r.stderr.trim() };
  };
  const history = () => JSON.parse(readFileSync(file, "utf8"));
  return { pass, history };
};

test("the command: an all-zero pass over every role prints [] and the one line, sends no /pickup, and keeps every role's flags", () => {
  const { pass, history } = setup();
  assert.deepEqual(pass(ROLES.map((r) => row(r, "working", 120_000))).out, []);
  const zero = pass(ROLES.map((r) => row(r, "idle", 0)));
  assert.deepEqual(zero.out, []);
  assert.equal(zero.err, MISSING_LINE);
  assert.equal(zero.err.split("\n").length, 1);
  assert.equal(history().Checker.high, true, "the high reading is kept: the zero pass was no clear");
  assert.notEqual(history().Checker.sent, true);
});

test("the command: after a refused pass, one real reset among normal rows still gets its /pickup, and only that one", () => {
  const { pass } = setup();
  pass(ROLES.map((r) => row(r, "working", 120_000)));
  assert.deepEqual(pass(ROLES.map((r) => row(r, "idle", 0))).out, []);
  const real = pass(ROLES.map((r) => (r === "Checker" ? row(r, "idle", 0) : row(r, "working", 120_000))));
  assert.deepEqual(real.out.map((a) => [a.role, a.do, a.text]), [["Checker", "send_message", "/pickup Checker"]]);
  assert.equal(real.err, "");
});

test("the command: every role dropping at once is refused once; the next pass compares with it and goes on", () => {
  const { pass } = setup();
  pass(ROLES.map((r) => row(r, "working", 120_000)));
  const drop = pass(ROLES.map((r) => row(r, "idle", 3_000)));
  assert.deepEqual(drop.out, []);
  assert.equal(drop.err, MISSING_LINE);
  const again = pass(ROLES.map((r) => (r === "Checker" ? row(r, "idle", 2_000) : row(r, "working", 80_000))));
  assert.deepEqual(again.out.map((a) => a.role), ["Checker"], "Checker was high, and idle under 5 000 now: its pickup is sent");
  assert.equal(again.err, "");
});

test("the command: a single clear among rows that do not all drop is not refused", () => {
  const { pass } = setup();
  pass(ROLES.map((r) => row(r, "working", 120_000)));
  const one = pass(ROLES.map((r) => (r === "Security" ? row(r, "idle", 0) : row(r, "working", 130_000))));
  assert.deepEqual(one.out.map((a) => a.role), ["Security"]);
  assert.equal(one.err, "");
});
