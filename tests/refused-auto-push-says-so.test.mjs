// #C1481 (Checker 2's notes on #C1479): scripts/post-commit-push.mjs pushes each commit of a build/ branch by itself. With #C1479 the pre-push check refuses a commit without its Board-Id trailer, so one such
// commit stopped every later automatic push in silence. Now a push the pre-push checks REFUSED says so in one line (the branch, the commit and the check's reason, in fixed words: what the content scan found is
// never repeated), the commit is still made, a push that works or FB_NO_WIP_PUSH prints nothing, and no network stays quiet as before. Real git, the real hooks, a bare origin.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, appendFileSync, chmodSync, cpSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { refusalWords, refusalLine, wipPush, keptHolds, REFUSED_FILE } from "../scripts/post-commit-push.mjs";
import { missingTrailers } from "../scripts/trailer-check.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ID = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "fb-c1481-")), work = join(dir, "repo"), bare = join(dir, "origin.git");
  const env = { ...process.env, FB_WIP_PUSH_SYNC: "1", ...ID };
  const g = (args, extra = {}) => execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...env, ...extra } });
  execFileSync("git", ["init", "-q", "--bare", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  mkdirSync(join(work, ".githooks"));
  // The real scripts the hooks run (scan, trailer check, group order and what they import), kept out of the scratch repository's own commits.
  appendFileSync(join(work, ".git/info/exclude"), "/scripts/\n/worker/\n/collector/\n/docs/\n/package.json\n");
  for (const d of ["scripts", "worker", "collector"]) cpSync(join(ROOT, d), join(work, d), { recursive: true });
  for (const h of ["post-commit", "pre-push"]) { copyFileSync(join(ROOT, ".githooks", h), join(work, ".githooks", h)); chmodSync(join(work, ".githooks", h), 0o755); }
  const words = join(mkdtempSync(join(tmpdir(), "fb-words-")), "words.txt"); writeFileSync(words, "zzprivateword\n");
  g(["config", "core.hooksPath", ".githooks"]); g(["config", "flightboard.scanwords", words]); g(["remote", "add", "origin", bare]);
  writeFileSync(join(work, "base.md"), "start\n"); g(["add", "-A"]);
  g(["commit", "-qm", "start"], { FB_NO_WIP_PUSH: "1" });
  g(["push", "-q", "--no-verify", "origin", "main"]);
  let n = 0;
  // A commit through the real hook; returns { sha, out } (stderr of the commit, where the hook's line is).
  const commit = (msg, extra = {}) => {
    appendFileSync(join(work, "a.md"), `${n++}\n`); g(["add", "-A"]);
    const r = spawnSync("git", ["commit", "-q", "-F", "-"], { cwd: work, input: msg, encoding: "utf8", env: { ...env, ...extra } });
    assert.equal(r.status, 0, `the commit itself always succeeds: ${r.stderr}`);
    return { sha: g(["rev-parse", "HEAD"]).trim(), out: r.stderr };
  };
  const remote = (ref) => { try { return execFileSync("git", ["rev-parse", ref], { cwd: bare, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } };
  const keptFile = () => join(work, ".git", REFUSED_FILE);
  return { g, commit, remote, work, bare, keptFile, git: (a) => g(a) };
}
const GOOD = (n = 1) => `Work ${n}\n\nBoard-Id: thing\nCo-Authored-By: T <t@example.com>\n`;
const NO_TRAILER = "Work without a trailer\n\nCo-Authored-By: T <t@example.com>\n";

test("a commit without the trailer: the push is refused, one line says so with the branch and the reason, the commit is made, and the line is kept for the next commit", () => {
  const s = scratch();
  s.g(["checkout", "-qb", "build/thing"]);
  const bad = s.commit(NO_TRAILER);
  assert.equal(s.remote("refs/heads/build/thing"), null, "not on origin");
  const lines = bad.out.split("\n").filter((l) => l.startsWith("Not on origin"));
  assert.equal(lines.length, 1, bad.out);
  assert.match(lines[0], new RegExp(`push of ${bad.sha.slice(0, 7)} to build/thing was refused - the trailer check refused it \\(1 commit\\(s\\) without a Board-Id trailer`));
  assert.match(lines[0], /LAST paragraph/);
  assert.ok(existsSync(s.keptFile()), "kept inside .git");
  const next = s.commit(GOOD(2));
  assert.match(next.out, /Not on origin: the push of /, "the next commit shows the line again while it lasts");
  assert.equal(s.remote("refs/heads/build/thing"), null, "a good commit on top of a bad one is refused too");
});

test("once the commit is fixed the push works, prints nothing, and the kept line is gone", () => {
  const s = scratch();
  s.g(["checkout", "-qb", "build/thing"]);
  s.commit(NO_TRAILER);
  assert.ok(existsSync(s.keptFile()));
  s.g(["reset", "-q", "--soft", "HEAD~1"]);
  const fixed = s.commit(GOOD(1));
  assert.equal(s.remote("refs/heads/build/thing"), fixed.sha, "on origin");
  assert.ok(!/Not on origin/.test(fixed.out), `nothing printed on a good push: ${fixed.out}`);
  assert.ok(!existsSync(s.keptFile()), "the kept line is cleared by a push that worked");
  assert.equal(s.commit(GOOD(2)).out.includes("Not on origin"), false);
});

test("a refusal by the content scan gives the line without the text it found", () => {
  const s = scratch();
  s.g(["checkout", "-qb", "build/thing"]);
  const secret = "gh" + "p_" + "A1b2C3d4".repeat(3); // built from pieces: the scan refuses it in a file too
  writeFileSync(join(s.work, "leak.md"), `${secret} zzprivateword\n`);
  const r = s.commit(GOOD(1));
  assert.match(r.out, /Not on origin: the push of [0-9a-f]{7} to build\/thing was refused - the content scan refused it \(what it found is not repeated here/);
  assert.ok(!r.out.includes(secret) && !r.out.includes("zzprivateword") && !r.out.includes("leak.md"), `nothing it found is printed: ${r.out}`);
  assert.ok(!readFileSync(s.keptFile(), "utf8").includes("zzprivateword"), "and not kept either");
});

test("quiet as before: a good push, FB_NO_WIP_PUSH, a branch that is not build/, and an origin that cannot be reached", () => {
  const s = scratch();
  s.g(["checkout", "-qb", "build/thing"]);
  assert.equal(s.commit(GOOD(1)).out, "", "a good push prints nothing");
  assert.equal(s.commit(NO_TRAILER, { FB_NO_WIP_PUSH: "1" }).out, "", "the switch is off: nothing, even for a commit that would be refused");
  s.g(["checkout", "-qb", "feature/other"]);
  assert.equal(s.commit(NO_TRAILER).out, "", "a branch that is not build/ is never pushed, so nothing is said");
  const t = scratch();
  t.g(["checkout", "-qb", "build/offline"]);
  t.g(["remote", "set-url", "origin", join(t.work, "no-such-origin.git")]);
  assert.equal(t.commit(GOOD(1)).out, "", "no origin to reach (no network, a moved origin): quiet, the next push covers it; only a refusal by a check is said");
  assert.ok(!existsSync(t.keptFile()));
});

test("refusalWords says a fixed sentence per check and nothing of what the check printed; refusalLine names the commit and branch", () => {
  assert.match(refusalWords("abc1234 on build/x: no Board-Id trailer git can read\nTrailer check: 3 commit(s) without a Board-Id trailer. Nothing pushed. Put it ..."), /^the trailer check refused it \(3 commit\(s\)/);
  assert.match(refusalWords("a.md:3: a token-like string\nScan: 1 hit(s). Nothing pushed."), /^the content scan refused it/);
  assert.match(refusalWords("Scan refused: no private word list. Run: git config flightboard.scanwords /path"), /^the content scan refused it/);
  assert.ok(!refusalWords("a.md:3: SECRET-VALUE-HERE\nScan: 1 hit(s). Nothing pushed.").includes("SECRET-VALUE-HERE"));
  assert.match(refusalWords("Group order: nothing pushed. Start the higher card first"), /^the group order check refused it/);
  for (const quiet of ["", null, undefined, "fatal: unable to access 'x': Could not resolve host", "! [rejected] (non-fast-forward)", "error: failed to push some refs"]) assert.equal(refusalWords(quiet), null, String(quiet));
  assert.equal(refusalLine("a".repeat(40), "build/x", "WORDS"), "Not on origin: the push of aaaaaaa to build/x was refused - WORDS. Later commits are not pushed either until it is fixed; then run git push.");
  // wipPush with git injected carries the line only for a refusal by a check
  const git = (stderr) => (args) => { if (args[0] === "symbolic-ref") return "refs/heads/build/x\n"; if (args[0] === "push") { const e = new Error("refused"); e.stderr = stderr; throw e; } return ""; };
  const sha = "b".repeat(40);
  const refused = wipPush({ git: git("Trailer check: 1 commit(s) without a Board-Id trailer."), env: {}, sha, ref: "refs/heads/build/x" });
  assert.equal(refused.why, "push refused");
  assert.match(refused.line, /^Not on origin: the push of bbbbbbb to build\/x was refused - the trailer check/);
  assert.equal(wipPush({ git: git("fatal: Could not resolve host"), env: {}, sha, ref: "refs/heads/build/x" }).line, undefined, "no network: no line");
  assert.deepEqual(wipPush({ git: git("Trailer check: 1 commit(s) without a Board-Id trailer."), env: { FB_NO_WIP_PUSH: "1" }, sha, ref: "refs/heads/build/x" }), { pushed: false, why: "switched off" }, "switched off: no line");
  assert.equal(wipPush({ git: git("Trailer check: 1 commit(s) without a Board-Id trailer."), env: {}, sha, ref: "refs/heads/main" }).line, undefined, "not a build branch: no line");
});

test("a branch whose name only ends in main (fix/main) is still read by the push check, main itself is not (Checker 2's INFO on #C1479)", () => {
  const s = scratch();
  s.g(["checkout", "-qb", "fix/main"]);
  const bad = s.commit(NO_TRAILER, { FB_NO_WIP_PUSH: "1" }).sha;
  const line = (ref) => `${ref} ${bad} ${ref} ${"0".repeat(40)}\n`;
  assert.deepEqual(missingTrailers(line("refs/heads/fix/main"), s.git, "origin").map((b) => b.sha), [bad], "fix/main is read");
  assert.deepEqual(missingTrailers(line("refs/heads/main"), s.git, "origin"), [], "main itself is the landing's own");
  assert.deepEqual(missingTrailers(line("refs/heads/build/main"), s.git, "origin").map((b) => b.sha), [bad], "build/main too");
});

test("the hook no longer throws its output away, and the script writes only to stderr and one file in .git", () => {
  const hook = readFileSync(join(ROOT, ".githooks/post-commit"), "utf8");
  assert.ok(!/2>&1/.test(hook), "stderr reaches the builder");
  assert.match(hook, />\/dev\/null \|\| true/);
  assert.match(hook, /exit 0\s*$/);
  const src = readFileSync(join(ROOT, "scripts/post-commit-push.mjs"), "utf8").replace(/\/\/.*$/gm, "");
  assert.ok(!/console\.log|process\.stdout/.test(src), "nothing on stdout");
});

const waitFor = (f, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; spawnSync("sleep", ["0.1"]); } return false; };

test("the push that runs detached (the real hook's way): the commit returns without its line, the child records the refusal, and the next commit shows it (#C1483)", () => {
  const s = scratch();
  s.g(["checkout", "-qb", "build/thing"]);
  const detached = { FB_WIP_PUSH_SYNC: "" }; // anything but "1": the push runs after the hook has returned
  const bad = s.commit(NO_TRAILER, detached);
  assert.ok(!/Not on origin/.test(bad.out), "the detached child writes nothing to the commit's streams");
  assert.ok(waitFor(() => existsSync(s.keptFile())), "the child kept the refusal in .git");
  const next = s.commit(GOOD(2), detached);
  assert.match(next.out, /\(from an earlier commit, still not on origin\) Not on origin: the push of [0-9a-f]{7} to build\/thing was refused - the trailer check/, "shown at the next commit");
});

test("a commit read through a pipe never waits for the push: a slow origin costs the commit nothing (#C1483, Checker 2 LOW)", () => {
  const s = scratch();
  s.g(["checkout", "-qb", "build/thing"]);
  // origin takes 5 s to accept a push
  writeFileSync(join(s.bare, "hooks", "pre-receive"), "#!/bin/sh\nsleep 5\nexit 0\n"); chmodSync(join(s.bare, "hooks", "pre-receive"), 0o755);
  const t = Date.now();
  const c = s.commit(GOOD(1), { FB_WIP_PUSH_SYNC: "" }); // spawnSync reads stdout and stderr through pipes, as an agent's shell tool does
  const took = Date.now() - t;
  assert.ok(took < 3000, `the commit returned in ${took} ms with a 5 s origin`);
  assert.equal(c.out, "");
  assert.ok(waitFor(() => s.remote("refs/heads/build/thing") === c.sha), "and the push still happened afterwards");
});

test("a kept refusal is dropped once it no longer holds: fixed by amend and pushed by hand, the next commit does not show it (#C1483, Checker 2 LOW)", () => {
  const s = scratch();
  s.g(["checkout", "-qb", "build/thing"]);
  s.commit(NO_TRAILER); // refused, kept
  assert.ok(existsSync(s.keptFile()));
  s.g(["commit", "-q", "--amend", "-m", GOOD(1)], { FB_NO_WIP_PUSH: "1" });
  s.g(["push", "-q", "origin", "build/thing"]); // by hand, as the line says
  assert.equal(s.remote("refs/heads/build/thing"), s.g(["rev-parse", "HEAD"]).trim(), "on origin");
  assert.ok(existsSync(s.keptFile()), "the file is still there: only the next commit looks at it");
  const next = s.commit(GOOD(2), { FB_WIP_PUSH_SYNC: "" });
  assert.ok(!/earlier commit/.test(next.out), `not shown again: ${next.out}`);
  assert.ok(!existsSync(s.keptFile()), "and dropped");
  // while it still holds (the refused commit is the parent), it is shown
  const t = scratch();
  t.g(["checkout", "-qb", "build/other"]);
  t.commit(NO_TRAILER);
  const again = t.commit(GOOD(2), { FB_WIP_PUSH_SYNC: "" });
  assert.match(again.out, /earlier commit, still not on origin/);
});

test("keptHolds: false only when the parent of the commit is already on origin's branch", () => {
  const s = scratch();
  s.g(["checkout", "-qb", "build/thing"]);
  const a = s.commit(GOOD(1)).sha; // pushed through the hook
  const b = s.commit(GOOD(2), { FB_NO_WIP_PUSH: "1" }).sha; // not pushed
  const c = s.commit(GOOD(3), { FB_NO_WIP_PUSH: "1" }).sha;
  assert.equal(keptHolds({ git: s.git, sha: b, branch: "build/thing" }), false, "b's parent a is on origin");
  assert.equal(keptHolds({ git: s.git, sha: c, branch: "build/thing" }), true, "c's parent b is not");
  assert.equal(keptHolds({ git: s.git, sha: c, branch: "build/none" }), true, "no such branch on origin: git cannot say, it holds");
  assert.ok(a);
});

test("the content scan's own clean line is not a refusal, and a quiet failure keeps the earlier line (#C1483, Checker 2's surviving breaks)", () => {
  assert.equal(refusalWords("Scan: 1 pushed commit(s) and 0 tag(s) clean."), null, "a clean scan line alone");
  assert.match(refusalWords("Scan: 1 pushed commit(s) and 0 tag(s) clean.\nGroup order: nothing pushed. Start the higher card first"), /^the group order check/, "a clean scan then another check's refusal is that check's");
  assert.match(refusalWords("Scan: 2 hit(s). Nothing pushed."), /^the content scan/);
  const s = scratch();
  s.g(["checkout", "-qb", "build/thing"]);
  s.commit(NO_TRAILER);
  const before = readFileSync(s.keptFile(), "utf8");
  s.g(["remote", "set-url", "origin", join(s.work, "no-such-origin.git")]);
  const quiet = s.commit(GOOD(2));
  assert.equal(quiet.out, "", "no network: quiet");
  assert.equal(readFileSync(s.keptFile(), "utf8"), before, "the earlier line is kept");
});
