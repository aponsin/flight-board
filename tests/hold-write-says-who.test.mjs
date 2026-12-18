// #C1467 (2026-12-18: a progress note written as waiting_on held a card for everyone for 2 h and the write answered only ok): a write that SETS waiting_on and leaves the card held answers with
// ONE plain line: who the words hold the card for, until when, and that a progress note belongs in next_note. The hold rule itself (worker/held-by.mjs) is not changed here.
import test from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./helpers/d1-sqlite.mjs";
import { createCard, updateCard } from "../worker/board-store.mjs";
import { holdLine } from "../worker/board-rules.mjs";
import { isHeldBy } from "../worker/held-by.mjs";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const T = 1_800_000_000_000, H2 = 2 * 3_600_000;
const mk = async (extra = {}) => {
  const db = makeDb();
  const made = await createCard(db, T, "Manager", { id: "hold-card", title: "t", owner_role: "Boardsmith", repo: "flight-board", ...extra });
  assert.equal(made.ok, true, JSON.stringify(made));
  return { db, made };
};
const stamp = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";

test("words that start with no role: the answer says they hold the owner and every reviewer, ends at the store's 2 h, and points at next_note", async () => {
  const { db } = await mk();
  const r = await updateCard(db, T, "Manager", { id: "hold-card", waiting_on: "Two full test suites running together (Boardsmith)" });
  assert.equal(r.ok, true);
  assert.match(r.hold, /holds this card for Boardsmith and every reviewer, because the words start with no role/);
  assert.ok(r.hold.includes(`until ${stamp(T + H2)} (the store's end)`), r.hold);
  assert.match(r.hold, /progress note belongs in next_note/);
  // the hold itself is unchanged: the card IS held for the owner and a reviewer
  assert.ok(isHeldBy({ owner_role: "Boardsmith", waiting_on: "Two full test suites running together (Boardsmith)" }, "Checker"));
});

test("a role's review hold: it holds the owner and the other roles, not the role it names", async () => {
  const { db } = await mk();
  const r = await updateCard(db, T, "Manager", { id: "hold-card", waiting_on: "Checker: Full review" });
  assert.match(r.hold, /holds this card for Boardsmith and every role but Checker/);
  assert.doesNotMatch(r.hold, /every reviewer/);
  assert.ok(r.hold.includes(stamp(T + H2)));
});

test("the owner's own pointer: the answer says the owner is not held", async () => {
  const { db } = await mk();
  const r = await updateCard(db, T, "Boardsmith", { id: "hold-card", waiting_on: "Boardsmith: next" });
  assert.match(r.hold, /every role but Boardsmith, the owner, so the owner is not held/);
});

test("the end named is the card's own when it has one: a check date, or the card whose closing ends it", async () => {
  const { db } = await mk();
  const at = T + 5 * 3_600_000;
  const a = await updateCard(db, T, "Manager", { id: "hold-card", waiting_on: "waiting on the owner", check_at: at });
  assert.ok(a.hold.includes(`until ${stamp(at)} (its check date)`), a.hold);
  await updateCard(db, T, "Manager", { id: "hold-card", check_at: null });
  await createCard(db, T, "Manager", { id: "other-card", title: "t", owner_role: "Boardsmith", repo: "flight-board" });
  const b = await updateCard(db, T, "Manager", { id: "hold-card", waiting_on: "waiting on the owner", hold_end: "other-card" });
  assert.ok(b.hold.includes("until other-card closes"), JSON.stringify(b));
});

test("a card created held answers the same line", async () => {
  const db = makeDb();
  const made = await createCard(db, T, "Manager", { id: "new-held", title: "t", owner_role: "Boardsmith", repo: "flight-board", waiting_on: "next is Checker" });
  assert.equal(made.ok, true);
  assert.match(made.hold, /holds this card for Boardsmith and every reviewer/);
  assert.ok(made.hold.includes(stamp(T + H2)));
  const plain = await createCard(db, T, "Manager", { id: "new-plain", title: "t", owner_role: "Boardsmith", repo: "flight-board" });
  assert.equal("hold" in plain, false);
});

test("lifting a hold, and a write that does not touch waiting_on, add nothing", async () => {
  const { db } = await mk();
  assert.equal("hold" in (await updateCard(db, T, "Manager", { id: "hold-card", next_note: "a note" })), false, "no waiting_on in the write");
  assert.ok((await updateCard(db, T, "Manager", { id: "hold-card", waiting_on: "waiting on the owner" })).hold);
  assert.equal("hold" in (await updateCard(db, T, "Manager", { id: "hold-card", next_note: "again" })), false, "a held card written without waiting_on");
  for (const empty of ["", "   ", null]) {
    const lifted = await updateCard(db, T, "Manager", { id: "hold-card", waiting_on: empty });
    assert.equal(lifted.ok, true);
    assert.equal("hold" in lifted, false, `lifted with ${JSON.stringify(empty)}`);
  }
});

test("holdLine is pure: nothing for no write, an empty card or empty words", () => {
  const after = { waiting_on: "x", owner_role: "Boardsmith", check_at: null, hold_end: null };
  assert.equal(holdLine(null, after, 1), null);
  assert.equal(holdLine({}, after, 1), null);
  assert.equal(holdLine({ waiting_on: "x" }, null, 1), null);
  assert.equal(holdLine({ waiting_on: "" }, { ...after, waiting_on: "" }, 1), null);
  assert.ok(holdLine({ waiting_on: "x" }, after, T + H2));
});

test("card_update's waiting_on field says what an unlabelled waiting_on does", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "worker", "board-worker.mjs"), "utf8");
  const line = src.split("\n").find((l) => l.includes('name: "card_update"'));
  assert.ok(line.includes("waiting_on: { type: \"string\", description: \""), "waiting_on carries a description");
  assert.ok(line.includes("start with no role, or another role's name, HOLD the card"));
  assert.ok(line.includes("A progress note is not a waiting_on: write it in next_note"));
});
