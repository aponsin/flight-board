// #C1477 item 3 (Checker 2's INFOs on #C1475, and Security's): three breaks of the landed card's "Live in" rule that none of the card's own tests caught. (1) shownEta, the number any other
// reader of a card's time gets, drops landWait: a landed card would show "due ~1:20 AM" again. (2) A group counts a closed (done) member as an open card: the group would stop saying what it waits for
// as soon as one card of it has closed. (3) landWait ignores a blocked card: a blocked card would read as waiting for a pack.
import test from "node:test";
import assert from "node:assert/strict";
import { loadNames, readingDoc, setReadings } from "./harness.mjs";

const el = () => ({ innerHTML: "", textContent: "", hidden: false, classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, dataset: {}, setAttribute() {} });
const document = { documentElement: { getAttribute: () => "store" }, getElementById: el, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, activeElement: null, createRange: () => ({}) };
const PACK = { phase: "ship", state: "waiting", wait: "pack" };
function board(readings, extra = []) {
  const b = loadNames(["groupRow", "initRow", "gates", "enrich", "state", "shownEta", "landWait"], { document });
  const cards = readings.map((r, k) => ({ id: `c${k}`, num: 1467 + k, name: `Card ${k}`, size: "S", level: "Quick", status: "active", phase: "ship", who: "Release", repo: "flight-board", batch: "g5-thing", branch: `build/${k}`, createdAt: 1_800_000_000_000 + k * 60e3, etaLive: Date.now() + 90 * 60e3, ...extra[k] }));
  Object.assign(b.state, { initRaw: cards, initiatives: cards.map((i) => b.gates(b.enrich(i))), steps: [], waiting: [], derived: [], messages: [], threads: [] });
  setReadings(b, ...readings.map((r, k) => readingDoc(`c${k}`, r)));
  return b;
}

test("shownEta gives no time to a landed card waiting for its pack or install (the box is not the only reader)", () => {
  const b = board([PACK]);
  const card = b.state.initiatives[0];
  assert.equal(b.landWait(card), "pack");
  assert.equal(b.shownEta(card), null, "no time: it is the owner's wait");
  const notLanded = board([{ phase: "ship", state: "waiting", wait: "land" }]);
  assert.notEqual(notLanded.shownEta(notLanded.state.initiatives[0]), null, "a card not landed keeps its time");
});

test("a closed member is not an open card: a group whose open cards all wait still says what it waits for", () => {
  const b = board([PACK, { phase: "live", state: "done", wait: null }], [{}, { status: "done" }]);
  const html = b.groupRow("g5-thing", b.state.initiatives).split('<div class="g-rail">')[0];
  assert.match(html, /Waits for<\/div><div class="big">pack<\/div>/, "the closed member does not count against it");
  const dropped = board([PACK, { phase: "build", state: "waiting", wait: "turn" }], [{}, { dropped: 1 }]);
  assert.match(dropped.groupRow("g5-thing", dropped.state.initiatives).split('<div class="g-rail">')[0], /Waits for/, "nor does a dropped one");
});

test("a blocked landed card reads as no 'waits for': it is blocked, not queued for a pack", () => {
  const b = board([PACK], [{ status: "blocked" }]);
  assert.equal(b.landWait(b.state.initiatives[0]), null);
  const paused = board([PACK], [{ status: "paused" }]);
  assert.equal(paused.landWait(paused.state.initiatives[0]), null);
  const open = board([PACK]);
  assert.equal(open.landWait(open.state.initiatives[0]), "pack", "the same card, not blocked");
});
