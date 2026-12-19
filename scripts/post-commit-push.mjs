#!/usr/bin/env node
// #C1102 (a) (the owner, 2026-11-16:the board shows a builder's work within 2 minutes of the commit; g13 showed one card building while three were committed on a local branch,
// and they all turned "built" at once at READY, 20 to 30 minutes late): .githooks/post-commit runs this after every commit. A commit on a build/ branch is pushed to the
// same branch of origin at once, so the probe sees the branch on its next run (every 60 s) and the card reads as building.
// The push wakes no reviewer: in a stack-mode repository a pushed tip is Building until the builder's READY signal covers it (#C1066).
// Never harmful to the commit: no force (a branch origin has moved is left alone), no other branch than build/*, no detached HEAD (a rebase or a cherry-pick in a detached state),
// nothing when FB_NO_WIP_PUSH is set, no output unless a push the pre-push checks REFUSED (#C1481: then one line, below), exit 0 whatever happens. The push is a plain `git push`, so the pre-push hook (content scan, Board-Id trailer, group order) judges
// it as it judges every push: a push it refuses is not made, and says so (#C1481: with #C1479 one commit without its trailer stopped every later push silently). The push runs detached so the commit returns at once (FB_WIP_PUSH_SYNC=1 runs it inline, for the tests).
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { realpathSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

// The branch name a commit on `ref` (HEAD's symbolic ref) should be pushed as, or null: only refs/heads/build/<name> in the plain shape.
export const BUILD_BRANCH = /^refs\/heads\/(build\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}){0,2})$/;
export const branchToPush = (ref) => { const m = BUILD_BRANCH.exec(String(ref ?? "").trim()); return m ? m[1] : null; };

// The push, with `git` injected: git(args) returns the output or throws. { pushed, why } says what happened, for the tests; the hook says nothing.
// #C1126 (Checker 2's LOW 2): the hook process reads the commit and the branch right after the commit and hands both to the detached child (`sha` and `ref`), so a branch switch
// or a second commit before the child runs cannot push another commit to this name: the push is `<sha>:refs/heads/<branch>`. With neither given (the tests, --now by hand) it reads HEAD.
export const SHA = /^[0-9a-f]{40,64}$/;

// #C1481: what a refused push says. The pre-push checks print their reasons to stderr; only a FIXED sentence per check is ever repeated, never their text (the content scan's lines can hold what it found).
// null for anything else (no network, origin moved on, an unknown failure): quiet as before, because an offline or behind commit is normal and the next push covers it.
export function refusalWords(stderrText) {
  const t = String(stderrText ?? "");
  const tr = /^Trailer check: (\d{1,5}) commit\(s\) without a Board-Id trailer/m.exec(t);
  if (tr) return `the trailer check refused it (${tr[1]} commit(s) without a Board-Id trailer: put it in the LAST paragraph, in the same block as Co-Authored-By)`;
  if (/^Scan refused:|^Scan: \d+ hit\(s\)/m.test(t)) {
    // #C1484: which kind of name, when it was one; never the name or the word.
    const kind = /^a branch name:|^a tag name:/m.test(t) ? "a branch or tag name" : /\(a file name\):|^a file name:/m.test(t) ? "a file name" : null;
    return `the content scan refused it${kind ? ` (${kind})` : ""} (what it found is not repeated here: run git push to see it)`;
  }
  if (/^Group order:/m.test(t)) return "the group order check refused it (run git push to see why)";
  return null;
}
export const refusalLine = (sha, branch, words) => `Not on origin: the push of ${String(sha ?? "HEAD").slice(0, 7)} to ${branch} was refused - ${words}. Later commits are not pushed either until it is fixed; then run git push.`;
// #C1483: a kept line holds only while the commit it names is not on origin. When the commit just made has its parent already on origin's branch (the fix was pushed by hand, or this is a
// fix by amend), the refusal is over: the line is dropped, not shown. false when git cannot say (no such remote branch yet, a root commit): then it is shown, as before.
export function keptHolds({ git, sha, branch }) {
  try { git(["merge-base", "--is-ancestor", `${sha ?? "HEAD"}^`, `refs/remotes/origin/${branch}`]); return false; } catch { return true; }
}
// Where the line is kept until a push works, inside .git, so the next commit shows it again.
export const REFUSED_FILE = "fb-wip-push-refused";
export function wipPush({ git, env = process.env, sha = null, ref = null }) {
  if (env.FB_NO_WIP_PUSH) return { pushed: false, why: "switched off" };
  if (ref == null) { try { ref = git(["symbolic-ref", "-q", "HEAD"]); } catch { return { pushed: false, why: "detached" }; } }
  const branch = branchToPush(ref);
  if (!branch) return { pushed: false, why: "not a build branch" };
  if (sha != null && !SHA.test(String(sha))) return { pushed: false, why: "not a commit" };
  try { git(["remote", "get-url", "origin"]); } catch { return { pushed: false, why: "no origin" }; }
  try { git(["push", "-q", "origin", `${sha ?? "HEAD"}:refs/heads/${branch}`]); } catch (e) {
    const words = refusalWords(e?.stderr);
    return { pushed: false, why: "push refused", ...(words ? { line: refusalLine(sha, branch, words) } : {}) };
  }
  return { pushed: true, why: "pushed", branch };
}

// The `--sha=` and `--ref=` the hook process passes to the child.
export function passedFacts(argv) {
  const pick = (k) => argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? null;
  return { sha: pick("sha"), ref: pick("ref") };
}

const run = (args) => String(execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }));
const say = (line) => { try { process.stderr.write(`${line}\n`); } catch { /* never harms the commit */ } };
const refusedPath = () => { try { return resolve(run(["rev-parse", "--git-path", REFUSED_FILE]).trim()); } catch { return null; } };
// After a push: a refusal is kept and shown (now, and at the next commit while it lasts); a push that worked clears it.
function settle(r) {
  const p = refusedPath();
  if (r.line) { say(r.line); try { if (p) writeFileSync(p, `${r.line}\n`); } catch { /* shown now at least */ } return; }
  if (r.pushed) { try { if (p) rmSync(p, { force: true }); } catch { /* ignore */ } }
}
// A refusal kept from an earlier commit, shown when the new push runs detached (its own result comes after this process has returned, and a push that works clears the file). #C1483: dropped, not shown,
// when it no longer holds. The detached push itself never writes to the commit's streams: it records its refusal in the file, and the next commit shows it.
function showKept(sha, branch) {
  try {
    const p = refusedPath();
    if (!p || !existsSync(p)) return;
    if (!keptHolds({ git: run, sha, branch })) { rmSync(p, { force: true }); return; }
    say(`(from an earlier commit, still not on origin) ${readFileSync(p, "utf8").trim()}`);
  } catch { /* ignore */ }
}

function main() {
  try {
    if (process.argv.includes("--now")) { settle(wipPush({ git: run, ...passedFacts(process.argv) })); return; }
    // Cheap checks first: a commit that is not on a build/ branch spawns nothing.
    if (process.env.FB_NO_WIP_PUSH) return;
    const ref = run(["symbolic-ref", "-q", "HEAD"]);
    if (!branchToPush(ref)) return;
    const sha = run(["rev-parse", "HEAD"]).trim();
    if (process.env.FB_WIP_PUSH_SYNC === "1") { settle(wipPush({ git: run, sha, ref })); return; }
    showKept(sha, branchToPush(ref)); // the push below runs after this process has returned, so what is known now is the earlier refusal
    spawn(process.execPath, [fileURLToPath(import.meta.url), "--now", `--sha=${sha}`, `--ref=${ref.trim()}`], { detached: true, stdio: "ignore", cwd: process.cwd() }).unref();
  } catch { /* the commit is never harmed */ }
}

// #C1167: both sides by their real path (a link to this file must still run it). Inline, not scripts/is-main.mjs: this is a git hook that exits 0 whatever happens and imports nothing of ours.
const isMainFile = () => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMainFile()) { main(); process.exitCode = 0; }
