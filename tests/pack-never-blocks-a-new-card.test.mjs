// #C1474 (the owner, #T2340): a pack that waits, an install ask that is open, a landed card with no pack yet: none of them ever refuses or holds back a NEW card's first push or its build turn.
// Also: the 30-minute "landed and no pack holds it" line reaches the card's owner (Boardsmith) as a turn, as well as Manager.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchRun } from "../collector/store-dispatch.mjs";
import { makeDb } from "./helpers/d1-sqlite.mjs";
import { createCard, writeEvidence, recordBuildStart, wakeAsk } from "../worker/board-store.mjs";
import { offerPack } from "../worker/pack-offer-store.mjs";

const NOW = 1_800_000_000_000, MIN = 60e3, T = NOW;
const h = (c, n = 64) => c.repeat(n);
const SIGN = { pack: "pc9", pin: h("b", 40), from: h("a", 40), deploy: h("1"), tree: h("2"), run: h("3"), steps: h("4"), hooks: "none", land: "none", probes: "none" };
const offer = { kind: "offer", folder: "~/Documents/Packs", installed: SIGN.from, cards: [1472], kept: [], restart: true, ...SIGN };
const FULL = "1130018f739472502be94627a0f026e6cf8229c3";
const landedEv = { lit: ["ship"], phase: "ship", headSha: FULL, headSha12: FULL.slice(0, 12), repoFull: "aponsin/flight-board", signed: ["checker", "security"], onMain: true };
const knobs = async (db) => { await db.prepare("INSERT INTO evidence (key, value, read_at) VALUES ('knobs', ?, ?)").bind(JSON.stringify({ values: { packOfferOn: 1 }, ignored: [] }), T).run(); };

test("a waiting pack, an open install ask and a landed card with no pack never keep a new card from its build turn", () => {
  const v = {
    cards: [
      { id: "c-landed", num: 900, owner_role: "Boardsmith", repo: "flight-board", waiting_on: null, paused: 0, dropped: 0 },
      { id: "c-fresh", num: 901, owner_role: "Builder", waiting_on: null, paused: 0, dropped: 0, queue_pos: 1 },
    ],
    asks: [{ id: "a-install", num: 5, type: "Terminal", asked_by: "Program", title: "Install pack pc9 (#C900)", closed_at: null, answered_at: null, outdated_at: null }],
    evidence: {
      knobs: { value: { values: { packOfferOn: 1 } } }, "cards.c-landed": { value: landedEv },
      agents: { readAt: NOW - 10_000, value: { Builder: { state: "idle", lastActivityAt: NOW - 20 * MIN, since: NOW - 20 * MIN, card: null }, Manager: { state: "idle", lastActivityAt: NOW, since: NOW, card: null }, Security: { state: "idle", lastActivityAt: NOW - 20 * MIN, since: NOW - 20 * MIN, card: null } } },
    },
  };
  const run = dispatchRun(v, { dir: mkdtempSync(join(tmpdir(), "pnb-")), roster: ["Manager", "Builder", "Checker", "Security", "Boardsmith"], lead: "Manager", now: NOW, packReview: { pack: "pc9" } });
  const lines = run.items.map((i) => `${i.card}:${i.step ?? ""}`);
  assert.ok(lines.includes("c-fresh:build") || run.items.some((i) => i.card === "c-fresh"), `the new card is woken: ${lines.join(", ")}`);
  assert.ok(run.items.some((i) => i.card === "pack-review-pc9" && i.step === "packsign"), `and Security is woken for the pack: ${JSON.stringify(run.items)}`);
});

test("with an install ask open, a new card is created, its build start is recorded and its first push is taken", async () => {
  const db = makeDb();
  await knobs(db);
  assert.equal((await offerPack(db, T, offer)).ok, true, "an install ask is open");
  assert.equal((await createCard(db, T + 1, "Manager", { id: "fresh-card", title: "A new card", owner_role: "Boardsmith", repo: "flight-board" })).ok, true);
  assert.deepEqual(await recordBuildStart(db, T + 2, "fresh-card"), { ok: true, recorded: true });
  const w = await writeEvidence(db, T + 3, "probe", "cards.fresh-card", { phase: "build", lit: ["build"], headSha12: "cccccccccccc" });
  assert.notEqual(w?.refused ?? null, true, JSON.stringify(w));
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM asks WHERE asked_by = 'Program' AND closed_at IS NULL AND outdated_at IS NULL").first()).n, 1, "the install ask stays open");
});

test("the 30-minute line for a landed card with no pack is a turn for its owner (Boardsmith) as well as a line for Manager", async () => {
  const db = makeDb();
  assert.equal((await createCard(db, T, "Manager", { id: "board-c", title: "A board card", owner_role: "Boardsmith", repo: "flight-board" })).ok, true);
  await writeEvidence(db, T + 1, "probe", "cards.board-c", landedEv);
  const stall = async () => (await db.prepare("SELECT card_id, reason, taken_at FROM stall_wakes WHERE card_id LIKE 'agent-stall:%' AND reason LIKE '%no deploy pair holds%'").all()).results;
  await wakeAsk(db, T + 29 * MIN);
  assert.deepEqual(await stall(), [], "not at 29 minutes");
  await wakeAsk(db, T + 31 * MIN);
  const r = await stall();
  assert.equal(r.length, 1);
  assert.equal(r[0].card_id, "agent-stall:board-c");
  assert.match(r[0].reason, /^Boardsmith\|/, "the turn is the card owner's");
  assert.ok(r[0].taken_at != null, "a turn, not a line waiting in Manager's inbox");
  await writeEvidence(db, T + 40 * MIN, "probe", "cards.board-c", { ...landedEv, packed: true });
  await wakeAsk(db, T + 41 * MIN);
  assert.deepEqual(await stall(), [], "a pack holds it: the turn ends");
});
