// #C1465: the board page in a real browser, redraws included. On 2026-12-17 the owner found asks inside his threads shut, with their steps, buttons and reply box
// hidden. #C1317 (11-19) wrote those asks open, but restoreFolds shut them on the next redraw; its tests read the HTML as first drawn, and the board's other tests load
// the page's functions into a vm (tests/harness.mjs), where no <details> ever opens, shuts or toggles. Here the built page runs in Chrome (tests/helpers/real-browser.mjs,
// no dependency), is fed fictional data through the stand-in for window.claude, and is looked at as the owner sees it: what is open, what has a size on screen.
// It runs at laptop and phone width. No Chrome, Chromium or Edge on the machine: it says so and skips (BOARD_REQUIRE_BROWSER=1 makes that a failure).
import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBrowser, startBrowser } from "./helpers/real-browser.mjs";

// A start that fails after the browser is running (here a "browser" that stays up and never opens a DevTools port) ends with an error, and leaves no process and no folder behind
// (Security's INFO on ebc50c94: it used to leave both, and the suite hung). Needs no real browser, only /usr/bin/yes.
// #C1466 (Security's and Checker 2's INFO on e1c451a3): it looks only at its own folder and the process that has it, so another suite running at the same moment, with its own rb- folder
// and its own browser, cannot fail it. A decoy of each is set up here, and must be left alone.
test("a browser start that fails stops its own browser and removes its own folder, and touches no other", { skip: existsSync("/usr/bin/yes") ? false : "no /usr/bin/yes" }, async () => {
  const running = (dir) => spawnSync("ps", ["-axo", "command"], { encoding: "utf8" }).stdout.split("\n").some((l) => l.includes(`--user-data-dir=${dir}`));
  const decoyDir = mkdtempSync(join(tmpdir(), "rb-decoy-"));
  const decoy = spawn("/usr/bin/yes", ["--headless=new", `--user-data-dir=${decoyDir}`], { stdio: "ignore" });
  const dir = mkdtempSync(join(tmpdir(), "rb-own-"));
  try {
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(running(decoyDir), true, "the decoy browser is up");
    await assert.rejects(startBrowser({ binary: "/usr/bin/yes", portWaitMs: 400, dir }), /timed out waiting for the browser's DevTools port/);
    assert.equal(existsSync(dir), false, "its own profile folder is gone");
    assert.equal(running(dir), false, "its own process is gone");
    assert.equal(existsSync(decoyDir), true, "another rb- folder is left alone");
    assert.equal(running(decoyDir), true, "another browser is left running");
  } finally {
    decoy.kill("SIGKILL");
    rmSync(decoyDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

const binary = findBrowser();
if (!binary && process.env.BOARD_REQUIRE_BROWSER) throw new Error("BOARD_REQUIRE_BROWSER is set but no Chrome, Chromium or Edge was found (BOARD_TEST_BROWSER names one)");
const SKIP = binary ? false : "no Chrome, Chromium or Edge found: the real-browser test of the board page did not run (BOARD_TEST_BROWSER names a binary)";

const NOW = Date.now();
const ago = (s) => NOW - s * 1000;
// What the board holds, in stages: the first draw, then what arrives later (a new ask in a thread, a new thread, an edit).
const threads0 = [{ id: "t-100", num: 2331, title: "why twice" }, { id: "t-500", num: 2332, title: "called off" }, { id: "t-700", num: 2333, title: "plain thread" }, { id: "t800", num: 2327, title: "the thread" }];
const messages0 = [
  { id: "m1", thread: "t-100", from: "Manager", text: "Sorry, both are on me", at: ago(4) },
  { id: "m2", thread: "t-500", from: "Manager", text: "Called off words", at: ago(4) },
  { id: "m3", thread: "t-700", from: "Manager", text: "Plain thread words", at: ago(4) },
  { id: "m4", thread: "t800", from: "Manager", text: "MESSAGE-ONCE", at: ago(4) },
];
const waiting0 = [
  { id: "t200", kind: "action", since: ago(1), text: "Set up the cutoff", from: "Manager", steps: ["Open the board"], thread: "t-100" },
  { id: "t300", kind: "action", since: ago(2), text: "Alone ask", from: "Manager", steps: ["Do a thing"] },
  { id: "t500", kind: "action", since: ago(2), text: "Called off ask", from: "Manager", steps: ["Run this"], thread: "t-500", outdated: { by: "Manager", reason: "replaced" } },
  { id: "t800", kind: "answer", since: ago(5), text: "Here is the answer", from: "Manager" },
  { id: "t801", kind: "action", since: ago(1), text: "Clean up the old folders", from: "Manager", steps: ["Open the board"], thread: "t800" },
];
const seed = { threads: threads0, messages: messages0, waiting: waiting0 };
// Later: the ask Manager places into a thread that is already on the page (12-17), a thread that is new, and an edit to a row that was there.
const later = {
  threads: [...threads0, { id: "t-900", num: 2340, title: "a new thread with a click" }, { id: "t-950", num: 2341, title: "a new plain thread" }],
  messages: [...messages0, { id: "m5", thread: "t-900", from: "Manager", text: "New thread words", at: ago(1) }, { id: "m6", thread: "t-950", from: "Manager", text: "New plain words", at: ago(1) }],
  waiting: [...waiting0.map((w) => (w.id === "t300" ? { ...w, text: "Alone ask, edited" } : w)),
    { id: "t900", kind: "action", since: ago(1), text: "A click placed later", from: "Manager", steps: ["Look at the page"], thread: "t-900" }],
};
// And once more, after the owner has shut two rows: only an edit and a new message.
const last = { ...later, waiting: later.waiting.map((w) => (w.id === "t300" ? { ...w, text: "Alone ask, edited twice" } : w)), messages: [...later.messages, { id: "m7", thread: "t-700", from: "Manager", text: "A late word", at: ago(0) }] };

// What the owner would see of a row: open or not, whether its steps have a size on screen, how many green answers (Done, Ack, Close; not a Send), how many reply boxes.
const SURVEY = `(id)=>{const d=document.querySelector('#waiting details[data-id="'+id+'"]');if(!d)return null;
  const shown=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0};
  return {open:d.open,steps:[...d.querySelectorAll(".steps li")].filter(shown).length,
    greens:[...d.querySelectorAll("button.ok:not([data-csend])")].filter(shown).length,
    boxes:[...d.querySelectorAll("textarea")].filter(shown).length}}`;
const survey = (page, id) => page.eval(`(${SURVEY})(${JSON.stringify(id)})`);

// The rows that must be open with everything in sight, and what each shows. steps: the row has steps to see.
const ROWS = { t300: { steps: true }, "th-t-100": { steps: true }, "th-t-500": { steps: true }, "th-t-700": { steps: false } };
const ROWS_LATER = { ...ROWS, "th-t-900": { steps: true }, "th-t-950": { steps: false } };

async function seesEverything(page, rows, when) {
  for (const [id, want] of Object.entries(rows)) {
    const s = await survey(page, id);
    assert.ok(s, `${when}: ${id} is drawn`);
    assert.equal(s.open, true, `${when}: ${id} is open with no click`);
    if (want.steps) assert.ok(s.steps >= 1, `${when}: ${id} shows its steps`);
    assert.equal(s.greens, 1, `${when}: ${id} shows one green answer`);
    assert.equal(s.boxes, 1, `${when}: ${id} shows one reply box`);
  }
}
const once = async (page, when) => {
  assert.equal(await page.eval(`document.body.innerText.split("MESSAGE-ONCE").length-1`), 1, `${when}: the conversation shows once`);
  assert.equal(await page.eval(`document.body.innerText.split("Clean up the old folders").length-1`), 1, `${when}: the click in it shows once`);
};

describe("the board page in a real browser", { skip: SKIP, timeout: 180000 }, () => {
  let browser;
  before(async () => { browser = await startBrowser({ binary }); });
  after(async () => { await browser?.close(); });

  test("control: the error watch sees a console error and an uncaught exception, so an empty list means a clean page", async () => {
    const page = await browser.open({ width: 1280 });
    await page.eval(`console.error("planted")`);
    await page.eval(`setTimeout(()=>{throw new Error("planted throw")},0)`);
    await page.waitFor(`true`);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(page.problems.length, 2, page.problems.join(" | "));
    await page.close();
  });

  test("the page served calls no outside host: its web fonts are left out, so the test runs offline", async () => {
    const page = await browser.open({ width: 1280 });
    assert.equal(await page.eval(`document.querySelectorAll('link[href^="http"]').length`), 0);
    await page.close();
  });

  for (const [name, width, height] of [["laptop", 1280, 900], ["phone", 390, 844]]) {
    test(`${name} width: steps, one green answer and one reply box with no click; the same after a redraw; a shut row stays shut; each conversation once; no console errors`, async () => {
      const page = await browser.open({ width, height, seed });
      await page.waitFor(`document.querySelector('#waiting details[data-id="t300"]')`, "the first draw");

      // 1. as first drawn: an ask on its own, an ask inside an owner thread, a called-off ask, a Needs you thread.
      await seesEverything(page, ROWS, "first draw");
      await once(page, "first draw");

      // 2. after a redraw from new data: the same, and what arrived is open too.
      for (const [c, docs] of Object.entries(later)) await page.feed(c, docs);
      await page.waitFor(`document.body.innerText.includes("Alone ask, edited") && document.body.innerText.includes("A click placed later")`, "the redraw");
      await seesEverything(page, ROWS_LATER, "after a redraw");
      assert.ok((await survey(page, "t900")).steps >= 1, "the click placed into a thread is open on the redraw");
      await once(page, "after a redraw");

      // 3. a row the owner shut stays shut after another redraw; the rest stay open.
      for (const id of ["t300", "th-t-100"]) {
        await page.click(`#waiting details[data-id="${id}"] > summary`);
        await page.waitFor(`document.querySelector('#waiting details[data-id="${id}"]').open === false`, `${id} to shut`);
      }
      for (const [c, docs] of Object.entries(last)) await page.feed(c, docs);
      await page.waitFor(`document.body.innerText.includes("A late word")`, "the second redraw");
      await page.waitFor(`document.querySelector('#waiting details[data-id="t300"] > summary').innerText.includes("edited twice")`, "the edit to the shut row");
      for (const id of ["t300", "th-t-100"]) assert.equal((await survey(page, id)).open, false, `${id}: the owner shut it and it stays shut`);
      await seesEverything(page, Object.fromEntries(Object.entries(ROWS_LATER).filter(([id]) => !["t300", "th-t-100"].includes(id))), "after the owner shut two rows");
      await once(page, "after the owner shut two rows");

      // 4. no console errors, no uncaught exceptions, nothing that failed to load.
      assert.deepEqual(page.problems, [], "the page logged no errors");
      await page.close();
    });
  }
});
