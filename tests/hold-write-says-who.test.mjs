// #C1467 (2026-12-18: a progress note written as waiting_on held a card for everyone for 2 h and the write answered only ok): a write that SETS waiting_on and leaves the card held answers with
// ONE plain line: who the hold stops, until when, and that a progress note belongs in next_note. The hold rule itself (worker/held-by.mjs) is not changed here.
// Checker 2 F1-F3 and Security's INFOs on 03fed687: who it stops follows the dispatch (an open explicit end holds the card from every role), the end named is the one that really ends the hold,
// and the line is compared with what dispatchInput and dispatchRun really do for each kind of hold, so the two cannot drift apart.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeDb } from "./helpers/d1-sqlite.mjs";
import { createCard, updateCard, createAsk, writeEvidence } from "../worker/board-store.mjs";
import { holdLine } from "../worker/board-rules.mjs";
import { isHeldBy } from "../worker/held-by.mjs";
import { dispatchRun, dispatchInput } from "../collector/store-dispatch.mjs";

const HOUR = 3_600_000, T = 1_800_000_000_000, H2 = 2 * HOUR;
const mk = async (extra = {}) => {
  const db = makeDb();
  const made = await createCard(db, T, "Manager", { id: "hold-card", title: "t", owner_role: "Boardsmith", repo: "flight-board", ...extra });
  assert.equal(made.ok, true, JSON.stringify(made));
  await createCard(db, T, "Manager", { id: "other-card", title: "t", owner_role: "Boardsmith", repo: "flight-board" });
  return { db, made };
};
const stamp = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const write = (db, fields, who = "Manager") => updateCard(db, T, who, { id: "hold-card", ...fields });

test("words that start with no role, no explicit end: the owner and every reviewer are held until the store's 2 h end, and the line points at next_note", async () => {
  const { db } = await mk();
  const r = await write(db, { waiting_on: "Two full test suites running together (Boardsmith)" });
  assert.equal(r.ok, true);
  assert.match(r.hold, /holds this card for Boardsmith and every reviewer, because the words start with no role/);
  assert.ok(r.hold.includes(`until ${stamp(T + H2)} (the store's end)`), r.hold);
  assert.match(r.hold, /progress note belongs in next_note/);
  assert.ok(isHeldBy({ owner_role: "Boardsmith", waiting_on: "Two full test suites running together (Boardsmith)" }, "Checker"));
});

test("a role's review hold with no explicit end: the owner and the other roles are held, not the role it names", async () => {
  const { db } = await mk();
  const r = await write(db, { waiting_on: "Checker: Full review" });
  assert.match(r.hold, /holds this card for Boardsmith and every role but Checker/);
  assert.doesNotMatch(r.hold, /every reviewer/);
  assert.ok(r.hold.includes(stamp(T + H2)));
});

test("the owner's own pointer with no explicit end: the owner is not held", async () => {
  const { db } = await mk();
  const r = await write(db, { waiting_on: "Boardsmith: next" }, "Boardsmith");
  assert.match(r.hold, /every role but Boardsmith, the owner, so the owner is not held/);
});

test("an open explicit end holds the card from EVERY role, the named one and the owner included (F1)", async () => {
  const { db } = await mk();
  const at = T + 5 * HOUR;
  const a = await write(db, { waiting_on: "Checker: Full review", check_at: at });
  assert.match(a.hold, /holds this card for every role, Boardsmith and Checker included/);
  assert.ok(a.hold.includes(`until ${stamp(at)} (its check date)`), a.hold);
  const b = await write(db, { waiting_on: "Boardsmith: next", check_at: null, hold_end: "other-card" });
  assert.match(b.hold, /every role, Boardsmith included/);
  assert.doesNotMatch(b.hold, /the owner is not held/);
  const c = await write(db, { waiting_on: "no role here", check_at: null, hold_end: "other-card" });
  assert.match(c.hold, /every role, Boardsmith included/);
});

test("the end named is the one that really ends the hold (F2, Security's INFOs 1-3)", async () => {
  const { db } = await mk();
  const at = T + 5 * HOUR;
  // a hold_end alone never lifts the hold when its card closes: Manager lifts it
  const a = await write(db, { waiting_on: "waiting on the owner", hold_end: "other-card" });
  assert.ok(a.hold.includes("until other-card closes and Manager lifts it"), a.hold);
  // a check date together with an open hold_end: both must have come
  const b = await write(db, { waiting_on: "waiting on the owner", hold_end: "other-card", check_at: at });
  assert.ok(b.hold.includes(`until other-card closes and the check date ${stamp(at)} has passed`), b.hold);
  // a check date already past, no open hold_end: the store lifts it at its next pass, and the words decide who is held meanwhile
  await write(db, { hold_end: null });
  const c = await write(db, { waiting_on: "Checker: Full review", check_at: T - HOUR });
  assert.ok(c.hold.includes("until the store's next pass lifts it"), c.hold);
  assert.match(c.hold, /Boardsmith and every role but Checker/);
  // a hold_end whose card has closed, with no check date: still held, Manager lifts it
  await write(db, { check_at: null, hold_end: "other-card" });
  assert.equal((await updateCard(db, T, "Manager", { id: "other-card", done: true, done_evidence: "https://example.com/done" })).ok, true);
  const d = await write(db, { waiting_on: "Checker: Full review" });
  assert.ok(d.hold.includes("until Manager lifts it (other-card has closed"), d.hold);
  assert.match(d.hold, /Boardsmith and every role but Checker/);
});

test("a hold_end that names an ask: open it holds every role; closed, the hold stays until Manager lifts it", async () => {
  const { db } = await mk();
  const a = await createAsk(db, T, { type: "Action", title: "Run the pair", asked_by: "Manager", steps: ["one"], expect: "ok" });
  assert.equal(a.ok, true, JSON.stringify(a));
  const open = await write(db, { waiting_on: "Checker: Full review", hold_end: a.id });
  assert.match(open.hold, /every role, Boardsmith and Checker included/);
  assert.ok(open.hold.includes(`until ${a.id} closes and Manager lifts it`), open.hold);
  await db.prepare("UPDATE asks SET closed_at = ? WHERE id = ?").bind(T, a.id).run();
  const closed = await write(db, { waiting_on: "Checker: Full review" });
  assert.match(closed.hold, /Boardsmith and every role but Checker/);
  assert.ok(closed.hold.includes(`until Manager lifts it (${a.id} has closed`), closed.hold);
});

test("a write of waiting_on alone reads the card's own stored end and an owner_role written in the same write (F3)", async () => {
  const { db } = await mk();
  const at = T + 3 * HOUR;
  await write(db, { check_at: at });
  const a = await write(db, { waiting_on: "Checker: Full review" });
  assert.match(a.hold, /every role, Boardsmith and Checker included/, "the stored check date holds it from every role");
  assert.ok(a.hold.includes(`until ${stamp(at)}`));
  await write(db, { check_at: null, hold_end: "other-card" });
  const b = await write(db, { waiting_on: "Checker: Full review" });
  assert.ok(b.hold.includes("until other-card closes and Manager lifts it"), b.hold);
  const c = await write(db, { waiting_on: "Security: Full review", owner_role: "Builder" });
  assert.match(c.hold, /every role, Builder and Security included/, "the new owner is named");
  const d = await write(db, { waiting_on: "no role", owner_role: "Admin", hold_end: null });
  assert.match(d.hold, /holds this card for Admin and every reviewer/);
});

test("the store's own end is written with the hold: hold_until is now + 2 h on create and update, and null with an explicit end", async () => {
  const db = makeDb();
  const hu = async (id) => (await db.prepare("SELECT hold_until AS u FROM cards WHERE id = ?").bind(id).first()).u;
  assert.equal((await createCard(db, T, "Manager", { id: "made-held", title: "t", owner_role: "Boardsmith", repo: "flight-board", waiting_on: "x" })).ok, true);
  assert.equal(await hu("made-held"), T + H2);
  assert.equal((await createCard(db, T, "Manager", { id: "made-plain", title: "t", owner_role: "Boardsmith", repo: "flight-board" })).ok, true);
  assert.equal(await hu("made-plain"), null);
  await updateCard(db, T, "Manager", { id: "made-plain", waiting_on: "x" });
  assert.equal(await hu("made-plain"), T + H2);
  await updateCard(db, T, "Manager", { id: "made-plain", check_at: T + HOUR });
  await updateCard(db, T, "Manager", { id: "made-plain", waiting_on: "y" });
  assert.equal(await hu("made-plain"), null, "an explicit end: the store gives none");
  await updateCard(db, T, "Manager", { id: "made-plain", waiting_on: null });
  assert.equal(await hu("made-plain"), null);
});

test("a card created held answers the same line", async () => {
  const db = makeDb();
  const made = await createCard(db, T, "Manager", { id: "new-held", title: "t", owner_role: "Boardsmith", repo: "flight-board", waiting_on: "next is Checker" });
  assert.equal(made.ok, true);
  assert.match(made.hold, /holds this card for Boardsmith and every reviewer/);
  assert.ok(made.hold.includes(stamp(T + H2)));
  const timed = await createCard(db, T, "Manager", { id: "new-timed", title: "t", owner_role: "Boardsmith", repo: "flight-board", waiting_on: "Checker: Full review", check_at: T + HOUR });
  assert.match(timed.hold, /every role, Boardsmith and Checker included/);
  const plain = await createCard(db, T, "Manager", { id: "new-plain", title: "t", owner_role: "Boardsmith", repo: "flight-board" });
  assert.equal("hold" in plain, false);
});

test("lifting a hold, and a write that does not touch waiting_on, add nothing", async () => {
  const { db } = await mk();
  assert.equal("hold" in (await write(db, { next_note: "a note" })), false, "no waiting_on in the write");
  assert.ok((await write(db, { waiting_on: "waiting on the owner" })).hold);
  assert.equal("hold" in (await write(db, { next_note: "again" })), false, "a held card written without waiting_on");
  for (const empty of ["", "   ", null]) {
    const lifted = await write(db, { waiting_on: empty });
    assert.equal(lifted.ok, true);
    assert.equal("hold" in lifted, false, `lifted with ${JSON.stringify(empty)}`);
  }
});

test("holdLine is pure: nothing for no write, an empty card or empty words", () => {
  const after = { waiting_on: "x", owner_role: "Boardsmith", check_at: null, hold_end: null };
  assert.equal(holdLine(null), null);
  assert.equal(holdLine({ ...after, waiting_on: undefined }), null, "a write that does not carry waiting_on");
  assert.equal(holdLine({ ...after, waiting_on: "" }), null);
  assert.equal(holdLine({ ...after, waiting_on: "   " }), null);
  assert.ok(holdLine(after, { now: T, holdUntil: T + H2 }));
});

// The line against the dispatch itself: for each kind of hold the real updateCard writes the card, and the real dispatchInput (the review queue) and dispatchRun (the owner's build turn) are asked
// whether Checker and the owner are sent it. What the line says about each must be what they do.
const ROSTER = ["Manager", "Boardsmith", "Builder", "Checker", "Security"], idle = { state: "idle", lastActivityAt: T - 2 * 60e3, since: T - 2 * 60e3 };
const viewFor = (dbRow, ev, extraCards = []) => ({
  cards: [{ id: "hold-card", num: 1, owner_role: "Boardsmith", review_level: "Quick", paused: dbRow.paused ?? 0, blocked_reason: dbRow.blocked_reason ?? null, dropped: 0, repo: "", queue_pos: 1, updated_at: T - 60e3, waiting_on: dbRow.waiting_on, check_at: dbRow.check_at, hold_end: dbRow.hold_end }, ...extraCards],
  asks: [], stackSwitch: [{ repo: "board", stack: false, set_by: "default", set_at: 0 }],
  evidence: { agents: { readAt: T - 5_000, value: { Boardsmith: idle, Builder: idle, Checker: idle, Manager: idle, Security: idle } }, "cards.hold-card": { value: ev, readAt: T - 5_000 } },
});
const PUSHED = { lit: ["build", "checker"], phase: "checker", headSha12: "abcdef012345", signed: [], onMain: false };
const BUILDING = { lit: ["build"], phase: "build" };
const sentTo = (row, extraCards = []) => ({
  Checker: (dispatchInput(viewFor(row, PUSHED, extraCards), T, { lead: "Manager", reviewers: null, roster: ROSTER }).queues.Checker ?? []).includes(1),
  Boardsmith: dispatchRun(viewFor(row, BUILDING, extraCards), { dir: mkdtempSync(join(tmpdir(), "c1467-")), roster: ROSTER, lead: "Manager", now: T }).items.some((i) => i.role === "Boardsmith" && i.card === "hold-card"),
});
// What the line says about Checker and the owner: held (true) or sent it (false).
const claim = (line) => {
  if (/holds this card for every role, Boardsmith(?: and \w+)? included/.test(line)) return { Checker: true, Boardsmith: true };
  if (/every role but Boardsmith, the owner, so the owner is not held/.test(line)) return { Checker: true, Boardsmith: false };
  if (/Boardsmith and every role but Checker/.test(line)) return { Checker: false, Boardsmith: true };
  if (/Boardsmith and every reviewer/.test(line)) return { Checker: true, Boardsmith: true };
  throw new Error(`the line says nothing about who is held: ${line}`);
};
test("the line says what the dispatch does, for each kind of hold and each wording: Checker's review queue and the owner's build turn", async () => {
  const at = T + 5 * HOUR;
  const ends = {
    "no explicit end": {},
    "a check date to come": { check_at: at },
    "an open hold_end": { hold_end: "other-card" },
    "a check date to come and an open hold_end": { check_at: at, hold_end: "other-card" },
    "a check date already past": { check_at: T - HOUR },
    "a hold_end that has closed": { hold_end: "other-card", closed: true },
    "a past check date and an open hold_end": { check_at: T - HOUR, hold_end: "other-card" },
    // #C1470 (Checker 2): the dispatch skips a paused card and a blocked one for every role
    "a paused card": { pre: { paused: true, next_note: "paused for now" } },
    "a card blocked by an earlier write": { pre: { blocked_reason: "waiting for a part", check_at: T - HOUR, next_note: "blocked on a part" } },
    "a blocked card whose end has passed": { blocked_reason: "waiting for a part", check_at: T - HOUR, next_note: "blocked on a part" },
  };
  const wordings = ["no role in these words", "Checker: Full review", "Boardsmith: next"];
  let compared = 0;
  for (const [endName, end] of Object.entries(ends)) {
    for (const words of wordings) {
      const { db } = await mk();
      const { closed, pre, ...endFields } = end;
      if (pre) assert.equal((await write(db, pre)).ok, true);
      // a hold_end naming a card that is already closed is refused, so the hold is written while the card is open, the card closes, and the words are written again (the stored hold_end is read)
      if (closed) { await write(db, { waiting_on: "first words", ...endFields }); assert.equal((await updateCard(db, T, "Manager", { id: "other-card", done: true, done_evidence: "https://example.com/done" })).ok, true); }
      const r = await write(db, closed ? { waiting_on: words } : { waiting_on: words, ...endFields }, "Manager");
      assert.equal(r.ok, true, JSON.stringify(r));
      const row = await db.prepare("SELECT waiting_on, check_at, hold_end, paused, blocked_reason FROM cards WHERE id = 'hold-card'").first();
      const extra = closed ? [{ id: "other-card", num: 2, owner_role: "Boardsmith", review_level: "Quick", paused: 0, dropped: 0, repo: "", queue_pos: 2, updated_at: T - 60e3, done_at: T - 1000 }] : [];
      const sent = sentTo(row, extra), says = claim(r.hold);
      assert.deepEqual({ Checker: !sent.Checker, Boardsmith: !sent.Boardsmith }, says, `${endName} / "${words}": the line says ${JSON.stringify(says)}; the dispatch sent it to ${JSON.stringify(sent)}\n${r.hold}`);
      compared++;
    }
  }
  assert.equal(compared, 30);
});

test("card_update's waiting_on field says what an unlabelled waiting_on does", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "worker", "board-worker.mjs"), "utf8");
  const line = src.split("\n").find((l) => l.includes('name: "card_update"'));
  assert.ok(line.includes("waiting_on: { type: \"string\", description: \""), "waiting_on carries a description");
  assert.ok(line.includes("start with no role, or another role's name, HOLD the card"));
  assert.ok(line.includes("A progress note is not a waiting_on: write it in next_note"));
});

// #C1470 (Security's INFO on 008e4fcd): the line is read after the row is saved, so a failing read must not fail the save, and a write with no waiting_on reads nothing.
const watched = (db) => {
  const state = { reads: [], fail: false };
  const READ = /FROM asks WHERE id = \?|SELECT dropped, done_at FROM cards WHERE id = \?/;
  const proxy = new Proxy(db, { get(t, k) { if (k !== "prepare") return Reflect.get(t, k, t); return (sql) => { if (READ.test(sql)) { state.reads.push(sql); if (state.fail) throw new Error("the read failed"); } return t.prepare(sql); }; } });
  return { proxy, state };
};
test("a read that fails after the save still answers ok, with the save in place and no line", async () => {
  const { db } = await mk();
  assert.equal((await write(db, { waiting_on: "waiting on the owner", hold_end: "other-card" })).ok, true);
  const { proxy, state } = watched(db);
  state.fail = true;
  const r = await updateCard(proxy, T, "Manager", { id: "hold-card", waiting_on: "Checker: Full review", next_note: "saved anyway" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal("hold" in r, false, "no line when the read fails");
  assert.ok(state.reads.length > 0, "the read was tried");
  const row = await db.prepare("SELECT waiting_on, next_note FROM cards WHERE id = 'hold-card'").first();
  assert.deepEqual(row, { waiting_on: "Checker: Full review", next_note: "saved anyway" }, "the save is in place");
});

test("a write that does not set waiting_on makes no such read, even on a card with a stored hold_end", async () => {
  const { db } = await mk();
  assert.equal((await write(db, { waiting_on: "waiting on the owner", hold_end: "other-card" })).ok, true);
  const { proxy, state } = watched(db);
  state.fail = true;
  const r = await updateCard(proxy, T, "Manager", { id: "hold-card", next_note: "just a note" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(state.reads, [], "no read for a write with no waiting_on");
  const plain = await createCard(proxy, T, "Manager", { id: "made-plain2", title: "t", owner_role: "Boardsmith", repo: "flight-board" });
  assert.equal(plain.ok, true);
  assert.deepEqual(state.reads, [], "none on create either");
});

// What closes a hold_end: an ask that is closed or outdated, a card that is dropped, done or live. Each is written open, closed, and the words written again: the line says the hold stays until Manager lifts it.
test("a hold_end whose ask is closed or outdated, or whose card is dropped, done or live, reads as closed", async () => {
  const closes = {
    "a closed ask": async (db, ref) => { await db.prepare("UPDATE asks SET closed_at = ? WHERE id = ?").bind(T, ref).run(); },
    "an outdated ask": async (db, ref) => { await db.prepare("UPDATE asks SET outdated_at = ? WHERE id = ?").bind(T, ref).run(); },
    "a dropped card": async (db) => { assert.equal((await updateCard(db, T, "Manager", { id: "other-card", dropped: true })).ok, true); },
    "a done card": async (db) => { assert.equal((await updateCard(db, T, "Manager", { id: "other-card", done: true, done_evidence: "https://example.com/done" })).ok, true); },
    "a live card": async (db) => { await writeEvidence(db, T, "probe", "cards.other-card", { lit: ["live"], phase: "live" }); },
  };
  for (const [name, close] of Object.entries(closes)) {
    const { db } = await mk();
    let ref = "other-card";
    if (/ask/.test(name)) { const a = await createAsk(db, T, { type: "Action", title: "Run the pair", asked_by: "Manager", steps: ["one"], expect: "ok" }); assert.equal(a.ok, true); ref = a.id; }
    const open = await write(db, { waiting_on: "Checker: Full review", hold_end: ref });
    assert.ok(open.hold.includes(`until ${ref} closes`), `${name} open: ${open.hold}`);
    await close(db, ref);
    const after = await write(db, { waiting_on: "Checker: Full review" });
    assert.ok(after.hold.includes(`until Manager lifts it (${ref} has closed`), `${name}: ${after.hold}`);
  }
});

test("holdLine on a paused or blocked card: every role is held, the named one and the owner included", () => {
  const after = { waiting_on: "Checker: Full review", owner_role: "Boardsmith", check_at: null, hold_end: null };
  assert.match(holdLine(after, { now: T, holdUntil: T + H2, paused: true }), /every role, Boardsmith and Checker included, because the card is paused/);
  assert.match(holdLine(after, { now: T, holdUntil: T + H2, blocked: true }), /every role, Boardsmith and Checker included, because the card is blocked/);
  assert.match(holdLine(after, { now: T, holdUntil: T + H2 }), /Boardsmith and every role but Checker/, "neither: the words decide");
});

test("a card created paused or blocked answers that every role is held", async () => {
  const db = makeDb();
  const paused = await createCard(db, T, "Manager", { id: "new-paused", title: "t", owner_role: "Boardsmith", repo: "flight-board", waiting_on: "Checker: Full review", paused: true, next_note: "later" });
  assert.equal(paused.ok, true, JSON.stringify(paused));
  assert.match(paused.hold, /every role, Boardsmith and Checker included, because the card is paused/);
  const blocked = await createCard(db, T, "Manager", { id: "new-blocked", title: "t", owner_role: "Boardsmith", repo: "flight-board", waiting_on: "Checker: Full review", blocked_reason: "a part", check_at: T + HOUR, next_note: "blocked" });
  assert.equal(blocked.ok, true, JSON.stringify(blocked));
  assert.match(blocked.hold, /every role, Boardsmith and Checker included, because the card is blocked/);
});

test("heldFromRole is gone: nothing exports an unused twin of the dispatch's reading", async () => {
  const rules = await import("../worker/board-rules.mjs");
  assert.equal("heldFromRole" in rules, false);
});

// #C1473 (the one mutant of #C1470 that lived): the pause comes in the SAME write as the waiting_on, so the stored row is not paused yet; the line reads the write's own paused.
test("a write that sets paused and waiting_on together says every role is held because the card is paused", async () => {
  const { db } = await mk();
  const stored = await db.prepare("SELECT paused FROM cards WHERE id = 'hold-card'").first();
  assert.equal(stored.paused ?? 0, 0, "not paused before the write");
  const r = await updateCard(db, T, "Manager", { id: "hold-card", waiting_on: "Checker: Full review", paused: true, next_note: "paused with the hold" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.hold, /every role, Boardsmith and Checker included, because the card is paused/);
  // and lifting the pause in the write that sets the words drops it from the line
  const back = await updateCard(db, T, "Manager", { id: "hold-card", waiting_on: "Checker: Full review", paused: false });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.doesNotMatch(back.hold, /because the card is paused/);
});
