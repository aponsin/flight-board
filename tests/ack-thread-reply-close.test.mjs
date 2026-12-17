// #C1463: the owner could not act on ACK items: no reply box in a thread holding a click, and no Close for a called-off ask unless it was
// opened (a redraw leaves a thread's click shut). Every thread of his keeps its box; a called-off ask keeps its Close under its row.
import test from "node:test";
import assert from "node:assert/strict";
import { loadNames } from "./harness.mjs";

const NOW = Date.now();
const CLICK = { id: "t200", kind: "action", since: NOW - 1000, text: "Set up the cutoff", from: "Manager", steps: ["Open the board"], thread: "t-100" };
const CALLED_OFF = { ...CLICK, outdated: { by: "Manager", reason: "replaced" } };
const setup = (click, messages = [{ id: "m1", thread: "t-100", from: "Manager", text: "Sorry, both are on me", at: NOW - 4000 }]) => {
  const b = loadNames(["threadHtml", "askHtml"]);
  b.state.messages = messages;
  b.state.threads = [{ id: "t-100", num: 2331, title: "why twice" }];
  b.state.waiting = [click];
  return b;
};
const BOX = /data-tsend="t-100"/, ENDS = /data-tack="t-100"|data-tclose="t-100"/;
// The part of a called-off ask that stays in sight with its row shut.
const afterFold = (html) => html.slice(html.lastIndexOf("</details>"));

test("a thread with a live click keeps its reply box, and no Ack or Close beside the click's Done", () => {
  const html = setup(CLICK).threadHtml("t-100", "panel", { acts: true });
  assert.match(html, BOX);
  assert.match(html, /<textarea/);
  assert.doesNotMatch(html, ENDS);
});

test("a called-off click holds nothing back: the thread has its box and its Ack", () => {
  const html = setup(CALLED_OFF).threadHtml("t-100", "panel", { acts: true });
  assert.match(html, BOX);
  assert.match(html, ENDS);
});

test("a called-off ask's Close is under its row, outside the fold, once and only until it is answered", () => {
  const b = setup(CALLED_OFF);
  const html = b.askHtml(CALLED_OFF, new Set());
  assert.equal(html.split('data-act="done" data-id="t200"').length - 1, 1);
  assert.match(afterFold(html), /data-act="done" data-id="t200">Close<\/button>/);
  assert.match(afterFold(html), /id="msg-t200"/);
  assert.match(b.threadHtml("t-100", "panel", { acts: true }), /data-act="done" data-id="t200">Close/);
  const answered = { ...CALLED_OFF, response: { status: "done", at: NOW - 500 } };
  assert.doesNotMatch(setup(answered).askHtml(answered, new Set()), /data-act="done"/);
  assert.doesNotMatch(b.askHtml(CLICK, new Set()), /od-close/, "a live ask has no extra button");
});

test("a called-off ask with words under it has a box to reply in", () => {
  const own = { ...CALLED_OFF, thread: undefined };
  const b = setup(own, [{ id: "m2", thread: "t200", from: "Manager", text: "called off", at: NOW - 4000 }]);
  assert.match(b.askHtml(own, new Set()), /data-tsend="t200"/);
});
