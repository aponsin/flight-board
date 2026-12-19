// #C1474 (the owner, #T2340): a pack that is built and signed is offered to the owner for install by the program, with no word from Manager or Boardsmith. This is the collector's side: it reads the
// owner's pack folder and the repository, makes every check the Worker cannot (it sees no disk and no git), and only then posts the offer to /api/probe/pack-offer (probe credential, probeFetch).
// Nothing here runs anything on the owner's machine: the ask only holds the line he pastes, which runs a file only when its sha-256 matches the hash in the line.
//
//   waiting pack      the newest board-store-deploy-pc<n>.mjs that has no .done marker holding its pin (collector/pair-wait.mjs waitingPair)
//   installed pin     the pin of the newest pack that has its .done marker: what the owner's machine carries now
//   the sign          Security's note on the pin in refs/notes/pack (the collector's notes fetch puts it at refs/notes/flight-board/pack), read by worker/pack-offer.mjs signOf
// It offers only when ALL hold: the sign names this pack and pin and says SAFE (a later UNSAFE withdraws it and the open ask is called off); the sign's `from` is the installed pin; each file in
// the folder hashes (again, now) to the hash the sign carries, and a hooks, landing or probe file exists exactly when the sign gives its hash; the pin is on origin's main; every commit from..pin is
// signed SECURE by Security (a line note counts, as the landing counts it); and the commits name at least one #C number. A card id, a group name or a commit message is never sent: only numbers.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { join, posix } from "node:path";
import { signOf, packNumber, packOfferRefusal } from "../worker/pack-offer.mjs";
import { gatherFacts, roleUnsigned } from "../scripts/self-deploy-gate.mjs";
import { waitingPair } from "./pair-wait.mjs";

export const PACK_NOTES = "flight-board/pack", SECURITY_NOTES = "flight-board/security"; // where the collector's notes fetch keeps refs/notes/pack and refs/notes/security
const FULL = /^[0-9a-f]{40}$/;
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

// The files a running session has loaded, or that decide what the session loads: the Stop hook and the first-push hook, and scripts/hooks.mjs, which writes the settings entries (the matcher of the
// guard, the commands). A session keeps what it loaded, so a pack that changes one of them (or a file one of them imports, at any depth) is only seen after the app is restarted; a pack that changes
// anything else (the page, the Worker, the collector's other files) needs no restart.
export const HOOK_ENTRIES = ["gate/stop.mjs", "gate/first-push.mjs", "scripts/hooks.mjs"];
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g;
// { files, failed }: the files reachable from the entries at `rev`, and whether git failed to say for any of them. A file that is not there at that revision is skipped (a new or removed file shows in the
// diff itself); a file that IS there (ls-tree says so) but cannot be read is a failure, not an absence.
export function hookFilesAt(git, rev) {
  const files = new Set(), todo = [...HOOK_ENTRIES];
  let failed = false;
  while (todo.length) {
    const f = todo.pop();
    if (files.has(f)) continue;
    files.add(f);
    const there = git(["ls-tree", "--name-only", rev, "--", f]);
    if (there === null) { failed = true; continue; }
    if (there === "") continue;
    const text = git(["show", `${rev}:${f}`]);
    if (text === null) { failed = true; continue; }
    for (const m of text.matchAll(IMPORT)) todo.push(posix.normalize(posix.join(posix.dirname(f), m[1])));
  }
  return { files, failed };
}

// The commit the hooks run NOW: the 40-hex folder in the Stop and first-push commands of ~/.claude/settings.json (hooks.mjs writes `<install root>/<sha>/gate/stop.mjs`). null when the file cannot be read, has no such
// command, or the two commands name different commits (a settings file that EXISTS and cannot be read or parsed is another thing: hooksPinRead says unreadable, and that run decides nothing, #C1477).
export function hooksPinNow(home) { return hooksPinRead(home).pin; }
// #C1477: { pin, unreadable }. A settings file that is missing is a fact (no hooks installed here: pin null); one that exists and cannot be read or parsed is not an answer (unreadable): that run decides nothing.
export function hooksPinRead(home) {
  let text;
  try { text = readFileSync(join(home, ".claude", "settings.json"), "utf8"); } catch (e) { return { pin: null, unreadable: e?.code !== "ENOENT" }; }
  try {
    const settings = JSON.parse(text);
    const pins = { stop: new Set(), push: new Set() };
    for (const entries of Object.values(settings?.hooks ?? {})) for (const e of [].concat(entries ?? [])) for (const h of e?.hooks ?? []) {
      const m = /([0-9a-f]{40})\/gate\/(stop|first-push)\.mjs/.exec(String(h?.command ?? ""));
      if (m) pins[m[2] === "stop" ? "stop" : "push"].add(m[1]);
    }
    if (pins.stop.size !== 1 || pins.push.size !== 1) return { pin: null, unreadable: false };
    const a = [...pins.stop][0], b = [...pins.push][0];
    return { pin: a === b ? a : null, unreadable: false };
  } catch { return { pin: null, unreadable: true }; }
}

// Does installing the pack up to `pin` need the app restarted? `base` is the commit the hooks run now (hooksPinNow), so a hooks step the owner skipped is counted. true when a hook file changed between base and
// pin, and also when base is unknown (no usable hooks commit) or absent from this repository, and when the hooks' own writer changed: asking for a restart that is not needed is harmless, a guard
// that silently is not loaded is not. When git cannot say (the diff, a hook file at either end, the base or the pack's own commit) the answer is null: no answer, nothing decided (#C1480 told the base read apart). #C1477 (Checker 2's F1): a READ that failed is not an answer: it returns null (git could not say, for the diff, for a hook file, for the pack's own commit), so the caller
// decides nothing that run and an open ask is not swapped for a wrong "restart" and swapped back. A base commit this repository does not have, or no usable base, is an answer: true.
export function restartNeeded(git, base, pin) {
  if (!FULL.test(String(base ?? ""))) return true;
  const from = base;
  if (git(["rev-parse", "--verify", "--quiet", `${pin}^{commit}`]) === null) return null; // git itself did not answer for the pack's own commit
  // #C1480 (Security's INFO on e138315d, Checker 2's way): `rev-parse --verify --quiet` gives null both for a commit this repository lacks and for git that did not answer (a timeout). `rev-list --no-walk --ignore-missing` exits 0
  // with no output for a missing commit and fails (null) when git did not answer, so an absent base is an answer (true) and a failed read is not (null).
  const have = git(["rev-list", "--no-walk", "--ignore-missing", from]);
  if (have === null) return null; // git did not answer for the base
  if (!have) return true; // answered with nothing: the hooks run a commit this repository does not have
  const diff = git(["diff", "--name-only", `${from}..${pin}`]);
  if (diff === null) return null;
  const changed = new Set(diff.split("\n").filter(Boolean));
  for (const rev of [from, pin]) {
    const { files, failed } = hookFilesAt(git, rev);
    if (failed) return null;
    for (const f of files) if (changed.has(f)) return true;
  }
  return false;
}

// The text of the pack note on `pin`: "" when it has none, null when git itself failed (a failure to read is never a withdrawal and never a sign: nothing is offered and no ask is called off on it).
// `git notes show` fails the same way for "no note" and for a broken repository, so the notes of the ref are listed first (that exits 0 with no lines when there are none).
export function readNote(git, pin) {
  const all = git(["notes", `--ref=${PACK_NOTES}`, "list"]);
  if (all === null) return null;
  if (!all.split("\n").some((l) => l.trim().split(/\s+/)[1] === pin)) return "";
  return git(["notes", `--ref=${PACK_NOTES}`, "show", pin]);
}

// The pin of the newest pack whose deploy step ran here (its .done holds its pin), or null.
export function installedPin(folder) {
  let names;
  try { names = readdirSync(folder); } catch { return null; }
  const ns = names.map((f) => /^board-store-deploy-pc(\d{1,6})\.mjs$/.exec(f)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => b - a);
  for (const n of ns) {
    try {
      const pin = /const SIGNED = "([0-9a-f]{40})"/.exec(readFileSync(join(folder, `board-store-deploy-pc${n}.mjs`), "utf8"))?.[1];
      if (pin && names.includes(`board-store-deploy-pc${n}.done`) && readFileSync(join(folder, `board-store-deploy-pc${n}.done`), "utf8").trim() === pin) return pin;
    } catch { /* not readable: not installed */ }
  }
  return null;
}

// Every pack in the folder whose deploy step has not run, newest first: [{ n, sha }]. waitingPair is the newest only; an older one that never ran can still hold an open ask (#C1474 Checker 2 F1).
export function unrunPacks(folder) {
  let names;
  try { names = readdirSync(folder); } catch { return []; }
  const out = [];
  for (const n of names.map((f) => /^board-store-deploy-pc(\d{1,6})\.mjs$/.exec(f)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => b - a)) {
    let sha = null, ran = false;
    try { sha = /const SIGNED = "([0-9a-f]{40})"/.exec(readFileSync(join(folder, `board-store-deploy-pc${n}.mjs`), "utf8"))?.[1] ?? null; } catch { /* unreadable: no pin */ }
    if (!sha) continue;
    try { ran = names.includes(`board-store-deploy-pc${n}.done`) && readFileSync(join(folder, `board-store-deploy-pc${n}.done`), "utf8").trim() === sha; } catch { /* not run */ }
    if (!ran) out.push({ n, sha });
  }
  return out;
}

// The numbers of the packs whose deploy step ran (the highest 20): their asks are never called off by a later pack (a hooks, landing or probes step may still wait).
export function ranPacks(folder) {
  let names;
  try { names = readdirSync(folder); } catch { return []; }
  const all = names.map((f) => /^board-store-deploy-pc(\d{1,6})\.mjs$/.exec(f)).filter(Boolean).map((m) => Number(m[1]));
  const unrun = new Set(unrunPacks(folder).map((p) => p.n));
  return all.filter((n) => !unrun.has(n)).sort((a, b) => b - a).slice(0, 20);
}

// The files a pack has in the folder and their hashes now: { deploy, tree, run, steps, hooks, land, probes } (a 64-hex, or "none" for the three optional steps that have no file).
export function packHashes(folder, pack) {
  const one = (f) => { try { return sha256(readFileSync(join(folder, f))); } catch { return null; } };
  const opt = (f) => (existsSync(join(folder, f)) ? one(f) : "none");
  return { deploy: one(`board-store-deploy-${pack}.mjs`), tree: one(`board-store-tree-${pack}.mjs`), run: one("board-deploy.mjs"), steps: one(`board-store-${pack}-steps.md`),
    hooks: opt(`board-store-hooks-${pack}.mjs`), land: opt(`board-store-land-${pack}.mjs`), probes: opt(`board-store-probes-${pack}.mjs`) };
}

// The #C numbers the commits name, from the subjects only (nothing else of a commit is read).
export const cardNumbers = (subjects) => [...new Set(subjects.flatMap((s) => [...String(s).matchAll(/#C(\d{1,7})\b/g)].map((m) => Number(m[1]))))].filter((n) => n >= 1).sort((a, b) => a - b);

// Every commit from..to is signed SECURE by Security (its own note or a line note over it), as the landing reads them: { ok, count, unsigned }. gatherFacts asks git for refs/notes/<name>; here the notes live
// under flight-board/. A range that cannot be read counts as unsigned (ok is false), never as signed. Used before anything runs from main's tip (the pack build) and before an offer.
export function rangeSecure({ git, from, to }) {
  const quiet = (a) => git(a[0] === "notes" ? [a[0], a[1].replace(/^--ref=/, `--ref=flight-board/`), ...a.slice(2)] : a);
  let facts;
  try { facts = gatherFacts({ commit: to, current: from, descends: true, quiet }); } catch { return { ok: false, count: 1, unsigned: 1 }; }
  const list = facts.range.map((r) => r.sha);
  const covered = new Set(facts.range.filter((r) => r.covered.security).map((r) => r.sha));
  const un = roleUnsigned({ role: "security", list, notes: (c) => facts.range.find((r) => r.sha === c)?.notes ?? {}, covered });
  const unsigned = un.bad.length + un.bare.length;
  return { ok: list.length > 0 && unsigned === 0, count: list.length, unsigned };
}

// What to do now: { act: "offer", offer } | { act: "withdraw", withdraw } | { act: "none", why }. `git(args)` returns trimmed stdout or null on a failure; the folder is the owner's pack folder as a ~ path.
export function packOfferPlan({ folder, folderShown, git, hooksPin = null, hooksUnreadable = false }) {
  let readFailed = false;
  // An older pack that never ran can hold an open ask: its sign withdrawn, or a file changed after the sign, calls that ask off whatever the newest pack is doing.
  const waiting0 = waitingPair(folder);
  const withdraws = [];
  const ranMax = ranPacks(folder)[0] ?? 0;
  const calledOff = readCalledOff(folder);
  for (const p of unrunPacks(folder)) {
    if (waiting0 && p.n === waiting0.n) continue;
    if (p.n < ranMax) { // a pack below the one installed can never be offered again; its open ask (if a newer pack was installed by hand, nothing called it off) is called off ONCE, then not posted every minute (Checker 2 F12, F14)
      if (!calledOff.has(`pc${p.n}:${p.sha}`)) withdraws.push({ kind: "withdraw", pack: `pc${p.n}`, pin: p.sha, why: "replaced" });
      continue;
    }
    const note = readNote(git, p.sha);
    if (note === null) { readFailed = true; continue; } // the read failed (no note was seen at all): nothing is decided on it, and a read that keeps failing wakes someone
    const st = signOf(note, `pc${p.n}`, p.sha);
    if (st.state === "withdrawn") withdraws.push({ kind: "withdraw", pack: `pc${p.n}`, pin: p.sha });
    else if (st.state === "safe" && Object.entries(packHashes(folder, `pc${p.n}`)).some(([k, v]) => v !== st.sign[k])) withdraws.push({ kind: "withdraw", pack: `pc${p.n}`, pin: p.sha, why: "changed" });
  }
  const plan = { ...newestPlan({ folder, folderShown, git, hooksPin, hooksUnreadable }) };
  if (readFailed) plan.readFailed = true;
  if (!withdraws.length) return plan;
  // With nothing else to do the first withdrawal is the act itself; the others ride along and are posted before it.
  return plan.act === "none" ? { act: "withdraw", withdraw: withdraws[0], withdraws: withdraws.slice(1), why: `${withdraws[0].pack} is withdrawn or changed after its sign` } : { ...plan, withdraws };
}

function newestPlan({ folder, folderShown, git, hooksPin, hooksUnreadable }) {
  const none = (why) => ({ act: "none", why });
  const waiting = waitingPair(folder);
  if (!waiting) return none("no pack waits for the install");
  const pack = `pc${waiting.n}`, pin = waiting.sha, installed = installedPin(folder);
  if (!installed) return none("no pack has been installed here yet: the first install is by hand");
  const note = readNote(git, pin);
  if (note === null) return { ...none("git could not read the pack's note: nothing is offered and nothing is called off"), readFailed: true };
  const s = signOf(note, pack, pin);
  if (s.state === "withdrawn") return { act: "withdraw", withdraw: { kind: "withdraw", pack, pin } };
  if (s.state !== "safe") return none(`${pack} is not signed by Security yet`);
  const sign = s.sign, hashes = packHashes(folder, pack);
  // A file changed after the sign: nothing is offered and the open ask for this pack is called off.
  const changed = Object.keys(hashes).filter((k) => hashes[k] !== sign[k]);
  if (changed.length) return { act: "withdraw", withdraw: { kind: "withdraw", pack, pin, why: "changed" }, why: `${pack}: ${changed.join(", ")} differ from the signed hash` };
  if (sign.from !== installed) return none(`${pack} is not built from the pin installed now`);
  if (git(["merge-base", "--is-ancestor", pin, "origin/main"]) === null) return none("the pin is not on origin's main");
  if (git(["merge-base", "--is-ancestor", sign.from, pin]) === null) return none("the pin does not descend from what is installed");
  const range = rangeSecure({ git, from: sign.from, to: pin });
  if (!range.count) return none("the pack holds no commit");
  if (!range.ok) return none(`${range.unsigned} commit(s) of the pack are not signed SECURE`);
  const subjects = (git(["log", "--format=%s", `${sign.from}..${pin}`]) ?? "").split("\n").filter(Boolean);
  const cards = cardNumbers(subjects);
  if (!cards.length) return none("the commits name no #C number (nothing to install by a card)");
  // #C1477 (Checker 2's F1): whether the app must be restarted is read here; a read that failed (git, or a settings file that exists and cannot be parsed) decides nothing this run: the open ask stays as he reads it, and a failure that lasts wakes Boardsmith like an unreadable note.
  const restart = hooksUnreadable ? null : restartNeeded(git, hooksPin, pin);
  if (restart === null) return { ...none("a read failed (git or the hooks settings): whether the app must be restarted is not known, so nothing is offered or changed this run"), readFailed: true };
  const offer = { kind: "offer", folder: folderShown, installed, cards, kept: ranPacks(folder).filter((k) => k < waiting.n), pack, pin, from: sign.from, deploy: sign.deploy, tree: sign.tree, run: sign.run, steps: sign.steps, hooks: sign.hooks, land: sign.land, probes: sign.probes, restart };
  const bad = packOfferRefusal(offer, { on: true });
  return bad ? none(`the offer would be refused: ${bad.rule}`) : { act: "offer", offer };
}

// The older packs whose open ask was called off because a newer pack was installed by hand (why "replaced"): kept in the pack folder so it is posted once, not every run.
export const CALLED_OFF_FILE = "pack-called-off.json";
export const readCalledOff = (folder) => { try { const l = JSON.parse(readFileSync(join(folder, CALLED_OFF_FILE), "utf8")); return new Set(Array.isArray(l) ? l.filter((x) => typeof x === "string").slice(-200) : []); } catch { return new Set(); } };
export function recordCalledOff(folder, w) {
  try { const l = [...readCalledOff(folder), `${w.pack}:${w.pin}`]; writeFileSync(join(folder, CALLED_OFF_FILE), JSON.stringify([...new Set(l)].slice(-200)), { mode: 0o600 }); } catch { /* it is posted again next run */ }
}

// A read that fails (git cannot read the local notes ref: no note was seen at all) decides nothing; a failing notes FETCH is not a failed read (#C1477: readNote reads the local ref, so the notes already held stay and are used), so it is tried again on every run; one that keeps failing for READ_FAIL_WAKE_MS wakes Boardsmith
// (pseudo-card pack-read-<pack>), so a pack is never silently stuck. The first failure's time is kept in the pack folder and removed at the first good read.
export const READ_FAIL_WAKE_MS = 30 * 60e3, READ_FAIL_FILE = "pack-read-failed.json";
export function trackReadFailure(folder, failed, now = Date.now()) {
  const f = join(folder, READ_FAIL_FILE);
  try {
    if (!failed) { rmSync(f, { force: true }); return; }
    if (!existsSync(f)) writeFileSync(f, JSON.stringify({ since: now }), { mode: 0o600 });
  } catch { /* the folder cannot be written: the wake then never comes, the offer stays off */ }
}
export function readFailedLong(folder, now = Date.now()) {
  try { const since = JSON.parse(readFileSync(join(folder, READ_FAIL_FILE), "utf8"))?.since; return Number.isFinite(since) && now - since >= READ_FAIL_WAKE_MS; } catch { return false; }
}

// The waiting pack Security has not signed (no sign, or a withdrawn one): { pack } to wake Security for, else null. With the setting off, or no pack waiting, or no installed pack, null.
export function packUnsigned({ folder, repoPath, setting, git: gitImpl, now = Date.now() }) {
  if (!setting || typeof folder !== "string" || !folder || typeof repoPath !== "string" || !repoPath) return null;
  const waiting = waitingPair(folder);
  if (!waiting || !installedPin(folder)) return null;
  const git = gitImpl ?? ((args) => { try { return execFileSync("git", ["-C", repoPath, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 8000 }).trim(); } catch { return null; } });
  const pack = `pc${waiting.n}`;
  if (readFailedLong(folder, now)) return { pack, unreadable: true }; // reads have failed for a long while: Boardsmith is woken to see why, Security is not
  const note = readNote(git, waiting.sha);
  if (note === null) return null; // git failed: Security is not woken for what might be signed
  const s = signOf(note, pack, waiting.sha);
  if (s.state !== "safe") return { pack };
  return s.sign.from === installedPin(folder) ? null : { pack, stale: true }; // signed from a pin that another pack has since replaced as the installed one: it cannot be offered, so it needs a new pack and a new sign
}

// The job: plan, then post. `post(path, body)` is probeFetch's POST. A refusal because the setting is off is quiet (it is the default); every other refusal is logged by its rule.
export async function packOfferJob({ folder, repoPath, home, post, log = () => {}, git: gitImpl, now = Date.now() }) {
  if (typeof folder !== "string" || !folder || typeof repoPath !== "string" || !repoPath) return { act: "none", why: "no pack folder or repository set" };
  const git = gitImpl ?? ((args) => { try { return execFileSync("git", ["-C", repoPath, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 8000 }).trim(); } catch { return null; } });
  const shown = home && folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder;
  const hp = home ? hooksPinRead(home) : { pin: null, unreadable: false };
  const plan = packOfferPlan({ folder, folderShown: shown, git, hooksPin: hp.pin, hooksUnreadable: hp.unreadable });
  trackReadFailure(folder, !!plan.readFailed, now);
  if (plan.readFailed) log("pack offer: something could not be read (a note, git or the hooks settings); nothing is decided on it, tried again next run");
  for (const w of plan.withdraws ?? []) {
    try { const wr = await post("/api/probe/pack-offer", w); if (!wr.ok) log(`pack offer: withdraw of ${w.pack} refused (${wr.status})`); else if (w.why === "replaced") recordCalledOff(folder, w); } catch (e) { log(`pack offer: withdraw of ${w.pack} not posted: ${e?.message ?? e}`); }
  }
  if (plan.act === "none") return plan;
  if (plan.why) log(`pack offer: ${plan.why}`);
  const body = plan.act === "offer" ? plan.offer : plan.withdraw;
  const r = await post("/api/probe/pack-offer", body);
  if (r.ok) { if (body.why === "replaced") recordCalledOff(folder, body); return { act: plan.act, posted: true }; }
  let rule = "";
  try { rule = String((await r.json())?.refused?.rule ?? ""); } catch { /* no body */ }
  if (rule !== "pack-offer-off") log(`pack offer: ${plan.act} refused (${r.status}${rule ? ` ${rule.replace(/[^a-z-]/g, "")}` : ""})`);
  return { act: plan.act, posted: false, rule };
}

export { packNumber, FULL };
