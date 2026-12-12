import test from "node:test";
import assert from "node:assert/strict";
import { smartSort, nextUp } from "../lib/sort.js";

const P = (id) => ({ id, name: id });
const table = {
  a: { limited: true, end: 3000, warn: 100, pct: 95 },
  b: { limited: false, end: null, warn: 90, pct: 30 },
  c: { limited: true, end: 1000, warn: 100, pct: 90 },
  d: { limited: false, end: null, warn: 0, pct: 50 },
};
const info = (id) => table[id];

test("smartSort: clear accounts first, warned accounts below them, limited last by soonest reset", () => {
  assert.deepEqual(smartSort(["a", "b", "c", "d"].map(P), info).map((p) => p.id), ["d", "b", "c", "a"]);
});

test("smartSort: warned accounts keep the user's own order", () => {
  const t = { x: { limited: false, warn: 90 }, y: { limited: false, warn: 95 }, z: { limited: false, warn: 0 } };
  assert.deepEqual(smartSort(["x", "y", "z"].map(P), (id) => t[id]).map((p) => p.id), ["z", "x", "y"]);
});

test("nextUp: prefers accounts Gemini has not warned about, then lowest usage", () => {
  const n = nextUp(["a", "b", "d"].map(P), info);
  assert.equal(n.kind, "free");
  assert.equal(n.profile.id, "d"); // b has lower usage but carries a 90% warning
  assert.equal(n.pct, 50);
});

test("nextUp: soonest reset when all are limited", () => {
  const n = nextUp(["a", "c"].map(P), info);
  assert.equal(n.kind, "reset");
  assert.equal(n.profile.id, "c");
  assert.equal(nextUp([], info), null);
});
