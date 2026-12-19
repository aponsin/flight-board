// #C1474 (Checker 2 F8, Manager's order): the pack chain run for real on a throw-away folder, a throw-away repository and an in-memory board, never the live ones. The build runs the real detached runner
// (BUILD_RUNNER, which starts the real scripts/make-pair.mjs) with exactly the environment of the launchd job that runs the dispatch: its PATH and nothing from this shell. Nothing here touches
// the board, the Worker or a pack folder of the owner.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeDb } from "./helpers/d1-sqlite.mjs";
import { packBuildJob, BUILD_RUNNER } from "../collector/pack-build.mjs";
import { packOfferJob, packUnsigned, packHashes, readNote } from "../collector/pack-offer.mjs";
import { dispatchJob } from "../collector/probe-board.mjs";
import { offerPack } from "../worker/pack-offer-store.mjs";
import { safeLine } from "../worker/pack-offer.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// What a launchd job has: the system PATH (no node on it on this Mac: it lives under nvm) and the home folder. Nothing else of this shell.
const JOB_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const jobEnv = () => ({ PATH: JOB_PATH, HOME: process.env.HOME ?? "/var/empty" });
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "tester.example", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "tester.example" };
const T = 1_800_000_000_000, MIN = 60e3;

// A throw-away repository: a clone of this checkout (so make-pair has the real scripts and templates), whose origin is a bare repository of its own. `installed` is the pin a first pack was "installed" at.
function setup() {
  const root = mkdtempSync(join(tmpdir(), "pack-chain-"));
  const origin = join(root, "origin.git"), repo = join(root, "repo"), folder = join(root, "packs");
  const g = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: GIT_ENV }).trim();
  execFileSync("git", ["init", "-q", "--bare", origin]);
  execFileSync("git", ["clone", "-q", "--no-hardlinks", ROOT, repo], { stdio: "ignore", env: GIT_ENV });
  mkdirSync(folder);
  g("remote", "set-url", "origin", origin);
  g("switch", "-q", "-C", "main");
  g("push", "-q", "origin", "main");
  const installed = g("rev-parse", "HEAD");
  g("notes", "--ref=flight-board/security", "add", "-f", "-m", "SECURE ok", installed);
  writeFileSync(join(folder, "board-store-deploy-pc1.mjs"), `const SIGNED = "${installed}";`);
  writeFileSync(join(folder, "board-store-deploy-pc1.done"), installed);
  writeFileSync(join(folder, "board-deploy.mjs"), readFileSync(join(ROOT, "scripts", "pair", "board-deploy.mjs")));
  // A card lands on main: a commit that changes a Worker file, signed SECURE, pushed.
  const land = (n) => { writeFileSync(join(repo, "worker", `chain-${n}.mjs`), `export const n = ${n};\n`); g("add", "-A"); g("commit", "-q", "-m", `#C${9000 + n} a landed change`); const s = g("rev-parse", "HEAD"); g("notes", "--ref=flight-board/security", "add", "-f", "-m", "SECURE ok", s); g("push", "-q", "origin", "main"); return s; };
  const git = (a) => { try { return g(...a); } catch { return null; } };
  return { root, repo, folder, installed, g, git, land };
}
const landedView = (n) => ({ cards: [{ id: `chain-${n}`, num: 9000 + n, repo: "flight-board" }], asks: [], evidence: { knobs: { value: { values: { packOfferOn: 1 } } }, [`cards.chain-${n}`]: { value: { phase: "ship", onMain: true, headSha12: "aaaaaaaaaaaa" } } } });
const signFor = (w, pack, from) => {
  const pin = /SIGNED = "([0-9a-f]{40})"/.exec(readFileSync(join(w.folder, `board-store-deploy-${pack}.mjs`), "utf8"))[1], h = packHashes(w.folder, pack);
  w.g("notes", "--ref=flight-board/pack", "append", "-m", `${safeLine({ pack, pin, from, deploy: h.deploy, tree: h.tree, run: h.run, steps: h.steps, hooks: h.hooks, land: h.land, probes: h.probes })}\nsigned-by: Security`, pin);
  return pin;
};
// The build, started the way the job starts it (detached, apart) but run to its end here, with the job's environment.
const startLikeTheJob = (cmd, args) => { execFileSync(cmd, args, { env: jobEnv(), stdio: "ignore", timeout: 600000 }); };
const board = async () => { const db = makeDb(); await db.prepare("INSERT INTO evidence (key, value, read_at) VALUES ('knobs', ?, ?)").bind(JSON.stringify({ values: { packOfferOn: 1 }, ignored: [] }), 1).run(); return db; };
const openTitles = async (db) => (await db.prepare("SELECT title FROM asks WHERE asked_by = 'Program' AND closed_at IS NULL AND outdated_at IS NULL ORDER BY num").all()).results.map((r) => r.title);

test("the real build runs with the launch job's own environment: node is found by its full path, the pack is made, and the checkout is gone (Checker 2 F8)", { timeout: 180000 }, () => {
  const w = setup();
  try {
    const tip = w.land(1), tmp = mkdtempSync(join(tmpdir(), "pack-chain-tmp-")), co = join(tmp, "wt"), state = join(w.root, "state.json");
    w.g("worktree", "add", "-q", "--detach", co, tip);
    // exactly what the job starts: node -e BUILD_RUNNER with these seven arguments, under the job's environment
    execFileSync(process.execPath, ["-e", BUILD_RUNNER, tip, "2", w.folder, co, tmp, w.repo, state, w.installed], { env: jobEnv(), stdio: "ignore", timeout: 600000 });
    const st = JSON.parse(readFileSync(state, "utf8"));
    assert.equal(st.state, "done", JSON.stringify(st));
    assert.deepEqual(["board-store-deploy-pc2.mjs", "board-store-tree-pc2.mjs", "board-store-pc2-steps.md"].filter((f) => !existsSync(join(w.folder, f))), []);
    assert.match(readFileSync(join(w.folder, "board-store-deploy-pc2.mjs"), "utf8"), new RegExp(`SIGNED = "${tip}"`));
    assert.equal(existsSync(co), false, "the runner removed its checkout");
    assert.ok(!w.g("worktree", "list").includes(co), "and git no longer lists it");
    assert.equal(existsSync(tmp), false, "and its temp folder");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("a build that fails writes state failed, never done, and still removes its checkout (Checker 2 X2)", { timeout: 180000 }, () => {
  const w = setup();
  try {
    const tmp = mkdtempSync(join(tmpdir(), "pack-chain-tmp-")), co = join(tmp, "wt"), state = join(w.root, "state.json");
    const tip = w.land(1);
    w.g("worktree", "add", "-q", "--detach", co, tip);
    // a tip make-pair cannot take: no such commit
    execFileSync(process.execPath, ["-e", BUILD_RUNNER, "0".repeat(40), "2", w.folder, co, tmp, w.repo, state, w.installed], { env: jobEnv(), stdio: "ignore", timeout: 600000 });
    assert.equal(JSON.parse(readFileSync(state, "utf8")).state, "failed");
    assert.equal(existsSync(join(w.folder, "board-store-deploy-pc2.mjs")), false);
    assert.ok(!w.g("worktree", "list").includes(co));
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("the whole chain on a throw-away folder and board: landed, built by the job, signed, offered, withdrawn, offered again after a new sign, replaced by a newer pack", { timeout: 600000 }, async () => {
  const w = setup(), db = await board(), posts = [];
  const post = async (_path, b) => { const r = await offerPack(db, T + posts.length * MIN, b.kind === "offer" ? { ...b, folder: b.folder } : b); posts.push(`${b.kind} ${b.pack}${r.ok ? "" : ` REFUSED ${r.refused?.rule}`}`); return { ok: r.ok, status: r.ok ? 200 : 422, json: async () => r }; };
  const offerJob = () => packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, post, git: w.git });
  const buildJob = (n) => packBuildJob({ view: landedView(n), folder: w.folder, repoPath: w.repo, dir: w.folder, now: T, start: startLikeTheJob });
  try {
    // 1. a card lands; nothing waits yet; the job builds pack 2 with the job's environment
    const tip1 = w.land(1);
    const b1 = buildJob(1);
    assert.equal(b1.started, true, JSON.stringify(b1));
    assert.equal(JSON.parse(readFileSync(join(w.folder, "pack-build-state.json"), "utf8")).state, "done");
    assert.ok(existsSync(join(w.folder, "board-store-deploy-pc2.mjs")));
    // 2. built but unsigned: Security is woken, nothing is offered
    assert.deepEqual(packUnsigned({ folder: w.folder, repoPath: w.repo, setting: true, git: w.git }), { pack: "pc2" });
    assert.equal((await offerJob()).act, "none");
    assert.deepEqual(posts, []);
    // 3. Security signs it: the ask is offered to the owner
    signFor(w, "pc2", w.installed);
    assert.equal((await offerJob()).act, "offer");
    assert.deepEqual(await openTitles(db), ["Install pack pc2 (#C9001)"]);
    // 4. Security withdraws the sign: the ask is called off
    w.g("notes", "--ref=flight-board/pack", "append", "-m", `UNSAFE pack=pc2 pin=${tip1}\nsigned-by: Security`, tip1);
    assert.equal((await offerJob()).act, "withdraw");
    assert.deepEqual(await openTitles(db), []);
    // 5. a new sign of the same files: offered again
    signFor(w, "pc2", w.installed);
    assert.equal((await offerJob()).act, "offer");
    assert.deepEqual(await openTitles(db), ["Install pack pc2 (#C9001)"]);
    // 6. a second card lands before he installs: pack 3 is built from the installed pin and covers both, and its offer replaces the open ask
    const tip2 = w.land(2);
    const b2 = buildJob(2);
    assert.equal(b2.started, true, JSON.stringify(b2));
    assert.ok(existsSync(join(w.folder, "board-store-deploy-pc3.mjs")));
    signFor(w, "pc3", w.installed);
    assert.equal((await offerJob()).act, "offer");
    assert.deepEqual(await openTitles(db), ["Install pack pc3 (#C9001, #C9002)"]);
    const old = (await db.prepare("SELECT outdated_at, replaced_by FROM asks WHERE title LIKE 'Install pack pc2 %' ORDER BY num DESC LIMIT 1").first());
    assert.ok(old.outdated_at, "the older ask is called off");
    assert.ok(old.replaced_by, "and linked to the newer one");
    assert.equal(tip2.length, 40);
    assert.deepEqual(posts.filter((p) => /REFUSED/.test(p)), []);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("the dispatch job calls the three pack jobs: Security's sign check, the build and the offer, each with the folder and the checkout (Checker 2 X20, X21, X22)", async () => {
  const seen = [];
  const NOW = T, idle = { state: "idle", lastActivityAt: NOW - 20 * MIN, since: NOW - 20 * MIN, card: null };
  const v = { cards: [], asks: [], evidence: { agents: { readAt: NOW - 1000, value: { Builder: idle, Boardsmith: idle, Manager: idle, Security: idle } } } };
  const fetchImpl = async (url, o) => { seen.push(`${o.method} ${url.replace("https://board.test", "")}`); return { ok: true, status: 200, json: async () => v }; };
  const calls = {};
  const packFns = {
    unsigned: (a) => { calls.unsigned = a; return { pack: "pc9" }; },
    build: (a) => { calls.build = a; return { built: false }; },
    offer: async (a) => { calls.offer = a; await a.post("/api/probe/pack-offer", { kind: "withdraw", pack: "pc9", pin: "a".repeat(40) }); return { act: "none" }; },
  };
  const r = await dispatchJob({ base: "https://board.test", headers: {}, fetchImpl, dir: mkdtempSync(join(tmpdir(), "bs-")), roster: ["Manager", "Builder", "Boardsmith", "Security"], lead: "Manager", now: () => NOW, pairFolder: "/the/packs", repoPath: "/the/repo", packFns });
  assert.equal(calls.unsigned.folder, "/the/packs");
  assert.equal(calls.unsigned.repoPath, "/the/repo");
  assert.equal(calls.build.folder, "/the/packs");
  assert.equal(calls.build.repoPath, "/the/repo");
  assert.equal(calls.build.view, v, "the build reads the view the dispatch read");
  assert.equal(calls.offer.folder, "/the/packs");
  assert.ok(seen.includes("POST /api/probe/pack-offer"), `the offer posts through the probe's fetch: ${seen.join(", ")}`);
  assert.ok(r.items.some((i) => i.role === "Security" && i.step === "packsign"), `Security is woken for the unsigned pack: ${JSON.stringify(r.items)}`);
  // a job that throws never stops the dispatch
  const r2 = await dispatchJob({ base: "https://board.test", headers: {}, fetchImpl, dir: mkdtempSync(join(tmpdir(), "bs-")), roster: ["Manager", "Builder", "Boardsmith", "Security"], lead: "Manager", now: () => NOW, pairFolder: "/the/packs", repoPath: "/the/repo", packFns: { unsigned: () => { throw new Error("x"); }, build: () => { throw new Error("y"); }, offer: async () => { throw new Error("z"); } } });
  assert.equal(r2.wrote, true);
});

test("readNote tells no note from a git that fails", () => {
  const sha = "a".repeat(40);
  assert.equal(readNote(() => null, sha), null);
  assert.equal(readNote((a) => (a.includes("list") ? "" : null), sha), "");
  assert.equal(readNote((a) => (a.includes("list") ? `n1 ${sha}` : "the note"), sha), "the note");
  assert.equal(readNote((a) => (a.includes("list") ? `n1 ${sha}` : null), sha), null, "listed but unreadable: a failure");
});
