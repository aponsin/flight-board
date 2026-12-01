// #C1444 (12-01: the dispatch watch re-sent a reviewer the same tip after it had turned it down, every time the reviewer went idle and re-armed): a review whose note on
// the exact tip is a non-pass verdict is not sent that tip again; a new tip is. FINDINGS already handed the turn to the card's owner (#C852); a non-pass note other
// than FINDINGS (Security's RISKS, a STOP, a HOLD: no sign-off for the checker and security lanes, whose sign-offs are PASS and SECURE) was neither a sign-off nor a
// finding, so the review stayed unsigned and the same reviewer was woken for the same commit again and again. The probe now names those reviews (evidence.noted) and
// the dispatch skips them for that commit only. Guards: the other reviews of the commit are still sent, a note on an OLDER tip does not hold the new one, and a
// sign-off or an empty note is no verdict. Real git; fictional repository, names and notes.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fullConfig } from "../scripts/config.mjs";
import { cardState } from "../collector/state.mjs";
import { stateErrors } from "../collector/state-schema.mjs";
import { turnsOf } from "../collector/store-dispatch.mjs";

const T0 = 1_790_000_000;
const NOTES = { checker: "refs/notes/checker", security: "refs/notes/security" };
const cfg = fullConfig({ owner: "Sam", collector: { repoPath: "/x", notes: NOTES, deployWorkflow: "CI" } });
const CARD = { id: "card-r", owner_role: "Builder", review_level: "Full", repo: "shop" };

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "fb-noted-")), work = join(dir, "repo"), bare = join(dir, "origin.git");
  let at = T0;
  const g = (args) => execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_COMMITTER_DATE: `${at} +0000`, GIT_AUTHOR_DATE: `${at} +0000` } });
  execFileSync("git", ["init", "-q", "--bare", bare]); execFileSync("git", ["init", "-q", "-b", "main", work]);
  g(["config", "user.email", "t@example.com"]); g(["config", "user.name", "T"]); g(["remote", "add", "origin", bare]);
  writeFileSync(join(work, "base.md"), "start\n"); g(["add", "-A"]); g(["commit", "-qm", "start"]);
  const msg = `Work\n\nBoard-Id: ${CARD.id}`;
  let started = false;
  const commit = (t) => { g(["checkout", "-q", ...(started ? [] : ["-b"]), CARD.id]); started = true; at = T0 + t; appendFileSync(join(work, "a.md"), `${t}\n`); g(["add", "-A"]); g(["commit", "-qm", msg]); const sha = g(["rev-parse", "HEAD"]).trim(); g(["checkout", "-q", "main"]); return sha; };
  const note = (sha, who, text) => { g(["notes", `--ref=${NOTES[who]}`, "add", "-f", "-m", text, sha]); };
  // A note stored as written (git notes -m strips blank lines and refuses an empty note): how a note whose first line is blank reaches the probe.
  const rawNote = (sha, who, text) => { const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: work, input: text, encoding: "utf8" }).trim(); g(["notes", `--ref=${NOTES[who]}`, "add", "-f", "-C", blob, sha]); };
  const read = (sha, t) => {
    g(["push", "-q", "--all", "-f", "origin"]); g(["push", "-q", "-f", "origin", "refs/notes/*:refs/notes/*"]); g(["fetch", "-q", "--prune", "origin"]);
    const repo = { git: (args) => g(args), remote: "origin", main: "main", notes: NOTES, live: null, versionPattern: null, tips: [{ branch: "main", sha: "x", at: T0, message: "" }, { branch: `origin/${CARD.id}`, sha, at: (T0 + t) * 1000, message: msg }] };
    return cardState({ id: CARD.id, num: 1444, level: "Full", phase: "plan" }, repo, cfg, T0 * 1000);
  };
  return { commit, note, rawNote, read };
}
const turns = (e) => turnsOf(CARD, e);
const roles = (e) => turns(e).map((t) => `${t.role} ${t.step}`);

test("RISKS on tip X by Security: X is not sent to Security again, and Checker is still sent X", () => {
  const s = scratch(), x = s.commit(10);
  s.note(x, "security", "RISKS Full\nR1 MEDIUM a.mjs:1 the token may follow a redirect");
  const e = s.read(x, 10);
  assert.equal(e.phase, "checker");
  assert.deepEqual(e.noted, ["security"]);
  // #C1446: a RISKS also sends X back to its builder (the rework turn, first); Security is still not sent X, and Checker still is.
  assert.deepEqual(roles(e), ["Builder rework", "Checker review"], "Security has answered on X; Checker has not and is still woken");
  assert.ok(turns(e).every((t) => t.sha === x.slice(0, 12)));
  assert.deepEqual(stateErrors({ v: 1, board: { boardId: "b", at: T0 * 1000, probe: null, pageVersion: null }, cards: { [CARD.id]: e }, agents: {} }), [], "the reading with noted fits the schema");
});

test("a STOP on tip X by Checker: X is not sent to Checker again, and Security is still sent X", () => {
  const s = scratch(), x = s.commit(10);
  s.note(x, "checker", "STOP: the branch is cut on the wrong tip");
  const e = s.read(x, 10);
  assert.deepEqual(e.noted, ["checker"]);
  assert.deepEqual(roles(e), ["Builder rework", "Security review"], "#C1446: a STOP is the builder's rework too; Security is still sent X");
});

test("a new tip Y after a non-pass note on X: Y is sent to the same reviewer", () => {
  const s = scratch(), x = s.commit(10);
  s.note(x, "security", "RISKS Full\nR1 MEDIUM a.mjs:1 slow");
  assert.deepEqual(roles(s.read(x, 10)), ["Builder rework", "Checker review"]);
  const y = s.commit(60);
  const e = s.read(y, 60);
  assert.equal(e.noted, undefined, "the note on X says nothing about Y");
  assert.deepEqual(roles(e), ["Checker review", "Security review"]);
  assert.ok(turns(e).every((t) => t.sha === y.slice(0, 12)), "both lines name Y");
});

test("a non-pass note on an OLDER tip does not hold the current tip back from that reviewer", () => {
  const s = scratch(), w = s.commit(10);
  s.note(w, "security", "HOLD until the fix lands");
  const x = s.commit(40);
  const e = s.read(x, 40);
  assert.equal(e.noted, undefined);
  assert.deepEqual(roles(e), ["Checker review", "Security review"]);
});

test("FINDINGS on X by Security: no reviewer is sent X; it is the owner's rework (#C852, unchanged)", () => {
  const s = scratch(), x = s.commit(10);
  s.note(x, "security", "FINDINGS Full\nF1 HIGH a.mjs:1 token leaks");
  const e = s.read(x, 10);
  assert.deepEqual(e.findings, ["security"]);
  assert.equal(e.noted, undefined, "a FINDINGS note is a finding, not a noted verdict");
  assert.deepEqual(roles(e), ["Builder rework"]);
});

test("a sign-off or an empty note is no verdict: a SECURE leaves only Checker's turn by the sign-off, and an empty note leaves both", () => {
  const s = scratch(), x = s.commit(10);
  s.note(x, "security", "SECURE Full");
  const signedRead = s.read(x, 10);
  assert.equal(signedRead.noted, undefined);
  assert.deepEqual(signedRead.signed, ["security"]);
  assert.deepEqual(roles(signedRead), ["Checker review"]);
  const y = s.commit(40);
  s.rawNote(y, "security", "\nRISKS on the second line only\n");
  const emptyRead = s.read(y, 40);
  assert.equal(emptyRead.noted, undefined);
  assert.deepEqual(roles(emptyRead), ["Checker review", "Security review"]);
});

test("the dispatch reads noted as given: a stray word or a non-list skips nothing", () => {
  const e = { phase: "checker", headSha12: "a".repeat(12), signed: [] };
  assert.deepEqual(roles({ ...e, noted: ["security"] }), ["Checker review"]);
  assert.deepEqual(roles({ ...e, noted: ["checker", "security"] }), []);
  assert.deepEqual(roles({ ...e, noted: "security" }), ["Checker review", "Security review"]);
  assert.deepEqual(roles({ ...e, noted: ["language"] }), ["Checker review", "Security review"]);
});

test("the schema takes noted as a short list of review phases and refuses anything else", () => {
  const base = { num: 1444, phase: "checker", headSha12: "a".repeat(12), signed: [], onMain: false, ci: "none", ciMin: null, liveVersion: null, at: T0 * 1000 };
  const check = (noted) => stateErrors({ v: 1, board: { boardId: "b", at: T0 * 1000, probe: null, pageVersion: null }, cards: { [CARD.id]: noted === undefined ? base : { ...base, noted } }, agents: {} });
  assert.deepEqual(check(undefined), [], "a reading without noted (none, or an older probe) fits");
  assert.deepEqual(check(["security"]), []);
  assert.deepEqual(check(["checker", "security"]), []);
  for (const bad of [[], ["security", "security"], ["SECRET TEXT 9"], "security", [1], {}, null]) assert.ok(check(bad).length > 0, `refused: ${JSON.stringify(bad)}`);
});
