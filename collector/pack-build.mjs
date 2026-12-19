// #C1474 (the owner, #T2340): when what is landed is whole, its pack is made by this script as part of the landing, at main's tip, with no word from Manager or Boardsmith. The decision is a pure
// function of the board's view and the repository's diff; the job runs make-pair (scripts/make-pair.mjs) in a throw-away checkout of the tip, so no template of the working checkout is used.
//
// Only the board stops a pack (a message is not a hold):
//   - a card of the board's own repository that is dropped or closed counts for nothing; a paused, blocked or held card is not built over: while one stands in a group that has a landed member, nothing is built
//     (the group is not whole), and a paused or held card that has not landed asks nothing of the build;
//   - a group (batch) with some member landed and another not is not whole: nothing is built until it is (main's tip would carry a part of it);
//   - landed cards with nothing yet in a pack (stage landed, not installed, not packed) are what the pack is for; none: nothing to build;
//   - what changed since the installed pin is tests, docs, changelog fragments or a readme only: no pack and no install (the pin moves with the next real change);
//   - main's tip is the pin of the newest pack already: it is built.
// The setting packOfferOn (off by default) gates the build as it gates the offer; with it off the job does nothing and the packs are made by hand as before.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { batchOf, holdOpen } from "./store-dispatch.mjs";
import { stageOf, stageRank, groupStage } from "../worker/group-rule.mjs";
import { isBoardRepo } from "../worker/board-rules.mjs";
import { installedPin } from "./pack-offer.mjs";

export const NO_PACK_PATHS = /^(tests\/|docs\/|CHANGELOG\.d\/|CHANGELOG\.md$|README\.md$)/;
export const packSettingOn = (view) => view?.evidence?.knobs?.value?.values?.packOfferOn === 1;

// { build: true, cards: [#numbers] } or { build: false, why }. `now` and `endPassed` are the dispatch's own (a hold's end).
export function packBuildDecision(view, { now = Date.now(), endPassed = () => false } = {}) {
  if (!packSettingOn(view)) return { build: false, why: "the setting is off" };
  const all = (Array.isArray(view?.cards) ? view.cards : []).filter((c) => c && typeof c.id === "string" && isBoardRepo(c.repo) && !c.dropped && c.done_at == null);
  const ev = view?.evidence && typeof view.evidence === "object" ? view.evidence : {};
  const evidenceOf = (id) => ev[`cards.${id}`]?.value;
  const landed = (c) => stageRank(stageOf(c, evidenceOf(c.id))) >= stageRank("landed");
  const open = (e) => e && (e.installed === true || e.packed === true);
  const ready = all.filter((c) => Number.isInteger(c.num) && stageOf(c, evidenceOf(c.id)) === "landed" && !open(evidenceOf(c.id)) && !c.paused && !(typeof c.blocked_reason === "string" && c.blocked_reason !== "") && !holdOpen(c, now, endPassed));
  if (!ready.length) return { build: false, why: "nothing landed waits for a pack" };
  // A group with a landed member and another not landed is not whole: main's tip carries part of it.
  for (const c of all) {
    if (!batchOf(c) || !landed(c)) continue;
    const waits = groupStage(c, all, evidenceOf, { need: "landed", except: c.id }).waitsFor;
    if (waits.length) return { build: false, why: `a group is not whole: ${waits.map((w) => (Number.isInteger(w.num) ? `#C${w.num}` : "a card")).join(", ")} not landed` };
  }
  return { build: true, cards: ready.map((c) => c.num).sort((a, b) => a - b) };
}

// The pack numbers in the folder and the highest.
export const highestPack = (folder) => { try { return Math.max(0, ...readdirSync(folder).map((f) => /^board-store-deploy-pc(\d{1,6})\.mjs$/.exec(f)).filter(Boolean).map((m) => Number(m[1]))); } catch { return 0; } };

// The job. git(args) returns trimmed stdout or null; run(cmd, args, opts) runs a child and returns { status }. Builds at most one pack per main tip (the state file keeps the last tip tried).
export function packBuildJob({ view, folder, repoPath, dir, now = Date.now(), endPassed = () => false, git: gitImpl, run: runImpl, log = () => {} }) {
  const d = packBuildDecision(view, { now, endPassed });
  if (!d.build) return { built: false, why: d.why };
  if (typeof folder !== "string" || !folder || typeof repoPath !== "string" || !repoPath) return { built: false, why: "no pack folder or repository set" };
  const git = gitImpl ?? ((a) => { try { return execFileSync("git", ["-C", repoPath, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 }).trim(); } catch { return null; } });
  const run = runImpl ?? ((cmd, args, opts) => { try { execFileSync(cmd, args, { stdio: "ignore", timeout: 120_000, ...opts }); return { status: 0 }; } catch (e) { return { status: typeof e?.status === "number" ? e.status : 1 }; } });
  git(["fetch", "-q", "origin", "main"]);
  const tip = git(["rev-parse", "origin/main"]);
  if (!/^[0-9a-f]{40}$/.test(tip ?? "")) return { built: false, why: "origin/main is not readable" };
  const installed = installedPin(folder);
  if (!installed) return { built: false, why: "no pack has been installed here yet: the first pack is by hand" };
  const newest = highestPack(folder);
  const newestPin = newest ? /const SIGNED = "([0-9a-f]{40})"/.exec(readFileSync(join(folder, `board-store-deploy-pc${newest}.mjs`), "utf8"))?.[1] : null;
  if (newestPin === tip) return { built: false, why: "main's tip is the newest pack's pin already" };
  const paths = (git(["diff", "--name-only", `${installed}..${tip}`]) ?? "").split("\n").filter(Boolean);
  if (!paths.length || paths.every((p) => NO_PACK_PATHS.test(p))) return { built: false, why: "only tests and docs changed since the installed pack: no pack, no install" };
  const stateFile = join(dir ?? folder, "pack-build-state.json");
  let last = null; try { last = JSON.parse(readFileSync(stateFile, "utf8")); } catch { /* none */ }
  if (last?.tip === tip) return { built: false, why: "this tip was tried already" };
  try { writeFileSync(stateFile, JSON.stringify({ tip, at: now }), { mode: 0o600 }); } catch { /* the folder may not exist: the build below fails the same way */ }
  const tmp = mkdtempSync(join(tmpdir(), "pack-build-"));
  const wt = join(tmp, "wt");
  try {
    if (git(["worktree", "add", "--detach", wt, tip]) === null && !existsSync(wt)) return { built: false, why: "no checkout of the tip" };
    const n = newest + 1;
    const r = run("node", [join(wt, "scripts", "make-pair.mjs"), tip, String(n), "--out", folder, "--repo", wt], { cwd: wt });
    if (r.status !== 0) { log(`pack build: make-pair pc${n} failed (${r.status})`); return { built: false, why: "make-pair failed", n }; }
    log(`pack build: pc${n} made at ${tip.slice(0, 12)} for ${d.cards.map((x) => `#C${x}`).join(", ")}`);
    return { built: true, n, tip, cards: d.cards };
  } finally {
    git(["worktree", "remove", "--force", wt]);
    rmSync(tmp, { recursive: true, force: true });
  }
}
