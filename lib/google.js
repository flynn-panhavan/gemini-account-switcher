// Google sign-in cookies, shared by the popup and the tests.
//
// Gemini has no login of its own: gemini.google.com uses the browser's Google sign-in.
// That login is a set of cookies on google.com (and accounts.google.com). This file says
// which cookies make up "the login", which one identifies it, and which ones belong to
// the browser rather than to an account.

// Cookies that carry the Google sign-in. Switching accounts removes and restores exactly
// these. Everything else (consent, preferences, anti-abuse) is left alone.
const AUTH =
  /^(?:SID|HSID|SSID|APISID|SAPISID|LSID|OSID|GAPS|SIDCC|ACCOUNT_CHOOSER|SMSV|MULTILOGIN|__Secure-(?:1|3)P(?:SID|APISID|SIDCC|SIDTS|SIDRTS)|__Secure-(?:1|3)PLSID|__Secure-OSID|__Host-(?:1|3)PLSID|__Host-GAPS)$/;

// Browser-bound cookies: they belong to this device, not to an account, and the saved copy
// may be stale, so a tab session always takes them from the live browser.
export const BROWSER_BOUND = /^(?:NID|AEC|SOCS|CONSENT|__Secure-ENID|1P_JAR)$/;

// The cookie that identifies a login. __Secure-1PSID is stable for the life of a login
// (the *TS and *CC cookies rotate), so its hash works as a fingerprint.
export const SESSION_COOKIES = ["__Secure-1PSID", "__Secure-3PSID", "SID"];

export const isAuthCookie = (c) => !!c && AUTH.test(c.name || "");

// The cookie used to recognise a login, or undefined when nobody is signed in.
export function sessionCookie(cookies) {
  for (const name of SESSION_COOKIES) {
    const hit = (cookies || []).find((c) => c && c.name === name && c.value);
    if (hit) return hit;
  }
  return undefined;
}

export const hasSession = (cookies) => !!sessionCookie(cookies);

// For a Cookie header string: is there a sign-in cookie in it?
export const headerHasSession = (header) =>
  typeof header === "string" && SESSION_COOKIES.some((n) => new RegExp("(?:^|;\\s*)" + n.replace(/[-_]/g, "\\$&") + "=").test(header));
