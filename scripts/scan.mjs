// The content scan, run by the pre-push hook (.githooks/pre-push): nothing about the team that uses this board may enter
// the repository. It checks every tracked file for
//   - the words in the team's private list (one per line, case-insensitive; the list lives outside the repository, at the
//     path in `git config flightboard.scanwords` or $FLIGHT_BOARD_SCAN_WORDS; without one the scan refuses, fail closed);
//   - an artifact link, an email address not at example.com/.org/.net (no-reply ones pass), a phone number not on 555 (also written as
//     +13035550100 digits), a token-like secret.
// What is scanned is what leaves: in the pre-push hook (--pre-push <remote>, the refs on stdin), every file each pushed
// commit adds or changes (merges too), each commit's message, author and committer, and each pushed tag's message, so a word committed and removed in the same push is still caught.
// The NAMES too (#C1484): the path of each of those files, and the name of each ref the push sends (branch or tag), by the same list and patterns; a hit says "a file name" or "a branch name" and never the name.
// Run by hand (no flag), it scans HEAD's files and file names, every local branch and tag name, and every commit no remote has yet. A hook can be skipped (git push --no-verify):
// the scan is a guard, not a guarantee.
// --all scans every commit the repository has ever had (run it before making the repository public).
// Usage: node scripts/scan.mjs [--pre-push | --all]   (exit 1 with one line per hit)
import { realpathSync } from "node:fs";
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PATTERNS = [
  ["an artifact link", /claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9-]{6,}/g],
  ["an email address", /(?<![A-Za-z0-9._%+-])(?!no-?reply@)[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b|users\.noreply\.github\.com\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g],
  ["a phone number", /(?<![\d.])\(?\d{3}\)?[-. ](?!555)\d{3}[-. ]\d{4}(?!\d)/g],
  ["a phone number", /(?<![\d.])\+?1?\d{3}(?!555)\d{7}(?![\d.])/g],
  ["a token", /\b(?:sk-[A-Za-z0-9_-]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,}|re_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{40,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g],
];

// #C924: files that live outside the repository and must never enter it, whatever they hold: the owner's private board settings (the Cloudflare
// token the deploy files read). A path with one of these names is a hit by its NAME, and the scan never reads such a file's text.
export const NEVER_COMMIT = ["board.private.json"];
export const neverCommit = (path) => NEVER_COMMIT.includes(String(path).split("/").pop());

// #C1096: a git commit id is hex, and about one id in a hundred holds ten digits in a row (a 12-character id that starts d and runs digits to its last letter): the phone rule read that as a
// phone number, so no note or message could name the commit and Release's dry runs stopped on three signed branches. The phone rules skip a whole hex token of 12 to
// 40 characters (an abbreviated id as `git log` prints 12, up to the full 40) that holds at least one letter a-f and stands alone (no letter or digit touches it; a
// full stop after it, as at the end of a sentence, is fine). Every other rule reads the line as it was. Not skipped: a bare digit run (it holds no letter a-f), a phone in any written shape, and a token shorter than 12
// or longer than 40 (a longer one is not a commit id).
const HEX_ID = /(?<![A-Za-z0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{12,40}(?![A-Za-z0-9])|(?<![A-Za-z0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{64}(?![A-Za-z0-9])/g;
export const withoutCommitIds = (line) => String(line).replace(HEX_ID, " ");
const PHONE = new Set(["a phone number"]);

// Hits in one file's text: [{ line, what }]. words: the private list, already lower case.
export function scanText(text, words) {
  const hits = [];
  text.split("\n").forEach((line, n) => {
    const low = line.toLowerCase();
    for (const w of words) if (w && low.includes(w)) hits.push({ line: n + 1, what: `a listed word ("${w}")` });
    const bare = withoutCommitIds(line);
    for (const [what, re] of PATTERNS) if ((PHONE.has(what) ? bare : line).match(re)) hits.push({ line: n + 1, what });
  });
  return hits;
}

// #C1484 (scan-reads-names-too): a NAME (the path of a file a commit adds or renames, a branch or tag ref) is read by the same rules as a line of text: scanText, the same list
// and the same patterns, never a second copy. What comes back says only WHICH check found something ("a listed word", "an email address", ...), never the word or the name.
// A name is read twice: as it is, and with its separators (/ . _ -) as spaces: the phone rule ends at a full stop (a sentence's), and a two-word entry of the list ("jane roe") is how a name is written with any separator (fix-jane-roe, jane_roe, jane.roe).
// A listed entry of two words or more ("jane roe") is also found with nothing between the words (janeroe) and in camelCase (JaneRoe): the name and the entry are both reduced to their
// letters and digits, lower case, and compared; an entry shorter than 6 letters and digits that way is not (it would match across unrelated words).
const compact = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
const COMPACT_LEAST = 6;
export function nameChecks(name, words) {
  const found = new Set([String(name), String(name).replace(/[/._-]/g, " ")].flatMap((n) => scanText(n, words).map((h) => h.what.replace(/ \(.*\)$/, ""))));
  const flat = compact(name);
  if (words.some((w) => /[^a-z0-9]/.test(w) && compact(w).length >= COMPACT_LEAST && flat.includes(compact(w)))) found.add("a listed word");
  return [...found];
}
// Hits in the names of the refs a push sends. [{ where, line, what }]
export function scanRefNames(refs, words) {
  const hits = [];
  for (const ref of refs) for (const c of nameChecks(ref, words)) hits.push({ where: `a ${/^refs\/tags\//.test(ref) ? "tag" : "branch"} name`, line: 0, what: `${c} in a ref name (not repeated here: rename the ${/^refs\/tags\//.test(ref) ? "tag" : "branch"})` });
  return hits;
}

export function readWords(path) {
  return readFileSync(path, "utf8").split("\n").map((w) => w.trim().toLowerCase()).filter((w) => w && !w.startsWith("#"));
}

// What a push to one remote sends ("<local ref> <local sha> <remote ref> <remote sha>" lines on stdin): the commits each
// pushed ref adds, ranged against that remote only (a first push to a new, public remote sends everything, even what the
// private one already has), and the annotated tags it pushes. { commits, tags }
export function pushed(stdin, git, remoteName) {
  const zero = /^0+$/;
  const commits = new Set(), tags = new Set(), refs = new Set();
  for (const line of String(stdin).split("\n")) {
    const [localRef, local, remoteRef, remote] = line.trim().split(/\s+/);
    if (!local || zero.test(local)) continue; // a deleted ref sends nothing: its name is not read either
    if (remoteRef) refs.add(remoteRef); // the name the remote will hold (the local name too, when it differs: it is what the builder typed)
    if (localRef && localRef !== remoteRef) refs.add(localRef);
    if (git(["cat-file", "-t", local]).trim() === "tag") tags.add(local);
    const not = remoteName ? [`--remotes=${remoteName}`] : ["--remotes"];
    const range = !remote || zero.test(remote) ? [local, "--not", ...not] : [`${remote}..${local}`];
    for (const c of git(["rev-list", ...range]).split("\n").filter(Boolean)) commits.add(c);
  }
  return { commits: [...commits], tags: [...tags], refs: [...refs] };
}
export const pushedCommits = (stdin, git, remoteName) => pushed(stdin, git, remoteName).commits;

// Hits in one commit: every file it adds or changes (text only; a merge's changes against each parent too), its message,
// and its author and committer. [{ where, line, what }]
export function scanCommit(commit, words, git) {
  const hits = [];
  const paths = [...new Set(git(["diff-tree", "-r", "-m", "--root", "--no-commit-id", "--name-only", "--diff-filter=ACMRT", "-z", commit]).split("\0").filter(Boolean))];
  for (const path of paths) {
    // #C1484: the NAME of a file the commit adds, changes or renames to (a deletion is not listed). The hit does not repeat the path.
    const named = nameChecks(path, words);
    const at = named.length ? `${commit.slice(0, 8)} (a file name)` : `${commit.slice(0, 8)}:${path}`; // a path that holds a listed word is never printed, by any hit
    for (const c of named) hits.push({ where: `${commit.slice(0, 8)} (a file name)`, line: 0, what: `${c} in a file name (not repeated here: rename the file, in every commit of the push)` });
    if (neverCommit(path)) { hits.push({ where: at, line: 0, what: "a private settings file (it never goes in the repository)" }); continue; }
    const text = git(["cat-file", "blob", `${commit}:${path}`]);
    if (text.includes("\0")) continue;
    for (const h of scanText(text, words)) hits.push({ where: at, ...h });
  }
  for (const h of scanText(git(["log", "-1", "--format=%B%n%an <%ae>%n%cn <%ce>", commit]), words)) hits.push({ where: `${commit.slice(0, 8)} (message, author)`, ...h });
  return hits;
}

// Hits in an annotated tag: its tagger (name and email; not the time, whose seconds look like a phone number) and message.
export function tagText(raw) {
  const [head, ...body] = String(raw).split("\n\n");
  const tagger = /^tagger (.*?>)/m.exec(head)?.[1] ?? "";
  return `${tagger}\n${body.join("\n\n")}`;
}
export function scanTag(tag, words, git) {
  return scanText(tagText(git(["cat-file", "tag", tag])), words).map((h) => ({ where: `tag ${tag.slice(0, 8)}`, ...h }));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let list = process.env.FLIGHT_BOARD_SCAN_WORDS;
  if (!list) try { list = git(["config", "flightboard.scanwords"]).trim(); } catch { list = ""; }
  if (!list || !existsSync(list)) {
    console.error("Scan refused: no private word list. Run: git config flightboard.scanwords /path/outside/the/repo/words.txt");
    process.exit(1);
  }
  const words = readWords(list);
  if (!words.length) { console.error(`Scan refused: the word list at ${list} has no words.`); process.exit(1); }
  const hits = [];
  let what;
  if (process.argv.includes("--pre-push")) {
    // git gives the hook the remote's name first; the range is against that remote's refs only.
    const remote = process.argv[process.argv.indexOf("--pre-push") + 1];
    const { commits, tags, refs } = pushed(readFileSync(0, "utf8"), git, remote && !remote.startsWith("-") ? remote : null);
    for (const c of commits) hits.push(...scanCommit(c, words, git));
    for (const t of tags) hits.push(...scanTag(t, words, git));
    hits.push(...scanRefNames(refs, words));
    what = `${commits.length} pushed commit(s) and ${tags.length} tag(s)`;
  } else if (process.argv.includes("--all")) {
    // Before the repository goes public: every commit it has ever had.
    const commits = git(["rev-list", "--all"]).split("\n").filter(Boolean);
    const tags = git(["for-each-ref", "--format=%(objectname) %(objecttype)", "refs/tags"]).split("\n").filter((l) => l.endsWith(" tag")).map((l) => l.split(" ")[0]);
    for (const c of commits) hits.push(...scanCommit(c, words, git));
    for (const t of tags) hits.push(...scanTag(t, words, git));
    hits.push(...scanRefNames(git(["for-each-ref", "--format=%(refname)"]).split("\n").filter(Boolean), words));
    what = `all ${commits.length} commit(s) and ${tags.length} tag(s)`;
  } else {
    const files = git(["ls-tree", "-r", "-z", "--name-only", "HEAD"]).split("\0").filter(Boolean);
    for (const f of files) {
      const named = nameChecks(f, words);
      const at = named.length ? "a file name" : f;
      for (const c of named) hits.push({ where: "a file name", line: 0, what: `${c} in a file name (not repeated here)` });
      if (neverCommit(f)) { hits.push({ where: at, line: 0, what: "a private settings file (it never goes in the repository)" }); continue; }
      const text = git(["cat-file", "blob", `HEAD:${f}`]);
      if (!text.includes("\0")) for (const h of scanText(text, words)) hits.push({ where: at, ...h });
    }
    const unpushed = git(["rev-list", "HEAD", "--not", "--remotes"]).split("\n").filter(Boolean);
    for (const c of unpushed) hits.push(...scanCommit(c, words, git));
    hits.push(...scanRefNames(git(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags"]).split("\n").filter(Boolean), words));
    what = `HEAD's ${files.length} files and ${unpushed.length} unpushed commit(s)`;
  }
  for (const h of hits) console.error(`${h.where}:${h.line}: ${h.what}`);
  if (hits.length) { console.error(`Scan: ${hits.length} hit(s). Nothing pushed. Remove them (a commit in the push still holds them), or fix the list if a word is a false alarm.`); process.exit(1); }
  console.log(`Scan: ${what} clean.`);
}
