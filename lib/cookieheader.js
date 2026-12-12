// Builds the Cookie header a "tab session" sends to Google.
//
// A tab session gives one tab its own login without touching the browser's shared
// cookies. The header is made from the saved account's cookies, except the browser-bound
// ones (NID, AEC, SOCS ...), which always come from the live browser: they belong to this
// device, not to an account, and the saved copy may be stale.

import { BROWSER_BOUND, hasSession } from "./google.js";

// A cookie that cannot be written into a header safely (or has already expired) is skipped.
function usable(c, now) {
  if (!c || typeof c.name !== "string" || typeof c.value !== "string" || !c.name) return false;
  if (/[;=\s\r\n]/.test(c.name) || /[;\r\n]/.test(c.value)) return false;
  if (!c.session && c.expirationDate && c.expirationDate * 1000 <= now) return false;
  return true;
}

// The cookies an account needs, as cookie objects: the account's own, plus the browser-bound
// ones from the live browser (which replace any saved copy of the same name).
// Anything unusable or expired is left out. Used to sign a private window in.
export function mergeCookies(accountCookies, browserCookies = [], now = Date.now()) {
  const key = (c) => `${c.name}|${c.domain || ""}|${c.path || "/"}`;
  const jar = new Map();
  for (const c of accountCookies || []) if (usable(c, now)) jar.set(key(c), c);
  for (const c of browserCookies || []) {
    if (!usable(c, now) || !BROWSER_BOUND.test(c.name)) continue;
    for (const [k, v] of jar) if (v.name === c.name) jar.delete(k);
    jar.set(key(c), c);
  }
  return [...jar.values()];
}

// -> "name=value; name2=value2", or "" when there is no sign-in cookie (nothing to sign in with).
export function buildCookieHeader(accountCookies, browserCookies = [], now = Date.now()) {
  const jar = new Map();
  for (const c of accountCookies || []) if (usable(c, now)) jar.set(c.name, c);
  for (const c of browserCookies || []) if (usable(c, now) && BROWSER_BOUND.test(c.name)) jar.set(c.name, c);
  if (!hasSession([...jar.values()])) return "";
  return [...jar.values()].map((c) => `${c.name}=${c.value}`).join("; ");
}
