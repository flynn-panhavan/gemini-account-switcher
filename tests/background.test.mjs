import test from "node:test";
import assert from "node:assert/strict";

// ---------- a small mock of the browser ----------
const ORIGIN = "https://gemini.google.com";
const store = { data: {} };
const sess = {};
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
const browser = { tabs: [], nextTab: 1, created: [], removed: [], notes: [], focused: [], listAnswer: "", gemini: {} };

globalThis.chrome = {
  runtime: { id: "self", getURL: (p) => "chrome-extension://self/" + p, lastError: undefined, onMessage: on("msg"), onInstalled: on("installed"), onStartup: on("startup") },
  storage: {
    local: {
      get: async (k) => pick(k),
      set: async (o) => void Object.assign(store.data, clone(o)),
      remove: async (k) => void [].concat(k).forEach((x) => delete store.data[x]),
    },
    session: {
      get: async () => ({}),
      set: async () => {},
      remove: async () => {},
    },
    onChanged: on("changed"),
  },
  alarms: { create() {}, clear() {}, get: (n, cb) => cb && cb(undefined), onAlarm: on("alarm") },
  action: { setBadgeText() {}, setBadgeBackgroundColor() {}, setBadgeTextColor() {}, setTitle() {} },
  notifications: {
    create: (...a) => {
      const cb = typeof a[a.length - 1] === "function" ? a.pop() : null;
      browser.notes.push(a.pop());
      if (cb) cb();
    },
  },
  tabs: {
    query: async (q = {}) => {
      let r = browser.tabs;
      if (q.url) {
        const base = q.url.replace(/\*$/, "");
        r = r.filter((t) => t.url.startsWith(base));
      }
      if (q.active) r = r.filter((t) => t.active);
      return clone(r);
    },
    create: async (o) => {
      const t = { id: browser.nextTab++, url: o.url, active: o.active !== false, windowId: 1, lastAccessed: Date.now() };
      browser.tabs.push(t);
      browser.created.push(clone(t));
      return clone(t);
    },
    update: async (id, p) => {
      const t = browser.tabs.find((x) => x.id === id);
      if (p.url) t.url = p.url;
      if (p.active) {
        browser.tabs.forEach((x) => (x.active = false));
        t.active = true;
        browser.focused.push(id);
      }
      return clone(t);
    },
    remove: async (id) => {
      browser.removed.push(id);
      browser.tabs = browser.tabs.filter((t) => t.id !== id);
    },
    onActivated: on("activated"),
    onUpdated: on("updated"),
    onRemoved: on("removed"),
  },
  windows: { update: async () => {}, onFocusChanged: on("winfocus") },
};

// Google's answers: the account list, and each /u/N/app page.
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes("ListAccounts")) return { ok: true, text: async () => browser.listAnswer };
  const m = /\/u\/(\d+)\/app/.exec(u);
  if (m && browser.gemini[m[1]]) return { ok: true, text: async () => `<html>"oPEP7c":"${browser.gemini[m[1]]}"</html>` };
  return { ok: false, text: async () => "" };
};

const entry = (name, email) => `["gaia.l.a",1,"${name}","${email}","//lh3.x/${email}",1,1,0,0,1,"1"]`;
const signedIn = (...accts) => (browser.listAnswer = `["gaia.l.a.r",[${accts.map(([n, e]) => entry(n, e)).join(",")}]]`);
const A = ["Alice Ng", "alice@gmail.com"];
const B = ["Bob Tan", "bob@gmail.com"];
const C = ["Cara Lim", "cara@gmail.com"];

const bg = await import("../background/background.js");

async function reset(data = {}) {
  await bg.ready;
  await bg.enqueue(async () => {});
  for (const k of Object.keys(store.data)) delete store.data[k];
  Object.assign(store.data, { meta: { schema: 2 } }, clone(data));
  Object.assign(browser, { tabs: [], nextTab: 1, created: [], removed: [], notes: [], focused: [], gemini: {} });
}
const profiles = () => store.data.profiles || [];
const byEmail = (e) => profiles().find((p) => p.email === e);
const gemTab = (path, active = false) => {
  const t = { id: browser.nextTab++, url: ORIGIN + path, active, windowId: 1, lastAccessed: 1 };
  browser.tabs.push(t);
  return t;
};
const send = (msg, tab, path) =>
  new Promise((resolve) => {
    const r = listeners.msg(msg, { id: "self", url: ORIGIN + path, tab: { id: tab.id } }, resolve);
    if (r !== true) setTimeout(resolve, 20);
  });
const until = async (fn) => {
  for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(fn(), "condition never became true");
};

// ---------- upgrade from the cookie version ----------
test("upgrade: saved cookies and the passphrase are deleted, names, emails and notes stay", async () => {
  await reset();
  store.data.meta = { setupDone: true, encrypted: true, salt: "s", verifier: "v", confirmSwitch: true, autoLock: 15, maskEmail: false };
  store.data.profiles = [{ id: "1", name: "Work", email: "w@x.io", note: "keep", fp: "abc", data: { iv: "x", ct: "y" }, savedAt: 5 }];
  store.data.liveEmail = { email: "w@x.io" };
  await bg.migrate();
  const p = store.data.profiles[0];
  assert.deepEqual(p, { id: "1", name: "Work", email: "w@x.io", note: "keep", savedAt: 5 });
  assert.deepEqual(store.data.meta, { maskEmail: false, schema: 2 });
  assert.equal("liveEmail" in store.data, false);
});

// ---------- who is signed in ----------
test("signed-in accounts become saved accounts by themselves, in Google's order", async () => {
  await reset();
  signedIn(A, B);
  const list = await bg.listAccounts(true);
  assert.deepEqual(list.map((a) => [a.index, a.email]), [[0, "alice@gmail.com"], [1, "bob@gmail.com"]]);
  assert.deepEqual(profiles().map((p) => p.email), ["alice@gmail.com", "bob@gmail.com"]);
  assert.equal(profiles()[0].name, "Alice Ng");
  assert.equal(store.data.signedIn.ok, true);
});

test("two accounts with the same display name are told apart by the email's first part", async () => {
  await reset();
  signedIn(["PANHA VAN", "panha.flynnman@gmail.com"], ["PANHA VAN", "panha.itman@gmail.com"]);
  await bg.listAccounts(true);
  assert.deepEqual(profiles().map((p) => p.name), ["PANHA VAN", "panha.itman"]);
});

test("a removed account is not added again; one without an email is linked by name", async () => {
  await reset({ meta: { schema: 2, hidden: ["bob@gmail.com"] }, profiles: [{ id: "old", name: "Alice Ng", note: "n" }] });
  signedIn(A, B);
  await bg.listAccounts(true);
  assert.deepEqual(profiles().map((p) => [p.id, p.email]), [["old", "alice@gmail.com"]]);
  assert.equal(profiles()[0].note, "n");
});

test("when Google cannot be reached the old list is kept and marked as possibly stale", async () => {
  await reset();
  signedIn(A);
  await bg.listAccounts(true);
  const real = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("offline");
  };
  const list = await bg.listAccounts(true);
  globalThis.fetch = real;
  assert.deepEqual(list.map((a) => a.email), ["alice@gmail.com"]);
  assert.equal(store.data.signedIn.ok, false);
});

test("if Google's answer is in an unknown shape, each /u/N/app page is asked instead", async () => {
  await reset();
  browser.listAnswer = "<html>something new</html>";
  browser.gemini = { 0: "alice@gmail.com", 1: "bob@gmail.com" };
  const list = await bg.listAccounts(true);
  assert.deepEqual(list.map((a) => a.email), ["alice@gmail.com", "bob@gmail.com"]);
});

// ---------- switching ----------
test("switch: opens a NEW tab at the account's /u/N/ position and leaves other tabs alone", async () => {
  await reset();
  signedIn(A, B, C);
  await bg.listAccounts(true);
  const existing = gemTab("/u/0/app", true);
  const r = await bg.openAccount("cara@gmail.com");
  assert.equal(r.reused, false);
  assert.equal(browser.created.at(-1).url, ORIGIN + "/u/2/app");
  assert.equal(browser.tabs.find((t) => t.id === existing.id).url, ORIGIN + "/u/0/app");
});

test("switch: an account that already has a tab is shown, not opened a second time", async () => {
  await reset();
  signedIn(A, B);
  await bg.listAccounts(true);
  gemTab("/u/0/app", true);
  const bobTab = gemTab("/u/1/app/abc123");
  const r = await bg.openAccount("bob@gmail.com");
  assert.deepEqual([r.reused, r.tabId], [true, bobTab.id]);
  assert.equal(browser.created.length, 0);
  assert.ok(browser.focused.includes(bobTab.id));
});

test("switch: the account in a tab without /u/ (the default) counts as position 0", async () => {
  await reset();
  signedIn(A, B);
  await bg.listAccounts(true);
  const t = gemTab("/app", false);
  const r = await bg.openAccount("alice@gmail.com");
  assert.deepEqual([r.reused, r.tabId], [true, t.id]);
});

test("switch: 'This tab' mode sends the current Gemini tab to the other account", async () => {
  await reset({ meta: { schema: 2, switchMode: "same" } });
  signedIn(A, B);
  await bg.listAccounts(true);
  const cur = gemTab("/u/0/app/xyz", true);
  await bg.openAccount("bob@gmail.com");
  assert.equal(browser.tabs.find((t) => t.id === cur.id).url, ORIGIN + "/u/1/app");
  assert.equal(browser.created.length, 0);
});

test("switch: an account Google no longer lists is reported as signed out, nothing is opened", async () => {
  await reset();
  signedIn(A);
  await assert.rejects(bg.openAccount("bob@gmail.com"), /NOT_SIGNED_IN/);
  assert.equal(browser.created.length, 0);
});

test("switch: if the order changed between the list and the page, the tab is corrected once", async () => {
  await reset();
  signedIn(A, B);
  await bg.listAccounts(true);
  const { tabId } = await bg.openAccount("bob@gmail.com"); // opened at /u/1/
  signedIn(B, A); // Bob became the default in the meantime: he is now /u/0/
  await send({ type: "account-email", email: "alice@gmail.com", index: 1 }, { id: tabId }, "/u/1/app");
  await until(() => browser.tabs.find((t) => t.id === tabId).url === ORIGIN + "/u/0/app");
});

test("add account: opens Google's AddSession (adds a sign-in, signs nothing out)", async () => {
  await reset();
  await bg.addAccount("me@x.io");
  const u = new URL(browser.created.at(-1).url);
  assert.equal(u.origin + u.pathname, "https://accounts.google.com/AddSession");
  assert.equal(u.searchParams.get("Email"), "me@x.io");
});

// ---------- usage is credited to the right account ----------
test("a reading from account B's tab goes to B while A is the default account", async () => {
  await reset();
  signedIn(A, B);
  await bg.listAccounts(true);
  const t = gemTab("/u/1/usage");
  await send({ type: "gemini-usage", email: "bob@gmail.com", index: 1, session: { pct: 42, resetAt: Date.now() + 3600e3 }, weekly: { pct: 10, resetAt: Date.now() + 86400e3 } }, t, "/u/1/usage");
  const bob = byEmail("bob@gmail.com");
  const alice = byEmail("alice@gmail.com");
  assert.equal(store.data.usage[bob.id].pct, 42);
  assert.equal(store.data.usage[bob.id].weekly.pct, 10);
  assert.equal(store.data.usage[alice.id], undefined);
});

test("with no email on the page, the /u/N/ position of the tab picks the account", async () => {
  await reset();
  signedIn(A, B);
  await bg.listAccounts(true);
  const t = gemTab("/u/1/usage");
  await send({ type: "gemini-usage", email: null, index: 1, session: { pct: 7, resetAt: Date.now() + 3600e3 }, weekly: null }, t, "/u/1/usage");
  assert.equal(store.data.usage[byEmail("bob@gmail.com").id].pct, 7);
});

test("a limit notice in B's tab flags only B", async () => {
  await reset();
  signedIn(A, B);
  await bg.listAccounts(true);
  const t = gemTab("/u/1/app");
  await send({ type: "limit-detected", email: "bob@gmail.com", index: 1, resetAt: Date.now() + 7200e3, text: "You've reached your usage limit" }, t, "/u/1/app");
  const u = store.data.usage;
  assert.equal(u[byEmail("bob@gmail.com").id].limited, true);
  assert.equal(u[byEmail("alice@gmail.com").id], undefined);
  assert.ok(browser.notes.some((n) => /Bob Tan/.test(n.message)));
});

test("a reading below 100% clears a limit flag", async () => {
  await reset();
  signedIn(A);
  await bg.listAccounts(true);
  const t = gemTab("/u/0/usage");
  const base = { email: "alice@gmail.com", index: 0, weekly: null };
  await send({ ...base, type: "limit-detected", resetAt: Date.now() + 3600e3, text: "You've reached your limit" }, t, "/u/0/usage");
  await send({ ...base, type: "gemini-usage", session: { pct: 30, resetAt: Date.now() + 3600e3 } }, t, "/u/0/usage");
  assert.equal(store.data.usage[byEmail("alice@gmail.com").id].limited, undefined);
});

test("whoami tells a tab which saved account it shows", async () => {
  await reset();
  signedIn(A, B);
  await bg.listAccounts(true);
  const t = gemTab("/u/1/app");
  const r = await send({ type: "whoami", email: null, index: 1 }, t, "/u/1/app");
  assert.equal(r.profileId, byEmail("bob@gmail.com").id);
});

// ---------- reading an account's Usage page in the background ----------
test("refresh: opens that account's /u/N/usage in a background tab, credits it, closes the tab", async () => {
  await reset();
  signedIn(A, B);
  await bg.listAccounts(true);
  const run = bg.refreshUsage("bob@gmail.com", { force: true });
  await until(() => browser.created.length === 1);
  const tab = browser.created[0];
  assert.equal(tab.url, ORIGIN + "/u/1/usage");
  assert.equal(tab.active, false);
  // the page script reports; the page has no readable email, the worker knows who the tab was for
  await send({ type: "gemini-usage", email: null, index: undefined, session: { pct: 55, resetAt: Date.now() + 3600e3 }, weekly: null }, { id: tab.id }, "/u/1/usage");
  const r = await run;
  assert.equal(r.ok, true);
  assert.equal(store.data.usage[byEmail("bob@gmail.com").id].pct, 55);
  assert.deepEqual(browser.removed, [tab.id]);
});

test("refresh: an account that is signed out of Google is not opened", async () => {
  await reset();
  signedIn(A);
  await bg.listAccounts(true);
  const r = await bg.refreshUsage("bob@gmail.com", { force: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /signed out/);
  assert.equal(browser.created.length, 0);
});

test("refresh: a Usage tab that is already open for that account is left to report itself", async () => {
  await reset();
  signedIn(A, B);
  await bg.listAccounts(true);
  gemTab("/u/1/usage");
  const r = await bg.refreshUsage("bob@gmail.com", { force: true });
  assert.deepEqual(r, { ok: true, open: true });
  assert.equal(browser.created.length, 0);
});

// ---------- the account in use ----------
test("the account in use follows the Gemini tab you are looking at, else the default account", async () => {
  await reset();
  signedIn(A, B);
  await bg.listAccounts(true);
  gemTab("/u/1/app/abc", true);
  await bg.updateActive();
  assert.equal(store.data.activeId, byEmail("bob@gmail.com").id);
  assert.equal(store.data.activeKind, "tab");

  browser.tabs = [];
  gemTab("/", false);
  browser.tabs.push({ id: 99, url: "https://example.com/", active: true, windowId: 1 });
  await bg.updateActive();
  assert.equal(store.data.activeId, byEmail("alice@gmail.com").id);
  assert.equal(store.data.activeKind, "default");
});
