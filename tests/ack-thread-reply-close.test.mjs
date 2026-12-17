// #C1463: the owner could not act on ACK items: no reply box in a thread holding a click, and no Close for a called-off ask unless it was
// opened (a redraw left a thread's click shut). Every thread of his keeps its box, and asks and Needs you threads are drawn open.
import test from "node:test";
import assert from "node:assert/strict";
import { loadNames } from "./harness.mjs";

const NOW = Date.now();
const CLICK = { id: "t200", kind: "action", since: NOW - 1000, text: "Set up the cutoff", from: "Manager", steps: ["Open the board"], thread: "t-100" };
const CALLED_OFF = { ...CLICK, outdated: { by: "Manager", reason: "replaced" } };
const setup = (click, messages = [{ id: "m1", thread: "t-100", from: "Manager", text: "Sorry, both are on me", at: NOW - 4000 }]) => {
  const b = loadNames(["threadHtml", "askHtml", "threadRow"]);
  b.state.messages = messages;
  b.state.threads = [{ id: "t-100", num: 2331, title: "why twice" }];
  b.state.waiting = [click];
  return b;
};
const BOX = /data-tsend="t-100"/, ENDS = /data-tack="t-100"|data-tclose="t-100"/;
// Designer F1, F2 on 0381ae26: one green answer and one box in a thread that holds a click.
const boxes = (html) => (html.match(/<textarea/g) || []).length;
const greens = (html) => (html.match(/<button type="button" class="ok" data-(?:act="(?:done|ack)"|tack=|tclose=)/g) || []).length;

test("a thread with a live click has one box, the click's note, and one green answer, its Done", () => {
  const html = setup(CLICK).threadHtml("t-100", "panel", { acts: true });
  assert.match(html, /id="note-t200"/);
  assert.doesNotMatch(html, BOX);
  assert.doesNotMatch(html, ENDS);
  assert.equal(boxes(html), 1);
  assert.equal(greens(html), 1);
});

test("a called-off click leaves its Close as the one green answer and the thread's box as the one box", () => {
  const html = setup(CALLED_OFF).threadHtml("t-100", "panel", { acts: true });
  assert.match(html, BOX);
  assert.doesNotMatch(html, ENDS);
  assert.equal(boxes(html), 1);
  assert.equal(greens(html), 1);
  const closed = setup({ ...CALLED_OFF, response: { status: "done", at: NOW - 500 } }).threadHtml("t-100", "panel", { acts: true });
  assert.match(closed, ENDS, "the thread's Ack is back once it is closed");
  assert.match(closed, BOX);
});

test("a called-off click with words of its own adds no second box inside the thread", () => {
  const b = setup(CALLED_OFF);
  b.state.messages.push({ id: "m3", thread: "t200", from: "Manager", text: "called off", at: NOW - 3000 });
  assert.equal(boxes(b.threadHtml("t-100", "panel", { acts: true })), 1);
});

// The owner's 12-17 rule: no click to see an ask's steps, buttons or box.
const OPEN = /<details class="w-item[^"]*" data-id="[^"]+" open data-open>/;

test("an ask is drawn open with its steps, its buttons and its box in sight", () => {
  const b = setup(CLICK);
  const html = b.askHtml(CLICK, new Set());
  assert.match(html, OPEN);
  assert.match(html, /<li>Open the board<\/li>/);
  assert.match(html, /data-act="done" data-id="t200">Done<\/button>/);
  assert.match(html, /id="note-t200"/);
});

test("a called-off ask is drawn open with its one Close, and no more once answered", () => {
  const b = setup(CALLED_OFF);
  const html = b.askHtml(CALLED_OFF, new Set());
  assert.match(html, OPEN);
  assert.equal(html.split('data-act="done" data-id="t200"').length - 1, 1);
  assert.match(html, /data-act="done" data-id="t200">Close<\/button>/);
  const answered = { ...CALLED_OFF, response: { status: "done", at: NOW - 500 } };
  assert.doesNotMatch(setup(answered).askHtml(answered, new Set()), /data-act="done"/);
});

test("a thread row under Needs you is drawn open with its box; one waiting on the team stays folded", () => {
  const you = setup(CLICK).threadRow("t-100", NOW);
  assert.match(you, /<details class="w-item" data-id="th-t-100" open data-open>/);
  assert.match(you, /id="note-t200"/);
  const b = setup(CLICK, [{ id: "m1", thread: "t-100", from: "Owner", text: "and now ?", at: NOW - 4000 }]);
  b.state.waiting = [];
  assert.match(b.threadRow("t-100", NOW), /<details class="w-item" data-id="th-t-100"><summary/);
});

test("a redraw keeps a fresh row open, and keeps one the owner shut", () => {
  const b = loadNames(["restoreFolds", "folds"]);
  const row = (id, attr) => ({ dataset: { id }, open: true, hasAttribute: (a) => attr && a === "data-open" });
  const fresh = row("t200", true), plain = row("t201", false), shut = row("t202", true);
  b.folds.set("t202", false);
  b.restoreFolds({ querySelectorAll: () => [fresh, plain, shut] }, new Set());
  assert.equal(fresh.open, true);
  assert.equal(plain.open, false, "a row not drawn open and not left open is shut");
  assert.equal(shut.open, false);
});

test("a called-off ask with words under it has a box to reply in", () => {
  const own = { ...CALLED_OFF, thread: undefined };
  const b = setup(own, [{ id: "m2", thread: "t200", from: "Manager", text: "called off", at: NOW - 4000 }]);
  assert.match(b.askHtml(own, new Set()), /data-tsend="t200"/);
});
