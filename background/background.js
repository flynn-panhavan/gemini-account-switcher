// Tracks Gemini's REAL usage per saved Google account. The numbers come from Gemini's own
// "Usage limits" page (gemini.google.com/usage), read by content.js: current usage %, its
// reset time, and the weekly limit % with its reset time. Gemini's near-limit / limit-reached
// notices are followed too. Nothing is counted, estimated or inferred from network errors.

const WINDOW_MS = 5 * 60 * 60 * 1000;

// ---------- Google sign-in cookies ----------
// Gemini signs in with the browser's Google login. These mirror lib/google.js (the service
// worker is a classic script and cannot import it; tests/google.test.mjs keeps them in sync).
const AUTH_COOKIE =
  /^(?:SID|HSID|SSID|APISID|SAPISID|LSID|OSID|GAPS|SIDCC|ACCOUNT_CHOOSER|SMSV|MULTILOGIN|__Secure-(?:1|3)P(?:SID|APISID|SIDCC|SIDTS|SIDRTS)|__Secure-(?:1|3)PLSID|__Secure-OSID|__Host-(?:1|3)PLSID|__Host-GAPS)$/;
const SESSION_COOKIES = ["__Secure-1PSID", "__Secure-3PSID", "SID"];
const headerHasSession = (header) =>
  typeof header === "string" && header.split(";").some((part) => part.includes("=") && SESSION_COOKIES.includes(part.split("=")[0].trim()));
const listHasSession = (cookies) =>
  Array.isArray(cookies) && cookies.some((c) => c && SESSION_COOKIES.includes(c.name) && c.value);

const ORIGIN = "https://gemini.google.com";
// Where a person can sign in (allowed as a landing page for the popup's "sign in" button).
const SIGN_IN = "https://accounts.google.com/";
const allowedUrl = (u) => typeof u === "string" && (u.startsWith(ORIGIN + "/") || u.startsWith(SIGN_IN));

const endOf = (u) => u.resetAt || (u.windowStart ? u.windowStart + WINDOW_MS : 0);

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Which saved account is logged in right now?
// 1) Same sign-in cookie fingerprint -> that account (fast, no network).
// 2) Otherwise find out who is signed in and match the email. This still works when
//    Google replaces the cookie (a new sign-in on the same account changes the fingerprint).
//    The email comes from the Gemini page itself, or from what the page reported last.
// 3) If the login matches no saved account, the answer is "none", not the last account.
let emailCache = { fp: "", email: "", at: 0 };

// The email the Gemini page was last seen signed in as, if it was for this same login.
async function reportedEmail(fp) {
  const { liveEmail } = await chrome.storage.local.get("liveEmail");
  if (liveEmail && liveEmail.fp === fp && liveEmail.email && Date.now() - liveEmail.at < 12 * 3600000) return liveEmail.email;
  return null;
}

async function lookupEmail(fp) {
  if (emailCache.fp === fp && emailCache.email && Date.now() - emailCache.at < 5 * 60000) return emailCache.email;
  let email = null;
  try {
    const r = await fetch(ORIGIN + "/app", { credentials: "include" });
    if (r.ok) {
      const html = await r.text();
      // The page embeds the signed-in address in its startup data.
      const m = /"oPEP7c":"([^"]+)"/.exec(html);
      const found = m ? m[1].replace(/\\u0040/gi, "@").trim().toLowerCase() : "";
      if (/^[^@\s\\]+@[^@\s\\]+$/.test(found)) email = found;
    }
  } catch {
    /* offline or blocked: fall through to what the page reported */
  }
  if (!email) email = await reportedEmail(fp);
  if (!email) return null;
  emailCache = { fp, email, at: Date.now() };
  return email;
}

async function currentFingerprint() {
  for (const name of SESSION_COOKIES) {
    const c = await chrome.cookies.get({ url: "https://accounts.google.com", name }).catch(() => null);
    if (c && c.value) return sha256(c.value);
  }
  return null;
}

// -> { certain, id }. certain=false means the lookup failed and nothing was learned.
async function detectActive() {
  const fp = await currentFingerprint();
  if (!fp) return { certain: true, id: null };
  const { profiles = [] } = await chrome.storage.local.get("profiles");

  const byFp = profiles.find((p) => p.fp === fp);
  if (byFp) return { certain: true, id: byFp.id };

  const email = await lookupEmail(fp);
  if (!email) return { certain: false, id: null };

  const byEmail = profiles.find((p) => (p.email || "").trim().toLowerCase() === email);
  if (!byEmail) return { certain: true, id: null };

  byEmail.fp = fp; // the sign-in cookie changed: remember the new fingerprint
  await chrome.storage.local.set({ profiles });
  return { certain: true, id: byEmail.id };
}

async function resolveActiveId(store) {
  let activeId = store.activeId || null;
  const d = await detectActive();
  if (d.certain && d.id !== activeId) {
    activeId = d.id;
    await chrome.storage.local.set({ activeId });
  }
  return activeId;
}

function fmt(ms) {
  const m = Math.max(0, Math.ceil(ms / 60000));
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}

// ---------- tab sessions ----------
// One browser holds one Google login in its cookie jar, so switching accounts
// changes every tab. A "tab session" lets one tab keep its own account instead: a
// declarativeNetRequest session rule, limited to that tab, replaces the Cookie header
// on google.com requests with the account's cookies and drops Set-Cookie so the tab can
// not overwrite the shared login. The cookies live only in the browser's in-memory rule
// set; storage.session keeps just the tab -> account map. Both are gone on restart.
const RULE_TYPES = ["main_frame", "sub_frame", "stylesheet", "script", "image", "font", "object", "xmlhttprequest", "ping", "media", "websocket", "other"];
const ruleIdFor = (tabId) => tabId + 1; // rule ids start at 1, tab ids at 0
const validTab = (t) => Number.isInteger(t) && t >= 0;

// Tab-session changes run one at a time so the map is never half-written.
let tabQueue = Promise.resolve();
const serial = (fn) => {
  const run = tabQueue.then(fn);
  tabQueue = run.catch(() => {});
  return run;
};

async function getTabMap() {
  const ss = chrome.storage.session;
  if (!ss) return {};
  const { tabMap = {} } = await ss.get("tabMap");
  return tabMap;
}

const initials = (name) =>
  String(name || "?")
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0])
    .join("")
    .toUpperCase() || "?";

// Badge and tooltip for one tab session (tab-specific, so other tabs keep the shared one).
async function updateTabBadge(tabId) {
  try {
    const map = await getTabMap();
    const id = map[tabId];
    if (!id) {
      // Not (or no longer) a tab session: drop this tab's own badge so the shared one shows.
      // A null text means "fall back to the global badge"; it is never an empty override.
      for (const f of [() => chrome.action.setBadgeText({ tabId, text: null }), () => chrome.action.setTitle({ tabId, title: "" })]) {
        try {
          await f();
        } catch {
          /* ignore */
        }
      }
      return;
    }
    const { profiles = [], usage = {} } = await chrome.storage.local.get(["profiles", "usage"]);
    const p = profiles.find((x) => x.id === id);
    const u = usage[id];
    const live = !!(u && Date.now() < endOf(u));
    const name = p ? p.name : "Account";
    let text = initials(name);
    let color = "#3b82f6";
    let title = `${name}: this tab has its own login`;
    if (live && u.limited) {
      text = "MAX";
      color = "#c0392b";
      title = `${name} (this tab): limit reached, resets in ${fmt(endOf(u) - Date.now())}`;
    } else if (live && u.warn) {
      text = u.warnExplicit ? u.warn + "%" : "NEAR";
      color = "#d98200";
      title = u.warnExplicit ? `${name} (this tab): over ${u.warn}% of this window` : `${name} (this tab): near the limit`;
    } else if (live) {
      title = u.pct != null ? `${name} (this tab): ${Math.round(u.pct)}% used, resets in ${fmt(endOf(u) - Date.now())}` : `${name} (this tab): resets in ${fmt(endOf(u) - Date.now())}`;
    }
    await chrome.action.setBadgeBackgroundColor({ tabId, color });
    await chrome.action.setBadgeText({ tabId, text });
    await chrome.action.setTitle({ tabId, title });
  } catch {
    /* the tab may already be gone */
  }
}

async function refreshTabBadges() {
  const map = await getTabMap();
  for (const t of Object.keys(map)) await updateTabBadge(Number(t));
}

// Give tab `tabId` its own login. `cookie` is the full Cookie header value.
function bindTab(tabId, profileId, cookie) {
  return serial(async () => {
    if (!validTab(tabId) || !profileId || typeof cookie !== "string" || !headerHasSession(cookie)) {
      throw new Error("That account has no saved login to use in a tab.");
    }
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleIdFor(tabId)],
      addRules: [
        {
          id: ruleIdFor(tabId),
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [{ header: "cookie", operation: "set", value: cookie }],
            responseHeaders: [{ header: "set-cookie", operation: "remove" }],
          },
          condition: { tabIds: [tabId], requestDomains: ["google.com"], resourceTypes: RULE_TYPES },
        },
      ],
    });
    const map = await getTabMap();
    map[tabId] = profileId;
    await chrome.storage.session.set({ tabMap: map });
    await updateTabBadge(tabId);
  });
}

// Take the tab off its own login; it follows the shared browser login again.
function releaseTab(tabId) {
  return serial(async () => {
    if (!validTab(tabId)) return;
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleIdFor(tabId)] });
    const map = await getTabMap();
    if (tabId in map) {
      delete map[tabId];
      await chrome.storage.session.set({ tabMap: map });
    }
    await updateTabBadge(tabId);
  });
}

// Forget every tab session (browser start, install or update: tab ids no longer match).
function clearTabSessions() {
  return serial(async () => {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    if (rules.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.map((r) => r.id) });
    if (chrome.storage.session) await chrome.storage.session.set({ tabMap: {} });
  });
}

// Which saved account does this tab use? null when the tab follows the shared login.
async function profileForTab(tabId) {
  if (!validTab(tabId)) return null;
  const id = (await getTabMap())[tabId];
  if (!id) return null;
  const { profiles = [] } = await chrome.storage.local.get("profiles");
  return profiles.some((p) => p.id === id) ? id : null;
}

// Open a new tab that is signed in as `profileId` from its very first request.
async function openBoundTab(profileId, cookie, url) {
  const target = typeof url === "string" && url.startsWith(ORIGIN + "/") ? url : ORIGIN + "/app";
  const tab = await chrome.tabs.create({ url: "about:blank" });
  try {
    await bindTab(tab.id, profileId, cookie); // bind before the first request, or it would use the shared login
  } catch (e) {
    await chrome.tabs.remove(tab.id).catch(() => {});
    throw e;
  }
  await chrome.tabs.update(tab.id, { url: target });
  return tab.id;
}

// ---------- landing page after an account change ----------
// A chat, project or artifact address belongs to one account. Reloading it under another
// account only shows "couldn't be loaded" / "conversation not found", so tabs sitting on
// such a page go to a fresh chat instead. Pages that do not depend on the account
// (home, new chat, settings, login, shared links) are simply reloaded.
const NEW_CHAT = ORIGIN + "/app";
// A Gemini chat, Gem or scheduled action belongs to one account. /u/N/ is "the Nth signed-in
// account", which after a switch is a different person (or nobody).
const ACCOUNT_PAGE = /^\/(?:u\/\d+\/)?(?:app|gem)\/[^/]/;
const ACCOUNT_PREFIX = /^\/u\/\d+(?:\/|$)/;

function landingFor(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return NEW_CHAT;
  }
  if (u.origin !== ORIGIN) return null;
  if (u.searchParams.has("authuser") || ACCOUNT_PREFIX.test(u.pathname) || ACCOUNT_PAGE.test(u.pathname)) return NEW_CHAT;
  return null;
}

async function refreshTab(tab) {
  const to = landingFor(tab.url || "");
  if (to) await chrome.tabs.update(tab.id, { url: to });
  else await chrome.tabs.reload(tab.id);
}

// After the browser login changes: every ordinary Gemini tab follows it. Tabs with their
// own account and private windows keep theirs. Opens one if nothing is open.
async function refreshSharedTabs(openIfNone = true, url = NEW_CHAT) {
  const own = await getTabMap();
  const tabs = (await chrome.tabs.query({ url: ORIGIN + "/*" })).filter((t) => !t.incognito && !(t.id in own));
  if (!tabs.length) {
    if (openIfNone) await chrome.tabs.create({ url });
    return;
  }
  for (const t of tabs) await refreshTab(t);
}

// Switch an already open Gemini tab to `profileId` and reload it.
async function bindExistingTab(tabId, profileId, cookie) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab || !String(tab.url || "").startsWith(ORIGIN + "/")) throw new Error("That tab is not on Gemini.");
  await bindTab(tabId, profileId, cookie);
  await refreshTab(tab);
}

// ---------- private window (an account of its own, fully separate) ----------
// A normal tab shares cookies AND site storage with every other Gemini tab, so a second
// account in a normal tab can make Google sign the first one out. A private window has its
// own cookie jar and its own storage, so nothing is shared. The account's cookies are put
// into that jar once; Google then rotates them there as usual (nothing is blocked).
// One private jar exists, so one private account at a time.
const NEED_INCOGNITO =
  "Allow this extension in private windows first: open chrome://extensions, press Details on Gemini Account Switcher, turn on \u201cAllow in Incognito\u201d, then try again.";

const incognitoAllowed = () =>
  new Promise((resolve) => {
    try {
      chrome.extension.isAllowedIncognitoAccess((ok) => resolve(!!ok));
    } catch {
      resolve(false);
    }
  });

async function storeIdOf(tabId) {
  const stores = await chrome.cookies.getAllCookieStores();
  const s = stores.find((x) => (x.tabIds || []).includes(tabId));
  if (!s) throw new Error("Could not find the private window's cookie jar. Close the private window and try again.");
  return s.id;
}

const cookieUrlOf = (c) => `http${c.secure ? "s" : ""}://${String(c.domain || "google.com").replace(/^\./, "")}${c.path || "/"}`;

// Put exactly this account's sign-in cookies into the jar: the sign-in cookies already there
// are removed first; consent and preference cookies are left as they are.
async function replaceCookies(storeId, cookies) {
  const old = (await chrome.cookies.getAll({ domain: "google.com", storeId })).filter((c) => AUTH_COOKIE.test(c.name));
  await Promise.all(old.map((c) => chrome.cookies.remove({ url: cookieUrlOf(c), name: c.name, storeId })));
  for (const c of cookies) {
    if (!AUTH_COOKIE.test(c.name) && !/^(?:NID|AEC|SOCS|CONSENT|__Secure-ENID)$/.test(c.name)) continue;
    const d = { url: cookieUrlOf(c), name: c.name, value: c.value, path: c.path || "/", secure: !!c.secure, httpOnly: !!c.httpOnly, storeId };
    if (c.sameSite) d.sameSite = c.sameSite;
    if (!c.hostOnly && c.domain) d.domain = c.domain;
    if (!c.session && c.expirationDate) d.expirationDate = c.expirationDate;
    try {
      await chrome.cookies.set(d);
    } catch (e) {
      console.warn("cookie not set in private window", c.name, e);
    }
  }
}

async function focusTab(t) {
  await chrome.tabs.update(t.id, { active: true });
  if (t.windowId != null) await chrome.windows.update(t.windowId, { focused: true });
  return t.id;
}

// Which account (if any) the private window is signed in as, and whether the browser lets
// this extension use private windows at all. The popup uses it to show status and to keep
// the "open in a private window" button from being pressed when it would only fail.
async function privateTab() {
  const map = await getTabMap();
  const tabs = (await chrome.tabs.query({})).filter((t) => t.incognito && map[t.id]);
  return tabs[0] || null;
}

async function privateStatus() {
  const allowed = await incognitoAllowed();
  const t = allowed ? await privateTab() : null;
  return { allowed, profileId: t ? await profileForTab(t.id) : null };
}

async function focusPrivate() {
  const t = await privateTab();
  if (!t) throw new Error("The private window is not open any more.");
  await focusTab(t);
}

// Returns the id of the private tab that is signed in as `profileId`.
async function openPrivateTab(profileId, cookies, url) {
  if (!profileId || !listHasSession(cookies)) {
    throw new Error("That account has no saved login to use in a private window.");
  }
  if (!(await incognitoAllowed())) throw new Error(NEED_INCOGNITO);
  const map = await getTabMap();
  const priv = (await chrome.tabs.query({})).filter((t) => t.incognito);
  const bound = priv.filter((t) => map[t.id]);
  if (bound.some((t) => map[t.id] !== profileId)) {
    throw new Error("The private window is already signed in as another account. Close it first; only one private account can be open at a time.");
  }
  const same = bound[0];
  if (same) return focusTab(same);
  let tab;
  if (priv.length) tab = await chrome.tabs.create({ windowId: priv[0].windowId, url: "about:blank" });
  else tab = (await chrome.windows.create({ incognito: true, url: "about:blank" })).tabs[0];
  try {
    await replaceCookies(await storeIdOf(tab.id), cookies);
  } catch (e) {
    await chrome.tabs.remove(tab.id).catch(() => {});
    throw e;
  }
  // Count this tab's messages for its own account, and show its badge.
  await serial(async () => {
    const m = await getTabMap();
    m[tab.id] = profileId;
    await chrome.storage.session.set({ tabMap: m });
  });
  await updateTabBadge(tab.id);
  await chrome.tabs.update(tab.id, { url: typeof url === "string" && url.startsWith(ORIGIN + "/") ? url : NEW_CHAT });
  return tab.id;
}

// The tab a message belongs to, then the account for it: a tab session's own account,
// or else whoever is logged in to the browser.
async function accountFor(store, tabId) {
  if (validTab(tabId)) {
    const map = await getTabMap();
    if (map[tabId]) return profileForTab(tabId); // null when that account was deleted: count nothing
  }
  return resolveActiveId(store);
}

// ---------- diagnostics ----------
// A short log of what changed an account's state and the notice text that caused it.
const DIAG_MAX = 30;
let diagQueue = Promise.resolve();

function logDiag(entry) {
  diagQueue = diagQueue
    .then(async () => {
      const { diag = {} } = await chrome.storage.local.get("diag");
      const events = diag.events || [];
      const last = events[0];
      const now = Date.now();
      // Several tabs can report the same thing; keep one.
      if (last && last.id === entry.id && last.kind === entry.kind && now - last.t < 5000) return;
      events.unshift({ t: now, ...entry });
      diag.events = events.slice(0, DIAG_MAX);
      await chrome.storage.local.set({ diag });
    })
    .catch(() => {});
  return diagQueue;
}

// Runs fn(u, now, ctx) on the active account's usage record (starting a fresh window
// if the old one ended), saves it, and reschedules the reset alarm.
// Returns { u, id }, or null when the current login is not a saved account.
async function mutateActive(fn, { startWindow = true, tabId } = {}) {
  const store = await chrome.storage.local.get(["activeId", "usage"]);
  const activeId = await accountFor(store, tabId);
  if (!activeId) return null;

  const usage = store.usage || {};
  const now = Date.now();
  let u = usage[activeId];
  if (!u || now >= endOf(u)) {
    if (!startWindow) return null;
    u = { windowStart: now, weekly: u && u.weekly };
  }
  const ctx = {};
  fn(u, now, ctx);
  usage[activeId] = u;
  await chrome.storage.local.set({ usage });
  chrome.alarms.create("reset:" + activeId, { when: endOf(u) });
  if (ctx.log) await logDiag({ id: activeId, ...ctx.log });
  await updateBadge();
  await maybeNotify(activeId, u);
  return { u, id: activeId };
}

function ensureWindow(u, now, resetAt) {
  if (!u.resetAt) {
    // No known window: use the exact time if we have it, otherwise assume 5h from now.
    const end = resetAt || now + WINDOW_MS;
    u.windowStart = end - WINDOW_MS;
    u.resetAt = end;
    u.resetKnown = !!resetAt;
  } else if (resetAt) {
    u.resetKnown = true;
    u.resetAt = resetAt;
  }
}

// Gemini's "you've reached your limit ... resets at ..." notice. resetAt (ms) if the time could be read.
async function handleLimit(resetAt, note = "", tabId) {
  await mutateActive(
    (u, now, ctx) => {
      ensureWindow(u, now, resetAt);
      u.limited = true;
      u.limitedAt = now;
      u.warn = Math.max(u.warn || 0, 100);
      ctx.log = { kind: "limit", detail: note ? "\u201c" + note.slice(0, 80) + "\u201d" : "limit notice" };
    },
    { tabId }
  );
  scheduleRefresh(); // ask Gemini's Usage page for the exact numbers
}

// Gemini's "you are nearing your limit" notice. Not a limit yet. `pct` is the percentage the
// notice names, or 90 when it names none (`explicit` is false then).
async function handleWarning(pct, resetAt, note = "", tabId, explicit = true) {
  await mutateActive(
    (u, now, ctx) => {
      ensureWindow(u, now, resetAt);
      if ((u.warn || 0) >= pct && !resetAt) return;
      u.warn = Math.max(u.warn || 0, pct);
      u.warnExplicit = !!explicit;
      ctx.log = { kind: "warning", detail: note ? "\u201c" + note.slice(0, 80) + "\u201d" : explicit ? `over ${pct}%` : "near limit" };
    },
    { tabId }
  );
  scheduleRefresh();
}

// The real numbers from Gemini's Usage limits page. `session` is the "Current usage" row,
// `weekly` the "Weekly limit" row; each is { pct, resetAt } or null.
async function handleUsage(session, weekly, tabId) {
  const num = (x) => (x && Number.isFinite(Number(x.pct)) && x.pct >= 0 && x.pct <= 100 ? Number(x.pct) : null);
  const at = (x) => (x && Number.isFinite(Number(x.resetAt)) && Number(x.resetAt) > 0 ? Number(x.resetAt) : null);
  const sp = num(session);
  const wp = num(weekly);
  if (sp == null && wp == null) return;
  await mutateActive(
    (u, now, ctx) => {
      u.readAt = now;
      if (sp != null) {
        const was = u.pct;
        u.pct = sp;
        const end = at(session);
        u.resetKnown = !!end;
        u.resetAt = end || now + WINDOW_MS; // no reset line (nothing used yet): a rolling guess, hidden in the UI
        u.windowStart = u.resetAt - WINDOW_MS;
        if (sp >= 100) {
          if (!u.limited) u.limitedAt = now;
          u.limited = true;
          u.warn = 100;
          u.warnExplicit = true;
        } else {
          if (u.limited) ctx.log = { kind: "cleared", detail: "Gemini's usage page shows " + Math.round(sp) + "% used, so the limit flag was removed" };
          delete u.limited;
          delete u.limitedAt;
          delete u.notifiedLimit;
          if (sp >= 80) {
            u.warn = Math.floor(sp);
            u.warnExplicit = true;
          } else {
            u.warn = 0;
            delete u.warnExplicit;
            delete u.notifiedWarn;
          }
        }
        if (!ctx.log && (was == null || Math.abs(was - sp) >= 1)) ctx.log = { kind: "usage", detail: `usage page: ${Math.round(sp)}% used` };
      }
      if (wp != null) {
        u.weekly = { pct: wp, resetAt: at(weekly) || (u.weekly && u.weekly.resetAt) || null, readAt: now };
      }
    },
    { tabId }
  );
}

// ---------- reading the Usage page on demand ----------
// Gemini only shows usage on its Usage page, so the extension opens it in a background tab,
// waits for the page script to report, and closes the tab again. Only the browser's shared
// login is refreshed this way; a tab session or private window reports whenever its own tab
// is on the Usage page.
const USAGE_URL = ORIGIN + "/usage";
const REFRESH_MIN_GAP = 20000;
let refreshing = null;
let lastRefreshAt = 0;
const usageWaiters = new Set();

async function refreshUsage() {
  if (refreshing) return refreshing;
  if (Date.now() - lastRefreshAt < REFRESH_MIN_GAP) return { ok: true, skipped: true };
  refreshing = (async () => {
    lastRefreshAt = Date.now();
    // A Usage tab that is already open reports by itself.
    const open = await chrome.tabs.query({ url: USAGE_URL + "*" }).catch(() => []);
    if (open.length) return { ok: true, open: true };
    let tab;
    try {
      tab = await chrome.tabs.create({ url: USAGE_URL, active: false });
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
    const got = await new Promise((resolve) => {
      const done = (v) => {
        clearTimeout(timer);
        usageWaiters.delete(waiter);
        resolve(v);
      };
      const waiter = { tabId: tab.id, done };
      usageWaiters.add(waiter);
      const timer = setTimeout(() => done(false), 25000);
    });
    await chrome.tabs.remove(tab.id).catch(() => {});
    return got ? { ok: true } : { ok: false, error: "Gemini's Usage page did not show your usage. Check that you are signed in." };
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

// Refresh soon (after a Gemini notice), but only when a Gemini tab is open, and at most once.
let refreshTimer = null;
function scheduleRefresh(ms = 4000) {
  if (refreshTimer) return;
  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    const { meta = {} } = await chrome.storage.local.get("meta");
    if (meta.autoRefresh === false) return;
    const tabs = await chrome.tabs.query({ url: ORIGIN + "/*" }).catch(() => []);
    if (tabs.length) refreshUsage().catch(() => {});
  }, ms);
  if (refreshTimer && refreshTimer.unref) refreshTimer.unref(); // Node tests only
}

// ---------- alerts ----------
// Notifications must never throw: a failed icon download rejects the promise and would
// otherwise surface as an "Uncaught (in promise)" error. On failure we retry once with a
// built-in icon, and if that also fails we record it so the popup can tell the person.
const FALLBACK_ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const ICON_URL = () => {
  try { return chrome.runtime.getURL("icons/icon128.png"); } catch { return "icons/icon128.png"; }
};

async function recordNotifyError(message) {
  try {
    await chrome.storage.local.set({ notifyError: { at: Date.now(), message: String(message || "Unknown error") } });
    updateBadge();
  } catch {}
}
async function clearNotifyError() {
  try {
    const { notifyError } = await chrome.storage.local.get("notifyError");
    if (notifyError) {
      await chrome.storage.local.remove("notifyError");
      updateBadge();
    }
  } catch {}
}

function notify(...args) {
  const opts = args[args.length - 1];
  const lead = args.slice(0, -1);
  const create = (o, onFail) => {
    try {
      chrome.notifications.create(...lead, o, () => {
        const err = chrome.runtime.lastError;
        if (err) onFail(err.message);
        else clearNotifyError();
      });
    } catch (e) {
      onFail(e && e.message);
    }
  };
  create(opts, (msg) => {
    console.warn("notification failed:", msg);
    create({ ...opts, iconUrl: FALLBACK_ICON }, (msg2) => {
      console.warn("notification retry failed:", msg2);
      recordNotifyError(msg2 || msg);
    });
  });
}
async function maybeNotify(id, u) {
  const { profiles = [], meta = {}, usage = {} } = await chrome.storage.local.get(["profiles", "meta", "usage"]);
  if (meta.notify === false) return;
  const p = profiles.find((x) => x.id === id);
  if (!p) return;
  const muted = !!(meta.muted && meta.muted[id]);
  const cur = usage[id] || u;
  const t = new Date(endOf(cur)).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
  let changed = false;

  if (cur.limited && !cur.notifiedLimit) {
    cur.notifiedLimit = true;
    changed = true;
    // A muted account still records that it was alerted, so unmuting later never fires a stale alert.
    if (!muted)
      notify("limit:" + id, {
        type: "basic",
        iconUrl: ICON_URL(),
        title: "Gemini limit reached",
        message: `${p.name} has reached its Gemini limit. Resets at ${t} (${fmt(endOf(cur) - Date.now())}).`,
        priority: 2,
        // Stays on screen until dismissed, unless the person turned loud alerts off.
        requireInteraction: meta.loudLimit !== false,
      });
  } else if (!cur.limited && (cur.warn || 0) > 0 && !cur.notifiedWarn) {
    cur.notifiedWarn = true;
    changed = true;
    if (!muted)
      notify("warn:" + id, {
        type: "basic",
        iconUrl: ICON_URL(),
        title: "Gemini limit almost reached",
        message: cur.warnExplicit ? `${p.name} is over ${cur.warn}% of this window. Resets at ${t}.` : `${p.name} is nearing its Gemini limit. Resets at ${t}.`,
      });
  }
  if (changed) {
    usage[id] = cur;
    await chrome.storage.local.set({ usage });
  }
}

// Drop windows that already ended, and usage for accounts that no longer exist, so a
// stale flag can never survive a browser restart.
async function pruneUsage() {
  const { usage = {}, profiles = [] } = await chrome.storage.local.get(["usage", "profiles"]);
  const now = Date.now();
  const ids = new Set(profiles.map((p) => p.id));
  let changed = false;
  for (const id of Object.keys(usage)) {
    const u = usage[id];
    const weeklyEnd = (u.weekly && u.weekly.resetAt) || 0;
    if (!ids.has(id) || (now >= endOf(u) && now >= weeklyEnd)) {
      delete usage[id];
      changed = true;
    } else if (now >= endOf(u) && (u.pct != null || u.limited || u.warn)) {
      // The 5-hour window ended; only the weekly reading is still true.
      usage[id] = { weekly: u.weekly };
      changed = true;
    }
  }
  if (changed) await chrome.storage.local.set({ usage });
  return changed;
}

async function updateBadge() {
  const { activeId, usage = {}, profiles = [], notifyError } = await chrome.storage.local.get(["activeId", "usage", "profiles", "notifyError"]);
  const u = activeId && usage[activeId];
  const errBadge = () => {
    if (!notifyError) return false;
    chrome.action.setBadgeBackgroundColor({ color: "#6b6b6b" });
    chrome.action.setBadgeText({ text: "!" });
    return true;
  };
  const now = Date.now();
  if (u && now < endOf(u)) {
    const rem = endOf(u) - now;
    const p = profiles.find((x) => x.id === activeId);
    const name = p ? p.name : "Account";
    // Toolbar badge only when Gemini has warned about this account.
    if (u.limited) {
      chrome.action.setBadgeBackgroundColor({ color: "#b3261e" });
      if (chrome.action.setBadgeTextColor) chrome.action.setBadgeTextColor({ color: "#ffffff" });
      chrome.action.setBadgeText({ text: "MAX" });
    } else if (u.warn) {
      chrome.action.setBadgeBackgroundColor({ color: "#d98200" });
      chrome.action.setBadgeText({ text: u.warnExplicit ? u.warn + "%" : "NEAR" });
    } else if (!errBadge()) {
      chrome.action.setBadgeText({ text: "" });
    }
    chrome.action.setTitle({
      title: u.limited
        ? `${name}: limit reached, resets in ${fmt(rem)}`
        : u.pct != null
          ? `${name}: ${Math.round(u.pct)}% used, resets in ${fmt(rem)}`
          : `${name}: resets in ${fmt(rem)}`,
    });
  } else {
    if (!errBadge()) chrome.action.setBadgeText({ text: "" });
    chrome.action.setTitle({ title: notifyError ? "Gemini Account Switcher: notifications are failing" : "Gemini Account Switcher" });
  }
  await refreshTabBadges();
}

// Serialize writes so rapid events don't overwrite each other.
let queue = Promise.resolve();
const enqueue = (fn) => {
  queue = queue.then(fn).catch(() => {});
  return queue;
};

// Messages from this extension's own pages (the popup): manage tab sessions.
const isOwnPage = (sender) => sender.id === chrome.runtime.id && /^chrome-extension:\/\//.test(sender.url || "");

function handleControl(msg, sendResponse) {
  const run = async () => {
    switch (msg.type) {
      case "tabs-bound":
        return { tabs: await getTabMap() };
      case "tab-profile":
        return { profileId: await profileForTab(msg.tabId) };
      case "open-bound-tab":
        return { tabId: await openBoundTab(msg.profileId, msg.cookie, msg.url) };
      case "private-status":
        return await privateStatus();
      case "focus-private":
        await focusPrivate();
        return {};
      case "open-private-tab":
        return { tabId: await openPrivateTab(msg.profileId, msg.cookies, msg.url) };
      case "refresh-shared-tabs":
        await refreshSharedTabs(msg.openIfNone !== false, allowedUrl(msg.url) ? msg.url : NEW_CHAT);
        return {};
      case "refresh-usage":
        return await refreshUsage();
      case "lookup-email": {
        const fp = await currentFingerprint();
        return { email: fp ? await lookupEmail(fp) : null };
      }
      case "bind-tab":
        await bindExistingTab(msg.tabId, msg.profileId, msg.cookie);
        return {};
      case "release-tab":
        await releaseTab(msg.tabId);
        await chrome.tabs.reload(msg.tabId).catch(() => {});
        return {};
      default:
        return {};
    }
  };
  run().then(sendResponse, (e) => sendResponse({ error: String((e && e.message) || e) }));
  return true; // answer asynchronously
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !sender.url) return;
  if (isOwnPage(sender)) return handleControl(msg, sendResponse);
  if (!sender.url.startsWith(ORIGIN + "/")) return;
  const tabId = sender.tab ? sender.tab.id : undefined;

  // The page says which Google account it is signed in as. Only the browser's shared login
  // is recorded: private windows and tab sessions have a login of their own.
  if (msg.type === "account-email") {
    const email = String(msg.email || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+$/.test(email) || (sender.tab && sender.tab.incognito)) return;
    (async () => {
      if (validTab(tabId) && (await getTabMap())[tabId]) return;
      const fp = await currentFingerprint();
      if (!fp) return;
      await chrome.storage.local.set({ liveEmail: { email, fp, at: Date.now() } });
    })().catch(() => {});
    return;
  }

  // The page asks which account this tab is using, so its usage pill shows the right one.
  if (msg.type === "whoami") {
    profileForTab(tabId).then(
      (profileId) => sendResponse({ profileId }),
      () => sendResponse({ profileId: null })
    );
    return true;
  }

  if (msg.type === "gemini-usage") {
    enqueue(() => handleUsage(msg.session, msg.weekly, tabId)).then(() => {
      for (const w of [...usageWaiters]) if (w.tabId === tabId) w.done(true);
    });
    return;
  }

  const at = Number(msg.resetAt);
  const resetAt = Number.isFinite(at) && at > Date.now() ? at : null;
  const note = String(msg.text || "");
  if (msg.type === "usage-warning") {
    const pct = Number(msg.pct);
    if (pct > 0 && pct <= 100) enqueue(() => handleWarning(Math.round(pct), resetAt, note, tabId, msg.explicit !== false));
  }
  if (msg.type === "limit-detected") enqueue(() => handleLimit(resetAt, note, tabId));
});

// Auto-lock: forget the unlock key after the popup has been idle for the chosen time.
// The popup stamps `lastActive` (session storage) whenever it is used.
async function autoLockCheck(now = Date.now()) {
  const ss = chrome.storage.session;
  if (!ss) return false;
  const { meta = {} } = await chrome.storage.local.get("meta");
  const mins = Number(meta.autoLock ?? 15);
  if (!meta.encrypted || !(mins > 0)) return false;
  const { k, lastActive } = await ss.get(["k", "lastActive"]);
  if (!k) return false;
  if (!lastActive) {
    await ss.set({ lastActive: now }); // first sighting: start the clock
    return false;
  }
  if (now - lastActive < mins * 60000) return false;
  await ss.remove(["k", "lastActive"]);
  return true;
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === "usage-refresh") return scheduleRefresh(0);
  if (alarm.name === "tick") {
    await autoLockCheck();
    await enqueue(pruneUsage);
    return updateBadge();
  }
  if (alarm.name.startsWith("reset:")) {
    const id = alarm.name.slice(6);
    const { profiles = [], meta = {}, usage = {} } = await chrome.storage.local.get(["profiles", "meta", "usage"]);
    const u = usage[id];
    // Ignore stale alarms from a window whose end moved later.
    if (u && endOf(u) > Date.now() + 30000) return;
    const p = profiles.find((x) => x.id === id);
    if (p && meta.notify !== false && !(meta.muted && meta.muted[id])) {
      notify({
        type: "basic",
        iconUrl: ICON_URL(),
        title: "Gemini limit reset",
        message: `${p.name} has a fresh window now.`,
      });
    }
    await enqueue(pruneUsage);
    updateBadge();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.activeId || changes.usage || changes.profiles || changes.notifyError)) updateBadge();
});

chrome.alarms.get("tick", (a) => {
  if (!a) chrome.alarms.create("tick", { periodInMinutes: 1 });
});
// Every 10 minutes, while a Gemini tab is open, read the Usage page again.
chrome.alarms.get("usage-refresh", (a) => {
  if (!a) chrome.alarms.create("usage-refresh", { periodInMinutes: 10 });
});
chrome.runtime.onInstalled.addListener(() => {
  clearTabSessions().catch(() => {});
  enqueue(pruneUsage).then(updateBadge);
});
chrome.runtime.onStartup.addListener(() => {
  clearTabSessions().catch(() => {});
  enqueue(pruneUsage).then(updateBadge);
});

// A closed tab gives up its own login. A finished load re-applies the tab's badge,
// which the browser resets when a tab navigates.
chrome.tabs.onRemoved.addListener((tabId) => {
  getTabMap()
    .then((map) => (tabId in map ? releaseTab(tabId) : null))
    .catch(() => {});
});
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status !== "complete") return;
  getTabMap()
    .then((map) => (tabId in map ? updateTabBadge(tabId) : null)) // never touch ordinary tabs
    .catch(() => {});
});

// Exposed for tests in Node (the service worker has no `module`).
if (typeof module !== "undefined") {
  module.exports = { autoLockCheck, handleUsage, refreshUsage, handleLimit, handleWarning, pruneUsage, mutateActive, enqueue, endOf, bindTab, releaseTab, clearTabSessions, profileForTab, getTabMap, landingFor, refreshSharedTabs, openPrivateTab, privateStatus };
}
