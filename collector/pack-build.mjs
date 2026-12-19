// #C1474 (the owner, #T2340): when what is landed is whole, its pack is made by this script as part of the landing, at main's tip, with no word from Manager or Boardsmith. The decision is a pure
// function of the board's view and the repository's diff; the job runs make-pair (scripts/make-pair.mjs) in a throw-away checkout of the tip, so no template of the working checkout is used.
//
// Only the board stops a pack (a message is not a hold):
//   - a card of the board's own repository that is dropped or closed counts for nothing; a paused, blocked or held card is not built over: while a card that has LANDED (and is not installed or packed) is
//     paused, blocked or held, nothing is built, because main's tip carries it (in a group or not); one that has not landed asks nothing of the build;
//   - a group (batch) with some member landed and another not is not whole: nothing is built until it is (main's tip would carry a part of it);
//   - landed cards with nothing yet in a pack (stage landed, not installed, not packed) are what the pack is for; none: nothing to build;
//   - what changed since the installed pin is tests, docs, changelog fragments or a readme only: no pack and no install (the pin moves with the next real change);
//   - main's tip is the pin of the newest pack already: it is built.
// The setting packOfferOn (off by default) gates the build as it gates the offer; with it off the job does nothing and the packs are made by hand as before.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { batchOf, holdOpen } from "./store-dispatch.mjs";
import { stageOf, stageRank, groupStage } from "../worker/group-rule.mjs";
import { isBoardRepo } from "../worker/board-rules.mjs";
import { installedPin, readNote, rangeSecure, cardNumbers } from "./pack-offer.mjs";
import { waitingPair } from "./pair-wait.mjs";
import { signOf } from "../worker/pack-offer.mjs";

export const NOTHING_WAITS = "nothing landed waits for a pack";
export const NO_PACK_PATHS = /^(tests\/|docs\/|CHANGELOG\.d\/|CHANGELOG\.md$|README\.md$)/;
export const packSettingOn = (view) => view?.evidence?.knobs?.value?.values?.packOfferOn === 1;

// Whether a hold_end has come, read from the view as the dispatch reads it (store-dispatch.mjs): its ask is closed or outdated, or its card is dropped, done or live. An id the view does not hold stays open.
export function endPassedOf(view) {
  const asks = Array.isArray(view?.asks) ? view.asks : [], cards = Array.isArray(view?.cards) ? view.cards : [];
  return (ref) => {
    const ask = asks.find((a) => a && a.id === ref);
    if (ask) return ask.closed_at != null || ask.outdated_at != null;
    const k = cards.find((x) => x && x.id === ref);
    const e = view?.evidence?.[`cards.${ref}`]?.value;
    return !!k && (!!k.dropped || !!k.done_at || (e?.phase ?? e?.lit?.[0]) === "live");
  };
}

// { build: true, cards: [#numbers] } or { build: false, why }. `now` and `endPassed` are the dispatch's own (a hold's end).
export function packBuildDecision(view, { now = Date.now(), endPassed = endPassedOf(view) } = {}) {
  if (!packSettingOn(view)) return { build: false, why: "the setting is off" };
  const all = (Array.isArray(view?.cards) ? view.cards : []).filter((c) => c && typeof c.id === "string" && isBoardRepo(c.repo) && !c.dropped && c.done_at == null);
  const ev = view?.evidence && typeof view.evidence === "object" ? view.evidence : {};
  const evidenceOf = (id) => ev[`cards.${id}`]?.value;
  const landed = (c) => stageRank(stageOf(c, evidenceOf(c.id))) >= stageRank("landed");
  const open = (e) => e && (e.installed === true || e.packed === true);
  const waitsForPack = all.filter((c) => Number.isInteger(c.num) && stageOf(c, evidenceOf(c.id)) === "landed" && !open(evidenceOf(c.id)));
  const held = (c) => !!c.paused || (typeof c.blocked_reason === "string" && c.blocked_reason !== "") || holdOpen(c, now, endPassed);
  const ready = waitsForPack.filter((c) => !held(c));
  // "May this be packed?" is asked BEFORE anything else, so that every path that builds (the first build, a rebuild of a pack signed from a replaced pin, a retry after a failure, a replacement of
  // an older pack) goes through it: main's tip carries every landed card, so a landed card that is held, paused or blocked stops the pack (it would ride in it) until its hold is lifted, and a group
  // with a landed member and another not landed is not whole (main's tip carries part of it). Only then does "nothing waits" say that there is nothing to build.
  const heldLanded = waitsForPack.filter(held);
  if (heldLanded.length) return { build: false, why: `a landed card is held: ${heldLanded.map((c) => `#C${c.num}`).join(", ")}` };
  for (const c of all) {
    if (!batchOf(c) || !landed(c)) continue;
    const waits = groupStage(c, all, evidenceOf, { need: "landed", except: c.id }).waitsFor;
    if (waits.length) return { build: false, why: `a group is not whole: ${waits.map((w) => (Number.isInteger(w.num) ? `#C${w.num}` : "a card")).join(", ")} not landed` };
  }
  if (!ready.length) return { build: false, why: NOTHING_WAITS };
  return { build: true, cards: ready.map((c) => c.num).sort((a, b) => a - b) };
}

// The pack numbers in the folder and the highest.
export const highestPack = (folder) => { try { return Math.max(0, ...readdirSync(folder).map((f) => /^board-store-deploy-pc(\d{1,6})\.mjs$/.exec(f)).filter(Boolean).map((m) => Number(m[1]))); } catch { return 0; } };

// The retry: a try that failed, or that was started and left no word, is made again after this long. A try that is running (started less than this ago) is left alone.
export const RETRY_MS = 15 * 60 * 1000;

// The detached build (node -e): the dispatch's own limit is 45 s, a fetch may take 60 and make-pair 120, so the build runs apart from it and writes its own result to the state file; the next
// dispatch reads it. argv: tip n folder worktree tmp repo stateFile installed.
export const BUILD_RUNNER = `const cp=require("node:child_process"),fs=require("node:fs"),path=require("node:path");
const [tip,n,folder,wt,tmp,repo,stateFile,installed]=process.argv.slice(1);let ok=false;
// node by its own full path: the background job's PATH has no node (it lives under nvm), and make-pair needs none on a PATH
try{cp.execFileSync(process.execPath,[path.join(wt,"scripts","make-pair.mjs"),tip,n,"--out",folder,"--repo",wt],{cwd:wt,stdio:"ignore",timeout:600000});ok=true}catch{}
try{fs.writeFileSync(stateFile,JSON.stringify({tip,installed,at:Date.now(),state:ok?"done":"failed"}),{mode:0o600})}catch{}
try{cp.execFileSync("git",["-C",repo,"worktree","remove","--force",wt],{stdio:"ignore"})}catch{}
try{fs.rmSync(tmp,{recursive:true,force:true})}catch{}`;

// The waiting pack is signed SAFE from a pin that is not the installed one now (another pack was installed since): it can never be offered. A note git could not read says nothing.
function signedFromAnotherPin(folder, git) {
  const w = waitingPair(folder), installed = installedPin(folder);
  if (!w || !installed) return false;
  const note = readNote(git, w.sha);
  if (note === null) return false;
  const s = signOf(note, `pc${w.n}`, w.sha);
  return s.state === "safe" && s.sign.from !== installed;
}

// The job. git(args) returns trimmed stdout or null; run(cmd, args, opts) runs a child to its end and returns { status } (tests); start(cmd, args) starts one apart and returns at once (the real build).
// Builds at most one pack per main tip and installed pin; the state file keeps the last try: done is never made again, failed or lost is tried again after RETRY_MS.
export function packBuildJob({ view, folder, repoPath, dir, now = Date.now(), endPassed, git: gitImpl, run: runImpl, start: startImpl, secure: secureImpl, log = () => {} }) {
  let d = packBuildDecision(view, { now, ...(endPassed ? { endPassed } : {}) });
  if (!d.build && d.why !== NOTHING_WAITS) return { built: false, why: d.why };
  if (typeof folder !== "string" || !folder || typeof repoPath !== "string" || !repoPath) return { built: false, why: d.build ? "no pack folder or repository set" : d.why };
  const git = gitImpl ?? ((a) => { try { return execFileSync("git", ["-C", repoPath, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 }).trim(); } catch { return null; } });
  // Nothing waits for a pack, yet the waiting pack is signed from a pin that is no longer the installed one: it can never be offered, so a new pack is built at the same tip (the cards are read from the commits).
  // The landed cards read as packed because that pack holds them whether it is signed or not (Checker 2 F11).
  let rebuild = false;
  if (!d.build) {
    if (!signedFromAnotherPin(folder, git)) return { built: false, why: d.why };
    rebuild = true;
  }
  git(["fetch", "-q", "origin", "main"]);
  const tip = git(["rev-parse", "origin/main"]);
  if (!/^[0-9a-f]{40}$/.test(tip ?? "")) return { built: false, why: "origin/main is not readable" };
  const installed = installedPin(folder);
  if (!installed) return { built: false, why: "no pack has been installed here yet: the first pack is by hand" };
  const newest = highestPack(folder);
  const newestPin = newest ? /const SIGNED = "([0-9a-f]{40})"/.exec(readFileSync(join(folder, `board-store-deploy-pc${newest}.mjs`), "utf8"))?.[1] : null;
  if (newestPin === tip) {
    // The newest pack is at this tip. It stands unless Security signed it from a pin that is no longer the installed one (another pack was installed since): then it can never be offered, and a new one is built at the same tip.
    const w = waitingPair(folder);
    if (!(w && w.sha === tip && signedFromAnotherPin(folder, git))) return { built: false, why: "main's tip is the newest pack's pin already" };
  }
  if (rebuild) d = { build: true, cards: cardNumbers((git(["log", "--format=%s", `${installed}..${tip}`]) ?? "").split("\n").filter(Boolean)) };
  const paths = (git(["diff", "--name-only", `${installed}..${tip}`]) ?? "").split("\n").filter(Boolean);
  if (!paths.length || paths.every((p) => NO_PACK_PATHS.test(p))) return { built: false, why: "only tests and docs changed since the installed pack: no pack, no install" };
  // Nothing runs from main's tip (make-pair is the checkout's own script, run on this Mac) until every commit since the installed pin is signed SECURE; the tip is not recorded as tried, so it builds once signed.
  const secure = (secureImpl ?? rangeSecure)({ git, from: installed, to: tip });
  if (!secure.ok) return { built: false, why: secure.count ? `${secure.unsigned} commit(s) since the installed pack are not signed SECURE yet: nothing is run` : "no commit between the installed pin and main's tip is readable: nothing is run" };
  const stateFile = join(dir ?? folder, "pack-build-state.json");
  let last = null; try { last = JSON.parse(readFileSync(stateFile, "utf8")); } catch { /* none */ }
  if (last?.tip === tip && last?.installed === installed && (last.state === "done" || now - (Number(last.at) || 0) < RETRY_MS)) return { built: false, why: last.state === "done" ? "this tip was built already" : "this tip is being built, or failed lately: tried again later" };
  const write = (state) => { try { writeFileSync(stateFile, JSON.stringify({ tip, installed, at: now, state }), { mode: 0o600 }); } catch { /* the folder may not exist: the build below fails the same way */ } };
  write("building");
  const tmp = mkdtempSync(join(tmpdir(), "pack-build-"));
  const wt = join(tmp, "wt");
  const n = newest + 1;
  const clean = () => { git(["worktree", "remove", "--force", wt]); rmSync(tmp, { recursive: true, force: true }); };
  let detached = false;
  try {
    if (git(["worktree", "add", "--detach", wt, tip]) === null && !existsSync(wt)) { write("failed"); return { built: false, why: "no checkout of the tip" }; }
    if (runImpl) {
      const r = runImpl(process.execPath, [join(wt, "scripts", "make-pair.mjs"), tip, String(n), "--out", folder, "--repo", wt], { cwd: wt });
      if (r.status !== 0) { write("failed"); log(`pack build: make-pair pc${n} failed (${r.status})`); return { built: false, why: "make-pair failed", n }; }
      write("done");
    } else {
      const start = startImpl ?? ((cmd, args) => { spawn(cmd, args, { detached: true, stdio: "ignore" }).unref(); });
      start(process.execPath, ["-e", BUILD_RUNNER, tip, String(n), folder, wt, tmp, repoPath, stateFile, installed]);
      detached = true; // it removes its own checkout when it ends
      log(`pack build: pc${n} started at ${tip.slice(0, 12)} for ${d.cards.map((x) => `#C${x}`).join(", ")}`);
      return { built: false, started: true, n, tip, cards: d.cards };
    }
    log(`pack build: pc${n} made at ${tip.slice(0, 12)} for ${d.cards.map((x) => `#C${x}`).join(", ")}`);
    return { built: true, n, tip, cards: d.cards };
  } finally {
    if (!detached) clean();
  }
}
