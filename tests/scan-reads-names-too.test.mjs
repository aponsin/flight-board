// #C1484 (Security, 2026-12-19): the push scan read what is IN the files, the commit messages and the tags, but not the NAMES: a private word, an email address, a phone number or a token
// in a file's path or in a branch name would have reached the public repository. The scan now reads those names by the same rules as a line of text (scanText: the same list, the same
// patterns), says which check found it and whether it was a file name or a branch name, and never repeats the name. The strings are built from pieces: this file is scanned by the same rules.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { nameChecks, scanRefNames, pushed } from "../scripts/scan.mjs";
import { refusalWords } from "../scripts/post-commit-push.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCAN = join(ROOT, "scripts", "scan.mjs");
const WORD = "quokka" + "-private";                 // a made-up listed word
const EMAIL = "someone" + "@" + "realco.io";
const PHONE = "303" + "4431079";
const TOKEN = "ghp_" + "a".repeat(24);
const KINDS = [["a listed word", WORD], ["an email address", EMAIL], ["a phone number", PHONE], ["a token", TOKEN]];

test("each of the four kinds is found in a file name, a folder name and a branch name, and the answer names the check, never the text", () => {
  for (const [kind, text] of KINDS) {
    assert.deepEqual(nameChecks(`docs/${text}.md`, [WORD]), [kind], `file name: ${kind}`);
    assert.deepEqual(nameChecks(`${text}/notes.md`, [WORD]), [kind], `folder name: ${kind}`);
    assert.deepEqual(nameChecks(`refs/heads/fix-${text}`, [WORD]), [kind], `branch name: ${kind}`);
    assert.deepEqual(nameChecks(`DOCS/${text.toUpperCase()}.md`, [WORD]).length > 0 || kind !== "a listed word", true, "case does not hide a listed word");
  }
  const hits = scanRefNames([`refs/heads/x-${WORD}`, `refs/tags/${EMAIL}`], [WORD]);
  assert.equal(hits.length, 2);
  assert.match(hits[0].where, /^a branch name$/);
  assert.match(hits[1].where, /^a tag name$/);
  for (const h of hits) { const t = JSON.stringify(h); assert.ok(!t.includes(WORD) && !t.includes("realco"), `no text repeated: ${t}`); }
});

test("a multi-word entry of the list is found whatever joins its words in a name: hyphen, underscore, dot, slash, nothing, camelCase, upper case, mixed (Security R1, Manager)", () => {
  const two = ["jane" + " roe"];
  const joined = ["fix-jane-roe", "fix_jane_roe", "fix.jane.roe", "fix/jane/roe", "fixjaneroe", "fixJaneRoe", "FIX-JANE-ROE", "fix-jane_roe", "fix.Jane-roe/x", "JANEROE", "jane--roe"];
  for (const j of joined) {
    assert.deepEqual(nameChecks(`docs/${j}/notes.md`, two), ["a listed word"], `file name: ${j}`);
    assert.deepEqual(nameChecks(`refs/heads/${j}`, two), ["a listed word"], `branch name: ${j}`);
    assert.deepEqual(nameChecks(`refs/tags/${j}`, two), ["a listed word"], `tag name: ${j}`);
  }
  for (const ok of ["refs/heads/fix-jane-doe", "docs/jane.md", "docs/roe.md", "refs/heads/janet-roe-x".replace("janet-roe", "janet-doe")]) assert.deepEqual(nameChecks(ok, two), [], ok);
  // a short entry is read as written only (it would match across unrelated words run together)
  assert.deepEqual(nameChecks("docs/xaby.md", ["a" + " b"]), [], "an entry of fewer than 6 letters and digits is not read run together");
  assert.deepEqual(nameChecks("docs/a-b.md", ["a" + " b"]), ["a listed word"], "but is still read with a separator");
});

test("the allow list: every kind of name the board uses today is clean, with the list and the patterns on", () => {
  const ok = [
    "refs/heads/main", "refs/heads/fold-data-fragments-1219", "refs/heads/fold-data-fragments-1219-v3", "refs/heads/c1471-new-answer-opens-on-top", "refs/heads/build/pc162",
    "refs/notes/security", "refs/notes/checker", "refs/tags/v1.228.7",
    "scripts/board-store-deploy-pc162.mjs", "docs/DATA.d/landed-card-land-green.md", "tests/scan-skips-commit-ids.test.mjs", "CHANGELOG.d/auto-push-never-slows-commit.md",
    `docs/review-2026-12-19-${"d2291318417e".padEnd(40, "a")}.md`,           // a commit id with ten digits in a row inside it, as a pack or a review note may carry
    `refs/heads/pack-${"d2291318417e".padEnd(12, "e")}`, "notes/2026-12-19.md", "tests/fixtures/board.private.example.json",
  ];
  for (const name of ok) assert.deepEqual(nameChecks(name, [WORD]), [], name);
  // every tracked file of this repository today
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  assert.ok(files.length > 500);
  // the wider match must not refuse what is fine: made-up multi-word entries over every tracked name, and over a list of the words the board's own names are made of
  for (const entry of ["jane" + " roe", "quokka" + " private", "zebra" + " crossing", "maple" + " syrup"]) assert.deepEqual(files.filter((f) => nameChecks(f, [entry]).length), [], `tracked names against "${entry.length} chars"`);
  const bad = files.filter((f) => nameChecks(f, [WORD]).length);
  assert.deepEqual(bad.map((_, i) => i), [], `${bad.length} tracked file name(s) would be refused`);
});

test("pushed() reads the ref names of a push, and a deleted ref sends nothing and so is not read", () => {
  const git = (args) => (args[0] === "cat-file" ? "commit\n" : args[0] === "rev-list" ? "" : "");
  const sha = "a".repeat(40), zero = "0".repeat(40);
  const p = pushed(`refs/heads/good ${sha} refs/heads/good ${zero}\n(delete) ${zero} refs/heads/gone-${WORD} ${sha}\n`, git, "origin");
  assert.deepEqual(p.refs, ["refs/heads/good"]);
  const q = pushed(`refs/heads/local-${WORD} ${sha} refs/heads/other ${zero}\n`, git, "origin");
  assert.deepEqual(q.refs.sort(), [`refs/heads/local-${WORD}`, "refs/heads/other"], "the local name too, when it differs from the remote's");
});

// A real repository, a real origin, and the real script.
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "scan-names-"));
  const g = (args, opts = {}) => execFileSync("git", args, { cwd: join(dir, "work"), encoding: "utf8", ...opts });
  const bare = join(dir, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  mkdirSync(join(dir, "work"));
  g(["init", "-q", "-b", "main"]); g(["config", "user.email", "t@example.com"]); g(["config", "user.name", "T"]); g(["config", "core.hooksPath", "/dev/null"]);
  g(["remote", "add", "origin", bare]);
  const words = join(dir, "words.txt"); writeFileSync(words, `${WORD}\n`);
  const add = (name, text = "hello\n") => { mkdirSync(dirname(join(dir, "work", name)), { recursive: true }); writeFileSync(join(dir, "work", name), text); g(["add", "-A"]); g(["commit", "-q", "-m", `add ${name.length}`]); return g(["rev-parse", "HEAD"]).trim(); };
  const scan = (stdin) => spawnSync(process.execPath, [SCAN, "--pre-push", "origin"], { cwd: join(dir, "work"), input: stdin, encoding: "utf8", env: { ...process.env, FLIGHT_BOARD_SCAN_WORDS: words } });
  return { dir, g, add, scan, bare, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const zero = "0".repeat(40);

test("the real script: a file, a folder or a branch name with a listed word is refused, says which, and never repeats the name; a rename to a bad name too; deleting one passes", () => {
  const s = scratch();
  try {
    const base = s.add("ok.txt");
    s.g(["push", "-q", "origin", "main"]);
    // a bad file name
    const a = s.add(`docs/${WORD}.md`);
    let r = s.scan(`refs/heads/main ${a} refs/heads/main ${base}\n`);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /\(a file name\):0: a listed word in a file name/);
    assert.ok(!r.stderr.includes(WORD), "the name is not repeated");
    // a file with a bad name AND a hit in its text: the path is printed by neither hit
    s.g(["reset", "-q", "--hard", base]);
    const t = s.add(`docs/${WORD}.md`, `call ${PHONE}\n`);
    r = s.scan(`refs/heads/main ${t} refs/heads/main ${base}\n`);
    assert.equal(r.status, 1); assert.match(r.stderr, /a phone number/); assert.ok(!r.stderr.includes(WORD), "the content hit does not print the path either");
    // an image (a binary) with a bad name: the name is read before the binary skip
    s.g(["reset", "-q", "--hard", base]);
    const im = s.add(`img/${WORD}.png`, "\u0000\u0001PNG\u0000");
    r = s.scan(`refs/heads/main ${im} refs/heads/main ${base}\n`);
    assert.equal(r.status, 1); assert.match(r.stderr, /a file name/);
    s.g(["reset", "-q", "--hard", base]);
    // a bad folder name
    s.g(["reset", "-q", "--hard", base]);
    const b = s.add(`${EMAIL}/notes.md`);
    r = s.scan(`refs/heads/main ${b} refs/heads/main ${base}\n`);
    assert.equal(r.status, 1); assert.match(r.stderr, /email address in a file name/); assert.ok(!r.stderr.includes("realco"));
    // a rename to a bad name
    s.g(["reset", "-q", "--hard", base]);
    s.g(["mv", "ok.txt", `${TOKEN}.txt`]); s.g(["commit", "-q", "-m", "rename"]);
    const c = s.g(["rev-parse", "HEAD"]).trim();
    r = s.scan(`refs/heads/main ${c} refs/heads/main ${base}\n`);
    assert.equal(r.status, 1); assert.match(r.stderr, /token in a file name/); assert.ok(!r.stderr.includes(TOKEN));
    // deleting a file whose name is bad passes: the deletion adds no name. (The bad name is already on origin.)
    s.g(["reset", "-q", "--hard", base]);
    const bad = s.add(`${PHONE}.txt`);
    s.g(["push", "-q", "origin", "main"]);
    s.g(["rm", "-q", `${PHONE}.txt`]); s.g(["commit", "-q", "-m", "remove it"]);
    const d = s.g(["rev-parse", "HEAD"]).trim();
    r = s.scan(`refs/heads/main ${d} refs/heads/main ${bad}\n`);
    assert.equal(r.status, 0, r.stderr);
    // a bad branch name
    r = s.scan(`refs/heads/x-${WORD} ${d} refs/heads/x-${WORD} ${zero}\n`);
    assert.equal(r.status, 1); assert.match(r.stderr, /^a branch name:/m); assert.ok(!r.stderr.includes(WORD));
    // a bad tag name
    r = s.scan(`refs/tags/${WORD} ${d} refs/tags/${WORD} ${zero}\n`);
    assert.equal(r.status, 1); assert.match(r.stderr, /^a branch name:|^a tag name:/m); assert.ok(!r.stderr.includes(WORD));
    // deleting a branch with a bad name passes
    r = s.scan(`(delete) ${zero} refs/heads/x-${WORD} ${d}\n`);
    assert.equal(r.status, 0, r.stderr);
    // a notes ref, and a normal branch, pass
    r = s.scan(`refs/notes/security ${d} refs/notes/security ${zero}\nrefs/heads/fold-data-fragments-1219 ${d} refs/heads/fold-data-fragments-1219 ${zero}\n`);
    assert.equal(r.status, 0, r.stderr);
  } finally { s.done(); }
});

test("run by hand (no --pre-push, no --all): file names and branch names are read; --all reads every ref name", () => {
  const s = scratch();
  try {
    s.add("ok.txt");
    const hand = () => spawnSync(process.execPath, [SCAN], { cwd: join(s.dir, "work"), encoding: "utf8", env: { ...process.env, FLIGHT_BOARD_SCAN_WORDS: join(s.dir, "words.txt") } });
    assert.equal(hand().status, 0, hand().stderr);
    s.g(["branch", `x-${WORD}`]);
    let r = hand();
    assert.equal(r.status, 1); assert.match(r.stderr, /^a branch name:/m); assert.ok(!r.stderr.includes(WORD));
    s.g(["branch", "-q", "-D", `x-${WORD}`]);
    s.add(`${WORD}.txt`);
    r = hand();
    assert.equal(r.status, 1); assert.match(r.stderr, /a file name/); assert.ok(!r.stderr.includes(WORD));
    // a bad file that is ALREADY on origin (no unpushed commit holds it): the run by hand reads HEAD's own file names and prints neither the name nor the word
    s.g(["rm", "-q", `${WORD}.txt`]); s.g(["commit", "-q", "-m", "drop it"]);
    s.g(["checkout", "-q", "-b", "elsewhere"]);
    s.add(`docs/${WORD}-old.md`, `call ${PHONE}\n`);
    s.g(["push", "-q", "origin", "elsewhere", "main"]); s.g(["fetch", "-q", "origin"]);
    r = hand();
    assert.equal(r.status, 1, "HEAD holds a file whose name has a listed word and whose text has a phone number");
    assert.match(r.stderr, /^a file name:0: a listed word in a file name/m, "its name is read");
    assert.match(r.stderr, /^a file name:\d+: a phone number/m, "its text is read, under the same words");
    assert.ok(!r.stderr.includes(WORD), "neither hit prints the path");
    const all = spawnSync(process.execPath, [SCAN, "--all"], { cwd: join(s.dir, "work"), encoding: "utf8", env: { ...process.env, FLIGHT_BOARD_SCAN_WORDS: join(s.dir, "words.txt") } });
    assert.equal(all.status, 1); assert.match(all.stderr, /a file name/); assert.ok(!all.stderr.includes(WORD));
    s.g(["tag", `t-${WORD}`]);
    const withTag = spawnSync(process.execPath, [SCAN, "--all"], { cwd: join(s.dir, "work"), encoding: "utf8", env: { ...process.env, FLIGHT_BOARD_SCAN_WORDS: join(s.dir, "words.txt") } });
    assert.match(withTag.stderr, /^a tag name:/m, "--all reads a lightweight tag's name too");
    // by hand (no flag): a tag's name is read too, and the line #C1481 keeps says which kind (Checker 2's C6 and D2)
    const byHand = hand();
    assert.equal(byHand.status, 1); assert.match(byHand.stderr, /^a tag name:0: a listed word in a ref name/m); assert.ok(!byHand.stderr.includes(WORD));
    assert.match(refusalWords(byHand.stderr), /^the content scan refused it \(a branch or tag name\)/, "the kept line gives the kind for a tag name read by hand");
  } finally { s.done(); }
});

test("the line #C1481 keeps says which kind of name, and still not the name", () => {
  const stderr = "a1b2c3d4 (a file name):0: a listed word in a file name (not repeated here)\nScan: 1 hit(s). Nothing pushed.";
  assert.match(refusalWords(stderr), /^the content scan refused it \(a file name\) \(what it found is not repeated here/);
  const b = "a branch name:0: a listed word in a ref name (not repeated here: rename the branch)\nScan: 1 hit(s). Nothing pushed.";
  assert.match(refusalWords(b), /^the content scan refused it \(a branch or tag name\)/);
  assert.match(refusalWords("x.md:3: a listed word\nScan: 1 hit(s). Nothing pushed."), /^the content scan refused it \(what it found/, "a content hit is as before");
});
