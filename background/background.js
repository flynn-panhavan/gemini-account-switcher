// Tracks Gemini's REAL usage for every Google account you are signed in to, and switches
// between them the way Google itself does: by opening Gemini at /u/N/ for the account you want.
//
// Nothing is ever signed out and no cookie is read, copied or rewritten. Google keeps all of
// your accounts signed in at once (its own "Add another account"); this worker only
//   1. asks Google which accounts are signed in, and in which /u/N/ position,
//   2. opens (or focuses) the Gemini tab of the account you pick,
//   3. reads each account's own Usage limits page (gemini.google.com/u/N/usage) and follows
//      Gemini's near-limit / limit-reached notices, crediting every reading to the right account.
//
// A service worker module: it imports lib/accounts.js, so there is no duplicated code to keep in sync.

import {
  ORIGIN,
  LIST_URL,
  accountUrl,
  authuserUrl,
  addAccountUrl,
  parseListAccounts,
  emailFromGeminiHtml,
  geminiIndex,
  isUsagePage,
  indexOfEmail,
  normEmail,
  isEmail,
} from "../lib/accounts.js";

const WINDOW_MS = 5 * 60 * 60 * 1000;
const SCHEMA = 2;

const endOf = (u) => u.resetAt || (u.windowStart ? u.windowStart + WINDOW_MS : 0);

function fmt(ms) {
  const m = Math.max(0, Math.ceil(ms / 60000));
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}

// Writes run one at a time so rapid events never overwrite each other.
let queue = Promise.resolve();
const enqueue = (fn) => {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
};

// ---------- upgrade from the cookie-based version (1.x) ----------
// Version 1 saved Google login cookies and swapped them. That is gone: the browser keeps all
// accounts signed in itself. Old saved accounts keep their name, email and note; the saved
// cookies (and the passphrase that protected them) are deleted.
async function migrate() {
  const d = await chrome.storage.local.get(["profiles", "meta"]);
  const meta = d.meta || {};
  if (meta.schema === SCHEMA) return;
  const profiles = (d.profiles || []).map((p) => {
    const { data, fp, ...rest } = p;
    return rest;
  });
  const { salt, verifier, encrypted, confirmSwitch, autoLock, setupDone, ...keep } = meta;
  await chrome.storage.local.set({ profiles, meta: { ...keep, schema: SCHEMA } });
  await chrome.storage.local.remove(["liveEmail"]);
  try {
    if (chrome.storage.session) await chrome.storage.session.remove(["k", "lastActive", "tabMap"]);
  } catch {
    /* nothing to clear */
  }
  try {
    const rules = await chrome.declarativeNetRequest?.getSessionRules?.();
    if (rules && rules.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.map((r) => r.id) });
  } catch {
    /* version 1 tab-session rules, if any */
  }
}
const ready = migrate().catch((e) => console.warn("migration failed", e));

// ---------- which accounts are signed in? ----------
// Google's own list first (one small request, gives names and pictures). If its answer is not
// in the expected shape, ask Gemini itself: /u/0/app, /u/1/app ... each page names its account.
const LIST_TTL = 15000;
let listCache = { at: 0, accounts: null };
let listing = null;

async function fetchAccounts() {
  let reached = false;
  try {
    const r = await fetch(LIST_URL, { credentials: "include", cache: "no-store" });
    if (r.ok) {
      reached = true;
      const { accounts, recognised } = parseListAccounts(await r.text());
      if (accounts.length || recognised) return { accounts, ok: true, source: "google" };
    }
  } catch {
    /* offline or blocked: try Gemini itself below */
  }
  const found = [];
  for (let i = 0; i < 8; i++) {
    let email = null;
    try {
      const r = await fetch(accountUrl(i), { credentials: "include", cache: "no-store" });
      if (!r.ok) break;
      reached = true;
      email = emailFromGeminiHtml(await r.text());
    } catch {
      break;
    }
    if (!email || found.some((f) => f.email === email)) break; // signed out, or Gemini fell back to the default account
    found.push({ index: i, email, name: "", avatar: "" });
  }
  return { accounts: found, ok: reached, source: "gemini" };
}

// -> the signed-in accounts [{index, email, name, avatar}] in /u/N/ order.
async function listAccounts(force = false) {
  const now = Date.now();
  if (!force && listCache.accounts && now - listCache.at < LIST_TTL) return listCache.accounts;
  if (listing) return listing;
  listing = (async () => {
    const res = await fetchAccounts();
    if (!res.ok) {
      // Could not reach Google at all: keep what was known, and say the list may be stale.
      const { signedIn } = await chrome.storage.local.get("signedIn");
      await chrome.storage.local.set({ signedIn: { list: (signedIn && signedIn.list) || [], at: (signedIn && signedIn.at) || 0, ok: false, source: "none" } });
      return (signedIn && signedIn.list) || [];
    }
    listCache = { at: Date.now(), accounts: res.accounts };
    await chrome.storage.local.set({ signedIn: { list: res.accounts, at: Date.now(), ok: true, source: res.source } });
    await enqueue(() => syncProfiles(res.accounts));
    return res.accounts;
  })().finally(() => {
    listing = null;
  });
  return listing;
}

// Cheap lookup for event handlers: memory, then the last stored list, then a real request.
async function accountsQuick() {
  if (listCache.accounts) return listCache.accounts;
  const { signedIn } = await chrome.storage.local.get("signedIn");
  if (signedIn && signedIn.ok !== false && Array.isArray(signedIn.list) && signedIn.list.length) return signedIn.list;
  return listAccounts();
}

// Every signed-in account gets a saved entry on its own (rename or remove it in the popup).
// Accounts you removed stay out. Entries from version 1 that never had an email are linked
// to the signed-in account with the same name.
async function syncProfiles(accounts) {
  const { profiles = [], meta = {} } = await chrome.storage.local.get(["profiles", "meta"]);
  const hidden = new Set((meta.hidden || []).map(normEmail));
  let changed = false;
  for (const a of accounts) {
    const have = profiles.find((p) => normEmail(p.email) === a.email);
    if (have) {
      if (a.avatar && have.avatar !== a.avatar) {
        have.avatar = a.avatar;
        changed = true;
      }
      continue;
    }
    if (hidden.has(a.email)) continue;
    const old = a.name && profiles.find((p) => !p.email && String(p.name).trim().toLowerCase() === a.name.toLowerCase());
    if (old) {
      old.email = a.email;
      old.avatar = a.avatar || "";
      changed = true;
      continue;
    }
    // Two accounts can share a display name; then the part before the @ tells them apart.
    const local = a.email.split("@")[0];
    const clash = !a.name || profiles.some((p) => String(p.name).trim().toLowerCase() === a.name.toLowerCase());
    profiles.push({ id: crypto.randomUUID(), name: clash ? local : a.name, email: a.email, avatar: a.avatar || "", savedAt: Date.now() });
    changed = true;
  }
  if (changed) await chrome.storage.local.set({ profiles });
  return changed;
}

// ---------- which saved account does a message / tab belong to? ----------
// Ground truth first: the email the Gemini page itself reported. Then the account this worker
// opened the tab for. Last, the page's /u/N/ position looked up in Google's list.
async function resolveProfile({ email, index, tabId } = {}) {
  const find = async (e) => {
    const { profiles = [] } = await chrome.storage.local.get("profiles");
    return profiles.find((p) => normEmail(p.email) === normEmail(e)) || null;
  };
  if (isEmail(email)) {
    let p = await find(email);
    if (!p) {
      await listAccounts(true).catch(() => {}); // an account that was just added
      p = await find(email);
    }
    if (p) return p;
  }
  const w = [...usageWaiters].find((x) => x.tabId === tabId);
  if (w) {
    const p = await find(w.email);
    if (p) return p;
  }
  if (Number.isInteger(index)) {
    const a = (await accountsQuick())[index];
    if (a) return find(a.email);
  }
  return null;
}

// ---------- the account in use right now ----------
// The account of the Gemini tab you are looking at; with no Gemini tab in front, the default
// (first) signed-in account.
async function updateActive() {
  let idx = null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    idx = tab && tab.url ? geminiIndex(tab.url) : null;
  } catch {
    /* no window */
  }
  const list = await accountsQuick().catch(() => []);
  const a = list[idx == null ? 0 : idx] || null;
  let activeId = null;
  if (a) {
    const { profiles = [] } = await chrome.storage.local.get("profiles");
    const p = profiles.find((x) => normEmail(x.email) === a.email);
    activeId = p ? p.id : null;
  }
  const activeKind = idx == null ? "default" : "tab";
  const cur = await chrome.storage.local.get(["activeId", "activeKind"]);
  if (cur.activeId !== activeId || cur.activeKind !== activeKind) await chrome.storage.local.set({ activeId, activeKind });
  return activeId;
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

// Runs fn(u, now, ctx) on one account's usage record (starting a fresh window if the old one
// ended), saves it, and reschedules the reset alarm. Returns { u, id }, or null if the account
// is not saved.
async function mutateProfile(id, fn, { startWindow = true } = {}) {
  if (!id) return null;
  const store = await chrome.storage.local.get(["usage", "profiles"]);
  if (!(store.profiles || []).some((p) => p.id === id)) return null;

  const usage = store.usage || {};
  const now = Date.now();
  let u = usage[id];
  if (!u || now >= endOf(u)) {
    if (!startWindow) return null;
    u = { windowStart: now, weekly: u && u.weekly };
  }
  const ctx = {};
  fn(u, now, ctx);
  usage[id] = u;
  await chrome.storage.local.set({ usage });
  chrome.alarms.create("reset:" + id, { when: endOf(u) });
  if (ctx.log) await logDiag({ id, ...ctx.log });
  await updateBadge();
  await maybeNotify(id, u);
  return { u, id };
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
async function handleLimit(profile, resetAt, note = "") {
  if (!profile) return;
  await mutateProfile(profile.id, (u, now, ctx) => {
    ensureWindow(u, now, resetAt);
    u.limited = true;
    u.limitedAt = now;
    u.warn = Math.max(u.warn || 0, 100);
    ctx.log = { kind: "limit", detail: note ? "\u201c" + note.slice(0, 80) + "\u201d" : "limit notice" };
  });
  scheduleRefresh(profile.email); // ask Gemini's Usage page for the exact numbers
}

// Gemini's "you are nearing your limit" notice. Not a limit yet. `pct` is the percentage the
// notice names, or 90 when it names none (`explicit` is false then).
async function handleWarning(profile, pct, resetAt, note = "", explicit = true) {
  if (!profile) return;
  await mutateProfile(profile.id, (u, now, ctx) => {
    ensureWindow(u, now, resetAt);
    if ((u.warn || 0) >= pct && !resetAt) return;
    u.warn = Math.max(u.warn || 0, pct);
    u.warnExplicit = !!explicit;
    ctx.log = { kind: "warning", detail: note ? "\u201c" + note.slice(0, 80) + "\u201d" : explicit ? `over ${pct}%` : "near limit" };
  });
  scheduleRefresh(profile.email);
}

// The real numbers from Gemini's Usage limits page. `session` is the "Current usage" row,
// `weekly` the "Weekly limit" row; each is { pct, resetAt } or null.
async function handleUsage(profile, session, weekly) {
  if (!profile) return;
  const num = (x) => (x && Number.isFinite(Number(x.pct)) && x.pct >= 0 && x.pct <= 100 ? Number(x.pct) : null);
  const at = (x) => (x && Number.isFinite(Number(x.resetAt)) && Number(x.resetAt) > 0 ? Number(x.resetAt) : null);
  const sp = num(session);
  const wp = num(weekly);
  if (sp == null && wp == null) return;
  await mutateProfile(profile.id, (u, now, ctx) => {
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
  });
}

// ---------- reading each account's Usage page ----------
// Gemini only shows usage on its Usage page (/u/N/usage), so the worker opens that page for the
// account in a background tab, waits for the page script to report, and closes the tab. Every
// signed-in account can be read this way without switching to it.
const REFRESH_MIN_GAP = 20000;
const refreshing = new Map(); // email -> promise
const lastRefreshAt = new Map(); // email -> ms
let refreshChain = Promise.resolve(); // one background tab at a time
const usageWaiters = new Set();

async function doRefresh(email) {
  lastRefreshAt.set(email, Date.now());
  const accounts = await listAccounts();
  const idx = indexOfEmail(accounts, email);
  if (idx < 0) return { ok: false, error: "That account is signed out of Google. Press Sign in first." };

  // A Usage tab for this account that is already open reports by itself.
  const tabs = await chrome.tabs.query({ url: ORIGIN + "/*" }).catch(() => []);
  if (tabs.some((t) => isUsagePage(t.url) && geminiIndex(t.url) === idx)) return { ok: true, open: true };

  let tab;
  try {
    tab = await chrome.tabs.create({ url: accountUrl(idx, "usage"), active: false });
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  const got = await new Promise((resolve) => {
    const done = (v) => {
      clearTimeout(timer);
      usageWaiters.delete(waiter);
      resolve(v);
    };
    const waiter = { tabId: tab.id, email, done };
    usageWaiters.add(waiter);
    const timer = setTimeout(() => done(false), 25000);
  });
  await chrome.tabs.remove(tab.id).catch(() => {});
  return got ? { ok: true } : { ok: false, error: "Gemini's Usage page did not show the usage. Check that this account can open Gemini." };
}

function refreshUsage(email, { force = false } = {}) {
  const key = normEmail(email);
  if (!key) return Promise.resolve({ ok: false, error: "No account." });
  if (refreshing.has(key)) return refreshing.get(key);
  if (!force && Date.now() - (lastRefreshAt.get(key) || 0) < REFRESH_MIN_GAP) return Promise.resolve({ ok: true, skipped: true });
  const run = refreshChain.then(() => doRefresh(key));
  refreshChain = run.catch(() => {});
  refreshing.set(key, run);
  run.then(
    () => refreshing.delete(key),
    () => refreshing.delete(key)
  );
  return run;
}

async function refreshAll() {
  const accounts = await listAccounts(true);
  const results = await Promise.all(accounts.map((a) => refreshUsage(a.email, { force: true })));
  return { ok: results.every((r) => r.ok), results };
}

// Refresh one account soon (after a Gemini notice), at most once at a time.
const refreshTimers = new Set();
function scheduleRefresh(email, ms = 4000) {
  const key = normEmail(email);
  if (!key || refreshTimers.has(key)) return;
  refreshTimers.add(key);
  const t = setTimeout(async () => {
    refreshTimers.delete(key);
    const { meta = {} } = await chrome.storage.local.get("meta");
    if (meta.autoRefresh === false) return;
    refreshUsage(key).catch(() => {});
  }, ms);
  if (t && t.unref) t.unref(); // Node tests only
}

// Every 10 minutes: read the Usage page of each account that has a Gemini tab open.
async function refreshOpenAccounts() {
  const { meta = {} } = await chrome.storage.local.get("meta");
  if (meta.autoRefresh === false) return;
  const tabs = await chrome.tabs.query({ url: ORIGIN + "/*" }).catch(() => []);
  const idxs = new Set(tabs.map((t) => geminiIndex(t.url)).filter((i) => i != null));
  if (!idxs.size) return;
  const list = await accountsQuick().catch(() => []);
  for (const i of idxs) if (list[i]) refreshUsage(list[i].email).catch(() => {});
}

// ---------- opening an account ----------
// Gemini opens another account in a new tab, so that is the default here. The tab of that
// account is reused when it is already open. A setting can make it reuse the current tab.
const pendingOpen = new Map(); // tabId -> the email the tab was opened for

function expectEmail(tabId, email) {
  pendingOpen.set(tabId, normEmail(email));
  const t = setTimeout(() => pendingOpen.delete(tabId), 60000);
  if (t && t.unref) t.unref();
}

async function focusTab(t) {
  await chrome.tabs.update(t.id, { active: true });
  if (t.windowId != null) await chrome.windows.update(t.windowId, { focused: true });
  return t.id;
}

async function openAccount(email, page = "app") {
  const key = normEmail(email);
  const accounts = await listAccounts(true);
  const idx = indexOfEmail(accounts, key);
  if (idx < 0) throw new Error("NOT_SIGNED_IN");
  const url = accountUrl(idx, page);

  const tabs = await chrome.tabs.query({ url: ORIGIN + "/*" }).catch(() => []);
  const mine = tabs.filter((t) => geminiIndex(t.url) === idx && !isUsagePage(t.url));
  if (page === "app" && mine.length) {
    const best = mine.find((t) => t.active) || mine.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
    await focusTab(best);
    return { tabId: best.id, reused: true };
  }

  const { meta = {} } = await chrome.storage.local.get("meta");
  if (meta.switchMode === "same") {
    const [cur] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    if (cur && cur.url && geminiIndex(cur.url) != null) {
      await chrome.tabs.update(cur.id, { url });
      expectEmail(cur.id, key);
      return { tabId: cur.id, reused: false };
    }
  }
  const tab = await chrome.tabs.create({ url });
  expectEmail(tab.id, key);
  return { tabId: tab.id, reused: false };
}

// If Google's list and the page disagree (the order changed in between), send the tab to the
// right position once.
async function checkOpenedTab(tabId, reportedEmail) {
  const want = pendingOpen.get(tabId);
  if (!want) return;
  pendingOpen.delete(tabId);
  if (want === normEmail(reportedEmail)) return;
  const accounts = await listAccounts(true);
  const idx = indexOfEmail(accounts, want);
  const url = idx >= 0 ? accountUrl(idx) : authuserUrl(want);
  await chrome.tabs.update(tabId, { url }).catch(() => {});
}

async function addAccount(email) {
  const tab = await chrome.tabs.create({ url: addAccountUrl(email) });
  return { tabId: tab.id };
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
}


// Messages from this extension's own pages (the popup).
const isOwnPage = (sender) => sender.id === chrome.runtime.id && /^chrome-extension:\/\//.test(sender.url || "");

async function profileById(id) {
  const { profiles = [] } = await chrome.storage.local.get("profiles");
  return profiles.find((p) => p.id === id) || null;
}

function handleControl(msg, sendResponse) {
  const run = async () => {
    await ready;
    switch (msg.type) {
      case "ready":
        return {};
      case "list-accounts": {
        const accounts = await listAccounts(msg.force === true);
        await updateActive();
        const { signedIn } = await chrome.storage.local.get("signedIn");
        return { accounts, ok: !signedIn || signedIn.ok !== false };
      }
      case "refresh-active":
        return { activeId: await updateActive() };
      case "open-account": {
        const p = await profileById(msg.profileId);
        if (!p || !p.email) throw new Error("That saved account has no email yet. Sign in to it once so it can be recognised.");
        return await openAccount(p.email, msg.page === "usage" ? "usage" : "app");
      }
      case "add-account": {
        const p = msg.profileId ? await profileById(msg.profileId) : null;
        return await addAccount(p ? p.email : msg.email);
      }
      case "refresh-usage": {
        const p = await profileById(msg.profileId);
        if (!p || !p.email) return { ok: false, error: "That account has no email yet." };
        return await refreshUsage(p.email, { force: true });
      }
      case "refresh-all":
        return await refreshAll();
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
  const who = { email: msg.email, index: Number.isInteger(msg.index) ? msg.index : undefined, tabId };

  // The page says which Google account it is signed in as. Used to check that a tab opened for
  // one account really shows it, and to notice an account that was just added.
  if (msg.type === "account-email") {
    const email = normEmail(msg.email);
    if (!isEmail(email)) return;
    (async () => {
      await ready;
      if (tabId != null) await checkOpenedTab(tabId, email);
      const known = (listCache.accounts || []).some((a) => a.email === email);
      if (!known) await listAccounts(true);
    })().catch(() => {});
    return;
  }

  // The page asks which saved account it is, so its usage pill shows the right one.
  if (msg.type === "whoami") {
    ready.then(() => resolveProfile(who)).then(
      (p) => sendResponse({ profileId: p ? p.id : null }),
      () => sendResponse({ profileId: null })
    );
    return true;
  }

  if (msg.type === "gemini-usage") {
    enqueue(async () => {
      await ready;
      await handleUsage(await resolveProfile(who), msg.session, msg.weekly);
    }).then(() => {
      for (const w of [...usageWaiters]) if (w.tabId === tabId) w.done(true);
    });
    return;
  }

  const at = Number(msg.resetAt);
  const resetAt = Number.isFinite(at) && at > Date.now() ? at : null;
  const note = String(msg.text || "");
  if (msg.type === "usage-warning") {
    const pct = Number(msg.pct);
    if (pct > 0 && pct <= 100) enqueue(async () => handleWarning(await resolveProfile(who), Math.round(pct), resetAt, note, msg.explicit !== false));
  }
  if (msg.type === "limit-detected") enqueue(async () => handleLimit(await resolveProfile(who), resetAt, note));
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === "usage-refresh") return refreshOpenAccounts();
  if (alarm.name === "tick") {
    await enqueue(pruneUsage);
    await updateActive().catch(() => {});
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
// Every 10 minutes, read the Usage page of each account that has a Gemini tab open.
chrome.alarms.get("usage-refresh", (a) => {
  if (!a) chrome.alarms.create("usage-refresh", { periodInMinutes: 10 });
});

const startUp = () =>
  ready
    .then(() => listAccounts(true))
    .then(() => enqueue(pruneUsage))
    .then(updateActive)
    .then(updateBadge)
    .catch(() => {});
chrome.runtime.onInstalled.addListener(startUp);
chrome.runtime.onStartup.addListener(startUp);

// Keep "which account am I looking at" current, and notice new sign-ins.
const trackActive = () => ready.then(updateActive).catch(() => {});
chrome.tabs.onActivated.addListener(trackActive);
if (chrome.windows && chrome.windows.onFocusChanged) chrome.windows.onFocusChanged.addListener(trackActive);
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status !== "complete" && !info.url) return;
  const url = (tab && tab.url) || info.url || "";
  // Back from Google's sign-in: pick up the account that was just added.
  if ((url.startsWith(ORIGIN + "/") || url.startsWith("https://accounts.google.com/")) && Date.now() - listCache.at > 30000) {
    ready.then(() => listAccounts(true)).then(updateActive).catch(() => {});
  } else trackActive();
});
chrome.tabs.onRemoved.addListener((tabId) => pendingOpen.delete(tabId));

export {
  ready,
  migrate,
  listAccounts,
  syncProfiles,
  resolveProfile,
  updateActive,
  handleUsage,
  handleLimit,
  handleWarning,
  refreshUsage,
  refreshAll,
  openAccount,
  addAccount,
  pruneUsage,
  mutateProfile,
  endOf,
  enqueue,
};
