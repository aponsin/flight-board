// The window.claude shim (#C723): run the shim's own text in a vm against a fake /api/compat, and check what the old page's data
// block sees (snapshots in the old doc shape, the probe event, refused writes rejecting, polling paused while hidden).
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { COMPAT_SHIM } from "../worker/compat-shim.mjs";

function world() {
  const calls = [], timers = [];
  let compat = { tag: "1", at: 1, collections: { waiting: [{ id: "t1", kind: "action", text: "Run it", since: 5 }], todo: [] }, probe: { v: 1, board: { boardId: "b", at: 1 }, cards: {}, agents: {} } };
  let writeAnswer = { status: 200, body: { ok: true } }, down = false;
  const headers = (h) => ({ get: (k) => h[k.toLowerCase()] ?? null });
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (down) throw new Error("offline");
    if (url === "/api/compat") {
      if (init.headers?.["if-none-match"] === `"c-${compat.tag}"`) return { status: 304, ok: false, headers: headers({}) };
      return { status: 200, ok: true, headers: headers({ etag: `"c-${compat.tag}"` }), json: async () => compat };
    }
    return { status: writeAnswer.status, ok: writeAnswer.status < 300, json: async () => writeAnswer.body };
  };
  const document = { hidden: false, addEventListener(t, f) { (document.l ??= {})[t] = f; } };
  const window = {};
  vm.runInNewContext(COMPAT_SHIM, { window, fetch, document, setInterval: (f) => (timers.push(f), timers.length), JSON, Promise, Object, String, Error });
  return { window, calls, timers, document, set: (c) => (compat = { ...compat, ...c }), answer: (a) => (writeAnswer = a), down: (v) => (down = v) };
}
const tick = () => new Promise((r) => setImmediate(r));

test("the db snapshot is the old shape: docs with id and data()", async () => {
  const w = world(); const db = await w.window.claude.use("db"); let snap;
  db.collection("waiting").onSnapshot((s) => (snap = s));
  await tick();
  assert.deepEqual(snap.docs.map((d) => ({ id: d.id, ...d.data() })), [{ id: "t1", kind: "action", text: "Run it", since: 5 }]);
  let empty; db.collection("messages").onSnapshot((s) => (empty = s)); await tick();
  assert.equal(empty.docs.length, 0);
});

test("a poll with nothing new sends If-None-Match and tells nobody; a change tells only that collection", async () => {
  const w = world(); const db = await w.window.claude.use("db"); let waiting = 0, todo = 0;
  db.collection("waiting").onSnapshot(() => waiting++); db.collection("todo").onSnapshot(() => todo++);
  await tick(); assert.deepEqual([waiting, todo], [1, 1]);
  await w.timers[0](); await tick();
  assert.equal(w.calls.at(-1).init.headers["if-none-match"], '"c-1"'); assert.deepEqual([waiting, todo], [1, 1]);
  w.set({ tag: "2", collections: { waiting: [{ id: "t1", kind: "action", text: "Run it", since: 5 }], todo: [{ id: "a", text: "x" }] } });
  await w.timers[0](); await tick(); assert.deepEqual([waiting, todo], [1, 2]);
});

test("nothing is polled while the tab is hidden", async () => {
  const w = world(); (await w.window.claude.use("db")).collection("waiting").onSnapshot(() => {}); await tick();
  const n = w.calls.length; w.document.hidden = true; await w.timers[0](); assert.equal(w.calls.length, n);
});

test("the probe reaches watchTool as the old state tool's event", async () => {
  const w = world(); const mcp = await w.window.claude.use("mcp"); const evs = [];
  mcp.watchTool("Flight Board State", "board_state", null, (e) => evs.push(e), { refetchInterval: 1 });
  await tick(); assert.equal(evs.length, 1); assert.equal(evs[0].type, "data"); assert.equal(evs[0].result.payload.v, 1);
});

test("a refused write rejects with the rule and detail; an accepted one is sent as JSON and re-reads at once", async () => {
  const w = world(); const db = await w.window.claude.use("db"); db.collection("waiting").onSnapshot(() => {}); await tick();
  w.answer({ status: 422, body: { ok: false, refused: { rule: "no-route-yet", detail: "messages/m1: nope" } } });
  await assert.rejects(db.doc("messages/m1").set({ text: "hi" }), /no-route-yet: messages\/m1: nope/);
  w.answer({ status: 200, body: { ok: true } });
  const before = w.calls.length;
  await db.doc("waiting/t1").update({ done: true });
  const post = w.calls.find((c) => c.url === "/api/compat/write" && JSON.parse(c.init.body).op === "update");
  assert.deepEqual(JSON.parse(post.init.body), { op: "update", path: "waiting/t1", data: { done: true } });
  assert.equal(post.init.headers["content-type"], "application/json");
  assert.ok(w.calls.length > before + 1, "a read followed the write");
});

test("a failing poll tells the error handler once per streak, and the other handles are absent", async () => {
  const w = world(); const db = await w.window.claude.use("db"); let errs = 0;
  db.collection("waiting").onSnapshot(() => {}, () => errs++); await tick();
  w.down(true); await w.timers[0](); await w.timers[0](); await tick(); assert.equal(errs, 1);
  assert.equal(await w.window.claude.use("comments"), null); assert.equal(await w.window.claude.use("toString"), null);
});

// #C726 C1: assets.upload sends the file (#C1433: its own bytes, to /api/files/raw) and answers in the artifact store's shape; a refusal
// rejects with the code the page's message knows.
function fileWorld(answer, filesOn = true) {
  const calls = [];
  const fetch = async (url, init = {}) => { calls.push({ url, init }); return { status: answer.status, ok: answer.status < 300, json: async () => answer.body }; };
  class FileReader { readAsDataURL(f) { this.result = `data:${f.type};base64,${f.b64}`; setImmediate(() => this.onload()); } }
  const clicks = [], made = [];
  const document = { hidden: false, addEventListener() {}, body: { appendChild() {} }, createElement: () => { const a = { click: () => clicks.push({ href: a.href, download: a.download }), remove() {} }; made.push(a); return a; } };
  const URL = { createObjectURL: () => "blob:x", revokeObjectURL() {} };
  const window = {};
  // #C725 B1: the shim ships with FILES_ON = true (the answer and message routes take files); a test turns it off to check the gate.
  const shim = filesOn ? COMPAT_SHIM : COMPAT_SHIM.replace("var FILES_ON = true;", "var FILES_ON = false;");
  if (!filesOn) assert.notEqual(shim, COMPAT_SHIM, "the flag is in the shim");
  vm.runInNewContext(shim, { window, fetch, document, FileReader, URL, setInterval: () => 1, setTimeout: () => 1, JSON, Promise, Object, String, Error, encodeURIComponent });
  return { window, calls, clicks };
}
test("Attach stays off until the answer and message routes take files: no assets handle while FILES_ON is false; saving works", async () => {
  const w = fileWorld({ status: 200, body: {} }, false);
  assert.equal(await w.window.claude.use("assets"), null);
  assert.equal(typeof (await w.window.claude.use("downloads")).save, "function");
});

test("the owner's messages carry the page's OWNER name on the page and the store's word \"owner\" on the way back (#C725 B1)", async () => {
  const calls = [];
  const compat = { tag: "1", at: 1, collections: { messages: [{ id: "m1-a", thread: "t1", from: "owner", text: "hi", at: 1 }, { id: "m2-b", thread: "t1", from: "Manager", text: "yo", at: 2 }] }, probe: null };
  const fetch = async (url, init = {}) => { calls.push({ url, init }); return url === "/api/compat" ? { status: 200, ok: true, headers: { get: () => '"c-1"' }, json: async () => compat } : { status: 200, ok: true, json: async () => ({ ok: true }) }; };
  const window = {};
  vm.runInNewContext(COMPAT_SHIM, { window, fetch, document: { hidden: false, addEventListener() {} }, OWNER: "Pat", setInterval: () => 1, JSON, Promise, Object, String, Error });
  const db = await window.claude.use("db"); let snap;
  db.collection("messages").onSnapshot((s) => (snap = s));
  await tick();
  assert.deepEqual(snap.docs.map((d) => d.data().from), ["Pat", "Manager"]);
  await db.doc("messages/m3-c").set({ thread: "t1", from: "Pat", text: "ok", at: 3 });
  const sent = JSON.parse(calls.find((c) => c.url === "/api/compat/write").init.body);
  assert.equal(sent.data.from, "owner");
  // Only messages are renamed: another collection's field called from is the page's own, left as it is.
  await db.doc("todo/x1").set({ text: "t", from: "Pat" });
  const other = JSON.parse(calls.filter((c) => c.url === "/api/compat/write").pop().init.body);
  assert.equal(other.data.from, "Pat");
});
test("assets.upload posts the file's own bytes (#C1433) and returns {id, contentType, sizeBytes}; a refusal rejects with the page's code", async () => {
  const ok = fileWorld({ status: 200, body: { ok: true, id: "abcdefghijklmnop", contentType: "video/quicktime", sizeBytes: 4 } });
  const assets = await ok.window.claude.use("assets");
  const file = { name: "Clip été.mov", type: "video/quicktime", b64: "AAAAFGZ0eXBxdCAg" };
  const res = await assets.upload(file, { type: "video/quicktime" });
  assert.deepEqual({ ...res }, { id: "abcdefghijklmnop", contentType: "video/quicktime", sizeBytes: 4 });
  // POST /api/files/raw: the File itself as the body (no base64, no FileReader), its type as content-type, its name URI-encoded in x-file-name.
  assert.equal(ok.calls[0].url, "/api/files/raw"); assert.equal(ok.calls[0].init.method, "POST"); assert.equal(ok.calls[0].init.credentials, "same-origin");
  assert.equal(ok.calls[0].init.headers["content-type"], "video/quicktime"); assert.equal(ok.calls[0].init.headers["x-file-name"], "Clip%20%C3%A9t%C3%A9.mov");
  assert.equal(ok.calls[0].init.body, file);
  const bare413 = fileWorld({ status: 413, body: null });
  await assert.rejects((await bare413.window.claude.use("assets")).upload({ name: "a.mp4", type: "video/mp4" }, {}), (e) => e.code === "too_large", "the Worker's bare 413 reads as too large");
  for (const [rule, code] of [["file-too-large", "too_large"], ["file-type", "unsupported_type"], ["file-quota", "quota_or_state"], ["file-quota-daily", "quota_or_state"], ["file-store-off", "store_unavailable"], ["file-unknown", "file-unknown"]]) {
    const w = fileWorld({ status: 422, body: { ok: false, refused: { rule, detail: "x" } } });
    await assert.rejects((await w.window.claude.use("assets")).upload({ name: "a", type: "image/png", b64: "" }, {}), (e) => e.code === code);
  }
  const down = fileWorld({ status: 503, body: {} });
  await assert.rejects((await down.window.claude.use("assets")).upload({ name: "a", type: "image/png", b64: "" }, {}), (e) => e.code === "store_unavailable");
});
test("downloads.save saves the blob under its file name through a download link", async () => {
  const w = fileWorld({ status: 200, body: {} });
  await (await w.window.claude.use("downloads")).save({ filename: "notes.txt", data: {} });
  assert.deepEqual(w.clicks, [{ href: "blob:x", download: "notes.txt" }]);
});

test("unsubscribing stops delivery", async () => {
  const w = world(); const db = await w.window.claude.use("db"); let n = 0;
  const off = db.collection("waiting").onSnapshot(() => n++); await tick(); off();
  w.set({ tag: "9", collections: { waiting: [] } }); await w.timers[0](); await tick(); assert.equal(n, 1);
});
