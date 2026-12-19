// #C1474 (the owner, #T2340: everything that is ready is offered to him for install): the program posts the install ask of a pack Security signed. These are the rules at the Worker: the sign
// line is read exactly (a field wrong, missing, extra or out of order is no sign), the offer is refused unless it is built from the installed pin, only the collector's door reaches it, "Program"
// is a name no role may use, one install ask stays open (a newer pack replaces the older, an answered one is never touched), and a pack with a hooks, landing or probe step carries each step with
// its own signed hash. Fictional hashes throughout.
import test from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./helpers/d1-sqlite.mjs";
import worker from "../worker/board-worker.mjs";
import { answerAsk } from "../worker/board-store.mjs";
import { offerPack } from "../worker/pack-offer-store.mjs";
import { parseSafe, parseUnsafe, safeLine, signOf, packOfferRefusal, installCommands, installTitle, SIGN_FIELDS } from "../worker/pack-offer.mjs";
import { KNOBS } from "../worker/knobs.mjs";

const T = 1_800_000_000_000, MIN = 60_000;
const h = (c, n = 64) => c.repeat(n);
const SIGN = { pack: "pc155", pin: h("b", 40), from: h("a", 40), deploy: h("1"), tree: h("2"), run: h("3"), steps: h("4"), hooks: "none", land: "none", probes: "none" };
const offer = (extra = {}) => ({ kind: "offer", folder: "~/Documents/Packs", installed: SIGN.from, cards: [1472], kept: [], restart: true, ...SIGN, ...extra });
const SECRET = "s".repeat(43);
const sha = async (s) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))).map((b) => b.toString(16).padStart(2, "0")).join("");
async function board(on = true) {
  const db = makeDb();
  if (on) await db.prepare("INSERT INTO evidence (key, value, read_at) VALUES ('knobs', ?, ?)").bind(JSON.stringify({ values: { packOfferOn: 1 }, ignored: [] }), T).run();
  return db;
}
const open = (db) => db.prepare("SELECT * FROM asks WHERE asked_by = 'Program' AND closed_at IS NULL AND outdated_at IS NULL ORDER BY num").all().then((r) => r.results);
const all = (db) => db.prepare("SELECT * FROM asks ORDER BY num").all().then((r) => r.results);
const rule = (r) => r?.refused?.rule ?? r?.rule;

test("the setting is off by default; off, nothing is written; the setting is 0 or 1", async () => {
  assert.deepEqual([KNOBS.packOfferOn.default, KNOBS.packOfferOn.min, KNOBS.packOfferOn.max], [0, 0, 1]);
  const db = await board(false);
  assert.equal(rule(await offerPack(db, T, offer())), "pack-offer-off");
  assert.deepEqual(await all(db), []);
});

test("Security's sign line: exactly its fields in its order; anything else is no sign", () => {
  const line = safeLine(SIGN);
  assert.equal(line, `SAFE pack=pc155 pin=${h("b", 40)} from=${h("a", 40)} deploy=${h("1")} tree=${h("2")} run=${h("3")} steps=${h("4")} hooks=none land=none probes=none`);
  assert.deepEqual(parseSafe(line), SIGN);
  assert.deepEqual(parseSafe(safeLine({ ...SIGN, hooks: h("5"), land: h("6"), probes: h("7") })).hooks, h("5"));
  const bad = [
    line + " extra=1", line + " ", ` ${line}`, line.replace("SAFE", "safe"), line.replace(" pack=pc155", ""), line.replace("pack=pc155", "pack=155"),
    line.replace(`pin=${h("b", 40)}`, `pin=${h("b", 39)}`), line.replace(`deploy=${h("1")}`, `deploy=${h("1", 63)}`), line.replace(`tree=${h("2")}`, `tree=${h("G")}`),
    line.replace("hooks=none", "hooks=maybe"), line.replace("probes=none", "probes=NONE"),
    // out of order: tree before deploy
    `SAFE pack=pc155 pin=${h("b", 40)} from=${h("a", 40)} tree=${h("2")} deploy=${h("1")} run=${h("3")} steps=${h("4")} hooks=none land=none probes=none`,
    // a field twice
    line + ` deploy=${h("1")}`, line.replace(" probes=none", ""), "", null, undefined,
  ];
  for (const b of bad) assert.equal(parseSafe(b), null, JSON.stringify(b));
  assert.deepEqual(parseUnsafe(`UNSAFE pack=pc155 pin=${h("b", 40)}`), { pack: "pc155", pin: h("b", 40) });
  assert.equal(parseUnsafe(`UNSAFE pack=pc155 pin=${h("b", 40)} why=x`), null);
});

test("a pack's note: blocks of a sign line and signed-by: Security; the newest block for the pack wins, UNSAFE withdraws, a block that is not exactly the tool's two lines counts against the pack", () => {
  const safe = `${safeLine(SIGN)}\nsigned-by: Security`, unsafe = `UNSAFE pack=pc155 pin=${h("b", 40)}\nsigned-by: Security`;
  assert.equal(signOf(safe, "pc155", SIGN.pin).state, "safe");
  assert.deepEqual(signOf(safe, "pc155", SIGN.pin).sign, SIGN);
  assert.equal(signOf(`${safe}\n\n${unsafe}`, "pc155", SIGN.pin).state, "withdrawn");
  assert.equal(signOf(`${unsafe}\n\n${safe}`, "pc155", SIGN.pin).state, "safe", "the newest wins");
  assert.equal(signOf(`${safeLine(SIGN)}\nsigned-by: Builder`, "pc155", SIGN.pin).state, "withdrawn", "another signer");
  assert.equal(signOf(`${safeLine(SIGN)}`, "pc155", SIGN.pin).state, "withdrawn", "no signer line");
  assert.equal(signOf(`${safeLine(SIGN)}\nsigned-by: Security\nmore`, "pc155", SIGN.pin).state, "withdrawn", "nothing else in the block");
  assert.equal(signOf(safe, "pc156", SIGN.pin).state, "none", "another pack");
  assert.equal(signOf(safe, "pc155", h("c", 40)).state, "none", "another pin");
});

test("a valid offer posts one Terminal ask by the program: #C numbers and the pack number in the title, the one-command line from the signed hashes, nothing a caller wrote as text", async () => {
  const db = await board();
  const r = await offerPack(db, T, offer({ cards: [1472, 1471] }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const [a] = await open(db);
  assert.equal(a.asked_by, "Program");
  assert.equal(a.type, "Terminal");
  assert.equal(a.title, "Install pack pc155 (#C1471, #C1472)");
  const cmds = JSON.parse(a.body).commands;
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0], `if [ "$(shasum -a 256 ~/Documents/Packs/board-deploy.mjs | cut -c1-64)" = ${h("3")} ]; then node ~/Documents/Packs/board-deploy.mjs pc155 ${h("1")} ${h("2")}; else echo 'CHECK FAILED: board-deploy.mjs is not the signed file. Paste this line to Manager.'; fi`);
  assert.equal(installTitle(offer({ cards: [1, 2, 3, 4, 5, 6, 7] })), "Install pack pc155 (7 cards)", "many cards: a count, not a list");
});

test("each field of the offer: wrong, missing, extra or another shape is refused and nothing is written", async () => {
  const db = await board();
  const cases = [];
  for (const k of SIGN_FIELDS) { cases.push([`${k} missing`, (o) => { delete o[k]; }]); cases.push([`${k} wrong`, (o) => { o[k] = "zz"; }]); }
  cases.push(["extra field", (o) => { o.note = "hello"; }], ["folder up", (o) => { o.folder = "~/../etc"; }], ["folder absolute", (o) => { o.folder = "/etc"; }], ["folder spaces", (o) => { o.folder = "~/a b"; }],
    ["cards empty", (o) => { o.cards = []; }], ["cards words", (o) => { o.cards = ["c1"]; }], ["cards twice", (o) => { o.cards = [1, 1]; }], ["installed missing", (o) => { delete o.installed; }],
    ["kind missing", (o) => { delete o.kind; }], ["kind other", (o) => { o.kind = "close"; }], ["pin equals from", (o) => { o.pin = o.from; o.installed = o.from; }]);
  for (const [name, f] of cases) { const o = offer(); f(o); const r = await offerPack(db, T, o); assert.equal(r.ok, false, name); }
  assert.deepEqual(await all(db), [], "nothing was written");
  assert.equal(rule(await offerPack(db, T, null)), "pack-offer-shape");
  assert.equal(rule(await offerPack(db, T, [])), "pack-offer-shape");
});

test("from must be the pin installed now: otherwise nothing is posted", async () => {
  const db = await board();
  const r = await offerPack(db, T, offer({ installed: h("c", 40) }));
  assert.equal(rule(r), "pack-offer-not-from-installed");
  assert.deepEqual(await all(db), []);
});

test("one install ask stays open: the same pack twice does nothing, a newer pack replaces the older (called off, linked), an older or same-number pack with other hashes is refused", async () => {
  const db = await board();
  const first = await offerPack(db, T, offer());
  assert.equal(first.ok, true);
  const again = await offerPack(db, T + MIN, offer());
  assert.equal(again.unchanged, true);
  assert.equal((await all(db)).length, 1);
  assert.equal(rule(await offerPack(db, T + MIN, offer({ deploy: h("9") }))), "pack-offer-same-number");
  const next = await offerPack(db, T + 2 * MIN, offer({ pack: "pc156", pin: h("d", 40), cards: [1472, 1473] }));
  assert.equal(next.ok, true, JSON.stringify(next));
  const rows = await all(db);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].outdated_by, "Program");
  assert.equal(rows[0].replaced_by, next.num);
  assert.equal((await open(db)).length, 1);
  assert.equal(rule(await offerPack(db, T + 3 * MIN, offer())), "pack-offer-older", "a lower pack number than the open one");
  assert.equal((await open(db)).length, 1);
});

test("an ask he has answered is never called off; a later pack is a new ask beside it", async () => {
  const db = await board();
  const first = await offerPack(db, T, offer());
  await answerAsk(db, T + MIN, "owner", { id: first.id, answer: "Done" });
  const next = await offerPack(db, T + 2 * MIN, offer({ pack: "pc156", pin: h("d", 40) }));
  assert.equal(next.ok, true);
  const kept = (await all(db))[0];
  assert.equal(kept.outdated_at, null, "the answered ask stays as he left it");
});

test("a withdrawn sign calls off that pack's open ask and nothing else; asks of other packs and answered ones stay", async () => {
  const db = await board();
  const a = await offerPack(db, T, offer());
  assert.equal(rule(await offerPack(db, T, { kind: "withdraw", pack: "pc155", pin: h("b", 40), why: "x" })), "pack-offer-shape");
  assert.equal(rule(await offerPack(db, T, { kind: "withdraw", pack: "155", pin: h("b", 40) })), "pack-offer-shape");
  const w = await offerPack(db, T + MIN, { kind: "withdraw", pack: "pc156", pin: h("d", 40) });
  assert.deepEqual(w.outdated, [], "another pack's withdrawal calls nothing off");
  assert.equal((await open(db)).length, 1);
  const answered = await offerPack(db, T + MIN + 1, offer({ pack: "pc156", pin: h("d", 40) }));
  await answerAsk(db, T + MIN + 2, "owner", { id: answered.id, answer: "Done" });
  const done = await offerPack(db, T + 2 * MIN, { kind: "withdraw", pack: "pc155", pin: h("b", 40) });
  assert.deepEqual(done.outdated, [], "pc155's ask was already called off by pc156; nothing else is touched");
  const again = await offerPack(db, T + 3 * MIN, { kind: "withdraw", pack: "pc156", pin: h("d", 40) });
  assert.deepEqual(again.outdated, [], "an ask he has answered is never called off");
  assert.equal((await all(db)).find((r) => r.id === answered.id).outdated_at, null);
});

test("a pack with a hooks, landing or probe step carries each as its own line with its own signed hash, in the steps file's order", () => {
  const o = offer({ hooks: h("5"), land: h("6"), probes: h("7") });
  const c = installCommands(o);
  assert.equal(c.length, 5);
  assert.ok(!c.some((l) => /No restart needed/.test(l)), "a pack that changes a hook file asks for the restart");
  assert.match(c[1], new RegExp(`board-store-hooks-pc155\\.mjs \\| cut -c1-64\\)" = ${h("5")} \\]; then node ~/Documents/Packs/board-store-hooks-pc155\\.mjs;`));
  assert.match(c[2], /quit the app and open it again/);
  assert.match(c[3], new RegExp(`board-store-land-pc155\\.mjs.*= ${h("6")}`));
  assert.match(c[4], new RegExp(`board-store-probes-pc155\\.mjs.*= ${h("7")}`));
  assert.equal(installCommands(offer({ land: h("6") })).length, 2, "only the steps the pack has");
  // a pack that changes no file a session has loaded: the restart line says none is needed and to ignore the hooks line's last words
  const n = installCommands(offer({ hooks: h("5"), restart: false }));
  assert.equal(n.length, 3);
  assert.ok(!n.some((l) => /quit the app/.test(l)));
  assert.match(n[2], /No restart needed/);
  assert.match(n[2], /Ignore the last words of the hooks line/);
  assert.equal(installCommands(offer({ restart: false })).length, 1, "no hooks step: no restart line at all");
  for (const bad of [undefined, null, 1, "true", "yes"]) assert.equal(packOfferRefusal(offer({ restart: bad }), { on: true })?.rule, "pack-offer-shape", String(bad));
  assert.equal(packOfferRefusal(o, { on: true }), null);
});

test("only the collector reaches it: the probe role is served, every other role is refused", async () => {
  const env = { DB: await board() };
  const call = (role, body) => worker.fetch(new Request("https://board.test/api/probe/pack-offer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env, null, T, async () => ({ who: role, role }));
  for (const role of ["agent", "owner", "manager-door"]) assert.equal((await call(role, offer())).status, 403, role);
  assert.deepEqual(await all(env.DB), []);
  const ok = await call("probe", offer());
  assert.equal(ok.status, 200);
  assert.equal((await open(env.DB)).length, 1);
  assert.equal((await call("probe", { ...offer(), note: "x" })).status, 422);
});

test("\"Program\" is the program's own name: no role asks, posts or closes as it, on the shared door, and no tool is an offer tool", async () => {
  const env = { DB: await board(), CONNECTOR_HASH: await sha(SECRET) };
  const raw = async (params, method = "tools/call") => (await (await worker.fetch(new Request(`https://board.test/mcp/${SECRET}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), env, null, T, async () => null)).json());
  const names = (await raw({}, "tools/list")).result.tools.map((t) => t.name);
  assert.equal(names.some((n) => /offer|pack/.test(n)), false, "no tool reaches the offer");
  const asAsk = { type: "Terminal", title: "Install pack pc999", commands: ["echo hello"] };
  // Writing as Program (the `as` of any tool) is no roster role: refused before the tool.
  for (const [name, args] of [["ask", asAsk], ["post", { thread_id: "t-1", body: "hello" }], ["card_create", { id: "x-card", title: "n" }], ["ask_close", { id: "t1" }]]) {
    const r = await raw({ name, arguments: { as: "Program", ...args } });
    assert.match(JSON.stringify(r.error ?? r.result), /roster|reserved-name/, `${name} as Program is refused`);
  }
  // A role naming Program as the asker of an ask is refused by the reserved name itself.
  const claimed = await raw({ name: "ask", arguments: { as: "Boardsmith", asked_by: "Program", ...asAsk } });
  assert.equal(claimed.result?.isError, true, "asked_by Program from a role");
  assert.match(JSON.stringify(claimed.result), /reserved-name/, "refused by the reserved name itself, not by another rule");
  assert.deepEqual(await open(env.DB), [], "no ask by Program was made");
});

test("a pack whose deploy step ran keeps its ask when a later pack comes (its hooks, landing or probes step may still wait); one that never ran is called off (Checker 2 F3)", async () => {
  const db = await board();
  const first = await offerPack(db, T, offer());
  const next = await offerPack(db, T + MIN, offer({ pack: "pc156", pin: h("d", 40), from: h("b", 40), installed: h("b", 40), kept: [155] }));
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.deepEqual(next.outdated, [], "pc155's ask stays");
  assert.equal((await open(db)).length, 2, "both stand until he answers them");
  const third = await offerPack(db, T + 2 * MIN, offer({ pack: "pc157", pin: h("e", 40), from: h("d", 40), installed: h("d", 40), kept: [155] }));
  assert.deepEqual(third.outdated, [next.num], "pc156 never ran: called off; pc155 ran: kept");
  assert.equal(first.ok, true);
  for (const bad of [{ kept: "155" }, { kept: [155, 155] }, { kept: [156] }, { kept: [-1] }, { kept: [1.5] }, { kept: Array.from({ length: 21 }, (_, i) => i) }, { kept: undefined }]) assert.equal(rule(await offerPack(db, T + 3 * MIN, offer(bad))), "pack-offer-shape", JSON.stringify(bad));
});

test("the ask is written first and the older one called off second: when the second write fails there are two open asks, never none, and the same offer on the next run finishes it (Manager)", async () => {
  const db = await board();
  const a = await offerPack(db, T, offer());
  assert.equal((await open(db)).length, 1);
  let fail = true;
  const flaky = { ...db, prepare: (sql) => { const st = db.prepare(sql); return /^UPDATE asks SET outdated_at/.test(sql) && fail ? { ...st, bind: (...x) => ({ ...st.bind(...x), run: async () => { throw new Error("D1 went away"); } }) } : st; } };
  const next = offer({ pack: "pc156", pin: h("d", 40), from: h("b", 40), installed: h("b", 40) });
  await assert.rejects(() => offerPack(flaky, T + MIN, next), /D1 went away/);
  assert.equal((await open(db)).length, 2, "the new ask is there and the old one still stands: he has an install ask, never none");
  fail = false;
  const again = await offerPack(flaky, T + 2 * MIN, next);
  assert.equal(again.ok, true);
  assert.equal(again.unchanged, true, "the ask is not written twice");
  assert.deepEqual(again.outdated, [a.num], "the older one is called off now");
  const rows = await open(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title.startsWith("Install pack pc156"), true);
});

test("an ask Manager closed (or the owner answered and it was closed) is not posted again on the next run; a re-signed pack with other hashes is a new offer (Checker 2 INFO)", async () => {
  const db = await board();
  const a = await offerPack(db, T, offer());
  await db.prepare("UPDATE asks SET closed_at = ? WHERE id = ?").bind(T + MIN, a.id).run();
  const again = await offerPack(db, T + 2 * MIN, offer());
  assert.deepEqual([again.ok, again.unchanged, again.closed], [true, true, true]);
  assert.equal((await all(db)).length, 1, "nothing new was written");
  const other = await offerPack(db, T + 3 * MIN, offer({ deploy: h("9") }));
  assert.equal(other.ok, true, "other hashes are a different offer");
  assert.equal(other.unchanged, undefined);
});

test("the setting gates offers only: a withdrawal goes through with the setting off, and it says why in its own fixed words (Security R3 and INFO)", async () => {
  const off = await board(false);
  assert.equal(rule(await offerPack(off, T, offer())), "pack-offer-off");
  const on = await board(true);
  const a = await offerPack(on, T, offer());
  await on.prepare("UPDATE evidence SET value = ? WHERE key = 'knobs'").bind(JSON.stringify({ values: { packOfferOn: 0 }, ignored: [] })).run();
  assert.equal(rule(await offerPack(on, T + MIN, offer({ pack: "pc156", pin: h("d", 40) }))), "pack-offer-off", "an offer is refused with the setting off");
  const w = await offerPack(on, T + 2 * MIN, { kind: "withdraw", pack: "pc155", pin: h("b", 40) });
  assert.deepEqual(w.outdated, [a.num], "a withdrawal is taken with the setting off");
  assert.equal((await open(on)).length, 0);
  assert.equal((await all(on))[0].outdated_reason, "Security withdrew its sign of this pack.");
  const b = await offerPack(await board(true), T, offer());
  const db2 = await board(true);
  const c = await offerPack(db2, T, offer());
  const wc = await offerPack(db2, T + MIN, { kind: "withdraw", pack: "pc155", pin: h("b", 40), why: "changed" });
  assert.deepEqual(wc.outdated, [c.num]);
  assert.equal((await all(db2))[0].outdated_reason, "A file of this pack changed after Security signed it.");
  assert.equal(rule(await offerPack(db2, T + 2 * MIN, { kind: "withdraw", pack: "pc155", pin: h("b", 40), why: "because I say so" })), "pack-offer-shape");
  assert.equal(b.ok, true);
});

test("a pack called off and then signed again with the same files is offered again, even after he closed the called-off ask (Checker 2 F10)", async () => {
  const db = await board();
  const a = await offerPack(db, T, offer());
  const w = await offerPack(db, T + MIN, { kind: "withdraw", pack: "pc155", pin: h("b", 40) });
  assert.deepEqual(w.outdated, [a.num]);
  await db.prepare("UPDATE asks SET closed_at = ? WHERE id = ?").bind(T + 2 * MIN, a.id).run();
  const again = await offerPack(db, T + 3 * MIN, offer());
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.unchanged, undefined, "a new ask, not 'closed, unchanged'");
  assert.equal((await open(db)).length, 1);
});

test("Security's spellings: only the tool's exact SAFE is safe; every other note is not safe and calls the ask off; a note for another pack is not about this one (#C1476, Security R4)", () => {
  const pin = SIGN.pin, safe = `${safeLine(SIGN)}\nsigned-by: Security`, S = (n) => signOf(n, "pc155", pin).state;
  const unsafeOf = (pack, p) => `UNSAFE pack=${pack} pin=${p}\nsigned-by: Security`;
  assert.equal(S(safe), "safe");
  assert.equal(S(`${safe}\n`), "safe", "a trailing newline");
  const against = {
    "1 the tool's UNSAFE": unsafeOf("pc155", pin),
    "2 UNSAFE with a reason": `UNSAFE pack=pc155 pin=${pin} why=bad\nsigned-by: Security`,
    "3 a reason line": `UNSAFE pack=pc155 pin=${pin}\nsigned-by: Security\nthe hooks step reads the token`,
    "4 UNSAFE alone": "UNSAFE",
    "5 UNSAFE and a pack": `UNSAFE: pack pc155 at ${pin}; reason`,
    "6 UNSAFE pc155": "UNSAFE pc155",
    "7 commas": `UNSAFE pack=pc155, pin=${pin}, bad`,
    "8 lower case": unsafeOf("pc155", pin).replace("UNSAFE", "unsafe"),
    "9 RISKS": `RISKS: pc155 reads the token\nsigned-by: Security`,
    "9b do not install": "do not install pc155",
    "10a SAFE with a wrong field": safe.replace(`deploy=${h("1")}`, `deploy=${h("1", 63)}`),
    "10b SAFE with a missing field": safe.replace(" probes=none", ""),
    "10c SAFE by another signer": `${safeLine(SIGN)}\nsigned-by: Builder`,
    "10d SAFE with no signer": safeLine(SIGN),
    "11 SAFE with extra text": `${safeLine(SIGN)} but check the hooks\nsigned-by: Security`,
    "12 extra spaces": safe.replace("SAFE pack", "SAFE  pack"),
    "13 lower-case safe": safe.replace("SAFE", "safe"),
    "14 free text only": "looks fine to me",
    "15 UNSAFE for the pin only": `UNSAFE pin=${pin}`,
    "16 SECURE": "SECURE ok",
  };
  for (const [name, note] of Object.entries(against)) {
    assert.equal(S(note), "withdrawn", name);
    assert.equal(S(`${safe}\n\n${note}`), "withdrawn", `${name}: after a good SAFE`);
    assert.equal(S(`${note}\n\n${safe}`), "safe", `${name}: a later good SAFE restores it`);
  }
  assert.equal(S(""), "none", "an empty note is no note");
  assert.equal(S(null), "none");
  // another pack or pin in the tool's own form says nothing about this one: pc15 is not pc155, and a rebuilt pack at the same tip has two blocks
  assert.equal(S(`${safe}\n\n${unsafeOf("pc15", pin)}`), "safe");
  assert.equal(S(`${safe}\n\n${unsafeOf("pc1555", pin)}`), "safe");
  assert.equal(S(`${safe}\n\n${unsafeOf("pc155", h("9", 40))}`), "safe");
  assert.equal(S(`${safe}\n\n${safeLine({ ...SIGN, pack: "pc156" })}\nsigned-by: Security`), "safe");
  assert.equal(signOf(`${safeLine({ ...SIGN, pack: "pc156" })}\nsigned-by: Security`, "pc155", pin).state, "none");
  assert.equal(S(`${unsafeOf("pc15", pin)}`), "none", "no block about this pack");
});

// #C1477 (Checker 2's F15): whether the app must be restarted can change while the same pack is offered (the owner runs or skips a hooks step, so the commit the hooks run moves). The comparison that says
// "this is the same pack" leaves those two lines out: a change in them is a correction of the open ask, once, never a refusal and never a moment with no install ask.
test("an open offer whose restart need changes is corrected once, in both directions; nothing changed writes nothing; the hashes still decide the pack (#C1477, Checker 2 F15)", async () => {
  const db = await board();
  const first = await offerPack(db, T, offer({ restart: false, hooks: h("5") }));
  assert.equal(first.ok, true, JSON.stringify(first));
  const lines = async () => JSON.parse((await open(db))[0].body).commands;
  assert.match((await lines()).join("\n"), /No restart needed/);
  // nothing changed: nothing written
  const same = await offerPack(db, T + MIN, offer({ restart: false, hooks: h("5") }));
  assert.equal(same.unchanged, true);
  assert.equal((await all(db)).length, 1);
  // no -> yes: a new ask of the same pack carries the restart words, the old one is called off and linked, one open ask all the while
  const yes = await offerPack(db, T + 2 * MIN, offer({ restart: true, hooks: h("5") }));
  assert.equal(yes.ok, true, JSON.stringify(yes));
  assert.equal(yes.unchanged, undefined, "a new ask");
  assert.deepEqual(yes.corrected, [first.num]);
  assert.equal((await open(db)).length, 1);
  assert.match((await lines()).join("\n"), /Now quit the app and open it again/);
  assert.doesNotMatch((await lines()).join("\n"), /No restart needed/);
  const rows = await all(db);
  assert.equal(rows[0].outdated_by, "Program");
  assert.equal(rows[0].replaced_by, yes.num);
  assert.match(rows[0].outdated_reason, /restart/);
  // the same words again: nothing written
  const again = await offerPack(db, T + 3 * MIN, offer({ restart: true, hooks: h("5") }));
  assert.equal(again.unchanged, true);
  assert.equal((await all(db)).length, 2);
  // yes -> no
  const no = await offerPack(db, T + 4 * MIN, offer({ restart: false, hooks: h("5") }));
  assert.equal(no.ok, true);
  assert.deepEqual(no.corrected, [yes.num]);
  assert.equal((await open(db)).length, 1);
  assert.match((await lines()).join("\n"), /No restart needed/);
  // other hashes of the same pack are still refused, whatever the restart words
  assert.equal(rule(await offerPack(db, T + 5 * MIN, offer({ restart: true, hooks: h("6") }))), "pack-offer-same-number");
  assert.equal((await open(db)).length, 1);
});

test("a correction whose second write fails leaves two open asks, never none, and the next run calls the wrong one off; an answered ask is not undone; a closed one is not posted again for words alone (#C1477)", async () => {
  const db = await board();
  const a = await offerPack(db, T, offer({ restart: false, hooks: h("5") }));
  let fail = true;
  const flaky = { ...db, prepare: (sql) => { const st = db.prepare(sql); return /^UPDATE asks SET outdated_at/.test(sql) && fail ? { ...st, bind: (...x) => ({ ...st.bind(...x), run: async () => { throw new Error("D1 went away"); } }) } : st; } };
  const next = offer({ restart: true, hooks: h("5") });
  await assert.rejects(() => offerPack(flaky, T + MIN, next), /D1 went away/);
  assert.equal((await open(db)).length, 2, "the corrected ask is there and the old one stands: he has an install ask, never none");
  fail = false;
  const again = await offerPack(flaky, T + 2 * MIN, next);
  assert.equal(again.ok, true);
  assert.equal(again.unchanged, true, "the corrected ask is not written twice");
  assert.deepEqual(again.corrected, [a.num]);
  assert.equal((await open(db)).length, 1);
  // he answered it: the words changing later never undoes his answer or posts another ask
  const only = (await open(db))[0];
  await answerAsk(db, T + 3 * MIN, "owner", { id: only.id, answer: "Done" });
  const late = await offerPack(db, T + 4 * MIN, offer({ restart: false, hooks: h("5") }));
  assert.equal(late.unchanged, true, JSON.stringify(late));
  assert.equal((await all(db)).length, 2);
  assert.equal((await all(db)).at(-1).outdated_at, null, "his answered ask stands");
  // a closed ask of this pack: the other restart words do not post it again
  const db2 = await board();
  const c = await offerPack(db2, T, offer({ restart: false, hooks: h("5") }));
  await db2.prepare("UPDATE asks SET closed_at = ? WHERE id = ?").bind(T + MIN, c.id).run();
  const closed = await offerPack(db2, T + 2 * MIN, offer({ restart: true, hooks: h("5") }));
  assert.deepEqual([closed.ok, closed.unchanged, closed.closed], [true, true, true]);
  assert.equal((await all(db2)).length, 1);
});

// #C1477 (Checker 2's F2 and B2/B7, Security's INFO): after a failed call-off two asks of the pack are open. The one he answered stands, whichever it is and whatever its words, and the other is called off.
test("two open asks of one pack after a failed call-off: the one he answers stands (old words or new), the other is called off, and he is never left with no ask (#C1477, Checker 2 F2)", async () => {
  for (const answerOld of [true, false]) {
    const db = await board();
    const a = await offerPack(db, T, offer({ restart: false, hooks: h("5") }));
    let fail = true;
    const flaky = { ...db, prepare: (sql) => { const st = db.prepare(sql); return /^UPDATE asks SET outdated_at/.test(sql) && fail ? { ...st, bind: (...x) => ({ ...st.bind(...x), run: async () => { throw new Error("D1 went away"); } }) } : st; } };
    const next = offer({ restart: true, hooks: h("5") });
    await assert.rejects(() => offerPack(flaky, T + MIN, next), /D1 went away/);
    const both = await open(db);
    assert.equal(both.length, 2);
    const [oldAsk, newAsk] = both;
    fail = false;
    await answerAsk(db, T + 2 * MIN, "owner", { id: (answerOld ? oldAsk : newAsk).id, answer: "Done" });
    const r = await offerPack(flaky, T + 3 * MIN, next);
    assert.equal(r.ok, true, JSON.stringify(r));
    const rows = await all(db);
    const keep = rows.find((x) => x.id === (answerOld ? oldAsk : newAsk).id), gone = rows.find((x) => x.id === (answerOld ? newAsk : oldAsk).id);
    assert.equal(keep.outdated_at, null, `his answered ask stands (${answerOld ? "old" : "new"} words)`);
    assert.notEqual(gone.outdated_at, null, "the other one is called off");
    assert.equal(gone.replaced_by, keep.num);
    assert.match(gone.outdated_reason, /the ask of the same pack that stands/, "#C1480: the reason names the ask the link goes to, the answered one, not a new ask");
    assert.doesNotMatch(gone.outdated_reason, /the new ask/);
    assert.equal(r.num, keep.num, "the offer's result is his answered ask");
    const again = await offerPack(flaky, T + 4 * MIN, next);
    assert.equal(again.unchanged, true);
    assert.equal(again.corrected, undefined, "nothing more to call off");
    assert.equal((await all(db)).length, 2, "no third ask");
  }
});

test("both asks of the pack answered before the next run: neither is called off (#C1477, Checker 2 B7)", async () => {
  const db = await board();
  await offerPack(db, T, offer({ restart: false, hooks: h("5") }));
  let fail = true;
  const flaky = { ...db, prepare: (sql) => { const st = db.prepare(sql); return /^UPDATE asks SET outdated_at/.test(sql) && fail ? { ...st, bind: (...x) => ({ ...st.bind(...x), run: async () => { throw new Error("D1 went away"); } }) } : st; } };
  const next = offer({ restart: true, hooks: h("5") });
  await assert.rejects(() => offerPack(flaky, T + MIN, next), /D1 went away/);
  fail = false;
  for (const a of await open(db)) await answerAsk(db, T + 2 * MIN, "owner", { id: a.id, answer: "Done" });
  const r = await offerPack(flaky, T + 3 * MIN, next);
  assert.equal(r.ok, true);
  assert.deepEqual((await all(db)).map((x) => x.outdated_at), [null, null], "he answered both: both stand");
  assert.equal(r.corrected, undefined);
});
