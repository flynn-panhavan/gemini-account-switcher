const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
const COOKIE = "cookie-a";

// ---- minimal chrome mock ----
const store = { data: {} };
const sess = {};
const notes = [];
const badge = {};
const failIcons = { urls: [] }; // iconUrl values that should fail to load
const rules = [];
const listeners = {};
const on = (name) => ({ addListener: (fn) => (listeners[name] = fn) });
const clone = (o) => JSON.parse(JSON.stringify(o));
const pick = (keys) => {
  if (keys == null) return clone(store.data);
  const list = typeof keys === "string" ? [keys] : keys;
  const out = {};
  for (const k of list) if (k in store.data) out[k] = clone(store.data[k]);
  return out;
};
global.chrome = {
  runtime: { id: "self", getURL: (p) => "chrome-extension://self/" + p, lastError: undefined, onMessage: on("msg"), onInstalled: on("installed"), onStartup: on("startup") },
  storage: {
    local: {
      get: async (k) => pick(k),
      set: async (o) => void Object.assign(store.data, clone(o)),
      remove: async (k) => void [].concat(k).forEach((x) => delete store.data[x]),
    },
    session: {
      get: async (k) => { const l = typeof k === "string" ? [k] : k; const o = {}; for (const x of l) if (x in sess) o[x] = sess[x]; return o; },
      set: async (o) => void Object.assign(sess, o),
      remove: async (k) => void [].concat(k).forEach((x) => delete sess[x]),
    },
    onChanged: on("changed"),
  },
  alarms: { create() {}, clear() {}, get: (n, cb) => cb && cb(undefined), onAlarm: on("alarm") },
  action: { setBadgeText(o) { badge.text = o.text; }, setBadgeBackgroundColor(o) { badge.color = o.color; }, setTitle() {} },
  notifications: {
    create: (...a) => {
      const cb = typeof a[a.length - 1] === "function" ? a.pop() : null;
      const o = a.pop();
      const id = a[0];
      const bad = failIcons.urls.includes(o.iconUrl) || failIcons.all;
      chrome.runtime.lastError = bad ? { message: "Unable to download all specified images." } : undefined;
      if (!bad) notes.push({ id, ...o });
      if (cb) cb(id);
      chrome.runtime.lastError = undefined;
    },
  },
  cookies: { get: async () => ({ value: COOKIE }) },
  declarativeNetRequest: {
    updateSessionRules: async ({ removeRuleIds = [], addRules = [] }) => {
      for (const id of removeRuleIds) {
        const i = rules.findIndex((r) => r.id === id);
        if (i >= 0) rules.splice(i, 1);
      }
      rules.push(...addRules);
    },
    getSessionRules: async () => rules.slice(),
  },
  tabs: { query: async () => [], onRemoved: on("tabRemoved"), onUpdated: on("tabUpdated"), get: async (id) => ({ id, url: "https://gemini.google.com/app/c1a2b3c4d5e6f708" }), reload: async () => {}, create: async () => ({ id: 42 }), update: async () => ({}), remove: async () => {} },
};

const bg = require("../background/background.js");
const flush = () => bg.enqueue(async () => {});
const reset = () => {
  notes.length = 0;
  failIcons.urls = [];
  failIcons.all = false;
  rules.length = 0;
  delete sess.tabMap;
  store.data = { profiles: [{ id: "a", name: "A", fp: sha(COOKIE) }, { id: "b", name: "B", fp: "other" }], usage: {}, meta: {} };
};
const usage = () => store.data.usage.a;
const fromGemini = { url: "https://gemini.google.com/app/c1a2b3c4d5e6f708" };

test("limit notice flags the account, logs the text, notifies once", async () => {
  reset();
  listeners.msg({ type: "limit-detected", resetAt: Date.now() + 3600000, text: "You've reached your usage limit. Your limit refreshes at 5:00 AM" }, fromGemini);
  await flush();
  listeners.msg({ type: "limit-detected", resetAt: Date.now() + 3600000, text: "You've reached your usage limit. Your limit refreshes at 5:00 AM" }, fromGemini);
  await flush();
  assert.equal(usage().limited, true);
  assert.match(store.data.diag.events[0].detail, /reached your usage limit/);
  assert.equal(store.data.diag.events.length, 1, "duplicate reports from other tabs merge");
  assert.equal(notes.filter((n) => n.id === "limit:a").length, 1);
});

test("messages from outside gemini.google.com are ignored", async () => {
  reset();
  listeners.msg({ type: "limit-detected", text: "x" }, { url: "https://evil.example/" });
  await flush();
  assert.equal(usage(), undefined);
});

test("90% warning: flagged, notified once, not a limit, not cleared by replies", async () => {
  reset();
  listeners.msg({ type: "usage-warning", pct: 90, text: "Over 90% of your 5-hour limit used" }, fromGemini);
  listeners.msg({ type: "usage-warning", pct: 90, text: "Over 90% of your 5-hour limit used" }, fromGemini);
  await flush();
  assert.equal(usage().warn, 90);
  assert.equal(usage().limited, undefined);
  assert.equal(notes.filter((n) => n.id === "warn:a").length, 1);
  await flush();
  assert.equal(usage().warn, 90);
});

test("pruneUsage drops ended windows and orphans", async () => {
  reset();
  store.data.usage = {
    a: { windowStart: Date.now() - 6 * 3600000, count: 3, limited: true },
    gone: { windowStart: Date.now(), count: 1 },
  };
  assert.equal(await bg.pruneUsage(), true);
  assert.deepEqual(store.data.usage, {});
  assert.equal(await bg.pruneUsage(), false);
});

const inH = (h) => Date.now() + h * 3600000;
const page = { url: "https://gemini.google.com/usage" };

test("the Usage page's real numbers are stored: current %, reset time, weekly %", async () => {
  reset();
  const reset1 = inH(2);
  const weekly = inH(30);
  listeners.msg({ type: "gemini-usage", session: { pct: 16, resetAt: reset1 }, weekly: { pct: 8, resetAt: weekly } }, page);
  await flush();
  const u = usage();
  assert.equal(u.pct, 16);
  assert.equal(u.resetAt, reset1);
  assert.equal(u.resetKnown, true);
  assert.equal(u.weekly.pct, 8);
  assert.equal(u.weekly.resetAt, weekly);
  assert.ok(u.readAt > 0);
  assert.equal(u.limited, undefined);
  assert.equal(u.count, undefined, "nothing is counted any more");
  assert.equal(store.data.totals, undefined);
});

test("usage at 80% or more is a warning, notified once; below 80% clears it", async () => {
  reset();
  for (let i = 0; i < 2; i++) listeners.msg({ type: "gemini-usage", session: { pct: 85, resetAt: inH(2) } }, page);
  await flush();
  assert.equal(usage().warn, 85);
  assert.equal(usage().limited, undefined);
  assert.equal(notes.filter((n) => n.id === "warn:a").length, 1);
  listeners.msg({ type: "gemini-usage", session: { pct: 10, resetAt: inH(5) } }, page);
  await flush();
  assert.equal(usage().warn, 0);
  assert.equal(usage().notifiedWarn, undefined);
});

test("100% used is the limit; a later lower reading removes the limit flag", async () => {
  reset();
  listeners.msg({ type: "gemini-usage", session: { pct: 100, resetAt: inH(1) } }, page);
  await flush();
  assert.equal(usage().limited, true);
  assert.equal(notes.filter((n) => n.id === "limit:a").length, 1);
  listeners.msg({ type: "gemini-usage", session: { pct: 3, resetAt: inH(5) } }, page);
  await flush();
  assert.equal(usage().limited, undefined);
  assert.equal(usage().pct, 3);
  assert.equal(store.data.diag.events.some((e) => e.kind === "cleared"), true);
});

test("0% with no reset line is stored as 0% with the reset marked unknown", async () => {
  reset();
  listeners.msg({ type: "gemini-usage", session: { pct: 0, resetAt: null } }, page);
  await flush();
  assert.equal(usage().pct, 0);
  assert.equal(usage().resetKnown, false);
});

test("garbage readings are ignored", async () => {
  reset();
  listeners.msg({ type: "gemini-usage", session: { pct: 250 }, weekly: { pct: "x" } }, page);
  listeners.msg({ type: "gemini-usage" }, page);
  await flush();
  assert.equal(usage(), undefined);
});

test("a reading from outside gemini.google.com is ignored", async () => {
  reset();
  listeners.msg({ type: "gemini-usage", session: { pct: 50, resetAt: inH(1) } }, { url: "https://evil.example/usage" });
  await flush();
  assert.equal(usage(), undefined);
});

test("a Usage tab session reading goes to that tab's own account", async () => {
  reset();
  await bg.bindTab(7, "b", "__Secure-1PSID=sk-b");
  listeners.msg({ type: "gemini-usage", session: { pct: 40, resetAt: inH(2) } }, { ...page, tab: { id: 7 } });
  await flush();
  assert.equal(store.data.usage.b.pct, 40);
  assert.equal(store.data.usage.a, undefined);
});

test("when the 5-hour window ends but the weekly one has not, only the weekly reading is kept", async () => {
  reset();
  store.data.usage = {
    a: { pct: 60, warn: 0, resetAt: Date.now() - 1000, windowStart: Date.now() - 5 * 3600000, weekly: { pct: 30, resetAt: inH(40) } },
  };
  assert.equal(await bg.pruneUsage(), true);
  assert.deepEqual(store.data.usage.a, { weekly: store.data.usage.a.weekly });
  assert.equal(store.data.usage.a.weekly.pct, 30);
  assert.equal(await bg.pruneUsage(), false);
});

test("a new reading after the window ended starts fresh but keeps the weekly reading", async () => {
  reset();
  store.data.usage = { a: { weekly: { pct: 30, resetAt: inH(40) } } };
  listeners.msg({ type: "gemini-usage", session: { pct: 5, resetAt: inH(5) } }, page);
  await flush();
  assert.equal(usage().pct, 5);
  assert.equal(usage().weekly.pct, 30, "weekly kept when only the session row is read");
});

test("refreshUsage opens the Usage page in a background tab, waits for the report, closes the tab", async () => {
  reset();
  const made = [];
  const closed = [];
  const prevCreate = chrome.tabs.create;
  const prevRemove = chrome.tabs.remove;
  chrome.tabs.create = async (o) => (made.push(o), { id: 91 });
  chrome.tabs.remove = async (id) => void closed.push(id);
  const p = bg.refreshUsage();
  await new Promise((r) => setTimeout(r, 20));
  listeners.msg({ type: "gemini-usage", session: { pct: 12, resetAt: inH(3) } }, { ...page, tab: { id: 91 } });
  const r = await p;
  chrome.tabs.create = prevCreate;
  chrome.tabs.remove = prevRemove;
  assert.equal(r.ok, true);
  assert.equal(made[0].url, "https://gemini.google.com/usage");
  assert.equal(made[0].active, false);
  assert.deepEqual(closed, [91]);
  assert.equal(usage().pct, 12);
});

test("auto-lock forgets the key only after the idle time", async () => {
  reset();
  const t0 = 1_000_000_000_000;
  store.data.meta = { encrypted: true, autoLock: 15 };
  Object.assign(sess, { k: "key", lastActive: t0 });
  assert.equal(await bg.autoLockCheck(t0 + 14 * 60000), false);
  assert.equal(sess.k, "key");
  assert.equal(await bg.autoLockCheck(t0 + 16 * 60000), true);
  assert.equal(sess.k, undefined);
});

test("auto-lock off, unencrypted, or no stamp yet never locks", async () => {
  reset();
  const t0 = 1_000_000_000_000;
  store.data.meta = { encrypted: true, autoLock: 0 };
  Object.assign(sess, { k: "key", lastActive: t0 });
  assert.equal(await bg.autoLockCheck(t0 + 99 * 3600000), false);
  store.data.meta = { encrypted: false, autoLock: 5 };
  assert.equal(await bg.autoLockCheck(t0 + 99 * 3600000), false);
  store.data.meta = { encrypted: true, autoLock: 5 };
  delete sess.lastActive;
  assert.equal(await bg.autoLockCheck(t0), false);
  assert.equal(sess.lastActive, t0, "clock starts at first sighting");
});

// ---- tab sessions: one tab, its own account ----
const own = { id: "self", url: "chrome-extension://self/popup/popup.html" };
const ask = (msg, sender = own) =>
  new Promise((resolve) => {
    const handled = listeners.msg(msg, sender, resolve);
    if (handled !== true) resolve("ignored");
  });

test("bindTab installs a rewrite rule limited to that tab and google.com", async () => {
  reset();
  await bg.bindTab(7, "b", "__Secure-1PSID=sk-b; NID=org-b");
  assert.equal(rules.length, 1);
  const [r] = rules;
  assert.deepEqual(r.condition.tabIds, [7]);
  assert.deepEqual(r.condition.requestDomains, ["google.com"]);
  assert.ok(r.condition.resourceTypes.includes("main_frame"), "the page itself is covered, not only its API calls");
  assert.deepEqual(r.action.requestHeaders, [{ header: "cookie", operation: "set", value: "__Secure-1PSID=sk-b; NID=org-b" }]);
  assert.deepEqual(r.action.responseHeaders, [{ header: "set-cookie", operation: "remove" }], "tab cannot overwrite the shared login");
  assert.equal(await bg.profileForTab(7), "b");
  assert.equal(await bg.profileForTab(8), null);
});

test("bindTab refuses a cookie header with no sign-in cookie, and bad tab ids", async () => {
  reset();
  await assert.rejects(() => bg.bindTab(7, "b", "NID=x"));
  await assert.rejects(() => bg.bindTab(-1, "b", "__Secure-1PSID=x"));
  await assert.rejects(() => bg.bindTab(7, "", "__Secure-1PSID=x"));
  assert.equal(rules.length, 0);
});

test("rebinding a tab replaces its rule instead of adding another", async () => {
  reset();
  await bg.bindTab(7, "b", "__Secure-1PSID=one");
  await bg.bindTab(7, "a", "__Secure-1PSID=two");
  assert.equal(rules.length, 1);
  assert.match(rules[0].action.requestHeaders[0].value, /two/);
  assert.equal(await bg.profileForTab(7), "a");
});

test("Gemini's limit and 90% notices from a tab session flag that tab's account only", async () => {
  reset();
  await bg.bindTab(7, "b", "__Secure-1PSID=sk-b");
  const fromTab = { url: "https://gemini.google.com/app/c1a2b3c4d5e6f708", tab: { id: 7 } };
  listeners.msg({ type: "limit-detected", resetAt: Date.now() + 3600000, text: "You've reached your usage limit. Your limit refreshes at 5:00 AM" }, fromTab);
  await flush();
  assert.equal(store.data.usage.b.limited, true);
  assert.equal(store.data.usage.a, undefined, "the browser's login is untouched");
  assert.equal(notes.filter((n) => n.id === "limit:b").length, 1);
});

test("releasing a tab removes its rule and sends it back to the shared login", async () => {
  reset();
  await bg.bindTab(7, "b", "__Secure-1PSID=sk-b");
  await bg.releaseTab(7);
  assert.equal(rules.length, 0);
  assert.equal(await bg.profileForTab(7), null);
  listeners.msg({ type: "gemini-usage", session: { pct: 20, resetAt: Date.now() + 3600000 } }, { ...fromGemini, tab: { id: 7 } });
  await flush();
  assert.equal(store.data.usage.a.pct, 20, "after release the tab follows the shared login again");
  assert.equal(store.data.usage.b, undefined);
});

test("closing a tab releases it", async () => {
  reset();
  await bg.bindTab(7, "b", "__Secure-1PSID=sk-b");
  listeners.tabRemoved(7);
  await new Promise((r) => setTimeout(r, 20));
  await bg.releaseTab(999); // waits for the serial queue
  assert.equal(rules.length, 0);
  assert.deepEqual(await bg.getTabMap(), {});
});

test("a tab session whose account was deleted counts nothing", async () => {
  reset();
  await bg.bindTab(7, "b", "__Secure-1PSID=sk-b");
  store.data.profiles = store.data.profiles.filter((p) => p.id !== "b");
  listeners.msg({ type: "gemini-usage", session: { pct: 20, resetAt: Date.now() + 3600000 } }, { ...fromGemini, tab: { id: 7 } });
  await flush();
  assert.equal(store.data.usage.a, undefined, "must not be blamed on the browser's account");
  assert.equal(store.data.usage.b, undefined);
});

test("clearTabSessions drops every rule and the whole map", async () => {
  reset();
  await bg.bindTab(7, "b", "__Secure-1PSID=sk-b");
  await bg.bindTab(8, "a", "__Secure-1PSID=sk-a");
  await bg.clearTabSessions();
  assert.equal(rules.length, 0);
  assert.deepEqual(await bg.getTabMap(), {});
});

test("whoami tells a gemini.google.com tab which account it uses", async () => {
  reset();
  await bg.bindTab(7, "b", "__Secure-1PSID=sk-b");
  assert.deepEqual(await ask({ type: "whoami" }, { url: "https://gemini.google.com/app/c1a2b3c4d5e6f708", tab: { id: 7 } }), { profileId: "b" });
  assert.deepEqual(await ask({ type: "whoami" }, { url: "https://gemini.google.com/app/c1a2b3c4d5e6f708", tab: { id: 8 } }), { profileId: null });
});

test("only the extension's own pages may manage tab sessions", async () => {
  reset();
  // a gemini.google.com page (content script) must not be able to bind or release a tab
  const page = { id: "self", url: "https://gemini.google.com/app/c1a2b3c4d5e6f708", tab: { id: 7 } };
  assert.equal(await ask({ type: "bind-tab", tabId: 7, profileId: "b", cookie: "__Secure-1PSID=x" }, page), "ignored");
  assert.equal(await ask({ type: "tabs-bound" }, page), "ignored");
  assert.equal(rules.length, 0);
  // another extension or site is ignored too
  assert.equal(await ask({ type: "tabs-bound" }, { id: "evil", url: "chrome-extension://evil/x.html" }), "ignored");
  // the popup can
  assert.deepEqual(await ask({ type: "bind-tab", tabId: 7, profileId: "b", cookie: "__Secure-1PSID=x" }), {});
  assert.equal(rules.length, 1);
  assert.deepEqual(await ask({ type: "tabs-bound" }), { tabs: { 7: "b" } });
});

test("the popup gets a readable error when an account has no usable login", async () => {
  reset();
  const out = await ask({ type: "bind-tab", tabId: 7, profileId: "b", cookie: "NID=x" });
  assert.match(out.error, /no saved login/);
  assert.equal(rules.length, 0);
});

test("open-bound-tab binds before navigating and only to gemini.google.com", async () => {
  reset();
  const calls = [];
  chrome.tabs.update = async (id, o) => void calls.push(["update", id, o.url, rules.length]);
  const out = await ask({ type: "open-bound-tab", profileId: "b", cookie: "__Secure-1PSID=sk-b", url: "https://evil.example/" });
  assert.deepEqual(out, { tabId: 42 });
  assert.deepEqual(calls, [["update", 42, "https://gemini.google.com/app", 1]], "rule existed before the first real request; foreign URL replaced");
});

// ---- landing page after an account change ----
test("a chat, Gem or /u/N page goes to a fresh chat; other pages reload", () => {
  const to = bg.landingFor;
  const NEW = "https://gemini.google.com/app";
  assert.equal(to("https://gemini.google.com/app/0b1c2d3e4f5a6b7c"), NEW);
  assert.equal(to("https://gemini.google.com/u/1/app/0b1c2d3e4f5a6b7c"), NEW);
  assert.equal(to("https://gemini.google.com/u/2/app"), NEW, "/u/N is the Nth signed-in account, which changes after a switch");
  assert.equal(to("https://gemini.google.com/gem/abc123"), NEW);
  assert.equal(to("https://gemini.google.com/gems/view"), null, "the list page shows the new account's own Gems");
  assert.equal(to("https://gemini.google.com/app?authuser=2"), NEW);
  assert.equal(to("https://gemini.google.com/app"), null);
  assert.equal(to("https://gemini.google.com/"), null);
  assert.equal(to("https://gemini.google.com/share/abc"), null, "shared links work for any account");
  assert.equal(to("https://gemini.google.com/faq"), null);
});

test("after a switch, normal tabs follow the login; own-account and private tabs are left alone", async () => {
  reset();
  const touched = [];
  chrome.tabs.query = async () => [
    { id: 1, url: "https://gemini.google.com/app/aaaa1111bbbb2222" },
    { id: 2, url: "https://gemini.google.com/faq" },
    { id: 3, url: "https://gemini.google.com/app/own00000000000000" },
    { id: 4, url: "https://gemini.google.com/app/priv0000000000000", incognito: true },
  ];
  chrome.tabs.update = async (id, o) => void touched.push(["update", id, o.url]);
  chrome.tabs.reload = async (id) => void touched.push(["reload", id]);
  sess.tabMap = { 3: "b" };
  assert.deepEqual(await ask({ type: "refresh-shared-tabs" }), {});
  assert.deepEqual(touched, [["update", 1, "https://gemini.google.com/app"], ["reload", 2]]);
});

test("with no gemini.google.com tab open, one is opened; a foreign url is ignored", async () => {
  reset();
  const made = [];
  chrome.tabs.query = async () => [];
  chrome.tabs.create = async (o) => (made.push(o.url), { id: 50 });
  await ask({ type: "refresh-shared-tabs", openIfNone: true, url: "https://evil.example/" });
  await ask({ type: "refresh-shared-tabs", openIfNone: false });
  assert.deepEqual(made, ["https://gemini.google.com/app"]);
});

test("pinning an open tab to an account lands it on a fresh chat, not the old account's chat", async () => {
  reset();
  const calls = [];
  chrome.tabs.get = async (id) => ({ id, url: "https://gemini.google.com/u/1/app/x" });
  chrome.tabs.update = async (id, o) => void calls.push([id, o.url]);
  await ask({ type: "bind-tab", tabId: 9, profileId: "b", cookie: "__Secure-1PSID=sk-b" });
  assert.deepEqual(calls, [[9, "https://gemini.google.com/app"]]);
});

// ---- private window: an account with its own cookies and storage ----
function privateEnv({ allowed = true, privTabs = [] } = {}) {
  const log = { cookies: [], removed: [], windows: [], tabs: [], focused: [] };
  chrome.extension = { isAllowedIncognitoAccess: (cb) => cb(allowed) };
  chrome.tabs.query = async () => privTabs.map((t) => ({ incognito: true, windowId: 5, ...t }));
  chrome.tabs.create = async (o) => (log.tabs.push(o), { id: 77, windowId: o.windowId });
  chrome.tabs.update = async (id, o) => void log.tabs.push({ update: id, ...o });
  chrome.tabs.remove = async (id) => void log.tabs.push({ remove: id });
  chrome.windows = {
    create: async (o) => (log.windows.push(o), { id: 5, tabs: [{ id: 77, windowId: 5 }] }),
    update: async (id, o) => void log.focused.push([id, o]),
  };
  chrome.cookies.getAllCookieStores = async () => [{ id: "0", tabIds: [1] }, { id: "1", tabIds: [77] }];
  chrome.cookies.getAll = async (q) =>
    q.storeId === "1" && q.domain === "google.com"
      ? [
          { name: "__Secure-1PSID", domain: ".google.com", path: "/", secure: true },
          { name: "__Host-GAPS", domain: "accounts.google.com", path: "/", secure: true },
          { name: "NID", domain: ".google.com", path: "/", secure: true },
        ]
      : [];
  chrome.cookies.remove = async (d) => void log.removed.push(d);
  chrome.cookies.set = async (d) => void log.cookies.push(d);
  return log;
}
const acct = [
  { name: "__Secure-1PSID", value: "sk-b", domain: ".google.com", path: "/", secure: true, httpOnly: true, sameSite: "lax", hostOnly: false, session: false, expirationDate: 4102444800 },
  { name: "__Host-GAPS", value: "gaps-b", domain: "accounts.google.com", path: "/", secure: true, hostOnly: true, session: true },
  { name: "_ga", value: "not-an-account-cookie", domain: ".google.com", path: "/", secure: false, hostOnly: false, session: true },
];

test("private window: the account's cookies go into the private jar only, then the tab is counted for it", async () => {
  reset();
  const log = privateEnv();
  const out = await ask({ type: "open-private-tab", profileId: "b", cookies: acct });
  assert.deepEqual(out, { tabId: 77 });
  assert.deepEqual(log.windows, [{ incognito: true, url: "about:blank" }]);
  assert.ok(log.cookies.length === 2 && log.cookies.every((c) => c.storeId === "1"), "never touches the normal cookie jar; non-account cookies are not copied");
  assert.ok(log.removed.every((c) => c.storeId === "1"), "only the private jar is cleared first");
  assert.deepEqual(log.removed.map((c) => c.name).sort(), ["__Host-GAPS", "__Secure-1PSID"], "only sign-in cookies are removed; NID stays");
  const sk = log.cookies.find((c) => c.name === "__Secure-1PSID");
  assert.equal(sk.value, "sk-b");
  assert.equal(sk.domain, ".google.com");
  assert.equal(log.cookies.find((c) => c.name === "__Host-GAPS").domain, undefined, "host-only cookie stays host-only (required for __Host- cookies)");
  assert.deepEqual(log.tabs.at(-1), { update: 77, url: "https://gemini.google.com/app" });
  assert.equal(await bg.profileForTab(77), "b");
  assert.equal(rules.length, 0, "no header rewriting, so Google can rotate its cookies normally");
});

test("private window: needs 'Allow in Incognito' and says how to turn it on", async () => {
  reset();
  const log = privateEnv({ allowed: false });
  const out = await ask({ type: "open-private-tab", profileId: "b", cookies: acct });
  assert.match(out.error, /Allow in Incognito/);
  assert.equal(log.windows.length + log.cookies.length, 0);
});

test("private window: no sign-in cookie means nothing is opened", async () => {
  reset();
  const log = privateEnv();
  const out = await ask({ type: "open-private-tab", profileId: "b", cookies: [acct[1]] });
  assert.match(out.error, /no saved login/);
  assert.equal(log.windows.length, 0);
});

test("private window: asking again for the same account focuses it; another account is refused", async () => {
  reset();
  const log = privateEnv({ privTabs: [{ id: 77 }] });
  sess.tabMap = { 77: "b" };
  assert.deepEqual(await ask({ type: "open-private-tab", profileId: "b", cookies: acct }), { tabId: 77 });
  assert.equal(log.cookies.length, 0, "already signed in: nothing rewritten");
  assert.deepEqual(log.focused, [[5, { focused: true }]]);
  const out = await ask({ type: "open-private-tab", profileId: "a", cookies: [{ ...acct[0], value: "sk-a" }] });
  assert.match(out.error, /another account/);
  assert.equal(log.cookies.length, 0);
});

test("private window: an existing private window gets a new tab instead of a second window", async () => {
  reset();
  const log = privateEnv({ privTabs: [{ id: 3 }] });
  chrome.cookies.getAllCookieStores = async () => [{ id: "0", tabIds: [1] }, { id: "1", tabIds: [3, 77] }];
  await ask({ type: "open-private-tab", profileId: "b", cookies: acct });
  assert.equal(log.windows.length, 0);
  assert.deepEqual(log.tabs[0], { windowId: 5, url: "about:blank" });
});

// ---- private window status (drives the popup's status strip and button) ----
test("privateStatus reports whether Incognito is allowed and which account holds the private window", async () => {
  reset();
  privateEnv({ allowed: false });
  assert.deepEqual(await ask({ type: "private-status" }), { allowed: false, profileId: null });
  privateEnv({ allowed: true });
  assert.deepEqual(await ask({ type: "private-status" }), { allowed: true, profileId: null });
  privateEnv({ privTabs: [{ id: 77 }] });
  sess.tabMap = { 77: "b" };
  assert.deepEqual(await ask({ type: "private-status" }), { allowed: true, profileId: "b" });
  sess.tabMap = {}; // a private tab that is not ours does not count
  assert.deepEqual(await ask({ type: "private-status" }), { allowed: true, profileId: null });
});

test("focus-private shows the window, or says it is gone", async () => {
  reset();
  const log = privateEnv({ privTabs: [{ id: 77 }] });
  sess.tabMap = { 77: "b" };
  assert.deepEqual(await ask({ type: "focus-private" }), {});
  assert.deepEqual(log.focused, [[5, { focused: true }]]);
  sess.tabMap = {};
  assert.match((await ask({ type: "focus-private" })).error, /not open/);
});

test("a muted account gets no alerts, and unmuting does not replay a stale one", async () => {
  reset();
  store.data.meta = { muted: { a: true } };
  listeners.msg({ type: "limit-detected", resetAt: Date.now() + 3600000, text: "You've reached your usage limit. Your limit refreshes at 5:00 AM" }, fromGemini);
  await flush();
  assert.equal(usage().limited, true, "usage is still tracked");
  assert.equal(notes.length, 0);
  store.data.meta = {};
  listeners.msg({ type: "limit-detected", resetAt: Date.now() + 3600000, text: "You've reached your usage limit. Your limit refreshes at 5:00 AM" }, fromGemini);
  await flush();
  assert.equal(notes.length, 0, "already marked as notified while muted");
});

test("muting one account leaves other accounts alerting", async () => {
  reset();
  store.data.meta = { muted: { b: true } };
  listeners.msg({ type: "usage-warning", pct: 90, text: "Over 90% of your 5-hour limit used" }, fromGemini);
  await flush();
  assert.equal(notes.filter((n) => n.id === "warn:a").length, 1);
});

test("limit alert stays on screen by default, and not when loud alerts are off", async () => {
  reset();
  listeners.msg({ type: "limit-detected", resetAt: Date.now() + 3600000, text: "out of free messages" }, fromGemini);
  await flush();
  const n = notes.find((x) => x.id === "limit:a");
  assert.equal(n.requireInteraction, true);
  assert.equal(n.priority, 2);
  assert.equal(badge.text, "MAX");

  reset();
  store.data.meta = { loudLimit: false };
  listeners.msg({ type: "limit-detected", resetAt: Date.now() + 3600000, text: "out of free messages" }, fromGemini);
  await flush();
  assert.equal(notes.find((x) => x.id === "limit:a").requireInteraction, false);
});

test("a notification whose icon fails retries with the fallback icon and records nothing", async () => {
  reset();
  failIcons.urls = ["chrome-extension://self/icons/icon128.png"];
  listeners.msg({ type: "usage-warning", pct: 90, text: "Over 90% of your 5-hour limit used" }, fromGemini);
  await flush();
  await new Promise((r) => setTimeout(r, 20));
  const n = notes.find((x) => x.id === "warn:a");
  assert.ok(n, "retried and shown");
  assert.match(n.iconUrl, /^data:image\/png/);
  assert.equal(store.data.notifyError, undefined);
});

test("when even the retry fails, the failure is saved for the popup and shown on the badge", async () => {
  reset();
  failIcons.all = true;
  listeners.msg({ type: "usage-warning", pct: 90, text: "x" }, fromGemini);
  await flush();
  await new Promise((r) => setTimeout(r, 20));
  assert.match(store.data.notifyError.message, /Unable to download/);
  assert.ok(store.data.notifyError.at > 0);
});

test("a later successful alert clears the saved failure", async () => {
  reset();
  store.data.notifyError = { at: 1, message: "old" };
  listeners.msg({ type: "usage-warning", pct: 90, text: "x" }, fromGemini);
  await flush();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.data.notifyError, undefined);
});


// ---- Gemini specifics ----
test("a warning that names no percentage shows as NEAR, not as an invented number", async () => {
  reset();
  listeners.msg({ type: "usage-warning", pct: 90, explicit: false, text: "You're approaching your usage limit" }, fromGemini);
  await flush();
  assert.equal(usage().warn, 90);
  assert.equal(usage().warnExplicit, false);
  assert.equal(badge.text, "NEAR");
  assert.match(notes.find((n) => n.id === "warn:a").message, /nearing its Gemini limit/);
});

test("a warning that names a percentage keeps it", async () => {
  reset();
  listeners.msg({ type: "usage-warning", pct: 93, explicit: true, text: "Over 93% of your usage limit used" }, fromGemini);
  await flush();
  assert.equal(badge.text, "93%");
  assert.match(notes.find((n) => n.id === "warn:a").message, /over 93%/);
});

test("the page's account email is remembered with the login it belongs to", async () => {
  reset();
  listeners.msg({ type: "account-email", email: "Me@Example.com" }, { url: "https://gemini.google.com/app", tab: { id: 3 } });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual({ ...store.data.liveEmail, at: 0 }, { email: "me@example.com", fp: sha(COOKIE), at: 0 });
});

test("the email report is ignored from private windows, tab sessions and bad input", async () => {
  reset();
  listeners.msg({ type: "account-email", email: "me@example.com" }, { url: "https://gemini.google.com/app", tab: { id: 3, incognito: true } });
  listeners.msg({ type: "account-email", email: "not an email" }, { url: "https://gemini.google.com/app", tab: { id: 3 } });
  await bg.bindTab(7, "b", "__Secure-1PSID=sk-b");
  listeners.msg({ type: "account-email", email: "other@example.com" }, { url: "https://gemini.google.com/app", tab: { id: 7 } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.data.liveEmail, undefined);
});

test("a sign-in page url is allowed as a landing page for the popup, a foreign one is not", async () => {
  reset();
  const made = [];
  chrome.tabs.query = async () => [];
  chrome.tabs.create = async (o) => (made.push(o.url), { id: 1 });
  await ask({ type: "refresh-shared-tabs", openIfNone: true, url: "https://accounts.google.com/ServiceLogin?continue=x" });
  await ask({ type: "refresh-shared-tabs", openIfNone: true, url: "https://evil.example/" });
  assert.deepEqual(made, ["https://accounts.google.com/ServiceLogin?continue=x", "https://gemini.google.com/app"]);
});
