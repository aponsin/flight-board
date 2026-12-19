// #C1472: on 2026-12-18 Manager raised an Action ask with url set and the step "Open the link". The ask tool answered ok, the page showed no link, and the owner asked "what link ?".
// url is read for an Approval only; the store keeps only the parts the asked type shows, so on every other type it was accepted and dropped. A part another type carries is now
// refused on a live write, with where it belongs, and every shape that shows today still passes. An import (now = null) keeps the old ask's shape.
import test from "node:test";
import assert from "node:assert/strict";
import { askRefusal, foreignPartRefusal, ASK_TYPES, ASK_PARTS, ASK_OPTIONAL_PARTS } from "../worker/board-rules.mjs";
import { createCard, createAsk } from "../worker/board-store.mjs";
import { makeDb } from "./helpers/d1-sqlite.mjs";
import { renderWaitingHtml } from "./harness.mjs";
import { readFileSync } from "node:fs";

const NOW = 1_800_000_000_000, DAY = 86_400_000;
const HEAD = "a".repeat(40), PR_URL = "https://github.com/some-org/some-repo/pull/7";
// A valid ask of each type, with every part it shows (the optional ones too).
const SHOWN = {
  Decision: { question: "Pick one", options: ["Yes", "No"], recommended: "Yes" },
  Action: { steps: [{ text: "Open https://example.com/x", cmd: "echo hi" }], expect: "OK", where: "On the Studio" },
  Terminal: { commands: ["echo hi"] },
  SessionStart: { words: "/pickup Builder" },
  Later: { text: "after the run", steps: ["look"], expect: "fine", where: "On the Studio", eta_at: NOW + DAY },
  Approval: { pr: 7, head: HEAD, url: PR_URL },
  Answer: { question: "What did you see?" },
  Thread: { text: "a thought" },
};
const ask = (type, extra = {}) => ({ type, title: "A title", asked_by: type === "Approval" ? "Reviewer" : "Manager", ...SHOWN[type], ...extra });
const withoutKeys = (o, ks) => Object.fromEntries(Object.entries(o).filter(([k]) => !ks.includes(k)));

test("every type still passes with all the parts it shows (the shapes that work today)", () => {
  assert.deepEqual(Object.keys(SHOWN).sort(), [...ASK_TYPES].sort(), "the table covers every type");
  for (const t of ASK_TYPES) {
    assert.equal(askRefusal(ask(t), NOW), null, t);
    const own = [...ASK_PARTS[t], ...(ASK_OPTIONAL_PARTS[t] ?? [])];
    for (const k of Object.keys(SHOWN[t])) if (!["eta_at"].includes(k)) assert.ok(own.includes(k), `${t} shows ${k}`);
  }
});

test("an Action, a Terminal, a Later and a Decision with url are refused in plain words; an Approval with url passes", () => {
  for (const t of ["Action", "Terminal", "Later", "Decision", "SessionStart", "Answer", "Thread"]) {
    const r = askRefusal(ask(t, { url: "https://example.com/the-link" }), NOW);
    assert.equal(r?.rule, "ask-part-not-shown", t);
    assert.equal(r.detail, "url is for an Approval only: put the link in the step that uses it", t);
  }
  assert.equal(askRefusal(ask("Approval"), NOW), null);
});

test("any other part a type does not show is refused with where it belongs, whichever type carries it", () => {
  const parts = [...new Set([...Object.values(ASK_PARTS).flat(), ...Object.values(ASK_OPTIONAL_PARTS).flat()])].filter((k) => k !== "where" && k !== "url");
  let refused = 0;
  for (const t of ASK_TYPES) {
    const own = [...ASK_PARTS[t], ...(ASK_OPTIONAL_PARTS[t] ?? [])];
    for (const k of parts) {
      if (own.includes(k)) continue;
      const home = ASK_TYPES.filter((x) => [...ASK_PARTS[x], ...(ASK_OPTIONAL_PARTS[x] ?? [])].includes(k));
      const r = askRefusal(ask(t, { [k]: SHOWN[home[0]][k] }), NOW);
      assert.equal(r?.rule, "ask-part-not-shown", `${t} with ${k}`);
      assert.ok(r.detail.startsWith(`${k} is for ${home.join(" or ")} only;`), `${t} with ${k}: ${r.detail}`);
      assert.ok(r.detail.includes(`a ${t} shows `), r.detail);
      refused++;
    }
  }
  assert.ok(refused >= 40, `many pairs were checked (${refused})`);
});

test("a part the type shows is never refused, and where keeps its own rule", () => {
  assert.equal(foreignPartRefusal(ask("Later")), null);
  assert.equal(askRefusal(ask("Decision", { where: "somewhere" }), NOW)?.rule, "ask-missing-part", "where on a Decision is the old refusal, not the new one");
  assert.equal(askRefusal(withoutKeys(ask("Action"), ["where"]), NOW), null, "optional parts stay optional");
});

test("an import (now = null) keeps the old ask's shape: a foreign part is not refused", () => {
  assert.equal(askRefusal(ask("Action", { url: "https://example.com/the-link" }), null), null);
});

test("through the store: the ask with url is refused and nothing is stored; the same ask without it is made", async () => {
  const db = makeDb();
  assert.equal((await createCard(db, NOW, "Manager", { id: "card-a", title: "A card" })).ok, true);
  const bad = await createAsk(db, NOW, ask("Action", { url: "https://example.com/the-link" }));
  assert.equal(bad.ok, false);
  assert.equal(bad.refused?.rule, "ask-part-not-shown");
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM asks").first()).n, 0, "nothing was stored");
  assert.deepEqual((await db.prepare("SELECT rule FROM refusals").all()).results.map((r) => r.rule), ["ask-part-not-shown"], "and the refusal is logged");
  assert.equal((await createAsk(db, NOW, ask("Action"))).ok, true);
  assert.equal((await createAsk(db, NOW, ask("Approval"))).ok, true);
});

test("a link written inside a step is clickable on the page", () => {
  const html = renderWaitingHtml([{ id: "w1", kind: "action", text: "Look at it", since: NOW, steps: ["Open https://example.com/the-link and read it"] }]);
  assert.match(html, /<a href="https:\/\/example\.com\/the-link"/);
});

test("the ask tool says what each type shows", () => {
  const src = readFileSync(new URL("../worker/board-worker.mjs", import.meta.url), "utf8");
  const d = /name: "ask", description: "((?:[^"\\]|\\.)*)"/.exec(src)?.[1] ?? "";
  for (const t of ASK_TYPES) assert.ok(d.includes(t), `${t} is named`);
  assert.match(d, /url is for an Approval only/);
  assert.match(d, /refused, never dropped/);
});
