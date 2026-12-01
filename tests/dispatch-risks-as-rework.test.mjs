// #C1446 (Checker 2's INFO 1 and 3 on #C1444): a Checker STOP or a Security RISKS on a tip sent nobody anything: #C1444 stopped re-sending the tip to the reviewer who
// had answered, and only FINDINGS handed the card back to its owner, so the card sat until the 30-minute stall line while the page already read RISKS as rework (#C1406).
// Now a RISKS or STOP note on the exact tip gives the card's owner the rework turn, as FINDINGS does; the commit's other reviews are still sent (#C1444's guard), a HOLD or
// any other word is the reviewer's answer only, and a new tip is read afresh. Also the covering-tip half of #C1444's read: a stacked card reads the notes on the tip it sits
// under. Real git; fictional repository, names and notes.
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
const owner = (id) => ({ id, owner_role: "Builder", review_level: "Full", repo: "shop" });

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "fb-stopped-")), work = join(dir, "repo"), bare = join(dir, "origin.git");
  let at = T0;
  const g = (args) => execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_COMMITTER_DATE: `${at} +0000`, GIT_AUTHOR_DATE: `${at} +0000` } });
  execFileSync("git", ["init", "-q", "--bare", bare]); execFileSync("git", ["init", "-q", "-b", "main", work]);
  g(["config", "user.email", "t@example.com"]); g(["config", "user.name", "T"]); g(["remote", "add", "origin", bare]);
  writeFileSync(join(work, "base.md"), "start\n"); g(["add", "-A"]); g(["commit", "-qm", "start"]);
  const started = new Set();
  const commit = (id, t) => { g(["checkout", "-q", ...(started.has(id) ? [] : ["-b"]), id]); started.add(id); at = T0 + t; appendFileSync(join(work, `${id}.md`), `${t}\n`); g(["add", "-A"]); g(["commit", "-qm", `Work\n\nBoard-Id: ${id}`]); const sha = g(["rev-parse", "HEAD"]).trim(); g(["checkout", "-q", "main"]); return sha; };
  const note = (sha, who, text) => { g(["notes", `--ref=${NOTES[who]}`, "add", "-f", "-m", text, sha]); };
  const read = (id, sha, t, extra) => {
    g(["push", "-q", "--all", "-f", "origin"]); g(["push", "-q", "-f", "origin", "refs/notes/*:refs/notes/*"]); g(["fetch", "-q", "--prune", "origin"]);
    const msg = `Work\n\nBoard-Id: ${id}`;
    const repo = { git: (args) => g(args), remote: "origin", main: "main", notes: NOTES, live: null, versionPattern: null, tips: [{ branch: "main", sha: "x", at: T0, message: "" }, { branch: `origin/${id}`, sha, at: (T0 + t) * 1000, message: msg }] };
    return cardState({ id, num: 1446, level: "Full", phase: "plan" }, repo, cfg, T0 * 1000, extra);
  };
  return { commit, note, read };
}
const roles = (id, e) => turnsOf(owner(id), e).map((t) => `${t.role} ${t.step}`);

test("RISKS by Security on tip X: the builder gets the rework turn on X; Checker is still sent X, Security is not", () => {
  const s = scratch(), x = s.commit("card-a", 10);
  s.note(x, "security", "RISKS Full\nR1 MEDIUM a.mjs:1 the token may follow a redirect");
  const e = s.read("card-a", x, 10);
  assert.deepEqual(e.stopped, ["security"]);
  assert.deepEqual(roles("card-a", e), ["Builder rework", "Checker review"]);
  const rework = turnsOf(owner("card-a"), e)[0];
  assert.equal(rework.sha, x.slice(0, 12), "the rework turn names the commit sent back");
  assert.equal(rework.phase, "build");
  assert.deepEqual(stateErrors({ v: 1, board: { boardId: "b", at: T0 * 1000, probe: null, pageVersion: null }, cards: { "card-a": e }, agents: {} }), [], "the reading with stopped fits the schema");
});

test("STOP by Checker on tip X: the builder gets the rework turn; Security is still sent X", () => {
  const s = scratch(), x = s.commit("card-b", 10);
  s.note(x, "checker", "STOP: cut on the wrong tip");
  const e = s.read("card-b", x, 10);
  assert.deepEqual(e.stopped, ["checker"]);
  assert.deepEqual(roles("card-b", e), ["Builder rework", "Security review"]);
});

test("a HOLD (or any other word) is the reviewer's answer only: no rework turn, the reviewer is not re-sent X (#C1444), the other review still is", () => {
  const s = scratch(), x = s.commit("card-c", 10);
  s.note(x, "security", "HOLD until the owner answers");
  const e = s.read("card-c", x, 10);
  assert.deepEqual(e.noted, ["security"]);
  assert.equal(e.stopped, undefined);
  assert.deepEqual(roles("card-c", e), ["Checker review"]);
  // Security's INFO on 271c57ba: the word must START the first line; RISKS or STOP later in it is no send-back.
  const y = s.commit("card-c", 40);
  s.note(y, "security", "HOLD: RISKS later, STOP if the owner says no");
  const later = s.read("card-c", y, 40);
  assert.equal(later.stopped, undefined);
  assert.deepEqual(roles("card-c", later), ["Checker review"]);
});

test("a RISKS on an older tip sends nothing back: the new tip goes to both reviews and nobody gets a rework turn", () => {
  const s = scratch(), w = s.commit("card-d", 10);
  s.note(w, "security", "RISKS Full\nR1 LOW a.mjs:1 slow");
  assert.deepEqual(roles("card-d", s.read("card-d", w, 10)), ["Builder rework", "Checker review"]);
  const x = s.commit("card-d", 40);
  const e = s.read("card-d", x, 40);
  assert.equal(e.stopped, undefined);
  assert.deepEqual(roles("card-d", e), ["Checker review", "Security review"]);
});

test("FINDINGS is unchanged: one rework turn for the owner, no reviewer, and no second rework turn from stopped", () => {
  const s = scratch(), x = s.commit("card-e", 10);
  s.note(x, "security", "FINDINGS Full\nF1 HIGH a.mjs:1 leaks");
  s.note(x, "checker", "STOP: see Security's finding");
  const e = s.read("card-e", x, 10);
  assert.deepEqual(e.findings, ["security"]);
  assert.deepEqual(e.stopped, ["checker"]);
  assert.deepEqual(roles("card-e", e), ["Builder rework"]);
});

test("the covering tip (#C1444's read, pinned): a STOP on the stack tip a card sits under is read for that card, and without the cover it is not", () => {
  const s = scratch(), mine = s.commit("card-f", 10), top = s.commit("card-top", 20);
  s.note(top, "checker", "STOP: the stack is cut on the wrong tip");
  const under = s.read("card-f", mine, 10, { cover: top });
  assert.deepEqual(under.noted, ["checker"], "the cover's non-pass note is the stacked card's too");
  assert.deepEqual(under.stopped, ["checker"]);
  assert.deepEqual(roles("card-f", under), ["Builder rework", "Security review"]);
  const alone = s.read("card-f", mine, 10);
  assert.equal(alone.noted, undefined);
  assert.equal(alone.stopped, undefined);
  assert.deepEqual(roles("card-f", alone), ["Checker review", "Security review"]);
});

test("the dispatch reads stopped as given: only a review phase sends the card back", () => {
  const e = { phase: "checker", headSha12: "a".repeat(12), signed: [] };
  assert.deepEqual(roles("card-g", { ...e, stopped: ["security"] }), ["Builder rework", "Checker review", "Security review"], "stopped alone (no noted) adds the rework turn and skips nobody");
  for (const bad of [["ship"], ["build"], "security", [1], null]) assert.deepEqual(roles("card-g", { ...e, stopped: bad }), ["Checker review", "Security review"], JSON.stringify(bad));
});

test("the schema takes stopped as a short list of review phases, or its absence, and refuses anything else", () => {
  const base = { num: 1446, phase: "checker", headSha12: "a".repeat(12), signed: [], onMain: false, ci: "none", ciMin: null, liveVersion: null, at: T0 * 1000 };
  const check = (stopped) => stateErrors({ v: 1, board: { boardId: "b", at: T0 * 1000, probe: null, pageVersion: null }, cards: { "card-h": stopped === undefined ? base : { ...base, stopped } }, agents: {} });
  assert.deepEqual(check(undefined), []);
  assert.deepEqual(check(["checker", "security"]), []);
  for (const bad of [[], ["security", "security"], ["SECRET TEXT 9"], "security", [1], {}, null]) assert.ok(check(bad).length > 0, `refused: ${JSON.stringify(bad)}`);
});
