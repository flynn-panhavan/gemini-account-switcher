import test from "node:test";
import assert from "node:assert/strict";
import { buildCookieHeader } from "../lib/cookieheader.js";

const c = (name, value, extra = {}) => ({ name, value, ...extra });
const NOW = 1_800_000_000_000;

test("builds a header from the account's cookies", () => {
  const h = buildCookieHeader([c("__Secure-1PSID", "sk"), c("HSID", "hs")], [], NOW);
  assert.equal(h, "__Secure-1PSID=sk; HSID=hs");
});

test("returns empty when there is no sign-in cookie, so nothing half-signed-in is sent", () => {
  assert.equal(buildCookieHeader([c("HSID", "hs")], [], NOW), "");
  assert.equal(buildCookieHeader([], [], NOW), "");
});

test("another account's cookies in the browser never leak in; browser-bound ones (NID, AEC) come from the browser", () => {
  const h = buildCookieHeader(
    [c("__Secure-1PSID", "mine"), c("NID", "stale")],
    [c("__Secure-1PSID", "theirs"), c("HSID", "their-hs"), c("NID", "fresh"), c("AEC", "aec")],
    NOW
  );
  assert.equal(h, "__Secure-1PSID=mine; NID=fresh; AEC=aec");
  assert.ok(!h.includes("theirs") && !h.includes("their-hs"));
});

test("expired cookies are skipped, session cookies are kept", () => {
  const h = buildCookieHeader(
    [c("__Secure-1PSID", "sk", { expirationDate: NOW / 1000 + 60 }), c("old", "x", { expirationDate: NOW / 1000 - 60 }), c("tmp", "y", { session: true })],
    [],
    NOW
  );
  assert.equal(h, "__Secure-1PSID=sk; tmp=y");
});

test("cookies that could break out of the header are dropped", () => {
  const h = buildCookieHeader([c("__Secure-1PSID", "sk"), c("bad", "a; evil=1"), c("bad2", "a\r\nHost: x"), c("a b", "z"), c("a=b", "z")], [], NOW);
  assert.equal(h, "__Secure-1PSID=sk");
});

import { mergeCookies } from "../lib/cookieheader.js";

test("mergeCookies keeps full cookie objects, swaps in the browser's NID cookie, never another account's", () => {
  const acct = [c("__Secure-1PSID", "mine", { domain: ".google.com", path: "/" }), c("NID", "stale", { domain: ".google.com", path: "/" })];
  const live = [c("__Secure-1PSID", "theirs"), c("NID", "fresh", { domain: "google.com", path: "/" }), c("HSID", "their-hs")];
  const out = mergeCookies(acct, live, NOW);
  assert.deepEqual(out.map((x) => [x.name, x.value]), [["__Secure-1PSID", "mine"], ["NID", "fresh"]]);
  assert.equal(out[0].domain, ".google.com");
});
