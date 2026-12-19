// #C1474: the one write of the program's own ask (the collector's, over POST /api/probe/pack-offer, probe role only). It can do two things and nothing else: post the install ask of a pack
// Security signed (an Install Terminal ask asked by "Program"), calling off the program's own earlier install ask in the same write, or call off the open install ask of a pack whose sign was
// withdrawn. It cannot answer, close or touch any other ask, card or thread. The rules that need only the offer are in pack-offer.mjs; this file reads and writes the store.
import { createAsk, refuse } from "./board-store.mjs";
import { packOfferRefusal, installTitle, installCommands, commandsCore, packNumber, PROGRAM, WITHDRAW_WHY } from "./pack-offer.mjs";
import { KNOBS, knobFrom } from "./knobs.mjs";

const ON = async (db) => {
  const row = await db.prepare("SELECT value FROM evidence WHERE key = 'knobs'").first();
  let stored = null;
  try { stored = row ? JSON.parse(row.value) : null; } catch { /* no setting read: off */ }
  return knobFrom(stored, "packOfferOn") === 1;
};
const OPEN = "asked_by = ? AND type = 'Terminal' AND closed_at IS NULL AND outdated_at IS NULL";
const titleNum = (t) => Number(/^Install pack pc(\d{1,6}) /.exec(String(t))?.[1] ?? NaN);

// { ok, id?, num?, unchanged?, outdated? } or a refusal (logged like any other, as "Program").
export async function offerPack(db, now, offer) {
  const bad = packOfferRefusal(offer, { on: await ON(db) });
  if (bad) return refuse(db, now, bad, null, PROGRAM);
  const open = (await db.prepare(`SELECT id, num, title, body, answered_at FROM asks WHERE ${OPEN} ORDER BY num`).bind(PROGRAM).all()).results;
  if (offer.kind === "withdraw") {
    // The sign of that pack is withdrawn: its open ask, unanswered, is called off. An ask he has answered is never touched.
    const mine = open.filter((a) => titleNum(a.title) === packNumber(offer.pack) && !a.answered_at);
    for (const a of mine) await db.prepare("UPDATE asks SET outdated_at = ?, outdated_by = ?, outdated_reason = ?, replaced_by = NULL WHERE id = ?").bind(now, PROGRAM, WITHDRAW_WHY[offer.why ?? "sign"], a.id).run();
    return { ok: true, outdated: mine.map((a) => a.num) };
  }
  const commands = installCommands(offer), title = installTitle(offer), n = packNumber(offer.pack);
  // The same pack twice does nothing; an older pack than one already offered (answered or not) is refused; a pack with the same number but other hashes is refused too.
  // #C1477 (Checker 2's F15): "the same pack" is decided without the restart lines (commandsCore). The ask with exactly these lines is kept; an unanswered ask of this pack that differs only in them is corrected: the new
  // one is written FIRST, then the old one is called off (a failure between the two leaves two open asks, never none, and the next run finishes it: it finds the exact one and calls the rest off).
  const bodyOf = (a) => { try { return JSON.parse(a.body)?.commands; } catch { return null; } };
  const key = (c) => JSON.stringify(c), coreKey = (c) => JSON.stringify(commandsCore(c));
  const sames = open.filter((a) => titleNum(a.title) === n);
  const core = sames.filter((a) => coreKey(bodyOf(a)) === coreKey(commands));
  const answered = core.find((a) => a.answered_at);
  const exact = core.find((a) => !a.answered_at && key(bodyOf(a)) === key(commands));
  // An ask he has answered stands whatever its words (his answer is not undone), and every other unanswered ask of this pack is called off; else the exact one; else the first with other restart words (corrected).
  const same = answered ?? exact ?? core[0] ?? sames[0];
  const sameCore = core.filter((a) => a !== same);
  const corrected = []; // the asks of this pack called off because the restart words changed
  let made;
  // An ask of this very pack with these very lines that someone already CLOSED (answered, or put away by Manager) is handled (one the program called off is not: a pack signed again may be offered again, Checker 2 F10): it is not posted again every minute.
  const closedBefore = (await db.prepare("SELECT body FROM asks WHERE asked_by = ? AND type = 'Terminal' AND closed_at IS NOT NULL AND outdated_at IS NULL AND title LIKE ?").bind(PROGRAM, `Install pack ${offer.pack} %`).all()).results;
  // A closed ask of this pack whose lines differ only in the restart words is handled too: not posted again for words alone.
  if (!same && closedBefore.some((a) => { try { return coreKey(JSON.parse(a.body)?.commands) === coreKey(commands); } catch { return false; } })) return { ok: true, unchanged: true, closed: true, outdated: [] };
  if (same) {
    const have = bodyOf(same);
    if (coreKey(have) !== coreKey(commands)) return refuse(db, now, { rule: "pack-offer-same-number", detail: `pack ${offer.pack} is already offered with other hashes; a pack is replaced only by a higher number` }, null, PROGRAM);
    if (same.answered_at || (key(have) === key(commands))) made = { id: same.id, num: same.num, unchanged: true };
    else {
      made = await createAsk(db, now, { type: "Terminal", title, asked_by: PROGRAM, commands });
      if (!made.ok) return made;
    }
    for (const a of sameCore.filter((x) => x !== same && !x.answered_at)) corrected.push(a);
    if (made.unchanged !== true) corrected.push(same);
    for (const a of corrected) await db.prepare("UPDATE asks SET outdated_at = ?, outdated_by = ?, outdated_reason = ?, replaced_by = ? WHERE id = ?").bind(now, PROGRAM, made.unchanged === true ? "Corrected: whether the app must be restarted changed since this was asked; the ask of the same pack that stands (the one answered, or the one with the right words) is linked." : "Corrected: whether the app must be restarted changed since this was asked; the new ask of the same pack says it right.", made.num, a.id).run();
  } else {
    if (open.some((a) => titleNum(a.title) > n)) return refuse(db, now, { rule: "pack-offer-older", detail: `a higher pack than ${offer.pack} is already offered` }, null, PROGRAM);
    // The new ask is written FIRST and the old ones are called off after: a failure between the two leaves two open asks, never none, and the next run (the same offer arrives again) finishes the second write.
    made = await createAsk(db, now, { type: "Terminal", title, asked_by: PROGRAM, commands });
    if (!made.ok) return made;
  }
  // The asks it replaces: the program's own, lower numbered, not yet answered, and not of a pack whose deploy step ran (its hooks, landing or probes step may still wait on him).
  const old = open.filter((a) => !a.answered_at && titleNum(a.title) < n && !offer.kept.includes(titleNum(a.title)));
  for (const a of old) await db.prepare("UPDATE asks SET outdated_at = ?, outdated_by = ?, outdated_reason = ?, replaced_by = ? WHERE id = ?").bind(now, PROGRAM, `Replaced by pack ${offer.pack}, which carries everything this one did.`, made.num, a.id).run();
  return { ok: true, id: made.id, num: made.num, ...(made.unchanged ? { unchanged: true } : {}), ...(corrected.length ? { corrected: corrected.map((a) => a.num) } : {}), outdated: old.map((a) => a.num) };
}
