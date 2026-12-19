// #C1479 (12-19: #C1478 passed Checker 2, Security and Designer and was refused at landing: its first, empty commit had no Board-Id trailer; stack-ready read HEAD's only, and the pre-push
// trailer check covered build/ branches only, which the board's own branches are not). READY and the push now read every commit of origin/main..HEAD as the landing job does (the same functions),
// whatever the branch is called. Real git, a bare origin and a work clone.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { stackReady } from "../scripts/stack-ready.mjs";
import { missingTrailers } from "../scripts/trailer-check.mjs";

const GOOD = (id = "card-x", n = 1) => `Work ${n}\n\nBody.\n\nBoard-Id: ${id}\nCo-Authored-By: T <t@example.com>\n`;
const OWN_PARAGRAPH = "Work\n\nBody.\n\nBoard-Id: card-x\n\nCo-Authored-By: T <t@example.com>\n";
const NONE = "Work\n\nCo-Authored-By: T <t@example.com>\n";
const NOW = "2026-12-19T20:00:00.000Z";
const ZERO = "0".repeat(40);

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "fb-c1479-")), work = join(dir, "work"), bare = join(dir, "origin.git");
  const g = (args) => execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  g(["config", "user.email", "t@example.com"]); g(["config", "user.name", "T"]); g(["remote", "add", "origin", bare]);
  let n = 0;
  const commit = (msg, { empty = false } = {}) => {
    if (!empty) { writeFileSync(join(work, "f"), String(n++)); g(["add", "-A"]); }
    execFileSync("git", ["commit", "-q", ...(empty ? ["--allow-empty"] : []), "-F", "-"], { cwd: work, input: msg, stdio: ["pipe", "pipe", "pipe"] });
    return g(["rev-parse", "HEAD"]).trim();
  };
  commit("start, no trailer on main (not judged)\n");
  g(["push", "-q", "origin", "main"]);
  const ready = () => stackReady({ run: (a) => g(a), queue: null, now: () => NOW });
  const pushed = () => execFileSync("git", ["branch", "--list"], { cwd: bare, encoding: "utf8" }).replace(/[* ]/g, "").split("\n").filter(Boolean);
  return { work, bare, g, commit, ready, pushed, git: (a) => g(a) };
}
const line = (sha, ref, remote = ZERO) => `${ref} ${sha} ${ref} ${remote}\n`;

test("READY refuses when an earlier commit has no trailer, names it, and pushes nothing; the 12-19 case (an empty first commit) and a trailer in its own paragraph", () => {
  for (const [name, msg, empty] of [["empty first commit with no trailer", NONE, true], ["a trailer in its own paragraph", OWN_PARAGRAPH, false], ["a middle commit with none", NONE, false]]) {
    const s = scratch();
    s.g(["checkout", "-qb", "ready-card-v2"]);
    const bad = s.commit(msg, { empty });
    s.commit(GOOD("card-x", 1));
    s.commit(GOOD("card-x", 2));
    assert.throws(() => s.ready(), (e) => e.message.includes(bad.slice(0, 12)) && /no Board-Id trailer the landing job can read/.test(e.message) && /LAST paragraph/.test(e.message), name);
    assert.deepEqual(s.pushed(), ["main"], `${name}: nothing was pushed`);
  }
});

test("READY lets through: every commit with its trailer, a stack of several cards each with its own, and no origin/main to compare (the landing job reads it again)", () => {
  const s = scratch();
  s.g(["checkout", "-qb", "stack-v1"]);
  s.commit("WIP first push\n\nBoard-Id: card-a\nCo-Authored-By: T <t@example.com>\n", { empty: true });
  s.commit(GOOD("card-a", 1));
  s.commit(GOOD("card-b", 2));
  s.commit(GOOD("card-c", 3));
  assert.doesNotThrow(() => s.ready());
  assert.ok(s.pushed().includes("stack-v1"));
  const t = scratch();
  t.g(["checkout", "-qb", "no-origin-main"]);
  t.commit(NONE, { empty: true });
  t.commit(GOOD());
  t.g(["update-ref", "-d", "refs/remotes/origin/main"]);
  assert.doesNotThrow(() => t.ready(), "no origin/main here: not read as a refusal");
});

test("the push check reads every branch but main, whatever its name: an empty first commit with no trailer is refused on ready-card-v2 as on build/x", () => {
  const s = scratch();
  s.g(["checkout", "-qb", "ready-card-v2"]);
  const bad = s.commit(NONE, { empty: true });
  const tip = s.commit(GOOD());
  for (const ref of ["refs/heads/ready-card-v2", "refs/heads/build/x", "refs/heads/some/deep/name"]) {
    assert.deepEqual(missingTrailers(line(tip, ref), s.git, "origin").map((b) => b.sha), [bad], ref);
  }
  const own = s.commit(OWN_PARAGRAPH);
  assert.deepEqual(missingTrailers(line(own, "refs/heads/ready-card-v2"), s.git, "origin").map((b) => b.sha).sort(), [bad, own].sort(), "a trailer in the wrong paragraph of a later commit too");
});

test("the push check still allows: main, tags, notes, deleted refs, a branch whose commits are all on main, and the first WIP push that carries the trailer", () => {
  const s = scratch();
  s.g(["checkout", "-qb", "wip-v1"]);
  const wip = s.commit("WIP first push\n\nBoard-Id: card-x\nCo-Authored-By: T <t@example.com>\n", { empty: true });
  assert.deepEqual(missingTrailers(line(wip, "refs/heads/wip-v1"), s.git, "origin"), [], "the first WIP push with the trailer");
  s.g(["switch", "-q", "main"]);
  const onMain = s.commit(NONE);
  assert.deepEqual(missingTrailers(line(onMain, "refs/heads/main"), s.git, "origin"), [], "main is the landing's own");
  assert.deepEqual(missingTrailers(line(onMain, "refs/tags/v1"), s.git, "origin"), [], "a tag");
  assert.deepEqual(missingTrailers(line(onMain, "refs/notes/stack-ready"), s.git, "origin"), [], "a notes ref");
  assert.deepEqual(missingTrailers(`refs/heads/gone ${ZERO} refs/heads/gone ${onMain}\n`, s.git, "origin"), [], "a deleted ref");
  s.g(["push", "-q", "origin", "main"]);
  s.g(["branch", "already-landed"]);
  assert.deepEqual(missingTrailers(line(onMain, "refs/heads/already-landed"), s.git, "origin"), [], "a branch whose commits are all on main has nothing to land");
});

test("READY and the push use the landing job's own functions, not a copy; the hook runs the check on every push", () => {
  const ready = readFileSync(new URL("../scripts/stack-ready.mjs", import.meta.url), "utf8");
  assert.match(ready, /import \{ TRAILER_LOG, parseTrailerLog, untrailered \} from "\.\/board-release\.mjs"/);
  assert.match(ready, /untrailered\(parseTrailerLog\(log\)\)/);
  const check = readFileSync(new URL("../scripts/trailer-check.mjs", import.meta.url), "utf8");
  assert.match(check, /import \{ TRAILER_LOG, parseTrailerLog, untrailered \} from "\.\/board-release\.mjs"/);
  const hook = readFileSync(new URL("../.githooks/pre-push", import.meta.url), "utf8");
  assert.match(hook, /node scripts\/trailer-check\.mjs "\$1"/);
  const first = readFileSync(new URL("../gate/first-push.mjs", import.meta.url), "utf8");
  assert.match(first, /an empty commit is fine/, "gate/first-push.mjs keeps its words");
  assert.match(first, /with the card's Board-Id trailer/);
});
