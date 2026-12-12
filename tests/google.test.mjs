import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { isAuthCookie, sessionCookie, hasSession, headerHasSession, SESSION_COOKIES, BROWSER_BOUND } from "../lib/google.js";

const c = (name, value = "v") => ({ name, value });

test("sign-in cookies are recognised; consent and preference cookies are not", () => {
  for (const n of ["SID", "HSID", "SSID", "APISID", "SAPISID", "LSID", "__Secure-1PSID", "__Secure-3PSID", "__Secure-1PSIDTS", "__Secure-3PSIDCC", "__Secure-1PAPISID", "__Host-GAPS", "__Host-1PLSID", "SIDCC"]) {
    assert.ok(isAuthCookie(c(n)), n);
  }
  for (const n of ["NID", "AEC", "SOCS", "CONSENT", "1P_JAR", "sessionKey", "_ga", "__Secure-ENID"]) {
    assert.ok(!isAuthCookie(c(n)), n);
  }
});

test("browser-bound cookies are never account cookies", () => {
  for (const n of ["NID", "AEC", "SOCS", "CONSENT", "__Secure-ENID", "1P_JAR"]) {
    assert.ok(BROWSER_BOUND.test(n), n);
    assert.ok(!isAuthCookie(c(n)), n);
  }
});

test("the login is identified by __Secure-1PSID first, then the older names", () => {
  assert.equal(sessionCookie([c("SID", "old"), c("__Secure-1PSID", "new")]).value, "new");
  assert.equal(sessionCookie([c("SID", "old")]).value, "old");
  assert.equal(sessionCookie([c("HSID"), c("NID")]), undefined);
  assert.equal(sessionCookie([c("__Secure-1PSID", "")]), undefined, "an empty value is not a login");
  assert.ok(hasSession([c("__Secure-3PSID")]));
  assert.ok(!hasSession([]));
});

test("headerHasSession reads a Cookie header", () => {
  assert.ok(headerHasSession("NID=1; __Secure-1PSID=abc; HSID=2"));
  assert.ok(headerHasSession("SID=abc"));
  assert.ok(!headerHasSession("NID=1; HSID=2"));
  assert.ok(!headerHasSession("xSID=1"), "a longer name that merely ends in SID is not a match");
  assert.ok(!headerHasSession(""));
  assert.ok(!headerHasSession(undefined));
});

// background.js is a classic service worker and cannot import lib/google.js, so it carries a
// copy of the cookie rules. This keeps the two from drifting apart.
test("background.js carries the same cookie rules as lib/google.js", () => {
  const lib = fs.readFileSync(new URL("../lib/google.js", import.meta.url), "utf8");
  const bg = fs.readFileSync(new URL("../background/background.js", import.meta.url), "utf8");
  const grab = (src, re) => {
    const m = re.exec(src);
    assert.ok(m, "pattern not found: " + re);
    return m[1].replace(/\s+/g, "");
  };
  assert.equal(grab(bg, /AUTH_COOKIE =\s*(\/\^.*\$\/);/), grab(lib, /const AUTH =\s*(\/\^.*\$\/);/));
  assert.equal(grab(bg, /SESSION_COOKIES = (\[.*?\]);/), grab(lib, /SESSION_COOKIES = (\[.*?\]);/));
  assert.deepEqual(JSON.parse(grab(bg, /SESSION_COOKIES = (\[.*?\]);/)), SESSION_COOKIES);
});
