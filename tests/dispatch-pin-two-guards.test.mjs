// #C1451 (Checker 2's INFO on #C1446 and #C1449): two guards no test failed without. (1) collector/store-dispatch.mjs turnsOf counts a review done on the stack tip's own sign-offs
// (tipSigned) only when the line names the tip (`tip && tipSigned`): with stack mode off, a reading that still carries tipSigned (evidence from when the switch was on) is judged by
// the card's own `signed`, so a review the card already has is not sent again. (2) collector/state.mjs reads a note as stopped only when its first line starts with the WORD RISKS
// or STOP (`\b`): "RISKSX ..." or "STOPPED ..." is no stop. Tests only. Real git for (2); fictional repository, names and notes.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fullConfig } from "../scripts/config.mjs";
import { cardState } from "../collector/state.mjs";
import { turnsOf } from "../collector/store-dispatch.mjs";

const T0 = 1_790_000_000;
const NOTES = { checker: "refs/notes/checker", security: "refs/notes/security" };
const cfg = fullConfig({ owner: "Sam", collector: { repoPath: "/x", notes: NOTES, deployWorkflow: "CI" } });
const row = (id, level = "Quick") => ({ id, owner_role: "Builder", review_level: level, repo: "shop" });

test("stack mode off: a reading that still carries tipSigned is judged by the card's own sign-offs, so Checker is not sent a commit it signed", () => {
  const e = { phase: "checker", headSha12: "c".repeat(12), signed: ["checker"], tipSigned: [] };
  const ts = turnsOf(row("card-a"), e, {});
  assert.ok(!ts.some((t) => t.step === "review"), "no review turn: the card's own commit has Checker's PASS");
  assert.ok(turnsOf(row("card-a"), { ...e, signed: [] }, {}).some((t) => t.role === "Checker" && t.step === "review"), "control: unsigned, Checker is sent it");
});

test("stack mode off, Full: Security beside Checker is judged by the card's own sign-offs too", () => {
  const e = { phase: "checker", headSha12: "c".repeat(12), signed: ["security"], tipSigned: [], waitingFor: ["checker"] };
  const ts = turnsOf(row("card-a", "Full"), e, {});
  assert.ok(ts.some((t) => t.role === "Checker" && t.step === "review"));
  assert.ok(!ts.some((t) => t.role === "Security"), "Security already signed the card's commit");
});

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "fb-twoguards-")), work = join(dir, "repo"), bare = join(dir, "origin.git");
  let at = T0;
  const g = (args) => execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_COMMITTER_DATE: `${at} +0000`, GIT_AUTHOR_DATE: `${at} +0000` } });
  execFileSync("git", ["init", "-q", "--bare", bare]); execFileSync("git", ["init", "-q", "-b", "main", work]);
  g(["config", "user.email", "t@example.com"]); g(["config", "user.name", "T"]); g(["remote", "add", "origin", bare]);
  writeFileSync(join(work, "base.md"), "start\n"); g(["add", "-A"]); g(["commit", "-qm", "start"]);
  g(["checkout", "-qb", "work"]);
  at = T0 + 10; appendFileSync(join(work, "card.md"), "10\n"); g(["add", "-A"]); g(["commit", "-qm", "Work\n\nBoard-Id: card-a"]);
  const head = g(["rev-parse", "HEAD"]).trim();
  g(["checkout", "-q", "main"]);
  const note = (who, text) => { g(["notes", `--ref=${NOTES[who]}`, "add", "-f", "-m", text, head]); };
  const read = () => {
    g(["push", "-q", "--all", "-f", "origin"]); g(["push", "-q", "-f", "origin", "refs/notes/*:refs/notes/*"]); g(["fetch", "-q", "--prune", "origin"]);
    const repo = { git: (args) => g(args), remote: "origin", main: "main", notes: NOTES, live: null, versionPattern: null, tips: [{ branch: "main", sha: "x", at: T0, message: "" }, { branch: "origin/work", sha: head, at: (T0 + 10) * 1000, message: "Work\n\nBoard-Id: card-a" }] };
    return cardState({ id: "card-a", num: 1451, level: "Quick", phase: "plan" }, repo, cfg, T0 * 1000, { head: { branch: "origin/work", sha: head, at: (T0 + 10) * 1000, message: "Work\n\nBoard-Id: card-a" } });
  };
  return { note, read };
}

for (const line of ["RISKSX: a made-up word", "STOPPED: a made-up word"]) {
  test(`a note starting "${line.split(":")[0]}" is no stop: RISKS and STOP count only as whole words`, () => {
    const s = scratch();
    s.note("checker", line);
    const e = s.read();
    assert.equal(e.stopped, undefined, "not read as stopped");
    assert.deepEqual(e.noted, ["checker"], "still the reviewer's non-pass answer (#C1444)");
  });
}

test("control: RISKS and STOP as whole words are stops", () => {
  for (const line of ["RISKS: one", "STOP: one"]) {
    const s = scratch();
    s.note("checker", line);
    assert.deepEqual(s.read().stopped, ["checker"], line);
  }
});
