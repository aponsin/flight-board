// #C1448 (12-01: the watch told Release the #C1445+#C1447 stack tip fa4fe865 was "signed by Checker"; Checker's PASS was only on #C1445's own commit, and ship, which reads
// the exact commit it lands, found no Checker note on fa4fe865): the probe counts a card signed from its own commit's notes and its stack tip's (unchanged), and the
// dispatch line printed that list beside the stack tip's sha. Now the probe also carries the tip's own sign-offs (tipSigned), and a line that names the stack tip says
// only who signed that commit. Guards: a line that names the card's own head keeps the card's list, a signed tip is still listed, the top card of a stack (its head is
// the tip) is unchanged, and a reading with no tipSigned keeps the card's list. Real git; fictional repository, names and notes.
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
import { dispatchLine } from "../gate/reset.mjs";

const T0 = 1_790_000_000;
const NOTES = { checker: "refs/notes/checker", security: "refs/notes/security" };
const cfg = fullConfig({ owner: "Sam", collector: { repoPath: "/x", notes: NOTES, deployWorkflow: "CI" } });
const row = (id) => ({ id, owner_role: "Builder", review_level: "Quick", repo: "shop" });

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "fb-tipsigned-")), work = join(dir, "repo"), bare = join(dir, "origin.git");
  let at = T0;
  const g = (args) => execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_COMMITTER_DATE: `${at} +0000`, GIT_AUTHOR_DATE: `${at} +0000` } });
  execFileSync("git", ["init", "-q", "--bare", bare]); execFileSync("git", ["init", "-q", "-b", "main", work]);
  g(["config", "user.email", "t@example.com"]); g(["config", "user.name", "T"]); g(["remote", "add", "origin", bare]);
  writeFileSync(join(work, "base.md"), "start\n"); g(["add", "-A"]); g(["commit", "-qm", "start"]);
  // One branch: the lower card's commit, then the top card's on it (a stack of two).
  g(["checkout", "-qb", "stack"]);
  const commit = (id, t) => { at = T0 + t; appendFileSync(join(work, `${id}.md`), `${t}\n`); g(["add", "-A"]); g(["commit", "-qm", `Work\n\nBoard-Id: ${id}`]); return g(["rev-parse", "HEAD"]).trim(); };
  const low = commit("card-low", 10), top = commit("card-top", 20);
  g(["checkout", "-q", "main"]);
  const note = (sha, who, text) => { g(["notes", `--ref=${NOTES[who]}`, "add", "-f", "-m", text, sha]); };
  const read = (id, sha, t, cover) => {
    g(["push", "-q", "--all", "-f", "origin"]); g(["push", "-q", "-f", "origin", "refs/notes/*:refs/notes/*"]); g(["fetch", "-q", "--prune", "origin"]);
    const repo = { git: (args) => g(args), remote: "origin", main: "main", notes: NOTES, live: null, versionPattern: null, tips: [{ branch: "main", sha: "x", at: T0, message: "" }, { branch: "origin/stack", sha: top, at: (T0 + 20) * 1000, message: "Work\n\nBoard-Id: card-top" }] };
    return cardState({ id, num: 1448, level: "Quick", phase: "plan" }, repo, cfg, T0 * 1000, { head: { branch: "origin/stack", sha, at: (T0 + t) * 1000, message: `Work\n\nBoard-Id: ${id}` }, cover });
  };
  return { low, top, note, read };
}
// The reading as the stack path writes it (state.mjs: the stack field beside the card's reading), and the dispatch's turn and line for it, stack mode on.
const asStack = (e, top) => ({ ...e, stack: { tip: top.slice(0, 12), tipSha: top, size: 2, branch: "stack" } });
const turn = (id, e) => turnsOf(row(id), e, { stackOn: true })[0];
const line = (id, t) => dispatchLine({ card: id, num: 1448, role: t.role, level: 1, since: 1, phase: t.phase, step: t.step, sha: t.sha, signed: t.signed });

test("the lower card is signed on its own commit, the stack tip is not: the line names the tip and claims no Checker (#C1445/#C1447)", () => {
  const s = scratch();
  s.note(s.low, "checker", "PASS Quick");
  const e = s.read("card-low", s.low, 10, s.top);
  assert.deepEqual(e.signed, ["checker"], "the card itself still reads signed (unchanged)");
  assert.deepEqual(e.tipSigned, [], "nobody signed the stack tip");
  const t = turn("card-low", asStack(e, s.top));
  assert.equal(t.sha, s.top.slice(0, 12), "the line names the stack tip");
  assert.deepEqual(t.signed, []);
  assert.doesNotMatch(line("card-low", t), /signed by/);
  assert.deepEqual(stateErrors({ v: 1, board: { boardId: "b", at: T0 * 1000, probe: null, pageVersion: null }, cards: { "card-low": asStack(e, s.top) }, agents: {} }), [], "the reading with tipSigned fits the schema");
});

test("the stack tip signed by Checker: the line names it and lists Checker", () => {
  const s = scratch();
  s.note(s.low, "checker", "PASS Quick");
  s.note(s.top, "checker", "PASS Quick");
  const e = s.read("card-low", s.low, 10, s.top);
  assert.deepEqual(e.tipSigned, ["checker"]);
  const t = turn("card-low", asStack(e, s.top));
  assert.deepEqual(t.signed, ["Checker"]);
  assert.match(line("card-low", t), new RegExp(`${s.top.slice(0, 12)} signed by Checker`));
});

test("the top card of the stack (its head is the tip): its line lists who signed it, as before", () => {
  const s = scratch();
  s.note(s.top, "checker", "PASS Quick");
  const e = s.read("card-top", s.top, 20, s.top);
  assert.deepEqual(e.signed, ["checker"]);
  assert.deepEqual(e.tipSigned, ["checker"]);
  assert.deepEqual(turn("card-top", asStack(e, s.top)).signed, ["Checker"]);
});

test("a line that names the card's own head (no stack) keeps the card's own list", () => {
  const s = scratch();
  s.note(s.low, "checker", "PASS Quick");
  s.note(s.top, "checker", "PASS Quick"); // #C1449: the tip signed too, so the lower card reads ship and has a turn whose line can be read
  const e = s.read("card-low", s.low, 10, s.top);
  const t = turnsOf(row("card-low"), e, {})[0];
  assert.equal(t.sha, s.low.slice(0, 12), "no stack mode: the line names the card's own commit");
  assert.deepEqual(t.signed, ["Checker"], "and who signed that commit");
});

test("a reading with no tipSigned (no covering tip read, or a probe from before) keeps the card's list; a stray value claims nobody", () => {
  const base = { phase: "ship", headSha12: "b".repeat(12), signed: ["checker"], stack: { tip: "a".repeat(12), size: 2, branch: "stack" } };
  assert.deepEqual(turn("card-x", base).signed, ["Checker"]);
  assert.deepEqual(turn("card-x", { ...base, tipSigned: [] }).signed, []);
  assert.deepEqual(turn("card-x", { ...base, tipSigned: ["SECRET", 1] }).signed, []);
  assert.deepEqual(turn("card-x", { ...base, tipSigned: ["checker", "security"] }).signed, ["Checker", "Security"]);
});

test("no covering tip read: the probe writes no tipSigned", () => {
  const s = scratch();
  s.note(s.low, "checker", "PASS Quick");
  assert.equal(s.read("card-low", s.low, 10, undefined).tipSigned, undefined);
});

test("the schema takes tipSigned as a short list of review phases (empty too), or its absence, and refuses anything else", () => {
  const base = { num: 1448, phase: "checker", headSha12: "a".repeat(12), signed: [], onMain: false, ci: "none", ciMin: null, liveVersion: null, at: T0 * 1000 };
  const check = (tipSigned) => stateErrors({ v: 1, board: { boardId: "b", at: T0 * 1000, probe: null, pageVersion: null }, cards: { "card-h": tipSigned === undefined ? base : { ...base, tipSigned } }, agents: {} });
  assert.deepEqual(check(undefined), []);
  assert.deepEqual(check([]), []);
  assert.deepEqual(check(["checker", "security"]), []);
  for (const bad of [["checker", "checker"], ["SECRET TEXT 9"], "checker", [1], {}, null]) assert.ok(check(bad).length > 0, `refused: ${JSON.stringify(bad)}`);
});
