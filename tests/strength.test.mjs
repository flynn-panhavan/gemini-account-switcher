import test from "node:test";
import assert from "node:assert/strict";
import { passphraseStrength } from "../lib/strength.js";

test("empty is score 0", () => assert.equal(passphraseStrength("").score, 0));
test("short is flagged", () => assert.equal(passphraseStrength("Ab1!").label, "Too short"));
test("repeated characters stay weak", () => assert.ok(passphraseStrength("aaaaaaaaaaaa").score <= 1));
test("long mixed passphrase is strong", () => assert.equal(passphraseStrength("KitsunePass#2025xY").score, 4));
test("score rises with length", () => {
  assert.ok(passphraseStrength("correcthorse").score >= passphraseStrength("correct").score);
});
