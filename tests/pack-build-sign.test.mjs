// #C1474: when a pack is made (collector/pack-build.mjs), how it is signed (scripts/sign-pack.mjs), and who is woken (packReviewCards, packUnsigned). Fictional cards and hashes.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packBuildDecision, packBuildJob, NO_PACK_PATHS, endPassedOf, BUILD_RUNNER } from "../collector/pack-build.mjs";
import { packUnsigned } from "../collector/pack-offer.mjs";
import { packReviewCards } from "../collector/store-dispatch.mjs";
import { signBlock } from "../scripts/sign-pack.mjs";
import { signOf } from "../worker/pack-offer.mjs";
import { dispatchLine } from "../gate/reset.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const on = { knobs: { value: { values: { packOfferOn: 1 } } } };
const SECURE_OK = () => ({ ok: true, count: 1, unsigned: 0 });
const card = (num, extra = {}) => ({ id: `c-${num}`, num, repo: "flight-board", ...extra });
const landedEv = { phase: "ship", onMain: true, headSha12: "aaaaaaaaaaaa" };
const view = (cards, evs = {}, knobs = on) => ({ cards, evidence: { ...knobs, ...Object.fromEntries(cards.map((c) => [`cards.${c.id}`, { value: evs[c.id] ?? landedEv }])) } });

test("the setting is off by default: nothing is built", () => {
  assert.equal(packBuildDecision(view([card(1)], {}, {})).build, false);
});

test("12-18: two groups landed whole are built together, a third in review is left out", () => {
  const cards = [card(1, { batch: "g-a" }), card(2, { batch: "g-a" }), card(3, { batch: "g-b" }), card(4, { batch: "g-c" })];
  const v = view(cards, { "c-4": { phase: "checker", headSha12: "bbbbbbbbbbbb" } });
  const d = packBuildDecision(v);
  assert.deepEqual([d.build, d.cards], [true, [1, 2, 3]]);
});

test("a group with one card not landed is not built: its landed card waits", () => {
  const v = view([card(1, { batch: "g-a" }), card(2, { batch: "g-a" })], { "c-2": { phase: "checker", headSha12: "bbbbbbbbbbbb" } });
  const d = packBuildDecision(v);
  assert.equal(d.build, false);
  assert.match(d.why, /not whole/);
});

test("a paused, blocked or held landed card is not built over; a closed or installed one asks nothing", () => {
  assert.equal(packBuildDecision(view([card(1, { paused: 1 })])).build, false);
  assert.equal(packBuildDecision(view([card(1, { blocked_reason: "waits" })])).build, false);
  assert.equal(packBuildDecision(view([card(1, { hold_end: "ask t5" })])).build, false);
  assert.equal(packBuildDecision(view([card(1, { done_at: 5 })])).build, false);
  assert.equal(packBuildDecision(view([card(1)], { "c-1": { ...landedEv, installed: true } })).build, false);
  assert.equal(packBuildDecision(view([card(1), card(2, { paused: 1 })])).build, false, "a landed card that is paused stops the pack (see the next test)");
});

test("another repository's card never counts", () => {
  assert.equal(packBuildDecision(view([card(1, { repo: "some-product" })])).build, false);
});

test("only tests and docs changed: no pack and no install; a code path in the list builds", () => {
  for (const p of ["tests/a.test.mjs", "docs/DATA.md", "docs/DATA.d/x.md", "CHANGELOG.d/x.md", "README.md"]) assert.equal(NO_PACK_PATHS.test(p), true, p);
  for (const p of ["worker/a.mjs", "page/board.template.html", "scripts/x.mjs", "collector/y.mjs", "tests-x/a", "hooks/h.mjs"]) assert.equal(NO_PACK_PATHS.test(p), false, p);
});

function jobWorld(paths) {
  const folder = mkdtempSync(join(tmpdir(), "pack-build-"));
  const from = "a".repeat(40), tip = "b".repeat(40);
  writeFileSync(join(folder, "board-store-deploy-pc1.mjs"), `const SIGNED = "${from}";`);
  writeFileSync(join(folder, "board-store-deploy-pc1.done"), from);
  const calls = [];
  const git = (a) => { calls.push(a.join(" ")); if (a[0] === "rev-parse") return tip; if (a[0] === "diff") return paths.join("\n"); return ""; };
  const run = (cmd, args) => { calls.push(`${cmd} ${args.slice(1, 3).join(" ")}`); return { status: 0 }; };
  return { folder, tip, calls, git, run, go: () => packBuildJob({ view: view([card(1)]), folder, repoPath: "/r", dir: folder, git, run, secure: SECURE_OK }) };
}

test("the job makes the next pack number at main's tip once; tests-only landings and a tip already tried build nothing", () => {
  let w = jobWorld(["worker/a.mjs", "tests/a.test.mjs"]);
  try {
    const r = w.go();
    assert.equal(r.built, true, JSON.stringify(r));
    assert.equal(r.n, 2);
    assert.ok(w.calls.some((c) => c.startsWith(process.execPath) && c.includes(`${w.tip} 2`)), w.calls.join("\n"));
    assert.ok(!w.calls.some((c) => c.startsWith("node ")), "node by its full path, never found on a PATH");
    assert.equal(w.go().built, false, "the same tip is not tried twice");
  } finally { rmSync(w.folder, { recursive: true, force: true }); }
  w = jobWorld(["tests/a.test.mjs", "docs/DATA.md"]);
  try { const r = w.go(); assert.equal(r.built, false); assert.match(r.why, /only tests and docs/); assert.ok(!w.calls.some((c) => c.startsWith("node"))); } finally { rmSync(w.folder, { recursive: true, force: true }); }
});

test("sign-pack: the tool hashes the files itself and refuses a hash that differs, a step with no hash, a hash for no file and a first install", () => {
  const folder = mkdtempSync(join(tmpdir(), "pack-sign-"));
  try {
    const from = "a".repeat(40), pin = "b".repeat(40);
    writeFileSync(join(folder, "board-store-deploy-pc1.mjs"), `const SIGNED = "${from}";`);
    writeFileSync(join(folder, "board-store-deploy-pc1.done"), from);
    const f = { "board-store-deploy-pc2.mjs": `const SIGNED = "${pin}";`, "board-store-tree-pc2.mjs": "t", "board-deploy.mjs": "r", "board-store-pc2-steps.md": "s" };
    for (const [n, c] of Object.entries(f)) writeFileSync(join(folder, n), c);
    const given = { deploy: sha(f["board-store-deploy-pc2.mjs"]), tree: sha("t"), run: sha("r"), steps: sha("s") };
    const ok = signBlock({ kind: "safe", pack: "pc2", folder, given });
    assert.equal(ok.pin, pin);
    assert.equal(signOf(ok.text, "pc2", pin).state, "safe");
    assert.equal(signOf(ok.text, "pc2", pin).sign.from, from);
    assert.match(signBlock({ kind: "safe", pack: "pc2", folder, given: { ...given, tree: sha("other") } }).refused[0], /^tree: the file on disk hashes to/);
    assert.match(signBlock({ kind: "safe", pack: "pc2", folder, given: { ...given, run: undefined } }).refused[0], /run: no 64-hex/);
    assert.match(signBlock({ kind: "safe", pack: "pc2", folder, given: { ...given, hooks: sha("h") } }).refused[0], /hooks: the file is missing/);
    writeFileSync(join(folder, "board-store-hooks-pc2.mjs"), "h");
    assert.match(signBlock({ kind: "safe", pack: "pc2", folder, given }).refused[0], /hooks: the file on disk/, "a hooks file with no hash given is refused");
    assert.equal(signBlock({ kind: "safe", pack: "pc2", folder, given: { ...given, hooks: sha("h") } }).refused, undefined);
    assert.equal(signBlock({ kind: "safe", pack: "pc9", folder, given }).refused.length, 1);
    assert.equal(signBlock({ kind: "safe", pack: "2", folder, given }).refused.length, 1);
    assert.equal(signOf(signBlock({ kind: "unsafe", pack: "pc2", folder }).text, "pc2", pin).state, "withdrawn");
    rmSync(join(folder, "board-store-deploy-pc1.done"));
    assert.match(signBlock({ kind: "safe", pack: "pc2", folder, given }).refused[0], /first pack is by hand/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("an unsigned waiting pack wakes Security once by pseudo-card; a signed one, no pack and the setting off wake nobody", () => {
  assert.deepEqual(packReviewCards({ pack: "pc7" }).map((c) => [c.id, c.who, c.turns[0].step]), [["pack-review-pc7", "Security", "packsign"]]);
  assert.deepEqual(packReviewCards(null), []);
  assert.deepEqual(packReviewCards({ pack: "../x" }), []);
  assert.equal(packUnsigned({ folder: "/nope", repoPath: "/r", setting: true }), null);
  assert.equal(packUnsigned({ folder: "/nope", repoPath: "/r", setting: false }), null);
});

test("a landed card that is held, paused or blocked stops the pack, in a group or alone: main's tip carries it (Checker 2 F2)", () => {
  for (const extra of [{ paused: 1 }, { blocked_reason: "waits" }, { hold_end: "a-open" }]) {
    const d = packBuildDecision(view([card(1), card(2, extra)]));
    assert.equal(d.build, false, JSON.stringify(extra));
    assert.match(d.why, /a landed card is held: #C2/);
    const g = packBuildDecision(view([card(1, { batch: "g-a" }), card(2, { batch: "g-a", ...extra })]));
    assert.equal(g.build, false, `in one group: ${JSON.stringify(extra)}`);
  }
  assert.deepEqual(packBuildDecision(view([card(1), card(2, { paused: 1 })], { "c-2": { phase: "checker", headSha12: "bbbbbbbbbbbb" } })).cards, [1], "held and NOT landed: it asks nothing of the build");
  assert.equal(packBuildDecision(view([card(2, { paused: 1 })], { "c-2": { ...landedEv, installed: true } })).build, false, "installed: nothing waits");
});

test("a hold whose end has come (its ask closed, outdated or its card dropped) no longer stops the build: the dispatch's own reading of the view (Checker 2 F6)", () => {
  const asks = [{ id: "a-open", closed_at: null, outdated_at: null }, { id: "a-shut", closed_at: 5, outdated_at: null }, { id: "a-old", closed_at: null, outdated_at: 7 }];
  const v = (ref) => ({ ...view([card(1), card(2, { hold_end: ref })]), asks });
  assert.equal(packBuildDecision(v("a-open")).build, false, "an open ask holds");
  assert.deepEqual(packBuildDecision(v("a-shut")).cards, [1, 2], "a closed ask has ended the hold");
  assert.deepEqual(packBuildDecision(v("a-old")).cards, [1, 2], "an outdated ask too");
  assert.equal(packBuildDecision(v("a-unknown")).build, false, "an id the view does not hold stays open");
  assert.equal(endPassedOf({ cards: [{ id: "k", dropped: 1 }] })("k"), true);
  assert.equal(endPassedOf({ cards: [{ id: "k" }] })("k"), false);
});

test("a failed build is tried again after 15 minutes, not before, and a done one never; a build that runs apart leaves its checkout to itself (Checker 2 F5)", () => {
  const w = jobWorld(["worker/a.mjs"]);
  try {
    let status = 1;
    const go = (at) => packBuildJob({ view: view([card(1)]), folder: w.folder, repoPath: "/r", dir: w.folder, git: w.git, run: () => ({ status }), now: at, secure: SECURE_OK });
    const T0 = 1_800_000_000_000;
    assert.equal(go(T0).why, "make-pair failed");
    assert.match(go(T0 + 5 * 60_000).why, /failed lately/, "not at once");
    assert.equal(go(T0 + 16 * 60_000).why, "make-pair failed", "tried again after 15 minutes");
    status = 0;
    assert.equal(go(T0 + 40 * 60_000).built, true);
    assert.match(go(T0 + 99 * 60_000).why, /built already/, "done: never again");
  } finally { rmSync(w.folder, { recursive: true, force: true }); }
  const d = jobWorld(["worker/a.mjs"]);
  try {
    const started = [];
    const r = packBuildJob({ view: view([card(1)]), folder: d.folder, repoPath: "/r", dir: d.folder, git: d.git, start: (cmd, args) => started.push([cmd, args]), secure: SECURE_OK });
    assert.equal(r.started, true);
    assert.equal(r.built, false, "started is not built");
    assert.equal(started.length, 1);
    assert.equal(started[0][1][0], "-e");
    assert.equal(started[0][1][1], BUILD_RUNNER);
    assert.equal(started[0][1][2], d.tip);
    assert.ok(!d.calls.some((c) => c.startsWith("worktree remove")), "the checkout is the build's own to remove");
    assert.match(packBuildJob({ view: view([card(1)]), folder: d.folder, repoPath: "/r", dir: d.folder, git: d.git, start: () => started.push(1), secure: SECURE_OK }).why, /being built/);
    assert.equal(started.length, 1, "no second start while it runs");
  } finally { rmSync(d.folder, { recursive: true, force: true }); }
});

test("the newest pack stands at its tip, unless Security signed it from a pin that is no longer the installed one: then a new pack is built at the same tip (Checker 2 F4)", () => {
  const w = jobWorld(["worker/a.mjs"]);
  try {
    const from = "a".repeat(40);
    writeFileSync(join(w.folder, "board-store-deploy-pc2.mjs"), `const SIGNED = "${w.tip}";`);
    const sign = (f) => `SAFE pack=pc2 pin=${w.tip} from=${f} deploy=${"1".repeat(64)} tree=${"2".repeat(64)} run=${"3".repeat(64)} steps=${"4".repeat(64)} hooks=none land=none probes=none\nsigned-by: Security`;
    const git = (note) => (a) => (a[0] === "notes" ? (a.includes("list") ? (note ? `abc ${w.tip}` : "") : note) : w.git(a));
    const go = (note) => packBuildJob({ view: view([card(1)]), folder: w.folder, repoPath: "/r", dir: w.folder, git: git(note), run: () => ({ status: 0 }), secure: SECURE_OK });
    assert.match(go(sign(from)).why, /newest pack's pin already/, "signed from the installed pin: it stands");
    assert.match(go(null).why, /newest pack's pin already/, "unsigned: it stands (Security signs it)");
    writeFileSync(join(w.folder, "board-store-deploy-pc1.done"), "x".repeat(40)); // pc1's install no longer holds its pin: nothing installed
    assert.match(go(sign(from)).why, /no pack has been installed/);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.done"), from);
    writeFileSync(join(w.folder, "board-store-deploy-pc0.mjs"), `const SIGNED = "${"c".repeat(40)}";`);
    writeFileSync(join(w.folder, "board-store-deploy-pc0.done"), "c".repeat(40));
    // the installed pack is now a different one from the pin the sign was made from
    writeFileSync(join(w.folder, "board-store-deploy-pc1.done"), from);
    const other = "d".repeat(40);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.mjs"), `const SIGNED = "${other}";`);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.done"), other);
    const r = go(sign(from));
    assert.equal(r.built, true, JSON.stringify(r));
    assert.equal(r.n, 3, "a new pack number at the same tip");
  } finally { rmSync(w.folder, { recursive: true, force: true }); }
});

test("a rebuild of a pack signed from a replaced pin happens when the cards read as packed, as the collector reads them (Checker 2 F11)", () => {
  const w = jobWorld(["worker/a.mjs"]);
  try {
    const from = "a".repeat(40), other = "d".repeat(40);
    writeFileSync(join(w.folder, "board-store-deploy-pc2.mjs"), `const SIGNED = "${w.tip}";`);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.mjs"), `const SIGNED = "${other}";`);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.done"), other);
    const note = `SAFE pack=pc2 pin=${w.tip} from=${from} deploy=${"1".repeat(64)} tree=${"2".repeat(64)} run=${"3".repeat(64)} steps=${"4".repeat(64)} hooks=none land=none probes=none\nsigned-by: Security`;
    const git = (a) => (a[0] === "notes" ? (a.includes("list") ? `abc ${w.tip}` : note) : a[0] === "log" ? "A card #C1 landed" : w.git(a));
    const packed = view([card(1)], { "c-1": { ...landedEv, packed: true, pack: 2 } });
    const r = packBuildJob({ view: packed, folder: w.folder, repoPath: "/r", dir: w.folder, git, run: () => ({ status: 0 }), secure: SECURE_OK });
    assert.equal(r.built, true, JSON.stringify(r));
    assert.equal(r.n, 3);
    // the same view with the sign made from the installed pin: the pack stands, nothing is rebuilt
    const ok = packBuildJob({ view: packed, folder: w.folder, repoPath: "/r", dir: join(w.folder, "other"), git: (a) => (a[0] === "notes" && !a.includes("list") ? note.replace(from, other) : git(a)), run: () => ({ status: 0 }), secure: SECURE_OK });
    assert.equal(ok.built, false);
    assert.match(ok.why, /nothing landed waits for a pack/);
  } finally { rmSync(w.folder, { recursive: true, force: true }); }
});

test("Security's dispatch line for an unsigned pack says what to do: check it and sign it with sign-pack.mjs, not the generic idle line (Checker 2 F7)", () => {
  const line = dispatchLine({ card: "pack-review-pc7", role: "Security", phase: "ship", step: "packsign", level: 1, since: 1 });
  assert.match(line, /^DISPATCH pack-review-pc7 at ship: it is a deploy pack built and waiting for your sign/);
  assert.match(line, /sign-pack\.mjs safe <pack>/);
  assert.doesNotMatch(line, /your session has been idle/);
});

test("a build recorded as done for one installed pin does not stop a build for another: the state is of the tip AND the installed pin (Checker 2 X4)", () => {
  const w = jobWorld(["worker/a.mjs"]);
  try {
    assert.equal(w.go().built, true);
    assert.equal(w.go().built, false, "the same tip and installed pin: done");
    const other = "c".repeat(40);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.mjs"), `const SIGNED = "${other}";`);
    writeFileSync(join(w.folder, "board-store-deploy-pc1.done"), other);
    const r = w.go();
    assert.equal(r.built, true, `another installed pin is another build: ${JSON.stringify(r)}`);
  } finally { rmSync(w.folder, { recursive: true, force: true }); }
});

// Manager, Security R6 and Checker 2 F13: every path that builds goes through the same "may this be packed" check. One test per path: the first build, a rebuild of a pack signed from a replaced pin,
// a retry after a failure, and a replacement of an older waiting pack; each with a held (paused) landed card and with a group that is not whole, each with a positive control that builds without them.
const HELD = (extra = {}) => [card(9, { paused: 1, ...extra })];
const groupNotWhole = (packedEv = {}) => ({ cards: [card(1, { batch: "g-x" }), card(2, { batch: "g-x" })], evs: { "c-1": { ...landedEv, ...packedEv }, "c-2": { phase: "checker", headSha12: "bbbbbbbbbbbb" } } });
function stale(w) {
  const from = "a".repeat(40), other = "d".repeat(40);
  writeFileSync(join(w.folder, "board-store-deploy-pc2.mjs"), `const SIGNED = "${w.tip}";`);
  writeFileSync(join(w.folder, "board-store-deploy-pc1.mjs"), `const SIGNED = "${other}";`);
  writeFileSync(join(w.folder, "board-store-deploy-pc1.done"), other);
  const note = `SAFE pack=pc2 pin=${w.tip} from=${from} deploy=${"1".repeat(64)} tree=${"2".repeat(64)} run=${"3".repeat(64)} steps=${"4".repeat(64)} hooks=none land=none probes=none\nsigned-by: Security`;
  return (a) => (a[0] === "notes" ? (a.includes("list") ? `abc ${w.tip}` : note) : w.git(a));
}
test("path 1, the first build: a held landed card or a group that is not whole stops it; without them it builds", () => {
  const w = jobWorld(["worker/a.mjs"]);
  try {
    const go = (v) => packBuildJob({ view: v, folder: w.folder, repoPath: "/r", dir: w.folder, git: w.git, run: () => ({ status: 0 }), secure: SECURE_OK });
    const held = go(view([card(1), ...HELD()]));
    assert.equal(held.built, false);
    assert.match(held.why, /a landed card is held: #C9/);
    const g = groupNotWhole();
    assert.match(go(view(g.cards, g.evs)).why, /a group is not whole/);
    assert.equal(go(view([card(1)])).built, true, "the control builds");
  } finally { rmSync(w.folder, { recursive: true, force: true }); }
});
test("path 2, a rebuild of a pack signed from a replaced pin: a held landed card stops it (Security R6, Checker 2 F13), so does a group that is not whole; without them it rebuilds", () => {
  const w = jobWorld(["worker/a.mjs"]);
  try {
    const git = stale(w), calls = [];
    const go = (v) => packBuildJob({ view: v, folder: w.folder, repoPath: "/r", dir: w.folder, git, run: (c, a) => { calls.push(c); return { status: 0 }; }, secure: SECURE_OK });
    const packedOne = (extra = {}) => ({ "c-1": { ...landedEv, packed: true, pack: 2 }, ...extra });
    for (const extra of [{ paused: 1 }, { blocked_reason: "waits" }, { hold_end: "a-open" }]) {
      const held = go({ ...view([card(1), card(9, extra)], packedOne()), asks: [{ id: "a-open", closed_at: null, outdated_at: null }] });
      assert.equal(held.built, false, JSON.stringify(extra));
      assert.match(held.why, /a landed card is held: #C9/, JSON.stringify(extra));
    }
    const g = groupNotWhole({ packed: true, pack: 2 });
    assert.match(go(view(g.cards, g.evs)).why, /a group is not whole/);
    assert.equal(calls.length, 0, "no build was started on a blocked path");
    const ok = go(view([card(1)], packedOne()));
    assert.equal(ok.built, true, `the control rebuilds: ${JSON.stringify(ok)}`);
  } finally { rmSync(w.folder, { recursive: true, force: true }); }
});
test("path 3, a retry after a failure: a held landed card or a group that is not whole stops it too; without them it is tried again after 15 minutes", () => {
  const w = jobWorld(["worker/a.mjs"]);
  try {
    const T0 = 1_800_000_000_000, calls = [];
    const go = (v, at) => packBuildJob({ view: v, folder: w.folder, repoPath: "/r", dir: w.folder, git: w.git, run: () => { calls.push(1); return { status: calls.length === 1 ? 1 : 0 }; }, now: at, secure: SECURE_OK });
    assert.equal(go(view([card(1)]), T0).why, "make-pair failed");
    assert.equal(calls.length, 1);
    assert.match(go(view([card(1), ...HELD()]), T0 + 16 * 60_000).why, /a landed card is held: #C9/);
    const g = groupNotWhole();
    assert.match(go(view(g.cards, g.evs), T0 + 16 * 60_000).why, /a group is not whole/);
    assert.equal(calls.length, 1, "no retry was started on a blocked path");
    assert.equal(go(view([card(1)]), T0 + 16 * 60_000).built, true, "the control retries");
  } finally { rmSync(w.folder, { recursive: true, force: true }); }
});
test("path 4, a replacement of an older waiting pack by a new one at a new tip: a held landed card or a group that is not whole stops it; without them it replaces", () => {
  const w = jobWorld(["worker/a.mjs"]);
  try {
    writeFileSync(join(w.folder, "board-store-deploy-pc2.mjs"), `const SIGNED = "${"c".repeat(40)}";`); // an older tip waits, unsigned
    const calls = [];
    const go = (v) => packBuildJob({ view: v, folder: w.folder, repoPath: "/r", dir: w.folder, git: w.git, run: () => { calls.push(1); return { status: 0 }; }, secure: SECURE_OK });
    assert.match(go(view([card(1), ...HELD()])).why, /a landed card is held: #C9/);
    const g = groupNotWhole();
    assert.match(go(view(g.cards, g.evs)).why, /a group is not whole/);
    assert.equal(calls.length, 0);
    const ok = go(view([card(1)]));
    assert.equal(ok.built, true, JSON.stringify(ok));
    assert.equal(ok.n, 3, "the new pack replaces the waiting one");
  } finally { rmSync(w.folder, { recursive: true, force: true }); }
});
