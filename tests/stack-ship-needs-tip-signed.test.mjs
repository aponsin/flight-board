// #C1449 (12-01, after #C1448: #C1445, a lower card under #C1447's stack tip fa4fe865, read phase ship from the PASS on its own commit, so Release got a land turn naming a tip nobody had
// signed, and ship, which reads the exact commit it lands, refused it): in stack mode a card under a tip that is not its own commit reaches ship only when that tip carries every review the
// card needs; until then it reads the first review the tip lacks, and the dispatch sends that review the tip. Guards: a signed tip gives the stack its land turn; the top card (its head is the
// tip) and a card with no covering tip read as before; a FINDINGS on the tip still sends it back. Real git; fictional repository, names and notes.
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
const row = (id) => ({ id, owner_role: "Builder", review_level: "Quick", repo: "shop" });

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "fb-stackship-")), work = join(dir, "repo"), bare = join(dir, "origin.git");
  let at = T0;
  const g = (args) => execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_COMMITTER_DATE: `${at} +0000`, GIT_AUTHOR_DATE: `${at} +0000` } });
  execFileSync("git", ["init", "-q", "--bare", bare]); execFileSync("git", ["init", "-q", "-b", "main", work]);
  g(["config", "user.email", "t@example.com"]); g(["config", "user.name", "T"]); g(["remote", "add", "origin", bare]);
  writeFileSync(join(work, "base.md"), "start\n"); g(["add", "-A"]); g(["commit", "-qm", "start"]);
  g(["checkout", "-qb", "stack"]);
  const commit = (id, t) => { at = T0 + t; appendFileSync(join(work, `${id}.md`), `${t}\n`); g(["add", "-A"]); g(["commit", "-qm", `Work\n\nBoard-Id: ${id}`]); return g(["rev-parse", "HEAD"]).trim(); };
  const low = commit("card-low", 10), top = commit("card-top", 20);
  g(["checkout", "-q", "main"]);
  const note = (sha, who, text) => { g(["notes", `--ref=${NOTES[who]}`, "add", "-f", "-m", text, sha]); };
  const read = (id, sha, t, cover, level = "Quick") => {
    g(["push", "-q", "--all", "-f", "origin"]); g(["push", "-q", "-f", "origin", "refs/notes/*:refs/notes/*"]); g(["fetch", "-q", "--prune", "origin"]);
    const repo = { git: (args) => g(args), remote: "origin", main: "main", notes: NOTES, live: null, versionPattern: null, tips: [{ branch: "main", sha: "x", at: T0, message: "" }, { branch: "origin/stack", sha: top, at: (T0 + 20) * 1000, message: "Work\n\nBoard-Id: card-top" }] };
    return cardState({ id, num: 1449, level, phase: "plan" }, repo, cfg, T0 * 1000, { head: { branch: "origin/stack", sha, at: (T0 + t) * 1000, message: `Work\n\nBoard-Id: ${id}` }, ...(cover ? { cover } : {}) });
  };
  const land = (sha) => { g(["merge", "-q", "--ff-only", sha]); };
  return { low, top, note, read, land };
}
const asStack = (e, top) => ({ ...e, stack: { tip: top.slice(0, 12), tipSha: top, size: 2, branch: "stack" } });
const turns = (id, e) => turnsOf(row(id), e, { stackOn: true });

test("the lower card is signed on its own commit, the stack tip is not: it reads checker, no land turn, and Checker is sent the tip (#C1445/#C1447)", () => {
  const s = scratch();
  s.note(s.low, "checker", "PASS Quick");
  const e = s.read("card-low", s.low, 10, s.top);
  assert.deepEqual(e.signed, ["checker"], "the card's own sign-offs are unchanged");
  assert.equal(e.phase, "checker", "not ship: the commit Release would land is unsigned");
  assert.deepEqual(e.waitingFor, ["checker"], "waitingFor names the review the tip lacks");
  const ts = turns("card-low", asStack(e, s.top));
  assert.ok(!ts.some((t) => t.step === "land"), "Release gets no land turn");
  const review = ts.find((t) => t.step === "review");
  assert.ok(review, "the tip is sent for review");
  assert.equal(review.role, "Checker");
  assert.equal(review.sha, s.top.slice(0, 12), "the review names the stack tip");
});

test("the stack tip signed: the lower card reads ship and Release's land turn names the tip", () => {
  const s = scratch();
  s.note(s.low, "checker", "PASS Quick");
  s.note(s.top, "checker", "PASS Quick");
  const e = s.read("card-low", s.low, 10, s.top);
  assert.equal(e.phase, "ship");
  const ts = turns("card-low", asStack(e, s.top));
  assert.equal(ts.length, 1);
  assert.equal(ts[0].step, "land");
  assert.equal(ts[0].sha, s.top.slice(0, 12));
});

test("the tip signed and the lower card's own commit not: the lower card reads ship (the tip covers it, as before)", () => {
  const s = scratch();
  s.note(s.top, "checker", "PASS Quick");
  assert.equal(s.read("card-low", s.low, 10, s.top).phase, "ship");
});

test("the top card (its head is the tip) reads from its own sign-offs, as before", () => {
  const s = scratch();
  s.note(s.top, "checker", "PASS Quick");
  const e = s.read("card-top", s.top, 20, s.top);
  assert.equal(e.phase, "ship");
  assert.deepEqual(e.waitingFor ?? [], []);
});

test("a card with no covering tip reads ship from its own commit, as before", () => {
  const s = scratch();
  s.note(s.low, "checker", "PASS Quick");
  assert.equal(s.read("card-low", s.low, 10, null).phase, "ship");
});

test("in review too: a Full card with Checker's PASS on its own commit, under a tip with no notes, reads checker (the tip's first gap), not security", () => {
  const s = scratch();
  s.note(s.low, "checker", "PASS Full");
  const e = s.read("card-low", s.low, 10, s.top, "Full");
  assert.equal(e.phase, "checker");
  assert.deepEqual(e.waitingFor, ["checker", "security"]);
  const ts = turnsOf({ ...row("card-low"), review_level: "Full" }, asStack(e, s.top), { stackOn: true });
  assert.ok(ts.some((t) => t.role === "Checker" && t.step === "review" && t.sha === s.top.slice(0, 12)), "Checker is sent the tip");
});

test("a Full lower card signed by Checker and Security on its own commit, under a tip with no notes: both are sent the tip", () => {
  const s = scratch();
  s.note(s.low, "checker", "PASS Full");
  s.note(s.low, "security", "SECURE");
  const e = s.read("card-low", s.low, 10, s.top, "Full");
  assert.equal(e.phase, "checker");
  const ts = turnsOf({ ...row("card-low"), review_level: "Full" }, asStack(e, s.top), { stackOn: true });
  for (const role of ["Checker", "Security"]) assert.ok(ts.some((t) => t.role === role && t.step === "review" && t.sha === s.top.slice(0, 12)), `${role} is sent the tip`);
  assert.ok(!ts.some((t) => t.step === "land"));
});

test("a lower card already on main reads from main (ship, landed), whatever the tip above it lacks", () => {
  const s = scratch();
  s.note(s.low, "checker", "PASS Quick");
  s.land(s.low);
  const e = s.read("card-low", s.low, 10, s.top);
  assert.equal(e.onMain, true);
  assert.equal(e.phase, "ship");
  assert.deepEqual(e.waitingFor ?? [], []);
});

test("a FINDINGS on the tip still sends the lower card back, never to ship", () => {
  const s = scratch();
  s.note(s.low, "checker", "PASS Quick");
  s.note(s.top, "checker", "FINDINGS: one");
  const e = s.read("card-low", s.low, 10, s.top);
  assert.notEqual(e.phase, "ship");
  assert.ok(turns("card-low", asStack(e, s.top)).some((t) => t.step === "rework"), "the owner's rework turn");
});
