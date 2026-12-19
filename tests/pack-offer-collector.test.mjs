// #C1474: the collector's side of the pack offer. It reads a real folder and a real repository and offers only what every check passes; each check is broken in turn and the plan must say why it offers nothing.
// Fictional card numbers and hashes; the repository and folder are temporary.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restartNeeded, packOfferPlan, packOfferJob, cardNumbers, installedPin, packHashes, packUnsigned, rangeSecure } from "../collector/pack-offer.mjs";
import { packBuildJob } from "../collector/pack-build.mjs";
import { safeLine } from "../worker/pack-offer.mjs";
import { probeFetch } from "../scripts/probe-fetch.mjs";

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

test("a pack below the one installed is not looked at again: no withdrawal is posted for it every minute (Checker 2 F12)", () => {
  const w = world();
  try {
    // pc0 never ran and is older than the installed pc1; its sign is withdrawn (and its files would count as changed)
    writeFileSync(join(w.folder, "board-store-deploy-pc0.mjs"), `const SIGNED = "${w.base}";`);
    w.g("notes", "--ref=flight-board/pack", "add", "-f", "-m", `UNSAFE pack=pc0 pin=${w.base}\nsigned-by: Security`, w.base);
    const p = w.plan();
    assert.equal(p.act, "offer", "the waiting pack is still offered");
    assert.equal(p.withdraws, undefined, "and nothing is posted for the old one");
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
    assert.equal(restartNeeded(() => null, p2, o2), true, "a git that cannot say");
    assert.equal(restartNeeded((a) => (a[0] === "diff" ? null : w.git(a)), p2, o2), true, "a diff that failed");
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
