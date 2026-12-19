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
const offer = (extra = {}) => ({ kind: "offer", folder: "~/Documents/Packs", installed: SIGN.from, cards: [1472], ...SIGN, ...extra });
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

test("a pack's note: blocks of a sign line and signed-by: Security; the newest block for the pack wins, UNSAFE withdraws, a block with another signer or more lines counts for nothing", () => {
  const safe = `${safeLine(SIGN)}\nsigned-by: Security`, unsafe = `UNSAFE pack=pc155 pin=${h("b", 40)}\nsigned-by: Security`;
  assert.equal(signOf(safe, "pc155", SIGN.pin).state, "safe");
  assert.deepEqual(signOf(safe, "pc155", SIGN.pin).sign, SIGN);
  assert.equal(signOf(`${safe}\n\n${unsafe}`, "pc155", SIGN.pin).state, "withdrawn");
  assert.equal(signOf(`${unsafe}\n\n${safe}`, "pc155", SIGN.pin).state, "safe", "the newest wins");
  assert.equal(signOf(`${safeLine(SIGN)}\nsigned-by: Builder`, "pc155", SIGN.pin).state, "none");
  assert.equal(signOf(`${safeLine(SIGN)}`, "pc155", SIGN.pin).state, "none", "no signer line");
  assert.equal(signOf(`${safeLine(SIGN)}\nsigned-by: Security\nmore`, "pc155", SIGN.pin).state, "none", "nothing else in the block");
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
  assert.match(c[1], new RegExp(`board-store-hooks-pc155\\.mjs \\| cut -c1-64\\)" = ${h("5")} \\]; then node ~/Documents/Packs/board-store-hooks-pc155\\.mjs;`));
  assert.match(c[2], /quit the app and open it again/);
  assert.match(c[3], new RegExp(`board-store-land-pc155\\.mjs.*= ${h("6")}`));
  assert.match(c[4], new RegExp(`board-store-probes-pc155\\.mjs.*= ${h("7")}`));
  assert.equal(installCommands(offer({ land: h("6") })).length, 2, "only the steps the pack has");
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
