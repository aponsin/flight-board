// #C1475 (the owner, #T2340, 2026-12-18: "why aren't things landing?"): #C1467 and #C1470 had landed, but their Land box kept the yellow stripes with "Queued for pack", and "Live in" said 1 min.
// He chose A: a board card that is on main and waits for its pack has Land done (green) and the yellow stripes with the word "Queued" on Pack; once its pack is cut Pack is done and Install is the
// green stripes. "Live in" never counts down to a time nothing supports: it says what the card waits for. The card row and the group row read the same function (tilePhase, tileAt of worker/reading.mjs).
// The readings below are the real shape: the probe's phase for a landed card is "ship" (its evidence stays at ship while it waits), and the wait says pack or install.
import test from "node:test";
import assert from "node:assert/strict";
import { drawPage } from "./helpers/draw-page.mjs";
import { loadNames, readingDoc, setReadings } from "./harness.mjs";
import { groupReading, tileAt, tilePhase } from "../worker/reading.mjs";

const MIN = 60e3;
const card = (extra = {}) => ({ id: "landed-card", num: 1467, name: "A landed card", status: "active", phase: "ship", size: "S", level: "Quick", who: "Release", customerText: false, skip: ["plan"], repo: "Flight-Board", createdAt: Date.now() - 5 * 3600e3, shipAt: Date.now() - 30 * MIN, etaLive: Date.now() + 40 * MIN, lastStepAt: Date.now() - 5 * MIN, ...extra });
const draw = (cardExtra = {}, reading = {}, host = "store") => drawPage({ initiatives: [card(cardExtra)], waiting: [], messages: [], steps: [], derived: [], threads: [], readings: [readingDoc("landed-card", { with: "Release", ...reading })] }, { host }).html;
const tile = (html, label) => { const m = html.match(new RegExp(`<div class="(step[^"]*)" title="(${label}[^"]*)">(.*?)</div>`)); return m && { cls: m[1], title: m[2], inner: m[3] }; };
const etaBox = (html) => (html.match(/<div class="eta">(.*?)<\/div><\/div>/) || html.match(/<div class="eta">(.*?)<\/div>\s*<div class="track/) || [])[0] ?? "";

const PACK = { phase: "ship", state: "waiting", wait: "pack" };
const INSTALL = { phase: "ship", state: "waiting", wait: "install", with: "Owner", pack: "pc156" };

test("the 12-18 case: a landed card with no pack has Land green, and the yellow stripes with 'Queued' on Pack", () => {
  const html = draw({}, PACK);
  assert.match(tile(html, "Land").cls, /^step done\b/, "Land is done, not yellow");
  const pack = tile(html, "Pack");
  assert.equal(pack.cls, "step waits proc", "Pack has the yellow stripes");
  assert.match(pack.inner, /<small class="rs">Queued<\/small>/);
  assert.match(pack.title, /\| test reading/, "the reading's own words are the Pack tile's hover: the card is 'here'");
  assert.doesNotMatch(tile(html, "Land").title, /test reading/, "and not Land's");
  assert.equal(tile(html, "Install").cls, "step unlit", "Install is not reached");
  assert.equal(/Queued<span class="sl"> for pack/.test(html), false, "no 'for pack' on a tile that is the Pack's");
  assert.equal(/class="step waits rel"/.test(html), false, "no green stripes before a pack is cut");
});

test("once its pack is cut: Land and Pack are done, Install is the green stripes with the pack's number", () => {
  const html = draw({}, INSTALL);
  assert.match(tile(html, "Land").cls, /^step done\b/);
  assert.match(tile(html, "Pack").cls, /^step done\b/, "Pack is green");
  const install = tile(html, "Install");
  assert.equal(install.cls, "step waits rel", "Install has the owner's green stripes");
  assert.match(install.inner, /pc156/);
  assert.equal(/class="step waits proc" title="(Land|Pack)/.test(html), false, "no yellow on Land or Pack");
});

test("draws as before: a card not landed yet, a card being shipped, a product card, a card sent back, a paused card", () => {
  const notYet = draw({}, { phase: "ship", state: "waiting", wait: "land" });
  assert.equal(tile(notYet, "Land").cls, "step waits proc", "signed and waiting to land: Land is yellow, as before");
  assert.equal(tile(notYet, "Pack").cls, "step unlit");
  const shipping = draw({}, { phase: "ship", state: "working", wait: "pack", working: true });
  assert.match(tile(shipping, "Land").cls, /^step now\b/, "Release's ship run is working on it: Land blinks");
  assert.equal(tile(shipping, "Pack").cls, "step unlit");
  const product = draw({ repo: "Platform" }, { phase: "ship", state: "waiting", wait: "deploy" });
  assert.equal(tile(product, "Ship").cls, "step waits proc", "a product card waits for its deploy at Ship");
  assert.equal(tile(product, "Pack"), null, "and has no Pack tile");
  const back = draw({}, { phase: "ship", state: "rework", wait: "turn", with: "Builder" });
  assert.equal(/title="Pack[^"]*">Pack<small class="rs">Queued/.test(back), false, "a card sent back does not read queued for a pack");
  const paused = draw({ status: "paused" }, PACK);
  assert.equal(tile(paused, "Pack").cls, "step here", "a paused card is the plain ring where it stands, as every paused card");
  assert.equal(/Waits for<\/div>/.test(etaBox(paused)), false, "and gives no 'waits for' box: it ships in no time anyone can name");
  const noWait = draw({}, { phase: "ship", state: "waiting", wait: null });
  assert.equal(/title="Pack[^"]*">Pack<small class="rs">Queued/.test(noWait), false, "a card with no wait (tests only, no install) has no queued Pack");
});

test("'Live in' on a landed card never counts down: it says what the card waits for, with no minutes", () => {
  for (const [name, reading, word] of [["no pack", PACK, "pack"], ["waiting for the install", INSTALL, "install"]]) {
    for (const etaLive of [Date.now() + 40 * MIN, Date.now() - 3 * 3600e3, null]) {
      const html = draw({ etaLive, lastStepAt: Date.now() - 6 * 3600e3 }, reading);
      const box = etaBox(html);
      assert.match(box, new RegExp(`Waits for</div><div class="big">${word}</div>`), `${name}: the box says what it waits for`);
      assert.equal(/Live in|data-eta|\bmin\b|due/.test(box), false, `${name}: no countdown, no 'min', no 'due' (${box})`);
    }
  }
  assert.match(etaBox(draw({}, { phase: "ship", state: "waiting", wait: "land" })), /Live in/, "a card not landed yet keeps its 'Live in'");
  assert.match(etaBox(draw({}, { phase: "ship", state: "working", wait: "pack", working: true })), /Live in/, "a card being shipped keeps its 'Live in'");
  assert.match(etaBox(draw({ repo: "Platform" }, { phase: "ship", state: "waiting", wait: "pack" })), /Live in/, "a product card has no pack: even a reading that said so gives no 'waits for' box");
  assert.match(etaBox(draw({ repo: "Platform" }, { phase: "ship", state: "waiting", wait: "deploy" })), /Live in/, "a product card keeps its 'Live in'");
});

// The group row: the same function, over the members' readings.
function group(readings, extra = [{}, {}]) {
  const el = () => ({ innerHTML: "", textContent: "", hidden: false, classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, dataset: {}, setAttribute() {} });
  const document = { documentElement: { getAttribute: () => "store" }, getElementById: el, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, activeElement: null, createRange: () => ({}) };
  const b = loadNames(["groupRow", "initRow", "gates", "enrich", "state"], { document });
  const cards = readings.map((r, k) => ({ id: `c${k}`, num: 1467 + k, name: `Card ${k}`, size: "S", level: "Quick", status: "active", phase: "ship", who: "Release", repo: "flight-board", batch: "g5-thing", branch: `build/${k}`, createdAt: 1_800_000_000_000 + k * 60e3, ...extra[k] }));
  Object.assign(b.state, { initRaw: cards, initiatives: cards.map((i) => b.gates(b.enrich(i))), steps: [], waiting: [], derived: [], messages: [], threads: [] });
  const docs = readings.map((r, k) => readingDoc(`c${k}`, r));
  setReadings(b, ...docs);
  const html = b.groupRow("g5-thing", b.state.initiatives).split('<div class="g-rail">')[0];
  return { html, docs };
}

test("a group whose cards all landed with no pack: Land green, Pack yellow 'Queued', and no countdown; with packs cut, Install is the green stripes", () => {
  const g = group([PACK, PACK]);
  assert.match(tile(g.html, "Land").cls, /^step done\b/);
  const pack = tile(g.html, "Pack");
  assert.equal(pack.cls, "step waits proc");
  assert.match(pack.inner, /Queued/);
  assert.match(g.html, /Waits for<\/div><div class="big">pack<\/div>/);
  assert.equal(/Live in|data-eta/.test(etaBox(g.html) || g.html.slice(g.html.indexOf('class="eta"'), g.html.indexOf('class="track"'))), false, "no countdown");
  const h = group([INSTALL, { ...INSTALL, pack: "pc156" }]);
  assert.match(tile(h.html, "Pack").cls, /^step done\b/);
  assert.equal(tile(h.html, "Install").cls, "step waits rel");
  assert.match(h.html, /Waits for<\/div><div class="big">install<\/div>/);
  const mixed = group([PACK, INSTALL]);
  assert.match(mixed.html, /Waits for<\/div><div class="big">pack<\/div>/, "one card still without a pack: the group waits for the pack");
});

test("a group with a card not landed keeps its look: Land is not green, and its 'Live in' stays", () => {
  const g = group([PACK, { phase: "checker", state: "waiting", wait: "turn", with: "Checker" }], [{}, { phase: "checker" }]);
  assert.doesNotMatch(tile(g.html, "Land").cls, /^step done\b/, "a group is as far along as its least-finished card");
  assert.equal(/Waits for<\/div><div class="big">(pack|install)/.test(g.html), false, "the group does not say it waits for a pack");
});

test("the worker's tileAt says it: the pack wait is drawn at Pack and the install wait at Install, only for a waiting card at ship, pack or install", () => {
  assert.equal(tilePhase({ phase: "ship", state: "waiting", wait: "pack" }), "pack");
  assert.equal(tilePhase({ phase: "ship", state: "waiting", wait: "install" }), "install");
  assert.equal(tilePhase({ phase: "ship", state: "working", wait: "pack", working: true }), "ship", "a card being shipped stays at Land");
  assert.equal(tilePhase({ phase: "ship", state: "waiting", wait: "land" }), "ship");
  assert.equal(tilePhase({ phase: "ship", state: "waiting", wait: "deploy" }), "ship");
  assert.equal(tilePhase({ phase: "build", state: "waiting", wait: "pack" }), "build", "a wait that cannot happen at build moves nothing");
  assert.equal(tilePhase(null), undefined);
  const r = { phase: "ship", state: "waiting", wait: "pack" };
  assert.deepEqual(["ship", "pack", "install"].map((p) => tileAt(r, p)), ["done", "afterwork", "future"]);
  const i = { phase: "ship", state: "waiting", wait: "install" };
  assert.deepEqual(["ship", "pack", "install", "live"].map((p) => tileAt(i, p)), ["done", "done", "afterwork", "future"]);
  assert.equal(groupReading([r, r]).tiles.pack, "afterwork");
  assert.equal(groupReading([r, r]).tiles.ship, "done");
});

// Security, 2026-12-18: tests/repair-false-install-waits.test.mjs gave four cards random numbers that sometimes matched and broke UNIQUE cards.num (about 0.7% of the runs). The numbers are fixed now.
test("the repair test uses no random numbers", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./repair-false-install-waits.test.mjs", import.meta.url), "utf8");
  assert.equal(/Math\.random/.test(src), false, "no random card numbers");
  assert.match(src, /9001 \+ k/, "the numbers are 9001 to 9004");
});
