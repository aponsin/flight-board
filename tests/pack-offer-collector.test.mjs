// #C1474: the collector's side of the pack offer. It reads a real folder and a real repository and offers only what every check passes; each check is broken in turn and the plan must say why it offers nothing.
// Fictional card numbers and hashes; the repository and folder are temporary.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCalledOff, CALLED_OFF_FILE, hooksPinNow, hooksPinRead, trackReadFailure, readFailedLong, READ_FAIL_FILE, READ_FAIL_WAKE_MS, restartNeeded, packOfferPlan, packOfferJob, cardNumbers, installedPin, packHashes, packUnsigned, rangeSecure } from "../collector/pack-offer.mjs";
import { packBuildJob } from "../collector/pack-build.mjs";
import { safeLine } from "../worker/pack-offer.mjs";
import { packReviewCards } from "../collector/store-dispatch.mjs";
import { dispatchLine } from "../gate/reset.mjs";
import { probeFetch } from "../scripts/probe-fetch.mjs";
import { makeDb } from "./helpers/d1-sqlite.mjs";
import { offerPack } from "../worker/pack-offer-store.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
function world({ subject = "#C1472 the new one" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pack-offer-"));
  const repo = join(root, "repo"), folder = join(root, "packs");
  const g = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "tester.example", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "tester.example" } }).trim();
  execFileSync("mkdir", ["-p", repo, folder]);
  g("init", "-q", "-b", "main");
  const commit = (msg, note = "SECURE ok") => { writeFileSync(join(repo, "f"), msg); g("add", "-A"); g("commit", "-q", "-m", msg); const s = g("rev-parse", "HEAD"); if (note) g("notes", "--ref=flight-board/security", "add", "-f", "-m", note, s); return s; };
  const base = commit("#C0 an older one");
  const from = commit("#C1 the installed one");
  const pin = commit(subject);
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
    assert.deepEqual(Object.keys(p.offer).sort(), ["cards", "deploy", "folder", "from", "hooks", "installed", "kept", "kind", "land", "pack", "pin", "probes", "restart", "run", "steps", "tree"]);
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

// A third pack waiting on top of the world's pack 2: its deploy file names a new commit, and it is signed or not.
function pc3(w, { sign = false } = {}) {
  const pin3 = w.commit("#C1473 the third one");
  w.g("update-ref", "refs/remotes/origin/main", pin3);
  writeFileSync(join(w.folder, "board-store-deploy-pc3.mjs"), `const SIGNED = "${pin3}";`);
  return pin3;
}

test("an older pack that never ran keeps its ask only while its sign holds: an UNSAFE sign or a changed file calls it off though a newer pack waits unsigned (Checker 2 F1, Security R2)", () => {
  for (const how of ["unsafe", "changed file"]) {
    const w = world();
    try {
      pc3(w);
      if (how === "unsafe") w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safeLine(w.sign())}\nsigned-by: Security\n\nUNSAFE pack=pc2 pin=${w.pin}\nsigned-by: Security`, w.pin);
      else writeFileSync(join(w.folder, "board-store-pc2-steps.md"), "steps, changed after the sign");
      const p = w.plan();
      assert.equal(p.act, "withdraw", how);
      assert.deepEqual(p.withdraw, { kind: "withdraw", pack: "pc2", pin: w.pin, ...(how === "unsafe" ? {} : { why: "changed" }) }, how);
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  }
  const w = world();
  try { pc3(w); const p = w.plan(); assert.equal(p.act, "none"); assert.equal(p.withdraws, undefined, "pc2 still holds: nothing to call off"); } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("the job posts every withdrawal before the offer of the newest pack", async () => {
  const w = world();
  try {
    const pin3 = pc3(w);
    writeFileSync(join(w.folder, "board-store-deploy-pc3.mjs"), `const SIGNED = "${pin3}";`);
    writeFileSync(join(w.folder, "board-store-tree-pc3.mjs"), "tree3");
    writeFileSync(join(w.folder, "board-store-pc3-steps.md"), "steps3");
    const s3 = { pack: "pc3", pin: pin3, from: w.from, deploy: sha(`const SIGNED = "${pin3}";`), tree: sha("tree3"), run: sha("run"), steps: sha("steps3"), hooks: "none", land: "none", probes: "none" };
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safeLine(s3)}\nsigned-by: Security`, pin3);
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `UNSAFE pack=pc2 pin=${w.pin}\nsigned-by: Security`, w.pin);
    const seen = [];
    const r = await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, git: w.git, post: async (path, body) => { seen.push(`${body.kind}:${body.pack}`); return { ok: true, status: 200, json: async () => ({}) }; } });
    assert.deepEqual(seen, ["withdraw:pc2", "offer:pc3"], JSON.stringify(w.plan()).slice(0, 400));
    assert.equal(r.act, "offer");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("the offer names the packs whose deploy step ran (kept): the older ones whose asks a later pack must not call off", () => {
  const w = world();
  try { assert.deepEqual(w.plan().offer.kept, [1]); } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("a pack signed from a pin that another install has since replaced wakes Security for a fresh sign, and a rebuilt pack replaces it (Checker 2 F4)", () => {
  const w = world();
  try {
    writeFileSync(join(w.folder, "board-store-deploy-pc2.done"), w.pin); // pc2 was installed: the installed pin is now pc2's
    const pin3 = pc3(w);
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safeLine({ ...w.sign(), pack: "pc3", pin: pin3, deploy: sha(`const SIGNED = "${pin3}";`) })}\nsigned-by: Security`, pin3); // signed from the OLD pin (pc1's)
    assert.notEqual(w.plan().act, "offer");
    assert.deepEqual(packUnsigned({ folder: w.folder, repoPath: w.repo, setting: true, git: w.git }), { pack: "pc3", stale: true });
    // a pc3 signed from the installed pin is no wake
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safeLine({ ...w.sign(), pack: "pc3", pin: pin3, from: w.pin, deploy: sha(`const SIGNED = "${pin3}";`) })}\nsigned-by: Security`, pin3);
    assert.equal(packUnsigned({ folder: w.folder, repoPath: w.repo, setting: true, git: w.git }), null);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("nothing runs from main's tip until every commit since the installed pack is signed SECURE, and the tip is not recorded as tried (Security R1)", () => {
  const w = world();
  try {
    const v = { cards: [{ id: "c-1", num: 1, repo: "flight-board" }], evidence: { knobs: { value: { values: { packOfferOn: 1 } } }, "cards.c-1": { value: { phase: "ship", onMain: true, headSha12: "aaaaaaaaaaaa" } } } };
    let ran = 0;
    const go = () => packBuildJob({ view: v, folder: w.folder, repoPath: w.repo, dir: w.folder, git: w.git, run: () => { ran++; return { status: 0 }; } });
    // the world's pack 2 already exists at the tip: use a folder where the newest pack is the installed one, so a build at the tip is due
    rmSync(join(w.folder, "board-store-deploy-pc2.mjs"));
    w.g("notes", "--ref=flight-board/security", "remove", w.pin);
    const blocked = go();
    assert.equal(blocked.built, false);
    assert.match(blocked.why, /not signed SECURE yet: nothing is run/);
    assert.equal(ran, 0, "run() was never called");
    assert.equal(existsSync(join(w.folder, "pack-build-state.json")), false, "the tip is not recorded as tried");
    w.g("notes", "--ref=flight-board/security", "add", "-f", "-m", "SECURE ok", w.pin);
    const r = go();
    assert.equal(r.built, true, JSON.stringify(r));
    assert.equal(ran, 1, "built once it is signed");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("a range that cannot be read counts as unsigned, never as signed", () => {
  assert.deepEqual(rangeSecure({ git: () => null, from: "a".repeat(40), to: "b".repeat(40) }).ok, false);
});

test("UNSAFE withdraws however it is spelled: a malformed or hand-written line still withdraws, and a later SAFE restores it (Security R4)", () => {
  const w = world();
  try {
    const safe = `${safeLine(w.sign())}\nsigned-by: Security`;
    for (const bad of [`UNSAFE pack=pc2 pin=${w.pin} why=bad\nsigned-by: Security`, `UNSAFE pack=pc2 pin=${w.pin}\nsigned-by: Security\nsigned-by: Security`, `UNSAFE pack=pc2\nsigned-by: Security`, `UNSAFE pin=${w.pin}`, `UNSAFE`.padEnd(8) + ` pack=pc2 pin=${w.pin}   `]) {
      w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safe}\n\n${bad}`, w.pin);
      assert.equal(w.plan().act, "withdraw", JSON.stringify(bad));
    }
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safe}\n\nUNSAFE pack=pc2 pin=${w.pin} why=bad\n\n${safe}`, w.pin);
    assert.equal(w.plan().act, "offer", "a later SAFE block restores it");
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safe}\n\nUNSAFE pack=pc9 pin=${"9".repeat(40)}\nsigned-by: Security`, w.pin);
    assert.equal(w.plan().act, "offer", "an UNSAFE in the tool's form for another pack and pin changes nothing");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

// Checker 2's survivors X8 and X9, and the three checks that only said "not offered": each says why.
test("the pin must be on main, descend from what is installed, and name a card: each says so", () => {
  let w = world();
  try { w.g("update-ref", "refs/remotes/origin/main", w.from); assert.match(w.plan().why, /not on origin's main/); } finally { rmSync(w.root, { recursive: true, force: true }); }
  w = world({ subject: "no card named here" });
  try { const p = w.plan(); assert.equal(p.act, "none"); assert.match(p.why, /name no #C number/); } finally { rmSync(w.root, { recursive: true, force: true }); }
  w = world();
  try {
    // another history entirely: its commit is signed SECURE, the pack says it is built from it, and it is the installed pin, but the pin does not come from it
    const tree = w.g("hash-object", "-t", "tree", "-w", "--stdin");
    const orphan = w.g("commit-tree", tree, "-m", "#C9 elsewhere");
    w.g("notes", "--ref=flight-board/security", "add", "-f", "-m", "SECURE ok", orphan);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.mjs"), `const SIGNED = "${orphan}";`);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.done"), orphan);
    w.signIt({ ...w.sign(), from: orphan });
    const p = w.plan();
    assert.equal(p.act, "none");
    assert.match(p.why, /does not descend from what is installed/);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("git failing to read the notes is neither a sign nor a withdrawal: nothing is offered, no ask is called off, Security is not woken (Security)", () => {
  const w = world();
  try {
    // a pack that is withdrawn, newest or older, is called off as before; the same reads failing call nothing off
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safeLine(w.sign())}\nsigned-by: Security\n\nUNSAFE pack=pc2 pin=${w.pin}\nsigned-by: Security`, w.pin);
    assert.equal(w.plan().act, "withdraw");
    const broken = (a) => (a[0] === "notes" ? null : w.git(a));
    const p = packOfferPlan({ folder: w.folder, folderShown: "~/Documents/Packs", git: broken });
    assert.equal(p.act, "none", JSON.stringify(p));
    assert.match(p.why, /git could not read the pack's note/);
    assert.equal(p.withdraws, undefined);
    assert.equal(packUnsigned({ folder: w.folder, repoPath: w.repo, setting: true, git: broken }), null, "Security is not woken for a note nobody could read");
    // the note read fine but there is none: that is an unsigned pack
    w.g("notes", "--ref=flight-board/pack", "remove", w.pin);
    assert.deepEqual(packUnsigned({ folder: w.folder, repoPath: w.repo, setting: true, git: w.git }), { pack: "pc2" });
    // an older pack's note that cannot be read is not a withdrawal either
    writeFileSync(join(w.folder, "board-store-deploy-pc3.mjs"), `const SIGNED = "${w.pin}";`);
    assert.equal(packOfferPlan({ folder: w.folder, folderShown: "~", git: broken }).withdraws, undefined);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("a pack below the one installed has its open ask called off ONCE, not every minute: pc2 offered, pc3 installed by hand, pc2 is never offered again (Checker 2 F12, F14)", async () => {
  const w = world();
  try {
    // pc0 never ran and is older than the installed pc1 (a newer pack was installed by hand): its ask is called off, with its own words, once
    writeFileSync(join(w.folder, "board-store-deploy-pc0.mjs"), `const SIGNED = "${w.base}";`);
    const p = w.plan();
    assert.equal(p.act, "offer", "the waiting pack is still offered");
    assert.deepEqual(p.withdraws, [{ kind: "withdraw", pack: "pc0", pin: w.base, why: "replaced" }]);
    const seen = [];
    const post = async (_path, b) => { seen.push(`${b.kind} ${b.pack}${b.why ? ` ${b.why}` : ""}`); return { ok: true, status: 200, json: async () => ({}) }; };
    await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, post, git: w.git });
    assert.deepEqual(seen, ["withdraw pc0 replaced", "offer pc2"]);
    assert.ok(readCalledOff(w.folder).has(`pc0:${w.base}`));
    // the next runs post nothing for pc0
    seen.length = 0;
    assert.equal(w.plan().withdraws, undefined);
    await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, post, git: w.git });
    assert.deepEqual(seen, ["offer pc2"]);
    // a post that failed is not recorded: tried again
    rmSync(join(w.folder, CALLED_OFF_FILE));
    await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, post: async () => ({ ok: false, status: 500, json: async () => ({}) }), git: w.git });
    assert.equal(readCalledOff(w.folder).size, 0);
    assert.equal(w.plan().withdraws?.length, 1);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("a withdrawal that cannot be posted never stops the offer behind it (Checker 2 X11)", async () => {
  const w = world();
  try {
    const pin3 = w.commit("#C1473 the third");
    w.g("update-ref", "refs/remotes/origin/main", pin3);
    writeFileSync(join(w.folder, "board-store-deploy-pc3.mjs"), `const SIGNED = "${pin3}";`);
    writeFileSync(join(w.folder, "board-store-tree-pc3.mjs"), "tree3");
    writeFileSync(join(w.folder, "board-store-pc3-steps.md"), "steps3");
    const s3 = { pack: "pc3", pin: pin3, from: w.from, deploy: sha(`const SIGNED = "${pin3}";`), tree: sha("tree3"), run: sha("run"), steps: sha("steps3"), hooks: "none", land: "none", probes: "none" };
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safeLine(s3)}\nsigned-by: Security`, pin3);
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `UNSAFE pack=pc2 pin=${w.pin}\nsigned-by: Security`, w.pin);
    const seen = [];
    const r = await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, git: w.git, post: async (path, body) => { seen.push(`${body.kind}:${body.pack}`); if (body.kind === "withdraw") throw new Error("the network is down"); return { ok: true, status: 200, json: async () => ({}) }; } });
    assert.deepEqual(seen, ["withdraw:pc2", "offer:pc3"]);
    assert.equal(r.posted, true);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("an older pack whose note git cannot read is not called off, though a newer pack waits (Checker 2 X)", () => {
  const w = world();
  try {
    const pin3 = w.commit("#C1473 the third");
    writeFileSync(join(w.folder, "board-store-deploy-pc3.mjs"), `const SIGNED = "${pin3}";`);
    // pc2's sign is withdrawn; pc3 is unsigned, so the plan is about the older pack's withdrawal alone
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `UNSAFE pack=pc2 pin=${w.pin}\nsigned-by: Security`, w.pin);
    assert.equal(w.plan().withdraw?.pack, "pc2", "readable: called off");
    const git = (a) => (a[0] === "notes" && a.includes("show") && a.includes(w.pin) ? null : w.git(a));
    const p = packOfferPlan({ folder: w.folder, folderShown: "~", git });
    assert.equal(p.readFailed, true, "the failed read is recorded, so a read that keeps failing wakes someone");
    assert.equal(p.withdraw, undefined, JSON.stringify(p));
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("the restart line: asked for only when the pack changes gate/stop.mjs, gate/first-push.mjs or a file they import, at any depth; a page-only pack says none is needed; a git that cannot say asks for it (#C1476)", () => {
  const w = world();
  try {
    const put = (f, text) => { execFileSync("mkdir", ["-p", join(w.repo, f.split("/").slice(0, -1).join("/") || ".")]); writeFileSync(join(w.repo, f), text); };
    put("gate/stop.mjs", 'import { a } from "../scripts/config.mjs";\nimport { b } from "./session.mjs";\n');
    put("gate/first-push.mjs", 'import { c } from "./wake.mjs";\n');
    put("gate/session.mjs", 'import { d } from "../collector/text.mjs";\nexport const b = 1;\n');
    put("gate/wake.mjs", "export const c = 1;\n");
    put("scripts/config.mjs", "export const a = 1;\n");
    put("collector/text.mjs", "export const d = 1;\n");
    put("worker/page.mjs", "page 1\n");
    put("scripts/other.mjs", "other 1\n");
    w.g("add", "-A");
    w.g("commit", "-q", "-m", "#C2 the hook files");
    const base = w.g("rev-parse", "HEAD");
    const change = (f) => { writeFileSync(join(w.repo, f), `${f} changed ${Math.random()}\n`); w.g("add", "-A"); w.g("commit", "-q", "-m", `#C3 ${f}`); return w.g("rev-parse", "HEAD"); };
    for (const f of ["gate/stop.mjs", "gate/first-push.mjs", "gate/session.mjs", "gate/wake.mjs", "scripts/config.mjs", "collector/text.mjs"]) {
      assert.equal(restartNeeded(w.git, base, change(f)), true, `${f}: a hook file or one it imports changed`);
    }
    const page = change("worker/page.mjs");
    assert.equal(restartNeeded(w.git, w.g("rev-parse", `${page}~1`) === page ? base : w.g("rev-parse", `${page}`), page), false, "no change at all");
    const b2 = w.g("rev-parse", "HEAD");
    const p2 = change("worker/page.mjs");
    assert.equal(restartNeeded(w.git, b2, p2), false, "the page alone");
    const o2 = change("scripts/other.mjs");
    assert.equal(restartNeeded(w.git, p2, o2), false, "a script no hook imports");
    assert.equal(restartNeeded(() => null, p2, o2), null, "a git that cannot say: no answer");
    assert.equal(restartNeeded((a) => (a[0] === "diff" ? null : w.git(a)), p2, o2), null, "a diff that failed: no answer");
    // a file the hook imported until this pack dropped the import: it is changed, and only the old end's closure reaches it
    put("gate/stop.mjs", 'import { a } from "../scripts/config.mjs";\nimport { b } from "./session.mjs";\n');
    put("gate/session.mjs", 'export const b = 1;\n');
    w.g("add", "-A");
    w.g("commit", "-q", "-m", "#C6 stop imports session");
    const withImport = w.g("rev-parse", "HEAD");
    put("gate/stop.mjs", 'import { a } from "../scripts/config.mjs";\n');
    put("gate/session.mjs", 'export const b = 2;\n');
    w.g("add", "-A");
    w.g("commit", "-q", "-m", "#C7 import dropped");
    assert.equal(restartNeeded(w.git, withImport, w.g("rev-parse", "HEAD")), true);
    assert.equal(restartNeeded(w.git, w.g("rev-parse", "HEAD"), w.g("rev-parse", "HEAD")), false, "nothing changed");
    // a hook file that this pack removes or adds is a change too
    put("gate/first-push.mjs", 'import { c } from "./wake.mjs";\n');
    put("gate/wake.mjs", "export const c = 1;\n");
    w.g("add", "-A");
    w.g("commit", "-q", "-m", "#C5 restored");
    const before = w.g("rev-parse", "HEAD");
    execFileSync("git", ["-C", w.repo, "rm", "-q", "gate/wake.mjs"]);
    w.g("commit", "-q", "-m", "#C4 removed");
    assert.equal(restartNeeded(w.git, before, w.g("rev-parse", "HEAD")), true, "an imported file removed");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

// Manager's two points on #C1476: a read that fails is tried again and, kept failing, wakes someone; the restart words are judged against the commit the hooks run now.
test("hooksPinNow: the one commit both hook commands of settings.json name; anything else (no file, no hook, two commits, another hook only) is unknown", () => {
  const home = mkdtempSync(join(tmpdir(), "pack-hp-"));
  try {
    const a = "a".repeat(40), b = "b".repeat(40);
    const cmd = (pin, file) => `'/node' '/h/.flight-board/install/${pin}/gate/${file}' --config '/c'`;
    const write = (settings) => { execFileSync("mkdir", ["-p", join(home, ".claude")]); writeFileSync(join(home, ".claude", "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings)); };
    const both = (pa, pb) => ({ hooks: { Stop: [{ hooks: [{ type: "command", command: cmd(pa, "stop.mjs") }] }], PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: cmd(pb, "first-push.mjs") }] }] } });
    assert.equal(hooksPinNow(home), null, "no settings file");
    write("{ not json");
    assert.equal(hooksPinNow(home), null, "not json");
    write({ hooks: {} });
    assert.equal(hooksPinNow(home), null, "no hooks");
    write(both(a, a));
    assert.equal(hooksPinNow(home), a);
    write(both(a, b));
    assert.equal(hooksPinNow(home), null, "the two hooks run two commits");
    write({ hooks: { Stop: [{ hooks: [{ type: "command", command: cmd(a, "stop.mjs") }] }] } });
    assert.equal(hooksPinNow(home), null, "no first-push hook");
    const s = both(a, a);
    s.hooks.Stop[0].hooks.push({ type: "command", command: "echo other hook /x/gate/stop.mjs" });
    s.hooks.PostToolUse = [{ hooks: [{ type: "command", command: "afplay x" }] }];
    write(s);
    assert.equal(hooksPinNow(home), a, "other hooks are ignored");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the restart words are judged against the commit the hooks run now, not the installed pack: a hooks step the owner skipped is counted, an unknown pin says restart (Manager)", () => {
  const w = world();
  try {
    const put = (f, text) => { execFileSync("mkdir", ["-p", join(w.repo, f.split("/").slice(0, -1).join("/") || ".")]); writeFileSync(join(w.repo, f), text); };
    // the hooks run `hooksAt`; a later pack (installed since) changed gate/stop.mjs but its hooks step never ran; the waiting pack itself changes only the page
    put("gate/stop.mjs", "stop 1\n"); put("gate/first-push.mjs", "push 1\n"); put("worker/page.mjs", "page 1\n");
    w.g("add", "-A"); w.g("commit", "-q", "-m", "#C2 hooks at this commit");
    const hooksAt = w.g("rev-parse", "HEAD");
    put("gate/stop.mjs", "stop 2\n");
    w.g("add", "-A"); w.g("commit", "-q", "-m", "#C3 stop changed, hooks step skipped");
    const installedNow = w.g("rev-parse", "HEAD");
    put("worker/page.mjs", "page 2\n");
    w.g("add", "-A"); w.g("commit", "-q", "-m", "#C4 page only");
    const pin = w.g("rev-parse", "HEAD");
    assert.equal(restartNeeded(w.git, installedNow, pin), false, "against the installed pack the page-only pack needs none");
    assert.equal(restartNeeded(w.git, hooksAt, pin), true, "against what the hooks run, the skipped step shows");
    assert.equal(restartNeeded(w.git, pin, pin), false, "hooks already at the pack's commit");
    for (const unknown of [null, undefined, "", "abc", "z".repeat(40)]) assert.equal(restartNeeded(w.git, unknown, pin), true, String(unknown));
    assert.equal(restartNeeded(w.git, "c".repeat(40), pin), true, "a commit this repository does not have");
    // the plan carries it: the offer's restart is the hooks-pin reading, and with no hooks pin it asks
    w.g("update-ref", "refs/remotes/origin/main", pin);
    for (const f of ["board-store-deploy-pc2.mjs"]) writeFileSync(join(w.folder, f), `const SIGNED = "${pin}";`);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.mjs"), `const SIGNED = "${installedNow}";`);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.done"), installedNow);
    w.g("notes", "--ref=flight-board/security", "add", "-f", "-m", "SECURE ok", installedNow);
    w.g("notes", "--ref=flight-board/security", "add", "-f", "-m", "SECURE ok", pin);
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safeLine({ ...w.sign(), pin, from: installedNow, deploy: sha(`const SIGNED = "${pin}";`) })}\nsigned-by: Security`, pin);
    const planWith = (hooksPin) => packOfferPlan({ folder: w.folder, folderShown: "~/p", git: w.git, hooksPin });
    assert.equal(planWith(installedNow).offer?.restart, false, JSON.stringify(planWith(installedNow)));
    assert.equal(planWith(hooksAt).offer?.restart, true);
    assert.equal(planWith(null).offer?.restart, true);
    assert.equal(planWith(undefined).offer?.restart, true);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("a note that cannot be read is tried again every run and, failing for 30 minutes, wakes Boardsmith by its own line; a good read clears it; an unreadable TEXT is not this, it calls the ask off (Manager)", async () => {
  const w = world();
  try {
    const T0 = 1_800_000_000_000, broken = (a) => (a[0] === "notes" ? null : w.git(a));
    const post = async () => ({ ok: true, status: 200, json: async () => ({}) });
    // one failing run: logged, nothing posted, the first failure kept
    const logs = [];
    let r = await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, post, git: broken, now: T0, log: (l) => logs.push(l) });
    assert.equal(r.act, "none");
    assert.ok(logs.some((l) => /could not be read/.test(l)), logs.join("|"));
    assert.ok(existsSync(join(w.folder, READ_FAIL_FILE)));
    assert.equal(JSON.parse(readFileSync(join(w.folder, READ_FAIL_FILE), "utf8")).since, T0);
    // a second failing run keeps the FIRST time
    await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, post, git: broken, now: T0 + 10 * 60e3 });
    assert.equal(JSON.parse(readFileSync(join(w.folder, READ_FAIL_FILE), "utf8")).since, T0);
    // before 30 minutes nobody is woken (and Security is never woken for a read that failed)
    assert.equal(packUnsigned({ folder: w.folder, repoPath: w.repo, setting: true, git: broken, now: T0 + READ_FAIL_WAKE_MS - 1 }), null);
    assert.equal(readFailedLong(w.folder, T0 + READ_FAIL_WAKE_MS - 1), false);
    // at 30 minutes: Boardsmith is woken, by its own pseudo-card, with its own line
    const wake = packUnsigned({ folder: w.folder, repoPath: w.repo, setting: true, git: broken, now: T0 + READ_FAIL_WAKE_MS });
    assert.deepEqual(wake, { pack: "pc2", unreadable: true });
    const cards = packReviewCards(wake);
    assert.deepEqual(cards.map((c) => [c.id, c.who, c.turns[0].role, c.turns[0].step]), [["pack-read-pc2", "Boardsmith", "Boardsmith", "packread"]]);
    const line = dispatchLine({ card: "pack-read-pc2", role: "Boardsmith", phase: "ship", step: "packread", level: 1, since: 1 });
    assert.match(line, /could not read a pack's sign note/);
    assert.doesNotMatch(line, /sign-pack/);
    // the setting off wakes nobody
    assert.equal(packUnsigned({ folder: w.folder, repoPath: w.repo, setting: false, git: broken, now: T0 + 2 * READ_FAIL_WAKE_MS }), null);
    // a good read clears the failure and the offer goes on
    r = await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, post, git: w.git, now: T0 + 40 * 60e3 });
    assert.equal(r.act, "offer");
    assert.equal(existsSync(join(w.folder, READ_FAIL_FILE)), false);
    assert.equal(readFailedLong(w.folder, T0 + 99 * 60e3), false);
    // a note that IS there but says nothing valid is not a failed read: its open ask is called off at once
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", "looks fine to me", w.pin);
    const seen = [];
    r = await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, post: async (_p, b) => { seen.push(b.kind); return { ok: true, status: 200, json: async () => ({}) }; }, git: w.git, now: T0 + 50 * 60e3 });
    assert.deepEqual(seen, ["withdraw"]);
    assert.equal(existsSync(join(w.folder, READ_FAIL_FILE)), false, "not a read failure");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("the restart words count what hookEntries writes and what git could not read (Security R5)", () => {
  const w = world();
  try {
    const put = (f, text) => { execFileSync("mkdir", ["-p", join(w.repo, f.split("/").slice(0, -1).join("/") || ".")]); writeFileSync(join(w.repo, f), text); };
    const commit = (m) => { w.g("add", "-A"); w.g("commit", "-q", "-m", m); return w.g("rev-parse", "HEAD"); };
    put("gate/stop.mjs", 'import { b } from "./session.mjs";\n'); put("gate/first-push.mjs", "push\n"); put("gate/session.mjs", "export const b = 1;\n");
    put("scripts/hooks.mjs", 'import { r } from "./hooks-more.mjs";\nmatcher = "Edit|Write"\n'); put("scripts/hooks-more.mjs", "export const r = 1;\n"); put("worker/page.mjs", "p 1\n");
    const base = commit("#C2 hooks");
    // the writer of the settings entries (the matcher of the guard) changed: a session keeps the old guard until the app restarts
    put("scripts/hooks.mjs", 'import { r } from "./hooks-more.mjs";\nmatcher = "Edit|Write|Agent"\n');
    assert.equal(restartNeeded(w.git, base, commit("#C3 matcher")), true, "scripts/hooks.mjs changed");
    const b2 = w.g("rev-parse", "HEAD");
    put("scripts/hooks-more.mjs", "export const r = 2;\n");
    assert.equal(restartNeeded(w.git, b2, commit("#C4 an import of hooks.mjs")), true, "a file hooks.mjs imports changed");
    const b3 = w.g("rev-parse", "HEAD");
    put("worker/page.mjs", "p 2\n");
    const page = commit("#C5 page");
    assert.equal(restartNeeded(w.git, b3, page), false, "the page alone");
    // git cannot read a hook file that is there (the diff works): restart; a file that is not there is not a failure
    const showFails = (name) => (a) => (a[0] === "show" && a[1].endsWith(`:${name}`) ? null : w.git(a));
    assert.equal(restartNeeded(showFails("gate/session.mjs"), b3, page), null, "an imported hook file that cannot be read: no answer");
    assert.equal(restartNeeded(showFails("gate/stop.mjs"), b3, page), null, "a hook entry that cannot be read: no answer");
    assert.equal(restartNeeded((a) => (a[0] === "ls-tree" ? null : w.git(a)), b3, page), null, "ls-tree failed: no answer");
    // a file only the NEW end imports: stop.mjs gains an import of gate/newer.mjs, which changes in the same pack
    put("gate/stop.mjs", 'import { b } from "./session.mjs";\nimport { n } from "./newer.mjs";\n'); put("gate/newer.mjs", "export const n = 1;\n");
    const b4 = w.g("rev-parse", "HEAD");
    const withNew = commit("#C6 a new import");
    assert.equal(restartNeeded(w.git, b4, withNew), true, "stop.mjs itself changed");
    put("gate/newer.mjs", "export const n = 2;\n");
    const b5 = withNew, again = commit("#C7 newer changed");
    assert.equal(restartNeeded(w.git, b5, again), true, "a file only the new end imports changed (both ends have it)");
    // a hook file removed by the pack
    execFileSync("git", ["-C", w.repo, "rm", "-q", "gate/newer.mjs"]);
    put("gate/stop.mjs", 'import { b } from "./session.mjs";\n');
    assert.equal(restartNeeded(w.git, again, commit("#C8 removed")), true);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

// #C1477 (Checker 2's W6): a call-off that is the act itself (no newest pack is waiting, so the withdrawal is the only thing posted) is remembered like one that rides along, and is not posted again every run.
test("a call-off that is the whole act is remembered once posted and not posted again; one the Worker refused is tried again (#C1477, Checker 2 W6)", async () => {
  const w = world();
  try {
    writeFileSync(join(w.folder, "board-store-deploy-pc0.mjs"), `const SIGNED = "${w.base}";`);
    writeFileSync(join(w.folder, "board-store-deploy-pc2.done"), w.pin); // pc2 ran: nothing waits, so the call-off of pc0 is the act itself
    const p = w.plan();
    assert.equal(p.act, "withdraw", JSON.stringify(p));
    assert.equal(p.withdraw.why, "replaced");
    const seen = [];
    const ok = async (_p, b) => { seen.push(`${b.kind} ${b.pack}`); return { ok: true, status: 200, json: async () => ({}) }; };
    const bad = async () => ({ ok: false, status: 500, json: async () => ({}) });
    await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, post: bad, git: w.git });
    assert.equal(readCalledOff(w.folder).size, 0, "a refused call-off is not remembered");
    await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, post: ok, git: w.git });
    assert.deepEqual(seen, ["withdraw pc0"]);
    assert.ok(readCalledOff(w.folder).has(`pc0:${w.base}`), "remembered");
    assert.equal(w.plan().act, "none", "the next run has nothing to post");
    await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, post: ok, git: w.git });
    assert.deepEqual(seen, ["withdraw pc0"], "not posted again");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

// #C1477 (Checker 2's W17): the job itself reads the commit the hooks run (settings.json under its home) and gives it to the plan; with no hooks commit the offer would always say restart.
test("the job gives the plan the commit the hooks run: a page-only pack posts restart false, and with no hooks in the home it posts restart true (#C1477, Checker 2 W17)", async () => {
  const w = world();
  try {
    const put = (f, text) => { execFileSync("mkdir", ["-p", join(w.repo, f.split("/").slice(0, -1).join("/") || ".")]); writeFileSync(join(w.repo, f), text); };
    put("gate/stop.mjs", "stop 1\n"); put("gate/first-push.mjs", "push 1\n"); put("worker/page.mjs", "page 1\n");
    w.g("add", "-A"); w.g("commit", "-q", "-m", "#C2 hooks at this commit");
    const installedNow = w.g("rev-parse", "HEAD");
    put("worker/page.mjs", "page 2\n");
    w.g("add", "-A"); w.g("commit", "-q", "-m", "#C4 page only");
    const pin = w.g("rev-parse", "HEAD");
    w.g("update-ref", "refs/remotes/origin/main", pin);
    writeFileSync(join(w.folder, "board-store-deploy-pc2.mjs"), `const SIGNED = "${pin}";`);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.mjs"), `const SIGNED = "${installedNow}";`);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.done"), installedNow);
    w.g("notes", "--ref=flight-board/security", "add", "-f", "-m", "SECURE ok", installedNow);
    w.g("notes", "--ref=flight-board/security", "add", "-f", "-m", "SECURE ok", pin);
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safeLine({ ...w.sign(), pin, from: installedNow, deploy: sha(`const SIGNED = "${pin}";`) })}\nsigned-by: Security`, pin);
    const run = async () => { let body = null; await packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, post: async (_p, b) => { body = b; return { ok: true, status: 200, json: async () => ({}) }; }, git: w.git }); return body; };
    assert.equal((await run())?.restart, true, "no settings file: the hooks commit is unknown, so it asks");
    const cmd = (file) => `'/node' '/h/.flight-board/install/${installedNow}/gate/${file}' --config '/c'`;
    execFileSync("mkdir", ["-p", join(w.root, ".claude")]);
    writeFileSync(join(w.root, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: cmd("stop.mjs") }] }], PreToolUse: [{ hooks: [{ type: "command", command: cmd("first-push.mjs") }] }] } }));
    const b = await run();
    assert.equal(b?.kind, "offer");
    assert.equal(b.restart, false, "the hooks run the installed commit and the pack changes only the page");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

// #C1477 (Checker 2's F1): a read that fails is not "the restart need changed". A failed git read (ls-tree, show, diff) or a settings file that exists and cannot be parsed decides nothing that run: the open ask
// stays as he reads it, nothing is posted, and the next good run finds nothing to correct. Through the job and the real store.
test("one failed read between two good runs writes no new ask: git failing for a hook file, and a settings file that cannot be parsed (#C1477, Checker 2 F1)", async () => {
  const w = world();
  try {
    const put = (f, text) => { execFileSync("mkdir", ["-p", join(w.repo, f.split("/").slice(0, -1).join("/") || ".")]); writeFileSync(join(w.repo, f), text); };
    put("gate/stop.mjs", "stop 1\n"); put("gate/first-push.mjs", "push 1\n"); put("worker/page.mjs", "page 1\n");
    w.g("add", "-A"); w.g("commit", "-q", "-m", "#C2 hooks at this commit");
    const installedNow = w.g("rev-parse", "HEAD");
    put("worker/page.mjs", "page 2\n");
    w.g("add", "-A"); w.g("commit", "-q", "-m", "#C4 page only");
    const pin = w.g("rev-parse", "HEAD");
    w.g("update-ref", "refs/remotes/origin/main", pin);
    writeFileSync(join(w.folder, "board-store-deploy-pc2.mjs"), `const SIGNED = "${pin}";`);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.mjs"), `const SIGNED = "${installedNow}";`);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.done"), installedNow);
    w.g("notes", "--ref=flight-board/security", "add", "-f", "-m", "SECURE ok", installedNow);
    w.g("notes", "--ref=flight-board/security", "add", "-f", "-m", "SECURE ok", pin);
    writeFileSync(join(w.folder, "board-store-hooks-pc2.mjs"), "hooks");
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `${safeLine({ ...w.sign(), pin, from: installedNow, deploy: sha(`const SIGNED = "${pin}";`), hooks: sha("hooks") })}\nsigned-by: Security`, pin);
    const cmd = (file) => `'/node' '/h/.flight-board/install/${installedNow}/gate/${file}' --config '/c'`;
    execFileSync("mkdir", ["-p", join(w.root, ".claude")]);
    const settings = join(w.root, ".claude", "settings.json");
    const good = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: cmd("stop.mjs") }] }], PreToolUse: [{ hooks: [{ type: "command", command: cmd("first-push.mjs") }] }] } });
    writeFileSync(settings, good);
    const db = makeDb();
    await db.prepare("INSERT INTO evidence (key, value, read_at) VALUES ('knobs', ?, ?)").bind(JSON.stringify({ values: { packOfferOn: 1 }, ignored: [] }), 1_800_000_000_000).run();
    let t = 1_800_000_000_000, posts = 0;
    const post = async (_p, b) => { posts++; const r = await offerPack(db, (t += 60_000), b); return { ok: r.ok === true, status: 200, json: async () => r }; };
    const openAsks = () => db.prepare("SELECT id, num, body FROM asks WHERE asked_by = 'Program' AND closed_at IS NULL AND outdated_at IS NULL ORDER BY num").all().then((r) => r.results);
    const run = (git = w.git) => packOfferJob({ folder: w.folder, repoPath: w.repo, home: w.root, post, git });
    await run();
    const first = await openAsks();
    assert.equal(first.length, 1);
    assert.match(JSON.parse(first[0].body).commands.join("\n"), /No restart needed/);
    const before = posts, total = async () => (await db.prepare("SELECT COUNT(*) AS n FROM asks").first()).n;
    const asks = await total();
    // one failed git read of a hook file in the middle: nothing posted, the same ask open
    await run((a) => (a[0] === "ls-tree" ? null : w.git(a)));
    await run((a) => (a[0] === "show" ? null : w.git(a)));
    await run((a) => (a[0] === "diff" ? null : w.git(a)));
    assert.equal(posts, before, "nothing was posted on a failed read");
    // a settings file that exists and cannot be parsed
    writeFileSync(settings, "{ not json");
    await run();
    assert.equal(posts, before, "nor on a settings file that cannot be parsed");
    assert.equal(packOfferPlan({ folder: w.folder, folderShown: "~/p", git: w.git, hooksPin: null, hooksUnreadable: true }).readFailed, true, "and it counts as a failed read, so a failure that lasts wakes Boardsmith");
    writeFileSync(settings, good);
    await run();
    const last = await openAsks();
    assert.deepEqual(last.map((x) => x.id), first.map((x) => x.id), "the same ask is open, as he read it");
    assert.equal(await total(), asks, "no new ask was written, and none called off");
    // a settings file that is missing is a fact, not a failed read: the hooks commit is unknown, so it asks for the restart (once)
    execFileSync("rm", [settings]);
    await run();
    const missing = await openAsks();
    assert.equal(missing.length, 1);
    assert.match(JSON.parse(missing[0].body).commands.join("\n"), /Now quit the app/);
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("hooksPinRead: a missing settings file is no hooks (not unreadable); one that cannot be parsed is unreadable; restartNeeded says null when git does not answer for the pack's own commit and true for a base this repository lacks (#C1477)", () => {
  const home = mkdtempSync(join(tmpdir(), "pack-hp-"));
  const w = world();
  try {
    assert.deepEqual(hooksPinRead(home), { pin: null, unreadable: false }, "no file");
    execFileSync("mkdir", ["-p", join(home, ".claude")]);
    writeFileSync(join(home, ".claude", "settings.json"), "{ not json");
    assert.deepEqual(hooksPinRead(home), { pin: null, unreadable: true }, "not json");
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: {} }));
    assert.deepEqual(hooksPinRead(home), { pin: null, unreadable: false }, "no hooks: a fact");
    assert.equal(restartNeeded(() => null, w.from, w.pin), null, "git does not answer");
    assert.equal(restartNeeded(w.git, "c".repeat(40), w.pin), true, "a base commit this repository does not have");
  } finally { rmSync(home, { recursive: true, force: true }); rmSync(w.root, { recursive: true, force: true }); }
});

// #C1480 (Security's two INFOs on e138315d; the way to tell the two reads apart is Checker 2's).
test("restartNeeded: a base commit this repository lacks is an answer (true); git that does not answer for the base is not (null); a base that is here gets its own answer", () => {
  const w = world();
  try {
    const base = "c".repeat(40);
    assert.equal(restartNeeded(w.git, base, w.pin), true, "an absent base: true (real git: rev-list --ignore-missing exits 0 with no output)");
    const failsFor = (what) => (a) => (a[0] === "rev-list" && a.includes(what) ? null : w.git(a));
    assert.equal(restartNeeded(failsFor(base), base, w.pin), null, "git stopped answering for the base: no answer");
    assert.equal(restartNeeded(failsFor(w.from), w.from, w.pin) === null, true, "the same for a base that is here, when the read fails");
    assert.equal(restartNeeded(w.git, w.from, w.pin) === null, false, "a base that is here still gets its answer");
    let used = null;
    restartNeeded((a) => { if (a[0] === "rev-list") used = a.join(" "); return w.git(a); }, w.from, w.pin);
    assert.match(used, /^rev-list --no-walk --ignore-missing /, "the base is read the way that tells missing from failed");
  } finally { rmSync(w.root, { recursive: true, force: true }); }
});

test("hooksPinRead: a settings file that exists and cannot be opened is unreadable, never no hooks", () => {
  const home = mkdtempSync(join(tmpdir(), "pack-hp-"));
  try {
    execFileSync("mkdir", ["-p", join(home, ".claude", "settings.json")]); // a folder where the file should be: it exists and cannot be read as a file
    assert.deepEqual(hooksPinRead(home), { pin: null, unreadable: true }, "exists, cannot be read");
    const job = readFileSync(new URL("../collector/pack-offer.mjs", import.meta.url), "utf8");
    assert.match(job, /e\?\.code !== "ENOENT"/, "only a missing file is a fact");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
