// #C1476: the one-line switch for the pack offer changes only packOfferOn, keeps a backup, says what it did, is idempotent and refuses a file it cannot promise to leave otherwise whole. Temporary folders only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packSwitch, main, KEY } from "../scripts/pack-switch.mjs";

const T = 1_800_000_000_000;
const CFG = { title: "A board", owner: "X", repos: { platform: "P", builders: ["B"] }, phases: [["plan", "Plan"], ["build", "Build"]], n: 1.5, nothing: null, text: "é \" \\ ü" };
const fileWith = (cfg, tail = "\n") => { const dir = mkdtempSync(join(tmpdir(), "pack-switch-")), f = join(dir, "board.config.json"); writeFileSync(f, JSON.stringify(cfg, null, 2) + tail); return { dir, f }; };
const read = (f) => JSON.parse(readFileSync(f, "utf8"));
const backups = (dir) => readdirSync(dir).filter((n) => n.includes(".before-packoffer-"));

test("on: sets ops.packOfferOn to 1, changes nothing else, keeps a backup of the old file, and says so", () => {
  const { dir, f } = fileWith(CFG);
  try {
    const old = readFileSync(f, "utf8");
    const r = packSwitch({ action: "on", configPath: f, now: T });
    assert.deepEqual([r.ok, r.changed], [true, true], r.message);
    assert.deepEqual(read(f), { ...CFG, ops: { [KEY]: 1 } });
    assert.equal(readFileSync(f, "utf8"), JSON.stringify({ ...CFG, ops: { [KEY]: 1 } }, null, 2) + "\n");
    assert.equal(backups(dir).length, 1);
    assert.equal(readFileSync(join(dir, backups(dir)[0]), "utf8"), old, "the backup is the old file, byte for byte");
    assert.match(r.message, /ON/);
    assert.match(r.message, /Nothing else in the file changed/);
    assert.ok(r.message.includes(backups(dir)[0]));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("other keys under ops stay, and a value already there is replaced", () => {
  const { dir, f } = fileWith({ ...CFG, ops: { mediaKick: 3, [KEY]: 0, zed: { a: [1, 2] } } });
  try {
    const r = packSwitch({ action: "on", configPath: f, now: T });
    assert.equal(r.changed, true, r.message);
    assert.deepEqual(read(f).ops, { mediaKick: 3, [KEY]: 1, zed: { a: [1, 2] } });
    assert.match(r.message, /from 0 to 1/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("idempotent: the value already there changes nothing, writes no backup and says so; off puts it back", () => {
  const { dir, f } = fileWith(CFG);
  try {
    packSwitch({ action: "on", configPath: f, now: T });
    const once = readFileSync(f, "utf8");
    const again = packSwitch({ action: "on", configPath: f, now: T + 5000 });
    assert.deepEqual([again.ok, again.changed], [true, false]);
    assert.match(again.message, /Already on/);
    assert.equal(readFileSync(f, "utf8"), once);
    assert.equal(backups(dir).length, 1, "no second backup");
    const off = packSwitch({ action: "off", configPath: f, now: T + 10000 });
    assert.equal(off.changed, true, off.message);
    assert.deepEqual(read(f), { ...CFG, ops: { [KEY]: 0 } });
    assert.match(off.message, /OFF/);
    assert.match(off.message, /stay until answered/);
    assert.equal(backups(dir).length, 2);
    const offAgain = packSwitch({ action: "off", configPath: f, now: T + 20000 });
    assert.equal(offAgain.changed, false);
    // off on a file that never had the key: the key is written as 0 (the same as its default), nothing else moves
    const { dir: d2, f: f2 } = fileWith(CFG);
    try { assert.equal(packSwitch({ action: "off", configPath: f2, now: T }).changed, true); assert.deepEqual(read(f2), { ...CFG, ops: { [KEY]: 0 } }); } finally { rmSync(d2, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a file it cannot promise to leave otherwise whole is refused and left as it was: hand-laid-out JSON, no final newline, not JSON, ops not an object, an unreadable path, a word that is not on or off", () => {
  const cases = {
    "tabs": (f) => writeFileSync(f, JSON.stringify(CFG, null, "\t") + "\n"),
    "no final newline": (f) => writeFileSync(f, JSON.stringify(CFG, null, 2)),
    "two final newlines": (f) => writeFileSync(f, JSON.stringify(CFG, null, 2) + "\n\n"),
    "compact": (f) => writeFileSync(f, JSON.stringify(CFG) + "\n"),
    "not json": (f) => writeFileSync(f, "{ not json"),
    "an array": (f) => writeFileSync(f, "[1]\n"),
    "ops is a list": (f) => writeFileSync(f, JSON.stringify({ ...CFG, ops: [1] }, null, 2) + "\n"),
    "ops is null": (f) => writeFileSync(f, JSON.stringify({ ...CFG, ops: null }, null, 2) + "\n"),
    "ops is a number": (f) => writeFileSync(f, JSON.stringify({ ...CFG, ops: 3 }, null, 2) + "\n"),
  };
  for (const [name, make] of Object.entries(cases)) {
    const { dir, f } = fileWith(CFG);
    try {
      make(f);
      const before = readFileSync(f, "utf8");
      const r = packSwitch({ action: "on", configPath: f, now: T });
      assert.equal(r.ok, false, name);
      assert.match(r.message, /^Nothing changed/, name);
      assert.equal(readFileSync(f, "utf8"), before, `${name}: the file is untouched`);
      assert.equal(backups(dir).length, 0, `${name}: no backup`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  const { dir, f } = fileWith(CFG);
  try {
    assert.equal(packSwitch({ action: "on", configPath: join(dir, "nothing-here.json"), now: T }).ok, false);
    for (const word of ["maybe", "", undefined, "ON", "1"]) assert.equal(packSwitch({ action: word, configPath: f, now: T }).ok, false, String(word));
    assert.equal(backups(dir).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the file keeps its permissions, and no temporary file is left behind", () => {
  const { dir, f } = fileWith(CFG);
  try {
    chmodSync(f, 0o600);
    packSwitch({ action: "on", configPath: f, now: T });
    assert.equal(statSync(f).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes(".tmp-")), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the command line: on and off with --config print one message and exit 0; a refusal exits 1; a missing path exits 64", () => {
  const { dir, f } = fileWith(CFG);
  try {
    const lines = [];
    assert.equal(main(["on", "--config", f], { log: (l) => lines.push(l), now: T }), 0);
    assert.equal(lines.length, 1);
    assert.equal(read(f).ops[KEY], 1);
    assert.equal(main(["off", "--config", f], { log: (l) => lines.push(l), now: T + 1000 }), 0);
    assert.equal(read(f).ops[KEY], 0);
    assert.equal(main(["sideways", "--config", f], { log: (l) => lines.push(l) }), 1);
    assert.equal(main(["on", "--config"], { log: (l) => lines.push(l) }), 64);
    assert.equal(main(["on"], { log: (l) => lines.push(l) }), 64, "no default file: the line names it");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
