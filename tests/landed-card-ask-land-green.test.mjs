// #C1478 (Checker 2's INFO 3 on #C1475, the owner's pick A in #T2340: "Land turns green, because landing is done"): a landed board card that has an open ask for him keeps its wait "ask", and that wait
// masked the pack and install waits, so Land stayed red and "Live in" counted down again. The reading now carries `after`, the wait the card has under the ask (pack, or install once packed); the tile
// is drawn at that phase (tilePhase), so Land is done and the ask's red stands on Pack or Install, and the "Live in" box says what it waits for. A card that has not landed is unchanged, ask or not.
import test from "node:test";
import assert from "node:assert/strict";
import { drawPage } from "./helpers/draw-page.mjs";
import { loadNames, readingDoc, setReadings } from "./harness.mjs";
import { reading, groupReading, tileAt, tilePhase } from "../worker/reading.mjs";

const MIN = 60e3, NOW = 1_795_208_000_000;
const card = (extra = {}) => ({ id: "landed-card", num: 1467, name: "A landed card", status: "active", phase: "ship", size: "S", level: "Quick", who: "Release", customerText: false, skip: ["plan"], repo: "Flight-Board", createdAt: Date.now() - 5 * 3600e3, shipAt: Date.now() - 30 * MIN, etaLive: Date.now() + 40 * MIN, lastStepAt: Date.now() - 5 * MIN, ...extra });
const draw = (cardExtra = {}, r = {}) => drawPage({ initiatives: [card(cardExtra)], waiting: [], messages: [], steps: [], derived: [], threads: [], readings: [readingDoc("landed-card", { with: "Owner", ...r })] }, { host: "store" }).html;
const tile = (html, label) => { const m = html.match(new RegExp(`<div class="(step[^"]*)" title="(${label}[^"]*)">(.*?)</div>`)); return m && { cls: m[1], title: m[2], inner: m[3] }; };
const etaBox = (html) => (html.match(/<div class="eta">(.*?)<\/div><\/div>/) || html.match(/<div class="eta">(.*?)<\/div>\s*<div class="track/) || [])[0] ?? "";

const ASK_PACK = { phase: "ship", state: "waiting", wait: "ask", after: "pack", ask: 2345 };
const ASK_INSTALL = { phase: "ship", state: "waiting", wait: "ask", after: "install", ask: 2345 };

test("the reading: a landed board card with an open ask carries the wait it has under it; every other card carries none", () => {
  const c = { id: "c-1", num: 1, owner_role: "Builder", repo: "flight-board" };
  const ev = (o = {}) => ({ phase: "ship", headSha12: "a1b2c3d4e5f6", headSha: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2", signed: ["checker", "security"], onMain: true, at: NOW - 1000, ...o });
  const ctx = { asks: [{ card_id: "c-1", num: 7 }] };
  const read = (e, cc = c, x = ctx) => reading(cc, e, [], {}, { reviewers: undefined }, NOW, x);
  assert.deepEqual([read(ev({ packed: false })).wait, read(ev({ packed: false })).after], ["ask", "pack"]);
  assert.equal(read(ev({ packed: true, installed: false })).after, "install");
  assert.equal(read(ev({ packed: true, installed: true })).after, undefined, "installed: nothing waits under the ask");
  assert.equal(read(ev({ onMain: false, signed: ["checker"] })).after, undefined, "not on main: not landed");
  assert.equal(read(ev({ noInstall: true })).after, undefined, "a landing that asks for no install");
  assert.equal(read(ev({ packed: false }), { ...c, repo: "platform" }).after, undefined, "a product card has no pack");
  assert.equal(read(ev({ packed: false }), c, {}).after, undefined, "no ask: the wait is pack itself and `after` is not set");
  assert.equal(read(ev({ packed: false }), c, {}).wait, "pack");
  assert.equal(read({ ...ev({ packed: false }), phase: "build" }).after, undefined, "only in the ship phases");
});

test("tilePhase and tileAt: an ask over a pack or install wait is drawn at that tile, and nothing else moves", () => {
  assert.equal(tilePhase({ phase: "ship", state: "waiting", wait: "ask", after: "pack" }), "pack");
  assert.equal(tilePhase({ phase: "ship", state: "waiting", wait: "ask", after: "install" }), "install");
  assert.equal(tilePhase({ phase: "ship", state: "waiting", wait: "ask" }), "ship", "an ask on a card that has not landed stays at Land");
  assert.equal(tilePhase({ phase: "ship", state: "waiting", wait: "ask", after: "deploy" }), "ship", "only pack and install");
  assert.equal(tilePhase({ phase: "build", state: "waiting", wait: "ask", after: "pack" }), "build");
  assert.equal(tilePhase({ phase: "ship", state: "working", wait: "ask", after: "pack", working: true }), "ship", "a card being shipped stays at Land");
  const r = { phase: "ship", state: "waiting", wait: "ask", after: "pack" };
  assert.deepEqual(["ship", "pack", "install"].map((p) => tileAt(r, p)), ["done", "ask", "future"]);
  assert.deepEqual(["ship", "pack", "install"].map((p) => tileAt({ ...r, after: "install" }, p)), ["done", "done", "ask"]);
  assert.equal(groupReading([r, r]).tiles.ship, "done");
  assert.equal(groupReading([r, r]).tiles.pack, "ask");
});

test("a landed card with an open ask before its pack: Land green, the ask's red on Pack, and 'Live in' says it waits for the pack", () => {
  const html = draw({}, ASK_PACK);
  assert.match(tile(html, "Land").cls, /^step done\b/, "Land is done, not red");
  const pack = tile(html, "Pack");
  assert.match(pack.cls, /^step waits ask$/, pack.cls);
  assert.doesNotMatch(pack.cls, /unlit|done|waits proc/);
  assert.equal(tile(html, "Install").cls, "step unlit");
  for (const etaLive of [Date.now() + 40 * MIN, Date.now() - 3 * 3600e3, null]) {
    const box = etaBox(draw({ etaLive }, ASK_PACK));
    assert.match(box, /Waits for<\/div><div class="big">pack<\/div>/, box);
    assert.equal(/Live in|data-eta|\bmin\b|due/.test(box), false, box);
  }
});

test("after its pack: Land and Pack are green and the ask's red is on Install", () => {
  const html = draw({}, ASK_INSTALL);
  assert.match(tile(html, "Land").cls, /^step done\b/);
  assert.match(tile(html, "Pack").cls, /^step done\b/);
  const inst = tile(html, "Install");
  assert.equal(inst.cls, "step waits ask");
  assert.match(etaBox(draw({}, ASK_INSTALL)), /Waits for<\/div><div class="big">install<\/div>/);
});

test("draws as before: an ask on a card that has not landed, on a card being shipped, on a product card, on a paused card", () => {
  const notLanded = draw({}, { phase: "ship", state: "waiting", wait: "ask", ask: 2345 });
  assert.doesNotMatch(tile(notLanded, "Land").cls, /^step done\b/, "not landed: Land keeps its ask look");
  assert.match(etaBox(notLanded), /Live in/, "and its 'Live in'");
  const shipping = draw({}, { ...ASK_PACK, state: "working", working: true });
  assert.doesNotMatch(tile(shipping, "Land").cls, /^step done\b/);
  assert.match(etaBox(shipping), /Live in/);
  const product = draw({ repo: "Platform" }, ASK_PACK);
  assert.equal(tile(product, "Pack"), null, "no Pack tile on a product card");
  assert.match(etaBox(product), /Live in/, "a product card keeps its 'Live in' even if a reading said after pack");
  const paused = draw({ status: "paused" }, ASK_PACK);
  assert.equal(/Waits for<\/div>/.test(etaBox(paused)), false, "a paused card gives no 'waits for' box");
});

function group(readings, extra = [{}, {}]) {
  const el = () => ({ innerHTML: "", textContent: "", hidden: false, classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, dataset: {}, setAttribute() {} });
  const document = { documentElement: { getAttribute: () => "store" }, getElementById: el, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, activeElement: null, createRange: () => ({}) };
  const b = loadNames(["groupRow", "initRow", "gates", "enrich", "state"], { document });
  const cards = readings.map((r, k) => ({ id: `c${k}`, num: 1467 + k, name: `Card ${k}`, size: "S", level: "Quick", status: "active", phase: "ship", who: "Release", repo: "flight-board", batch: "g5-thing", branch: `build/${k}`, createdAt: 1_800_000_000_000 + k * 60e3, ...extra[k] }));
  Object.assign(b.state, { initRaw: cards, initiatives: cards.map((i) => b.gates(b.enrich(i))), steps: [], waiting: [], derived: [], messages: [], threads: [] });
  setReadings(b, ...readings.map((r, k) => readingDoc(`c${k}`, r)));
  return b.groupRow("g5-thing", b.state.initiatives).split('<div class="g-rail">')[0];
}

test("a group: cards that landed, one with an open ask, read Land green and 'waits for'; a card not landed keeps the group's Land open", () => {
  const PACK = { phase: "ship", state: "waiting", wait: "pack" };
  const g = group([PACK, ASK_PACK]);
  assert.match(tile(g, "Land").cls, /^step done\b/, "Land done on the group");
  assert.match(g, /Waits for<\/div><div class="big">pack<\/div>/);
  const h = group([ASK_INSTALL, ASK_INSTALL]);
  assert.match(g, /Waits for/);
  assert.match(h, /Waits for<\/div><div class="big">install<\/div>/);
  const notLanded = group([ASK_PACK, { phase: "ship", state: "waiting", wait: "ask", ask: 9 }]);
  assert.doesNotMatch(tile(notLanded, "Land").cls, /^step done\b/);
  assert.equal(/Waits for<\/div>/.test(notLanded), false);
});
