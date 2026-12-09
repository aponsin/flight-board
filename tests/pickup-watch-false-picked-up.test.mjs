// #C1458: "picked-up" only when a clear was seen. 39k working, then 47k idle once ended "picked-up" with no clear in the readings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, FRESH, LOW_START } from "../scripts/pickup-watch.mjs";

const w = (tokens) => ({ state: "working", tokens });
const i = (tokens) => ({ state: "idle", tokens });

test("a session seen working under LOW_START with no clear seen is unconfirmed, not picked-up", () => {
  assert.equal(decide([w(39_000), i(47_000)]), "unconfirmed", "the 12-09 case");
  assert.equal(decide([w(39_000), w(47_000)]), "unconfirmed");
  assert.equal(decide([w(FRESH), i(10_000)]), "unconfirmed", "exactly FRESH is not a reading under it");
  assert.equal(decide([w(LOW_START - 1), i(LOW_START - 1)]), "unconfirmed");
});

test("a seen clear is picked-up: a drop from LOW_START or more to under it, or a working reading under FRESH", () => {
  assert.equal(decide([w(116_000), w(39_000), i(47_000)]), "picked-up", "a drop was seen, then it worked");
  assert.equal(decide([i(LOW_START), w(39_000), i(47_000)]), "picked-up");
  assert.equal(decide([w(4_000), w(20_000), i(30_000)]), "picked-up", "a working reading under FRESH");
  assert.equal(decide([w(39_000), w(116_000), i(47_000)]), "picked-up", "the drop came after the rise");
  assert.equal(decide([i(70_000), w(39_000), i(47_000)]), "picked-up", "70k idle, then 39k working: a drop");
});

test("a fall to exactly LOW_START is no drop under it", () => {
  assert.equal(decide([w(39_000), w(116_000), i(LOW_START)]), "unconfirmed");
});

test("a rise only (no lower reading after a high one) is never a seen clear", () => {
  assert.equal(decide([w(10_000), w(50_000), w(90_000), i(95_000)]), "unconfirmed");
});

test("the other words are untouched", () => {
  assert.equal(decide([w(39_000)]), "wait", "one reading alone");
  assert.equal(decide([w(300_000), i(1_000)]), "send");
  assert.equal(decide([w(300_000), w(2_000)]), "picked-up");
  assert.equal(decide([]), "wait");
});
