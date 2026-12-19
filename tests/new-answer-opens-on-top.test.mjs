// #C1471 (the owner, #T2338: he is missing answers): when Manager's answer arrives in a thread of his, the thread opens, whatever fold it had (it folds each time he posts in it), and goes to the top of
// "Your queue", above the asks, newest answer first. It leaves the top once he folds it, replies, acks or closes it. A second answer opens it again. And while he is typing in a box, or has a draft in one,
// an answer anywhere moves nothing: no thread opens, shuts or changes place, and the page does not scroll. Run in Chrome as the owner sees it (tests/helpers/real-browser.mjs; the same fictional data stand-in
// as tests/real-browser-board.test.mjs), at laptop and phone width. No Chrome, Chromium or Edge: it says so and skips (BOARD_REQUIRE_BROWSER=1 makes that a failure).
import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { findBrowser, startBrowser } from "./helpers/real-browser.mjs";

const binary = findBrowser();
if (!binary && process.env.BOARD_REQUIRE_BROWSER) throw new Error("BOARD_REQUIRE_BROWSER is set but no Chrome, Chromium or Edge was found (BOARD_TEST_BROWSER names one)");
const SKIP = binary ? false : "no Chrome, Chromium or Edge found: the real-browser test of new answers did not run (BOARD_TEST_BROWSER names a binary)";

const NOW = Date.now();
const ago = (s) => NOW - s * 1000;
const threads = [{ id: "t-100", num: 2341, title: "first thread" }, { id: "t-200", num: 2342, title: "second thread" }, { id: "t-300", num: 2343, title: "third thread" }];
// Each thread ends on the owner's own word, so it waits on the team: it is not in Needs you until an answer arrives.
const base = [
  ...threads.map((t, i) => ({ id: `o${i}`, thread: t.id, from: "Owner", text: `my question ${t.title}`, at: ago(60) })),
];
const ask = { id: "t900", kind: "action", since: ago(5), text: "An ask of his own", from: "Manager", steps: Array.from({ length: 30 }, (_, i) => `Step ${i + 1}: open the board`) };
const ask2 = { id: "t901", kind: "action", since: ago(4), text: "A second click", from: "Manager", steps: ["Look at the page"] };
const seed = { threads, messages: base, waiting: [ask] };

// What the owner sees at the top of Needs you: each row's data-id in the order drawn, and each one's fold.
const order = (page) => page.eval(`[...document.querySelectorAll("#waiting > details[data-id]")].map(d=>d.dataset.id)`);
const isOpen = (page, id) => page.eval(`(()=>{const d=document.querySelector('#waiting details[data-id="${id}"]');return d?d.open:null})()`);
const answer = (n, thread, at, text = `answer ${n}`) => ({ id: `a${n}`, thread, from: "Manager", text, at });
const feedMessages = (page, list) => page.feed("messages", [...base, ...list]);
const askAt = async (page) => (await order(page)).indexOf("t900");

describe("a new answer in a thread of his", { skip: SKIP, timeout: 180000 }, () => {
  let browser;
  before(async () => { browser = await startBrowser({ binary }); });
  after(async () => { await browser?.close(); });

  for (const [name, width, height] of [["laptop", 1280, 900], ["phone", 390, 844]]) {
    test(`${name} width: it opens and goes first, newest first, leaves when he folds, replies or acks; a second answer opens it again`, async () => {
      const page = await browser.open({ width, height, seed });
      await page.waitFor(`document.querySelector('#waiting details[data-id="t900"]')`, "the first draw");
      assert.deepEqual((await order(page)).filter((id) => id.startsWith("th-")), [], "no thread waits on him yet");

      // 1. he posts in the thread (it folds, as it does when he sends), and the answer arrives: open, and above the ask.
      await page.eval(`markSending("t-100")`);
      const a1 = Date.now() + 50;
      await feedMessages(page, [answer(1, "t-100", a1)]);
      await page.waitFor(`document.querySelector('#waiting details[data-id="th-t-100"]')`, "the answer's thread in Needs you");
      assert.equal(await isOpen(page, "th-t-100"), true, "the answer opens the thread he had folded");
      const o1 = await order(page);
      assert.equal(o1[0], "th-t-100", "and it is first");
      assert.equal(await page.eval(`window.scrollY`), 0, "the page stays at the top (Designer's F1)");
      assert.ok(await page.eval(`(()=>{const r=document.querySelector('#waiting details[data-id="th-t-100"]').getBoundingClientRect();return r.top>=0&&r.top<window.innerHeight})()`), "and the new answer is in sight");
      assert.ok(o1.indexOf("th-t-100") < o1.indexOf("t900"), "above his ask");

      // 2. he folds it: it stays folded through redraws, and it leaves the top.
      await page.click(`#waiting details[data-id="th-t-100"] > summary`);
      await page.waitFor(`document.querySelector('#waiting details[data-id="th-t-100"]').open === false`, "the fold");
      await page.feed("waiting", [{ ...ask, text: "An ask of his own, edited" }]);
      await page.waitFor(`document.body.innerText.includes("edited")`, "a redraw");
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(await isOpen(page, "th-t-100"), false, "folded by him, it stays folded through a redraw");
      assert.ok((await order(page)).indexOf("th-t-100") > (await askAt(page)), "and it has left the top, below his ask");

      // 3. a second answer opens it again, first.
      const a2 = Date.now() + 100;
      await feedMessages(page, [answer(1, "t-100", a1), answer(2, "t-100", a2)]);
      await page.waitFor(`document.querySelector('#waiting details[data-id="th-t-100"]').open === true`, "the second answer to open it");
      assert.equal((await order(page))[0], "th-t-100", "first again");

      // 4. two answered threads: the newer answer first.
      const a3 = Date.now() + 200, a4 = Date.now() + 300;
      await feedMessages(page, [answer(1, "t-100", a1), answer(2, "t-100", a2), answer(3, "t-200", a3), answer(4, "t-300", a4)]);
      await page.waitFor(`document.querySelector('#waiting details[data-id="th-t-300"]')&&document.querySelector('#waiting details[data-id="th-t-200"]')`, "both threads");
      assert.deepEqual((await order(page)).slice(0, 3), ["th-t-300", "th-t-200", "th-t-100"], "the newest answer first");
      assert.ok((await order(page)).indexOf("th-t-100") < (await askAt(page)), "all above his ask");
      for (const id of ["th-t-100", "th-t-200", "th-t-300"]) assert.equal(await isOpen(page, id), true, `${id} is open`);
      assert.equal(await page.eval(`window.scrollY`), 0, "still at the top with two new answers");
      assert.ok(await page.eval(`document.querySelector('#waiting details[data-id="th-t-300"]').getBoundingClientRect().top>=0`), "the newest answer is not above the screen");

      // 5. he replies in one (the send folds it, his own word is then the newest): it leaves the top; the others stay.
      await page.eval(`markSending("t-300")`);
      const mine = { id: "o9", thread: "t-300", from: "Owner", text: "thanks, one more thing", at: Date.now() + 300 };
      await feedMessages(page, [answer(1, "t-100", a1), answer(2, "t-100", a2), answer(3, "t-200", a3), answer(4, "t-300", a4), mine]);
      await page.feed("waiting", [{ ...ask, text: "An ask of his own, edited again" }]);
      await page.waitFor(`document.body.innerText.includes("edited again")`, "a redraw");
      const o5 = await order(page);
      assert.deepEqual(o5.slice(0, 2), ["th-t-200", "th-t-100"], "the two still unread stay first");
      assert.ok(o5.indexOf("th-t-300") > (await askAt(page)), "the one he replied in has left the top");

      // 6. an ask of his with a new answer in its own thread follows the same rules. His only click moved up: no "Your queue" line is left with nothing under it.
      const all6 = [answer(1, "t-100", a1), answer(2, "t-100", a2), answer(3, "t-200", a3), answer(4, "t-300", a4), mine];
      await feedMessages(page, [...all6, answer(5, "t900", Date.now() + 400)]);
      await page.waitFor(`(()=>{const d=document.querySelector('#waiting > details[data-id]');return d&&d.dataset.id==="t900"})()`, "the ask with an answer to go first");
      assert.equal((await order(page))[0], "t900", "an ask with a new answer in its thread goes first");
      assert.equal(await page.eval(`document.getElementById("queue-h")`), null, "his only click went up: no queue line is left with nothing under it");
      // Two clicks, one moved up: the line counts the one under it, and says no order for one.
      await page.feed("waiting", [ask, ask2]);
      await page.waitFor(`document.body.innerText.includes("A second click")`, "the second click");
      assert.equal((await order(page))[0], "t900");
      assert.equal(await page.eval(`document.getElementById("queue-h").innerText.trim()`), "Your queue · 1 to do", "the line matches the one row under it");
      assert.ok(await page.eval(`document.getElementById("queue-h").compareDocumentPosition(document.querySelector('#waiting details[data-id="t901"]'))&Node.DOCUMENT_POSITION_FOLLOWING`), "and that row follows it");

      assert.deepEqual(page.problems, [], "the page logged no errors");
      await page.close();
    });


    test(`${name} width: an answer he never saw is not read by his Send, a failed send reads nothing, and a fast clock changes nothing (Checker 2's F1-F3)`, async () => {
      const page = await browser.open({ width, height, seed });
      await page.waitFor(`document.querySelector('#waiting details[data-id="t900"]')`, "the first draw");
      await page.eval(`markSending("t-100")`);
      const a1 = Date.now();
      await feedMessages(page, [answer(1, "t-100", a1)]);
      await page.waitFor(`document.querySelector('#waiting details[data-id="th-t-100"]')&&document.querySelector('#waiting details[data-id="th-t-100"]').open`, "the answer drawn open");
      await new Promise((r) => setTimeout(r, 60));
      // He types without a pause, so the page holds its redraw; the second answer lands, and is never drawn.
      await page.eval(`(()=>{const x=document.querySelector('#waiting details[data-id="th-t-100"] textarea');x.focus();x.value="typing";x.dispatchEvent(new Event("input",{bubbles:true}))})()`);
      const a2 = Date.now() + 200;
      await feedMessages(page, [answer(1, "t-100", a1), answer(2, "t-100", a2)]);
      await page.waitFor(`threadOf("t-100").some(m=>m.text==="answer 2")`, "the second answer in the data");
      assert.equal(await page.eval(`document.body.innerText.includes("answer 2")`), false, "it was not on screen");
      // He presses Send (the page's own mark), and the write goes: the thread is read up to what he saw, not the answer he did not.
      await page.eval(`markSending("t-100");applySending(Date.now()+SENDING_MAX+1)`);
      assert.equal(await page.eval(`newReplies("t-100").length`), 1, "the answer he never saw is still new");
      assert.equal(await page.eval(`seenAt("t-100")`), a1, "read up to the newest word drawn, not up to the send");

      // A send that fails (clearSending with reopen) reads nothing.
      const b = await browser.open({ width, height, seed });
      await b.waitFor(`document.querySelector('#waiting details[data-id="t900"]')`, "the first draw");
      await b.eval(`markSending("t-200")`);
      await b.feed("messages", [...base, answer(1, "t-200", Date.now())]);
      await b.waitFor(`document.querySelector('#waiting details[data-id="th-t-200"]')&&document.querySelector('#waiting details[data-id="th-t-200"]').open`, "the answer drawn");
      await new Promise((r) => setTimeout(r, 60));
      await b.eval(`markSending("t-200");clearSending("t-200", true)`);
      assert.equal(await b.eval(`newReplies("t-200").length`), 1, "a failed send leaves the answer new");
      await b.waitFor(`document.querySelector('#waiting details[data-id="th-t-200"]').open === true`, "the thread open again");
      assert.equal((await order(b))[0], "th-t-200", "and on top");
      await b.close();

      // A device clock 30 s fast: the send time is far past the answer, and the answer is still a new one if it was not drawn; read only to a drawn word's own time.
      assert.ok(await page.eval(`seenAt("t-100")`) <= a1 + 1, "the read mark never runs ahead of the words");
      assert.deepEqual(page.problems, [], "the page logged no errors");
      await page.close();
    });

    test(`${name} width: busy means a box with focus, or a box with a draft he has left; only Needs you opens fresh answers (Checker 2's INFOs)`, async () => {
      const page = await browser.open({ width, height, seed });
      await page.waitFor(`document.querySelector('#waiting details[data-id="t900"]')`, "the first draw");
      await page.eval(`markSending("t-100")`);
      await feedMessages(page, [answer(1, "t-100", Date.now() + 50)]);
      await page.waitFor(`document.querySelector('#waiting details[data-id="th-t-100"]')`, "the answer drawn");
      const box = `document.querySelector('#waiting details[data-id="th-t-100"] textarea')`;
      assert.equal(await page.eval(`busyNow()`), false, "nothing in a box: not busy");
      assert.equal(await page.eval(`(()=>{${box}.focus();return busyNow()})()`), true, "focus in an empty box is busy");
      assert.equal(await page.eval(`(()=>{const x=${box};x.value="a draft";x.blur();return document.activeElement===x?"focused":busyNow()})()`), true, "a draft in a box he has left is busy");
      assert.equal(await page.eval(`(()=>{${box}.value="";return busyNow()})()`), false, "empty and unfocused: not busy");
      assert.equal(await page.eval(`(()=>{folds.delete("t-100");freshOpened.delete("t-100");const div=document.createElement("div");div.id="elsewhere";div.appendChild(document.querySelector('#waiting details[data-id="th-t-100"]').cloneNode(true));restoreFolds(div,new Set());return folds.has("t-100")})()`), false, "restoreFolds on another list opens nothing and records nothing");
      assert.deepEqual(page.problems, [], "the page logged no errors");
      await page.close();
    });

    test(`${name} width: a failed send reads nothing (the fold the send makes is not his reading), a held row is read only to what was drawn, a thread he opens by hand is read (Checker 2 F2, F4, F5)`, async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const page = await browser.open({ width, height, seed });
      await page.waitFor(`document.querySelector('#waiting details[data-id="t900"]')`, "the first draw");
      await page.eval(`markSending("t-100");markSending("t-200")`);
      const a1 = Date.now(), a3 = Date.now() + 10;
      await feedMessages(page, [answer(1, "t-100", a1), answer(3, "t-200", a3)]);
      await page.waitFor(`document.querySelector('#waiting details[data-id="th-t-100"]')&&document.querySelector('#waiting details[data-id="th-t-200"]')`, "both answers");
      await sleep(80);
      // F2: the send folds the row (a toggle event of its own); the save then fails, some time after.
      for (const wait of [0, 50, 500]) {
        await page.eval(`markSending("t-100")`);
        await sleep(wait + 60);
        await page.eval(`clearSending("t-100", true)`);
        assert.equal(await page.eval(`newReplies("t-100").length`), 1, `a send that failed ${wait} ms on read nothing`);
        await page.waitFor(`document.querySelector('#waiting details[data-id="th-t-100"]')&&document.querySelector('#waiting details[data-id="th-t-100"]').open===true`, "the thread back");
        assert.ok((await order(page)).slice(0, 2).includes("th-t-100"), "and on top");
      }
      // The read mark never goes back.
      const seen = await page.eval(`(()=>{markThreadSeen("t-999",Date.now(),Date.now()+5000);const a=seenAt("t-999");markThreadSeen("t-999",Date.now(),Date.now()+1000);return [a,seenAt("t-999")]})()`);
      assert.equal(seen[1], seen[0], "a read mark never goes back");

      // F4: text selected in the row holds it, so a second answer is not drawn; folding it reads only what was drawn.
      await page.eval(`(()=>{const t=document.querySelector('#waiting details[data-id="th-t-100"] .t-text');const r=document.createRange();r.selectNodeContents(t);const s=getSelection();s.removeAllRanges();s.addRange(r)})()`);
      const a2 = Date.now() + 100;
      await feedMessages(page, [answer(1, "t-100", a1), answer(2, "t-100", a2), answer(3, "t-200", a3)]);
      await page.waitFor(`threadOf("t-100").some(m=>m.text==="answer 2")`, "the second answer in the data");
      await sleep(400);
      assert.equal(await page.eval(`document.querySelector('#waiting details[data-id="th-t-100"]').innerText.includes("answer 2")`), false, "it was not drawn: the row is held for the selection");
      await page.eval(`document.querySelector('#waiting details[data-id="th-t-100"]').open=false`);
      await sleep(150);
      await page.eval(`getSelection().removeAllRanges()`);
      assert.equal(await page.eval(`newReplies("t-100").some(m=>m.text==="answer 2")`), true, "the answer he never saw is still new after the fold");

      await page.waitFor(`document.querySelector('#waiting details[data-id="th-t-100"]').textContent.includes("answer 2")`, "the held row drawn once the selection is gone");
      // F5: a thread the page left shut (he has a draft in another box), opened by hand, read and folded before any redraw: read.
      await page.eval(`(()=>{const x=document.querySelector('#waiting details[data-id="th-t-200"] textarea');x.focus();x.value="drafting";x.dispatchEvent(new Event("input",{bubbles:true}))})()`);
      await page.eval(`document.querySelector('#waiting details[data-id="th-t-100"]').open=true`);
      await sleep(100);
      await page.eval(`document.querySelector('#waiting details[data-id="th-t-100"]').open=false`);
      await sleep(150);
      assert.equal(await page.eval(`newReplies("t-100").length`), 0, "opened by hand and folded: read, whatever the draws did");
      assert.deepEqual(page.problems, [], "the page logged no errors");
      await page.close();
    });

    test(`${name} width: right after the rows move, a press on an option is not taken; later it is (Security R1)`, async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const decide = (id, since) => ({ id, kind: "decision", since: ago(since), text: `Which way ${id}?`, from: "Manager", options: [{ key: "A", label: "Yes" }, { key: "B", label: "No" }] });
      const page = await browser.open({ width, height, seed: { threads, messages: base, waiting: [decide("t910", 6), decide("t911", 5)] } });
      await page.waitFor(`document.querySelector('#waiting details[data-id="t911"]')`, "the first draw");
      await page.eval(`window.__presses = 0; document.addEventListener("click", (e) => { if (e.target.closest && e.target.closest("#waiting button.opt")) window.__presses++; })`);
      await page.eval(`markSending("t-100")`);
      await sleep(200);
      await feedMessages(page, [answer(1, "t-100", Date.now())]);
      await page.waitFor(`document.querySelector('#waiting details[data-id="th-t-100"]')`, "the answer drawn, above the asks");
      await page.eval(`document.querySelector('#waiting details[data-id="t910"] button.opt').click()`);
      assert.equal(await page.eval(`window.__presses`), 0, "a press right after the rows moved is not taken");
      await sleep(900);
      await page.eval(`document.querySelector('#waiting details[data-id="t910"] button.opt').click()`);
      assert.equal(await page.eval(`window.__presses`), 1, "a press a moment later is");
      await page.close();
    });

    test(`${name} width: with a box in use at the top of the page a redraw still holds the row in place; with none it stays at the top (Security's survivor)`, async () => {
      const page = await browser.open({ width, height, seed });
      await page.waitFor(`document.querySelector('#waiting details[data-id="t900"]')`, "the first draw");
      await page.eval(`document.body.style.minHeight="4000px"`);
      const grow = `anchored(()=>{const d=document.createElement("div");d.style.height="300px";d.className="spacer1471";const w=document.getElementById("waiting");w.insertBefore(d,w.firstChild)})`;
      await page.eval(`window.scrollTo(0,0)`);
      await page.eval(grow);
      assert.equal(await page.eval(`window.scrollY`), 0, "nothing in use, at the top: the page stays at the top");
      await page.eval(`document.querySelectorAll(".spacer1471").forEach(d=>d.remove());window.scrollTo(0,0)`);
      await page.eval(`(()=>{const x=[...document.querySelectorAll('#waiting textarea')].find(t=>t.offsetParent);x.focus()})()`);
      await page.eval(grow);
      assert.ok(await page.eval(`window.scrollY`) >= 250, "a box in use: the row he is at keeps its place on screen");
      await page.close();
    });

    test(`${name} width: while he types, or has a draft, an answer anywhere moves nothing; it moves once he is done`, async () => {
      const page = await browser.open({ width, height, seed });
      await page.waitFor(`document.querySelector('#waiting details[data-id="t900"]')`, "the first draw");
      await page.eval(`markSending("t-100");markSending("t-200");markSending("t-300")`);
      const a1 = Date.now() + 50, a2 = Date.now() + 100;
      await feedMessages(page, [answer(1, "t-100", a1), answer(2, "t-200", a2)]);
      await page.waitFor(`document.querySelector('#waiting details[data-id="th-t-100"]')&&document.querySelector('#waiting details[data-id="th-t-200"]')`, "both answers");
      assert.deepEqual((await order(page)).slice(0, 2), ["th-t-200", "th-t-100"]);
      // He has shut his own ask.
      await page.click(`#waiting details[data-id="t900"] > summary`);
      await page.waitFor(`document.querySelector('#waiting details[data-id="t900"]').open === false`, "his ask to shut");
      await page.waitFor(`folds.get("t900") === false`, "the page to take his fold");

      // He starts writing in the first thread, and has not sent it.
      await page.eval(`(()=>{const x=document.querySelector('#waiting details[data-id="th-t-100"] textarea');x.focus();x.value="half a reply";x.dispatchEvent(new Event("input",{bubbles:true}))})()`);
      const before = await order(page), y = await page.eval(`window.scrollTo(0, 40), window.scrollY`);
      const opens = await page.eval(`[...document.querySelectorAll("#waiting > details[data-id]")].map(d=>d.open)`);

      // An answer arrives in a thread of his that is not on top: nothing moves, nothing opens, the page does not scroll, his words stay.
      // (The board already waits while he types; once he has paused longer than that, it draws with his draft kept, and that is the draw this checks.)
      await page.feed("waiting", [{ ...ask, text: "An ask of his own, edited while he writes" }]);
      await feedMessages(page, [answer(1, "t-100", a1), answer(2, "t-200", a2), answer(3, "t-300", Date.now() + 150), answer(4, "t900", Date.now() + 170)]);
      await page.waitFor(`document.body.innerText.includes("edited while he writes")&&threadOf("t-300").some(m=>m.text==="answer 3")&&threadOf("t900").some(m=>m.text==="answer 4")`, "the draw that carries the third answer", 8000);
      assert.deepEqual((await order(page)).filter((id) => before.includes(id)), before, "no row changed place");
      assert.ok((await order(page)).indexOf("th-t-300") > (await askAt(page)), "the new answer waits below, out of the way");
      assert.deepEqual((await page.eval(`[...document.querySelectorAll("#waiting > details[data-id]")].map(d=>d.open)`)).slice(0, opens.length), opens, "no row opened or shut");
      assert.equal(await page.eval(`window.scrollY`), y, "the page did not move");
      assert.equal(await page.eval(`document.querySelector('#waiting details[data-id="th-t-100"] textarea').value`), "half a reply", "his words are still there");
      assert.notEqual(await isOpen(page, "th-t-300"), true, "the third thread is not opened under him");

      // He sends it (read) / empties the box and leaves it: the answer takes its place.
      await page.eval(`(()=>{const x=document.querySelector('#waiting details[data-id="th-t-100"] textarea');x.value="";x.dispatchEvent(new Event("input",{bubbles:true}));x.blur()})()`);
      await page.waitFor(`document.querySelector('#waiting details[data-id="th-t-300"]')&&document.querySelector('#waiting details[data-id="th-t-300"]').open===true`, "the answer to open once he is done");
      assert.deepEqual((await order(page)).slice(0, 2), ["t900", "th-t-300"], "and go first, newest first (his shut ask included: the answer was not read while he wrote)");
      assert.equal(await isOpen(page, "t900"), true, "his shut ask opens for its answer");

      assert.deepEqual(page.problems, [], "the page logged no errors");
      await page.close();
    });
  }
});
