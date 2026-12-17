// #C1462: the owner saw #T2327's conversation twice under Needs you: once as its own ask and again as a "Reply to" row, both drawing
// the same thread and its click ask. A thread listed by its ask gets no second row.
import test from "node:test";
import assert from "node:assert/strict";
import { loadNames } from "./harness.mjs";

const NOW = Date.now();
const names = () => loadNames(["youItems", "youCount", "askHtml", "threadRow", "waitsOn"]);
const ASK = { id: "t300", kind: "answer", since: NOW - 5000, text: "Here is the answer", from: "Manager" };
const CLICK = { id: "t200", kind: "action", since: NOW - 1000, text: "Clean up the old folders", from: "Manager", steps: ["Open the board"], thread: "t300" };
const setup = (waiting) => {
  const b = names();
  b.state.messages = [{ id: "m1", thread: "t300", from: "Manager", text: "MESSAGE-ONCE", at: NOW - 4000 }];
  b.state.threads = [{ id: "t300", num: 2327, title: "the thread" }];
  b.state.waiting = waiting;
  return b;
};
// What Needs you draws, as renderWaiting does: the ask rows, then the thread rows.
const draw = (b) => { const y = b.youItems(NOW, ""); return y.asks.map((w) => b.askHtml(w, new Set())).join("") + y.answered.map((id) => b.threadRow(id, NOW)).join(""); };
const count = (html, what) => html.split(what).length - 1;

test("an ask with a click in its own thread is one item under Needs you, and its messages are drawn once", () => {
  const b = setup([ASK, CLICK]);
  const y = b.youItems(NOW, "");
  assert.deepEqual([...y.asks.map((w) => w.id)], ["t300"]);
  assert.deepEqual([...y.answered], [], "no second row for the same thread");
  const html = draw(b);
  assert.equal(count(html, "MESSAGE-ONCE"), 1);
  assert.equal(count(html, "Clean up the old folders"), 1, "the click is drawn once, inside the thread");
  assert.doesNotMatch(html, /Reply to: /);
  assert.equal(b.youCount(NOW, ""), 1);
});

test("the 12-17 shape: an answered Decision whose thread holds an open Terminal click is drawn once", () => {
  const decided = { id: "t300", kind: "decision", since: NOW - 5000, text: "Build the cutoff now?", from: "Manager", response: { status: "chosen", at: NOW - 4500 } };
  const b = setup([decided, CLICK]);
  assert.equal(count(draw(b), "MESSAGE-ONCE"), 1);
  assert.doesNotMatch(draw(b), /Reply to: /);
});

test("when the thread's ask is not listed here (Later, or no ask), the click still has its row", () => {
  for (const [why, waiting] of [["the ask waits on Later", [{ ...ASK, kind: "later" }, CLICK]], ["the thread has no ask", [CLICK]]]) {
    const b = setup(waiting);
    const y = b.youItems(NOW, "");
    assert.deepEqual([...y.asks.map((w) => w.id)], [], why);
    assert.deepEqual([...y.answered], ["t300"], why);
    assert.equal(count(draw(b), "MESSAGE-ONCE"), 1, why);
  }
});
