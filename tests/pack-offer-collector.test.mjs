// #C1474: the collector's side of the pack offer. It reads a real folder and a real repository and offers only what every check passes; each check is broken in turn and the plan must say why it offers nothing.
// Fictional card numbers and hashes; the repository and folder are temporary.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packOfferPlan, packOfferJob, cardNumbers, installedPin, packHashes } from "../collector/pack-offer.mjs";
import { safeLine } from "../worker/pack-offer.mjs";
import { probeFetch } from "../scripts/probe-fetch.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
function world() {
  const root = mkdtempSync(join(tmpdir(), "pack-offer-"));
  const repo = join(root, "repo"), folder = join(root, "packs");
  const g = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "tester.example", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "tester.example" } }).trim();
  execFileSync("mkdir", ["-p", repo, folder]);
  g("init", "-q", "-b", "main");
  const commit = (msg, note = "SECURE ok") => { writeFileSync(join(repo, "f"), msg); g("add", "-A"); g("commit", "-q", "-m", msg); const s = g("rev-parse", "HEAD"); if (note) g("notes", "--ref=flight-board/security", "add", "-f", "-m", note, s); return s; };
  const base = commit("#C0 an older one");
  const from = commit("#C1 the installed one");
  const pin = commit("#C1472 the new one");
  g("update-ref", "refs/remotes/origin/main", pin);
  const files = { "board-deploy.mjs": "run", "board-store-deploy-pc2.mjs": `const SIGNED = "${pin}";`, "board-store-tree-pc2.mjs": "tree", "board-store-pc2-steps.md": "steps" };
  const old = { "board-store-deploy-pc1.mjs": `const SIGNED = "${from}";`, "board-store-deploy-pc1.done": from };
  for (const [f, c] of Object.entries({ ...files, ...old })) writeFileSync(join(folder, f), c);
  const sign = () => ({ pack: "pc2", pin, from, deploy: sha(files["board-store-deploy-pc2.mjs"]), tree: sha("tree"), run: sha("run"), steps: sha("steps"), hooks: "none", land: "none", probes: "none" });
  const signIt = (s = sign()) => g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safeLine(s)}\nsigned-by: Security`, pin);
  signIt();
  const git = (a) => { try { return g(...a); } catch { return null; } };
  return { root, repo, folder, g, git, pin, from, base, sign, signIt, files, commit, plan: () => packOfferPlan({ folder, folderShown: "~/Documents/Packs", git }) };
}

test("everything holds: the plan is one offer with only numbers, hashes and the folder", () => {
  const w = world();
  try {
    const p = w.plan();
    assert.equal(p.act, "offer", JSON.stringify(p));
    assert.deepEqual(p.offer.cards, [1472]);
    assert.equal(p.offer.pack, "pc2");
    assert.equal(p.offer.installed, w.from);
    assert.deepEqual(Object.keys(p.offer).sort(), ["cards", "deploy", "folder", "from", "hooks", "installed", "kind", "land", "pack", "pin", "probes", "run", "steps", "tree"]);
    assert.equal(installedPin(w.folder), w.from);
    assert.equal(packHashes(w.folder, "pc2").hooks, "none");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("each check broken in turn: nothing is offered", () => {
  const cases = {
    "no sign": (w) => w.g("notes", "--ref=flight-board/pack", "remove", w.pin),
    "a file changed after the sign": (w) => writeFileSync(join(w.folder, "board-store-tree-pc2.mjs"), "tree but changed"),
    "a hooks step added after the sign": (w) => writeFileSync(join(w.folder, "board-store-hooks-pc2.mjs"), "hooks"),
    "from is not the installed pin": (w) => { const root = w.base; w.g("notes", "--ref=flight-board/security", "add", "-f", "-m", "SECURE ok", root); w.signIt({ ...w.sign(), from: root }); },
    "from names nothing": (w) => w.signIt({ ...w.sign(), from: w.pin.replace(/^./, "0") }),
    "the installed pin is another": (w) => writeFileSync(join(w.folder, "board-store-deploy-pc1.done"), w.pin),
    "the pin is not on main": (w) => w.g("update-ref", "refs/remotes/origin/main", w.from),
    "a commit not signed SECURE": (w) => w.g("notes", "--ref=flight-board/security", "add", "-f", "-m", "RISKS no", w.pin),
    "a commit with no note": (w) => w.g("notes", "--ref=flight-board/security", "remove", w.pin),
    "a sign by another signer": (w) => w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safeLine(w.sign())}\nsigned-by: Builder`, w.pin),
    "the sign's wrong pack": (w) => w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safeLine({ ...w.sign(), pack: "pc3" })}\nsigned-by: Security`, w.pin),
  };
  for (const [name, f] of Object.entries(cases)) {
    const w = world();
    try { f(w); const p = w.plan(); assert.notEqual(p.act, "offer", name); } finally { rmSync(w.root, { recursive: true, force: true }); }
  }
});

test("a changed file or a withdrawn sign calls the open ask off; the first install is by hand", () => {
  let w = world();
  try {
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safeLine(w.sign())}\nsigned-by: Security\n\nUNSAFE pack=pc2 pin=${w.pin}\nsigned-by: Security`, w.pin);
    assert.deepEqual(w.plan().withdraw, { kind: "withdraw", pack: "pc2", pin: w.pin });
  } finally { rmSync(w.root, { recursive: true, force: true }); }
  w = world();
  try {
    writeFileSync(join(w.folder, "board-deploy.mjs"), "run changed");
    const p = w.plan();
    assert.equal(p.act, "withdraw");
    assert.match(p.why, /run/);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
  w = world();
  try {
    rmSync(join(w.folder, "board-store-deploy-pc1.done"));
    assert.equal(w.plan().act, "none");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("a pack with hooks, landing and probe steps is offered with each signed hash; a missing file named by the sign is not offered", () => {
  const w = world();
  try {
    for (const [f, c] of [["hooks", "h"], ["land", "l"], ["probes", "p"]]) writeFileSync(join(w.folder, `board-store-${f}-pc2.mjs`), c);
    w.signIt({ ...w.sign(), hooks: sha("h"), land: sha("l"), probes: sha("p") });
    const p = w.plan();
    assert.equal(p.act, "offer", JSON.stringify(p));
    assert.equal(p.offer.hooks, sha("h"));
    rmSync(join(w.folder, "board-store-land-pc2.mjs"));
    assert.notEqual(w.plan().act, "offer");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("card numbers come from the subjects only, sorted, once each", () => {
  assert.deepEqual(cardNumbers(["#C1472 a, x, #C1471", "b #C1472 #T2340", "no number"]), [1471, 1472]);
  assert.deepEqual(cardNumbers(["card-id-words only"]), []);
});

test("the job posts the plan with the probe's fetch: a redirect to another host is refused, and the posted body is the plan's", async () => {
  const w = world();
  try {
    const calls = [];
    const r = await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, git: w.git, post: async (path, body) => { calls.push([path, body]); return { ok: true, status: 200 }; } });
    assert.equal(r.posted, true);
    assert.equal(calls[0][0], "/api/probe/pack-offer");
    assert.equal(calls[0][1].kind, "offer");
    // the job's own post is probeFetch: redirect "error" is fixed there, a 3xx to another host throws
    let seen;
    await probeFetch({ base: "https://board.test", headers: { "cf-access-client-id": "x" } }, "/api/probe/pack-offer", { method: "POST", body: "{}", fetchImpl: async (u, init) => { seen = init; return { ok: true }; } });
    assert.equal(seen.redirect, "error");
    const refused = await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, git: w.git, post: async () => ({ ok: false, status: 422, json: async () => ({ refused: { rule: "pack-offer-off" } }) }) });
    assert.deepEqual([refused.posted, refused.rule], [false, "pack-offer-off"]);
    const none = await packOfferJob({ folder: "", repoPath: w.repo, post: async () => assert.fail("no post") });
    assert.equal(none.act, "none");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});
