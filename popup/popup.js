import { smartSort, nextUp } from "../lib/sort.js";
import { normEmail } from "../lib/accounts.js";

const WINDOW_MS = 5 * 60 * 60 * 1000;

const $ = (sel) => document.querySelector(sel);
const state = { meta: {}, profiles: [], activeId: null, activeKind: "default", usage: {}, signedIn: { list: [], ok: true, at: 0 } };
let busy = false;

// ---------- small helpers ----------

function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(n.dataset, v);
    else n.setAttribute(k, v);
  }
  for (const kid of kids) if (kid != null) n.append(kid);
  return n;
}

const icon = (name) => el("i", { class: "fa-solid fa-" + name, "aria-hidden": "true" });
const btnContent = (btn, iconName, label) => {
  btn.replaceChildren(...(iconName ? [icon(iconName)] : []), ...(label ? [label] : []));
  return btn;
};



// ---------- toast and views ----------

let toastTimer;
function toast(text, isError = false) {
  const t = $("#toast");
  $("#toastText").textContent = text;
  $("#toastIcon").className = "fa-solid " + (isError ? "fa-circle-exclamation" : "fa-circle-check");
  t.className = "toast" + (isError ? " err" : "");
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4500);
}

let currentView = "main";
function show(screen) {
  currentView = screen;
  closeMenu();
  for (const id of ["main", "settings"]) $("#" + id).hidden = id !== screen;
  $("#title").textContent = screen === "settings" ? "Settings" : "Gemini Accounts";
  $("#subtitle").textContent = screen === "settings" ? "Preferences" : subtitleForMain();
  $("#backBtn").hidden = screen !== "settings";
  $("#logo").hidden = screen === "settings";
  $("#topActions").hidden = screen !== "main";
  $("#footer").hidden = screen !== "main";
}

// A saved account is "signed in" when Google lists its email among the browser's accounts.
const isSignedIn = (p) => !!p.email && state.signedIn.list.some((a) => normEmail(a.email) === normEmail(p.email));

function subtitleForMain() {
  const n = state.profiles.length;
  if (!n) return state.signedIn.ok ? "No Google account signed in" : "Could not read your accounts";
  const limited = state.profiles.filter((p) => windowInfo(p.id).limited).length;
  const out = state.profiles.filter((p) => !isSignedIn(p)).length;
  return `${n} account${n === 1 ? "" : "s"} \u00b7 ${limited} limit reached` + (out ? ` \u00b7 ${out} signed out` : "");
}

function askConfirm({ title, text, okLabel = "Continue", danger = false }) {
  return new Promise((resolve) => {
    const modal = $("#modal");
    $("#modalTitle").textContent = title;
    $("#modalText").textContent = text;
    const ic = $("#modalIcon");
    ic.className = "dialog-icon" + (danger ? " danger" : "");
    ic.replaceChildren(icon(danger ? "trash-can" : "triangle-exclamation"));
    const ok = $("#modalOk");
    ok.className = "btn primary" + (danger ? " danger" : "");
    ok.textContent = okLabel;
    modal.hidden = false;
    ok.focus();
    const done = (v) => {
      modal.hidden = true;
      ok.removeEventListener("click", onOk);
      $("#modalCancel").removeEventListener("click", onNo);
      document.removeEventListener("keydown", onKey);
      resolve(v);
    };
    const onOk = () => done(true);
    const onNo = () => done(false);
    const onKey = (e) => e.key === "Escape" && done(false);
    ok.addEventListener("click", onOk);
    $("#modalCancel").addEventListener("click", onNo);
    document.addEventListener("keydown", onKey);
  });
}

function fmtDur(ms) {
  const m = Math.max(0, Math.ceil(ms / 60000));
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}

// What Gemini's Usage page last said for this account (see background.js handleUsage).
// pct = current usage % (0 once its reset time has passed), weekly = the weekly limit row.
function windowInfo(id) {
  const u = state.usage[id];
  const now = Date.now();
  const end = u && (u.resetAt || (u.windowStart ? u.windowStart + WINDOW_MS : 0));
  const live = !!(u && end && now < end);
  const w = u && u.weekly && u.weekly.resetAt && now < u.weekly.resetAt ? u.weekly : null;
  const weeklyFull = !!(w && w.pct >= 100);
  const read = !!(u && typeof u.pct === "number");
  const limited = (live && !!u.limited) || weeklyFull;
  return {
    active: live,
    read,
    pct: !read ? null : live ? u.pct : 0,
    reset: live && u.resetKnown !== false ? end : null,
    weekly: w ? w.pct : null,
    weeklyEnd: w ? w.resetAt : null,
    weeklyFull,
    readAt: (u && u.readAt) || 0,
    end: weeklyFull && !(live && u.limited) ? w.resetAt : live ? end : null, // when this account can chat again / next resets
    limited,
    warn: live ? u.warn || 0 : 0,
    warnExplicit: live && !!u.warnExplicit,
  };
}

// Emails can be shown masked (p***@gmail.com); clicking one reveals it for a few seconds.
const maskEmail = (e) => {
  const [local, domain] = String(e).split("@");
  return domain ? `${local.slice(0, 1)}***@${domain}` : e.slice(0, 1) + "***";
};
function emailEl(email) {
  if (state.meta.maskEmail === false) return el("div", { class: "email", title: email }, email);
  const node = el("div", { class: "email masked", title: "Click to reveal", role: "button", tabindex: "0" }, maskEmail(email));
  let t;
  const reveal = () => {
    clearTimeout(t);
    node.textContent = email;
    t = setTimeout(() => (node.textContent = maskEmail(email)), 5000);
  };
  node.addEventListener("click", reveal);
  node.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && reveal());
  return node;
}

// ---------- storage ----------

const normSignedIn = (s) => ({ list: (s && s.list) || [], ok: !s || s.ok !== false, at: (s && s.at) || 0 });

async function load() {
  const d = await chrome.storage.local.get(["meta", "profiles", "activeId", "activeKind", "usage", "diag", "notifyError", "signedIn"]);
  state.notifyError = d.notifyError || null;
  state.diag = d.diag || {};
  state.meta = d.meta || {};
  state.profiles = d.profiles || [];
  state.activeId = d.activeId || null;
  state.activeKind = d.activeKind || "default";
  state.usage = d.usage || {};
  state.signedIn = normSignedIn(d.signedIn);
}

const saveProfiles = () => chrome.storage.local.set({ profiles: state.profiles });
const saveMeta = () => chrome.storage.local.set({ meta: state.meta });
const saveUsage = () => chrome.storage.local.set({ usage: state.usage });

// ---------- talking to the background worker ----------

const sendBg = (msg) =>
  new Promise((resolve, reject) =>
    chrome.runtime.sendMessage(msg, (r) => {
      const err = chrome.runtime.lastError;
      if (err) return reject(new Error(err.message));
      if (r && r.error) return reject(new Error(r.error));
      resolve(r || {});
    })
  );


// Ask Google (through the worker) who is signed in right now, then reload what it stored.
async function refreshAccounts(force = true) {
  try {
    await sendBg({ type: "list-accounts", force });
  } catch {
    /* the worker was busy: show what is stored */
  }
  await load();
}

// ---------- actions ----------

// Open an account's Gemini: the tab it already has, or a new one. A signed-out account goes to
// Google's sign-in instead (its email is filled in where Google allows it).
async function switchTo(id) {
  if (busy) return;
  const p = state.profiles.find((x) => x.id === id);
  if (!p) return;
  busy = true;
  try {
    if (!isSignedIn(p)) {
      await sendBg({ type: "add-account", profileId: id });
      toast(`Sign in to ${p.email || p.name} in the new tab.`);
      return;
    }
    const r = await sendBg({ type: "open-account", profileId: id });
    toast(r.reused ? `Showing "${p.name}".` : `Opened "${p.name}".`);
  } catch (e) {
    if (/NOT_SIGNED_IN/.test(e.message || "")) {
      await refreshAccounts(true);
      renderAll();
      toast(`"${p.name}" is signed out of Google. Press Sign in.`, true);
    } else {
      console.error(e);
      toast(e.message || String(e), true);
    }
  } finally {
    busy = false;
  }
}

// Google's own "Add another account": it ADDS a sign-in and keeps the ones you have.
async function addAccount() {
  try {
    await sendBg({ type: "add-account" });
    toast("Sign in in the new tab. The account appears here by itself.");
  } catch (e) {
    toast(e.message || String(e), true);
  }
}

async function openUsagePage(id) {
  try {
    await sendBg({ type: "open-account", profileId: id, page: "usage" });
  } catch (e) {
    toast(e.message || String(e), true);
  }
}

async function markAvailable(id) {
  delete state.usage[id];
  await saveUsage();
  chrome.alarms.clear("reset:" + id);
  tickTimers();
  toast("Marked as available");
}

// Removing hides the account from this list only; Google stays signed in. The email is
// remembered so the account is not added again until it is brought back from Settings.
async function deleteProfile(id) {
  const p = state.profiles.find((x) => x.id === id);
  if (!p) return;
  const ok = await askConfirm({
    title: `Remove "${p.name}"?`,
    text: "It leaves this list only. Your Google sign-in is not touched, and you can bring it back from Settings.",
    okLabel: "Remove",
    danger: true,
  });
  if (!ok) return;
  if (p.email) state.meta.hidden = [...new Set([...(state.meta.hidden || []), normEmail(p.email)])];
  state.profiles = state.profiles.filter((x) => x.id !== id);
  delete state.usage[id];
  await Promise.all([saveProfiles(), saveUsage(), saveMeta()]);
  chrome.alarms.clear("reset:" + id);
  renderAll();
}

async function restoreHidden() {
  state.meta.hidden = [];
  await saveMeta();
  await refreshAccounts(true);
  renderSettings();
  renderAll();
  toast("Removed accounts are back in the list.");
}

function startRename(profile, nameNode) {
  const input = el("input", { type: "text", value: profile.name });
  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    if (commit && v && v !== profile.name) {
      profile.name = v;
      await saveProfiles();
    }
    renderAll();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
  nameNode.replaceWith(input);
  input.focus();
  input.select();
}


// ---------- rendering ----------

const SVGNS = "http://www.w3.org/2000/svg";
const RING_C = 2 * Math.PI * 27;

function makeRing() {
  const svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("viewBox", "0 0 64 64");
  svg.setAttribute("class", "ring");
  svg.setAttribute("aria-hidden", "true");
  for (const cls of ["ring-bg", "ring-fg"]) {
    const c = document.createElementNS(SVGNS, "circle");
    c.setAttribute("cx", "32");
    c.setAttribute("cy", "32");
    c.setAttribute("r", "27");
    c.setAttribute("class", cls);
    svg.append(c);
  }
  return svg;
}

const initial = (name) => (name.trim()[0] || "?").toUpperCase();

// Google's picture for the account when it loaded, the first letter until then.
function makeAvatar(p, large = false) {
  const box = el("div", { class: "avatar" + (large ? " lg" : ""), "aria-hidden": "true" }, initial(p.name));
  if (p.avatar && /^https:\/\//.test(p.avatar)) {
    const img = el("img", { alt: "", src: p.avatar, referrerpolicy: "no-referrer" });
    img.addEventListener("load", () => {
      box.classList.add("has-img");
      box.replaceChildren(img);
    });
  }
  return box;
}

// ----- account notes -----
// A short free-text remark per account, e.g. "Project X nearly done - finish after reset".
const NOTE_MAX = 140;
const NOTE_IDEAS = ["Project (name) is nearly done", "Continue chat: ", "Waiting for reset", "Keep for later"];
let noteEditing = false;

function noteSlot(p) {
  const slot = el("div", { class: "note-slot" });
  renderNote(p, slot);
  return slot;
}

// Read-only view: the note itself, or (for limited accounts) a quiet "Add note" prompt.
function renderNote(p, slot) {
  noteEditing = false;
  slot.replaceChildren();
  if (p.note) {
    slot.append(
      el(
        "button",
        { class: "note-line", type: "button", title: "Click to edit note", onclick: () => startNoteEdit(p, slot) },
        icon("note-sticky"),
        el("span", { class: "note-text" }, p.note)
      )
    );
  } else if (windowInfo(p.id).limited) {
    slot.append(
      btnContent(el("button", { class: "note-add", type: "button", onclick: () => startNoteEdit(p, slot) }), "plus", "Add note")
    );
  }
}

function startNoteEdit(p, slot) {
  closeMenu();
  noteEditing = true;
  const input = el("input", { type: "text", class: "note-input", maxlength: String(NOTE_MAX), placeholder: "e.g. Project (name) is nearly done", value: p.note || "" });
  const save = btnContent(el("button", { class: "btn small primary", type: "button" }), "check", "Save");
  const cancel = btnContent(el("button", { class: "btn small ghost", type: "button" }), null, "Cancel");
  const chips = el(
    "div",
    { class: "note-chips" },
    ...NOTE_IDEAS.map((t) =>
      el(
        "button",
        {
          class: "chip",
          type: "button",
          // mousedown + preventDefault keeps focus in the input
          onmousedown: (e) => e.preventDefault(),
          onclick: () => {
            input.value = t;
            input.focus();
            input.setSelectionRange(t.length, t.length);
            // "(name)" is a placeholder: select it so typing replaces it
            const i = t.indexOf("(name)");
            if (i >= 0) input.setSelectionRange(i, i + 6);
          },
        },
        t.trim().replace(/:$/, "")
      )
    )
  );
  save.addEventListener("click", () => saveNote(p, input.value));
  cancel.addEventListener("click", () => renderNote(p, slot));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") saveNote(p, input.value);
    if (e.key === "Escape") {
      e.stopPropagation();
      renderNote(p, slot);
    }
  });
  slot.replaceChildren(el("div", { class: "note-edit" }, input, el("div", { class: "note-actions" }, save, cancel), chips));
  input.focus();
  input.select();
}

async function saveNote(p, text) {
  const v = text.trim().slice(0, NOTE_MAX);
  if (v) p.note = v;
  else delete p.note;
  await saveProfiles();
  noteEditing = false;
  renderAll();
  toast(v ? "Note saved." : "Note cleared.");
}

function editNoteFor(id) {
  const p = state.profiles.find((x) => x.id === id);
  const slot = document.querySelector(`[data-id="${id}"] .note-slot`);
  if (p && slot) startNoteEdit(p, slot);
}

// ----- kebab menu -----
let openMenu = null;
let openMenuAnchor = null;

function closeMenu() {
  if (openMenu) openMenu.remove();
  openMenu = null;
  openMenuAnchor = null;
}

function showMenu(anchor, items) {
  if (openMenuAnchor === anchor) return closeMenu();
  closeMenu();
  const menu = el(
    "div",
    { class: "menu", role: "menu" },
    ...items.map((it) =>
      el(
        "button",
        {
          class: "menu-item" + (it.danger ? " danger" : ""),
          role: "menuitem",
          onclick: () => {
            closeMenu();
            it.run();
          },
        },
        icon(it.icon),
        it.label
      )
    )
  );
  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  const mh = menu.offsetHeight;
  const mw = menu.offsetWidth;
  let top = r.bottom + 4;
  if (top + mh > window.innerHeight - 8) top = r.top - mh - 4;
  menu.style.top = Math.max(8, top) + "px";
  menu.style.left = Math.max(8, r.right - mw) + "px";
  openMenu = menu;
  openMenuAnchor = anchor;
  menu.querySelector(".menu-item")?.focus();
}

// ----- per-account alert mute + notification failure notice -----
const isMuted = (id) => !!(state.meta.muted && state.meta.muted[id]);

async function setMuted(id, on) {
  const muted = { ...(state.meta.muted || {}) };
  if (on) muted[id] = true;
  else delete muted[id];
  state.meta.muted = muted;
  await saveMeta();
  const p = state.profiles.find((x) => x.id === id);
  toast(on ? `Alerts muted for ${p ? p.name : "this account"}` : `Alerts on for ${p ? p.name : "this account"}`);
  renderAll();
}

// Small bell-slash next to the name of a muted account.
const muteMark = (id) =>
  isMuted(id) ? el("span", { class: "mute-mark", title: "Alerts muted for this account" }, icon("bell-slash")) : null;

function renderNotifyErr() {
  const e = state.notifyError;
  const box = $("#notifyErr");
  box.hidden = !e;
  if (e) {
    const when = new Date(e.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    $("#notifyErrMsg").textContent = `${e.message} (${when}). Check Chrome and system notification settings.`;
  }
}

// Sends a sample alert. Clears the notice on success, records it on failure.
function sendTestNotification() {
  const done = async (message) => {
    if (message) {
      state.notifyError = { at: Date.now(), message };
      await chrome.storage.local.set({ notifyError: state.notifyError });
      toast("Couldn't show the test alert", true);
    } else {
      state.notifyError = null;
      await chrome.storage.local.remove("notifyError");
      toast("Test alert sent");
    }
    renderNotifyErr();
  };
  const make = (iconUrl, onFail) => {
    try {
      chrome.notifications.create(
        { type: "basic", iconUrl, title: "Gemini Account Switcher", message: "Alerts are working." },
        () => (chrome.runtime.lastError ? onFail(chrome.runtime.lastError.message) : done(null))
      );
    } catch (e) {
      onFail(e && e.message);
    }
  };
  make(chrome.runtime.getURL("icons/icon128.png"), (m1) => make(FALLBACK_ICON, (m2) => done(m2 || m1)));
}
const FALLBACK_ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";


// A small "open this account's Gemini" button, shown next to Switch.
const openBtn = (p) =>
  el("button", { class: "icon-btn tab-btn", type: "button", title: `Open ${p.name} in Gemini`, "aria-label": `Open ${p.name} in Gemini`, onclick: () => switchTo(p.id) }, icon("arrow-up-right-from-square"));

function kebab(p, nameNode) {
  const btn = el("button", { class: "icon-btn kebab", title: "More actions", "aria-label": "More actions", "aria-haspopup": "menu" }, icon("ellipsis-vertical"));
  btn.addEventListener("click", () => {
    const out = !isSignedIn(p);
    showMenu(btn, [
      ...(out
        ? [{ icon: "right-to-bracket", label: "Sign in again", run: () => switchTo(p.id) }]
        : [
            { icon: "arrow-up-right-from-square", label: "Open Gemini", run: () => switchTo(p.id) },
            { icon: "gauge-high", label: "Open usage page", run: () => openUsagePage(p.id) },
            { icon: "rotate-right", label: "Read usage now", run: () => refreshNow(null, p.id) },
          ]),
      { icon: "pen", label: "Rename", run: () => startRename(p, nameNode) },
      { icon: "note-sticky", label: p.note ? "Edit note" : "Add note", run: () => editNoteFor(p.id) },
      ...(p.note ? [{ icon: "eraser", label: "Clear note", run: () => saveNote(p, "") }] : []),
      ...(windowInfo(p.id).limited ? [{ icon: "circle-check", label: "Mark as available", run: () => markAvailable(p.id) }] : []),
      isMuted(p.id)
        ? { icon: "bell", label: "Unmute alerts", run: () => setMuted(p.id, false) }
        : { icon: "bell-slash", label: "Mute alerts", run: () => setMuted(p.id, true) },
      { icon: "trash-can", label: "Remove from list", danger: true, run: () => deleteProfile(p.id) },
    ]);
  });
  return btn;
}

// ----- session area (the account in use / nobody signed in / could not read) -----
let shownActiveId = null;

function activeCard(p) {
  const nameNode = el("div", { class: "name", title: p.name }, p.name);
  const row = (label, valNode) => el("div", { class: "u-row" }, el("span", {}, label), valNode);
  return el(
    "div",
    { class: "active-card", dataset: { id: p.id } },
    el(
      "div",
      { class: "ac-head" },
      makeAvatar(p, true),
      el(
        "div",
        { class: "who" },
        el("div", { class: "name-line" }, nameNode, muteMark(p.id), el("span", { class: "dot" })),
        p.email ? emailEl(p.email) : el("div", { class: "email" }, "Signed in")
      ),
      el("span", { class: "badge" }, "Default"),
      openBtn(p),
      kebab(p, nameNode)
    ),
    el(
      "div",
      { class: "ac-usage" },
      el("div", { class: "ring-wrap" }, makeRing(), el("div", { class: "ring-pct" }, "0")),
      el(
        "div",
        { class: "u-text" },
        row("Current usage", el("b", { class: "u-count" })),
        row("Weekly limit", el("b", { class: "u-weekly" })),
        row("Resets in", el("span", { class: "chip-reset u-reset-t" }))
      )
    ),
    el(
      "div",
      { class: "u-foot" },
      el("span", { class: "u-foot-t" }),
      el("button", { class: "icon-btn u-refresh", type: "button", title: "Read usage from Gemini now", "aria-label": "Refresh usage", onclick: (e) => refreshNow(e.currentTarget) }, icon("rotate-right"))
    ),
    noteSlot(p)
  );
}

function banner(ic, info, title, desc, btn) {
  return el(
    "div",
    { class: "banner" },
    el("div", { class: "banner-head" }, el("div", { class: "banner-icon" + (info ? " info" : "") }, icon(ic)), el("div", {}, el("div", { class: "banner-title" }, title), el("div", { class: "banner-desc" }, desc))),
    btn
  );
}

function signedOutBanner() {
  const btn = btnContent(el("button", { class: "btn primary block" }), "right-to-bracket", "Sign in to Google");
  btn.addEventListener("click", addAccount);
  return banner("right-to-bracket", true, "No Google account is signed in", "Sign in once. Every account you add stays signed in next to the others and shows up here by itself.", btn);
}

function errorBanner() {
  const btn = btnContent(el("button", { class: "btn block" }), "rotate-right", "Try again");
  btn.addEventListener("click", async () => {
    await refreshAccounts(true);
    renderAll();
  });
  return banner("triangle-exclamation", false, "Couldn\u2019t read your Google accounts", "Check your internet connection. Your saved accounts are still listed below.", btn);
}

function renderSession() {
  const box = $("#session");
  box.replaceChildren();
  const cur = state.profiles.find((p) => p.id === state.activeId && isSignedIn(p));
  shownActiveId = cur ? cur.id : null;
  if (cur) box.append(activeCard(cur));
  else if (!state.signedIn.ok) box.append(errorBanner());
  else if (!state.signedIn.list.length) box.append(signedOutBanner());
  tickTimers();
}

// ----- account list -----
function accountRow(p) {
  const out = !isSignedIn(p);
  const nameNode = el("div", { class: "name", title: p.name }, p.name);
  const switchBtn = btnContent(
    el("button", { class: "btn small", title: out ? "Sign in to this Google account" : "Open this account (its own tab)", onclick: () => switchTo(p.id) }),
    out ? "right-to-bracket" : "right-left",
    out ? "Sign in" : "Switch"
  );
  return el(
    "div",
    { class: "acct-row" + (out ? " is-out" : ""), dataset: { id: p.id } },
    el(
      "div",
      { class: "r-head" },
      el("span", { class: "handle", title: "Drag to reorder" }, icon("grip-vertical")),
      makeAvatar(p),
      el(
        "div",
        { class: "who" },
        el("div", { class: "name-line" }, nameNode, muteMark(p.id), el("span", { class: "badge mini row-chip" })),
        p.email ? emailEl(p.email) : null
      ),
      switchBtn,
      kebab(p, nameNode)
    ),
    el(
      "div",
      { class: "r-meter" },
      el("div", { class: "meter" }, el("div", { class: "bar" })),
      el("div", { class: "r-meta" }, el("span", { class: "r-count" }), el("span", { class: "r-reset" }))
    ),
    noteSlot(p)
  );
}

let renderedOrder = "";

// The rows below the account in use. Smart order lists signed-in accounts first (free ones, then
// warned, then limited by soonest reset) and signed-out accounts last.
function orderedRows() {
  const rows = state.profiles.filter((p) => p.id !== shownActiveId);
  if (state.meta.sort === "manual") return rows;
  return [...smartSort(rows.filter(isSignedIn), (id) => windowInfo(id)), ...rows.filter((p) => !isSignedIn(p))];
}

function updateSortBtn() {
  const btn = $("#sortBtn");
  if (!btn) return;
  const smart = state.meta.sort !== "manual";
  const seg = (on, ic, label) => el("span", { class: on ? "on" : "" }, icon(ic), label);
  btn.replaceChildren(seg(smart, "wand-magic-sparkles", "Smart"), seg(!smart, "grip-vertical", "Manual"));
  btn.title = smart ? "Free accounts first, then ones over 90%, then limited by soonest reset. Click for manual order." : "Your own order. Click for smart order.";
}

async function toggleSort() {
  state.meta.sort = state.meta.sort === "manual" ? "smart" : "manual";
  await saveMeta();
  renderList();
}


// "Most free" / "next reset" hint under the list title.
function updateNextUp() {
  const node = $("#nextUp");
  if (!node) return;
  const others = state.profiles.filter((p) => p.id !== shownActiveId && isSignedIn(p));
  const n = others.length ? nextUp(others, (id) => windowInfo(id)) : null;
  if (!n) {
    node.hidden = true;
    return;
  }
  node.hidden = false;
  const free = n.kind === "free";
  const body = el(
    "div",
    { class: "next-text" },
    el(
      "div",
      { class: "next-title" },
      el("span", {}, free ? `Next up: ${n.profile.name}` : `Next reset: ${n.profile.name}`),
      free ? el("span", { class: "next-tag" }, "Most free") : null
    ),
    el("div", { class: "next-sub" }, free ? (n.pct == null ? "Ready to switch" : `${Math.round(n.pct)}% used \u00b7 Ready to switch`) : `Available in ${fmtDur(n.end - Date.now())}`)
  );
  const kids = [el("div", { class: "next-ico" }, icon(free ? "bolt" : "clock")), body];
  if (free) kids.push(btnContent(el("button", { class: "btn small", type: "button", onclick: () => switchTo(n.profile.id) }), null, "Switch"));
  const sig = `${free}|${n.profile.id}|${free ? Math.round(n.pct == null ? -1 : n.pct) : fmtDur(n.end - Date.now())}`;
  if (node.dataset.sig !== sig) {
    node.dataset.sig = sig;
    node.replaceChildren(...kids);
  }
}

function renderList() {
  const list = $("#list");
  list.replaceChildren();
  const smart = state.meta.sort !== "manual";
  const rows = orderedRows();
  renderedOrder = smart ? rows.map((p) => p.id).join() : "";
  list.classList.toggle("smart", smart);
  updateSortBtn();
  $("#count").textContent = rows.length;
  $("#listTitle").textContent = shownActiveId ? "Other accounts" : "Accounts";
  if (currentView === "main") $("#subtitle").textContent = subtitleForMain();
  if (!rows.length) {
    const none = !state.profiles.length;
    list.append(
      el(
        "div",
        { class: "empty" },
        $("#tplMascotKey").content.firstElementChild.cloneNode(true),
        el("b", {}, none ? "No accounts yet" : "No other accounts yet"),
        el("div", {}, none ? "Sign in to Google. Every account you sign in to appears here by itself." : "Use \u201cAdd another account\u201d to sign in to a second one. It stays signed in next to this one.")
      )
    );
    return;
  }
  for (const p of rows) {
    const row = accountRow(p);
    if (!smart) attachDrag(row, p.id);
    list.append(row);
  }
  tickTimers();
}

async function renderAll() {
  renderSession();
  renderList();
}

// ----- live usage -----
// Everything shown here is what Gemini's own Usage page says (read by content.js). Nothing is
// counted or predicted.
function usageView(id) {
  const info = windowInfo(id);
  const pct = info.pct == null ? 0 : info.pct;
  const fill = info.limited ? 100 : Math.min(100, pct);
  const level = info.limited || pct >= 100 ? "full" : info.warn || pct >= 80 ? "warn" : "";
  return { info, fill, level };
}

// 12-hour clock time like Gemini shows it, e.g. "11:50 PM".
const clock = (ms) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });

// "at 12:55 PM" today, "Dec 13 at 8:55 PM" on another day (the wording of Gemini's Usage page).
function whenText(ms) {
  const d = new Date(ms);
  const same = d.toDateString() === new Date().toDateString();
  return same ? `at ${clock(ms)}` : `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })} at ${clock(ms)}`;
}

function resetText(info) {
  if (info.limited) return info.end ? `Refreshes ${whenText(info.end)}` : "Limit reached";
  if (info.reset) return `${info.warn ? `Over ${info.warn}% used \u00b7 ` : ""}Resets ${whenText(info.reset)}`;
  return null;
}

const pctText = (n) => (n == null ? "\u2014" : `${Math.round(n)}% used`);


function tickTimers() {
  if (currentView === "main") $("#subtitle").textContent = subtitleForMain();
  // Smart order only changes when an account is warned, becomes limited, is free again or signs in/out.
  if (currentView === "main" && state.meta.sort !== "manual" && !dragId && !noteEditing) {
    const rows = orderedRows();
    const key = rows.map((p) => p.id).join();
    if (key !== renderedOrder && rows.length) return renderList(); // renderList calls tickTimers again
  }
  updateNextUp();
  for (const node of document.querySelectorAll("[data-id]")) {
    const { info, fill, level } = usageView(node.dataset.id);
    const set = (sel, text) => {
      const n = node.querySelector(sel);
      if (n) n.textContent = text;
    };
    node.classList.remove("lvl-warn", "lvl-full");
    if (level) node.classList.add("lvl-" + level);
    if (node.classList.contains("active-card")) {
      node.querySelector(".ring-wrap").className = "ring-wrap " + level;
      node.querySelector(".ring-fg").style.strokeDashoffset = RING_C * (1 - fill / 100);
      set(".ring-pct", info.read || info.limited ? String(Math.round(fill)) + "%" : "\u2013");
      set(".u-count", info.read ? pctText(info.pct) : "No reading");
      set(".u-weekly", pctText(info.weekly));
      const rt = node.querySelector(".u-reset-t");
      rt.textContent = info.reset ? fmtDur(info.reset - Date.now()) : info.read ? "\u2014" : "not read yet";
      rt.classList.toggle("idle", !info.reset);
      const bits = [];
      if (info.limited) bits.push("Limit reached" + (info.end ? " \u00b7 " + resetText(info) : ""));
      else if (resetText(info)) bits.push(resetText(info));
      if (info.weeklyEnd) bits.push(`Weekly resets ${whenText(info.weeklyEnd)}`);
      bits.push(info.readAt ? `Read ${ago(info.readAt)}` : "Press \u21bb to read Gemini's Usage page");
      set(".u-foot-t", bits.join(" \u00b7 "));
      const badge = node.querySelector(".badge");
      badge.classList.toggle("limited", info.limited);
      badge.classList.toggle("warn", !info.limited && !!info.warn);
      badge.textContent = info.limited ? "Limit reached" : info.warn ? `Over ${info.warn}%` : state.activeKind === "tab" ? "This tab" : "Default";
    } else {
      const p = state.profiles.find((x) => x.id === node.dataset.id);
      const out = !!p && !isSignedIn(p);
      const chip = node.querySelector(".row-chip");
      chip.textContent = out ? "Signed out" : info.limited ? `Limited \u00b7 ${info.end ? fmtDur(info.end - Date.now()) : "now"}` : info.warn ? `${info.warn}% used` : info.read ? `${Math.round(info.pct)}% used` : "No reading";
      chip.classList.toggle("limited", info.limited && !out);
      chip.classList.toggle("warn", !out && !info.limited && !!info.warn);
      chip.classList.toggle("out", out);
      const bar = node.querySelector(".bar");
      bar.style.width = fill + "%";
      bar.className = "bar" + (level ? " " + level : "");
      const cnt = node.querySelector(".r-count");
      cnt.classList.toggle("limited", info.limited);
      cnt.textContent = out
        ? "Signed out of Google \u00b7 press Sign in"
        : info.limited
          ? "Limit reached"
          : info.read
            ? `${pctText(info.pct)}${info.weekly != null ? ` \u00b7 weekly ${Math.round(info.weekly)}%` : ""}${info.readAt ? ` \u00b7 ${ago(info.readAt)}` : ""}`
            : "No reading yet \u00b7 press \u21bb above to read all";
      set(".r-reset", out ? "" : resetText(info) || "");
    }
  }
}

// Ask the background worker to open an account's Usage page in a background tab and read it.
// Works for any signed-in account, not only the one in use.
async function refreshNow(btn, id = shownActiveId) {
  if (!id) return;
  if (btn) {
    if (btn.classList.contains("spin")) return;
    btn.classList.add("spin");
  }
  try {
    await sendBg({ type: "refresh-usage", profileId: id }); // a failed read comes back as an error message
  } catch (e) {
    toast((e && e.message) || "Could not read Gemini's Usage page.", true);
  } finally {
    if (btn) btn.classList.remove("spin");
  }
}

async function refreshAllNow() {
  const btn = $("#refreshAllBtn");
  if (btn.classList.contains("spin")) return;
  btn.classList.add("spin");
  try {
    await sendBg({ type: "refresh-all" });
    toast("Read every signed-in account.");
  } catch (e) {
    toast((e && e.message) || "Could not read every account.", true);
  } finally {
    btn.classList.remove("spin");
  }
}

// On opening the popup: if the account in use has an old reading, read its Usage page again.
function autoRefresh() {
  if (!shownActiveId || state.meta.autoRefresh === false) return;
  const info = windowInfo(shownActiveId);
  if (!info.readAt || Date.now() - info.readAt > 3 * 60000) refreshNow(document.querySelector(".u-refresh"));
}

// ----- diagnostics -----
const ago = (t) => {
  const sec = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (sec < 60) return sec + "s ago";
  if (sec < 3600) return Math.round(sec / 60) + "m ago";
  return Math.round(sec / 3600) + "h ago";
};

// Diagnostics start collapsed; the choice is remembered.
function applyDiagOpen() {
  const open = !!state.meta.diagOpen;
  $("#diagBody").hidden = !open;
  $("#diagToggle").setAttribute("aria-expanded", String(open));
  $("#diagCount").textContent = ((state.diag && state.diag.events) || []).length;
}

function renderDiag() {
  const box = $("#diagList");
  if (!box) return;
  const d = state.diag || {};
  box.replaceChildren();
  if ($("#diagCount")) applyDiagOpen();
  const events = d.events || [];
  if (!events.length) {
    box.append(el("div", { class: "diag-empty" }, "No events yet. Limit and warning detections will appear here."));
    return;
  }
  for (const e of events.slice(0, 12)) {
    const p = state.profiles.find((x) => x.id === e.id);
    box.append(
      el(
        "div",
        { class: "diag-row" },
        el("span", { class: "diag-kind " + e.kind }, e.kind),
        el("div", { class: "diag-main" }, el("div", { class: "diag-title" }, p ? p.name : "Removed account"), el("div", { class: "diag-detail" }, e.detail || "")),
        el("span", { class: "diag-time" }, ago(e.t))
      )
    );
  }
}

async function clearDiag() {
  state.diag = {};
  await chrome.storage.local.set({ diag: state.diag });
  renderDiag();
}


// ----- settings view -----
function renderSettings() {
  $("#notifyInput").checked = state.meta.notify !== false;
  $("#loudInput").checked = state.meta.loudLimit !== false;
  $("#pillInput").checked = state.meta.pill !== false;
  $("#autoRefreshInput").checked = state.meta.autoRefresh !== false;
  $("#maskInput").checked = state.meta.maskEmail !== false;
  for (const b of document.querySelectorAll("#switchSeg button")) b.classList.toggle("on", b.dataset.mode === (state.meta.switchMode === "same" ? "same" : "tab"));
  const hidden = state.meta.hidden || [];
  $("#restoreRow").hidden = !hidden.length;
  $("#restoreDesc").textContent = `${hidden.length} account${hidden.length === 1 ? "" : "s"} you removed from the list. They stay out until you bring them back.`;
  renderDiag();
  applyDiagOpen();
  $("#about").textContent = `Gemini Account Switcher v${chrome.runtime.getManifest().version} \u00b7 No logins or cookies are stored`;
}

async function resetAll() {
  const ok = await askConfirm({
    title: "Reset all data?",
    text: "This clears names, notes, usage readings and settings from this extension. Your Google accounts stay signed in and are listed again.",
    okLabel: "Reset everything",
    danger: true,
  });
  if (!ok) return;
  for (const a of await chrome.alarms.getAll()) if (a.name.startsWith("reset:")) chrome.alarms.clear(a.name);
  await chrome.storage.local.clear();
  await chrome.storage.local.set({ meta: { schema: 2 } });
  await refreshAccounts(true);
  show("main");
  renderSettings();
  renderAll();
}

// ---------- drag and drop reorder ----------

let dragId = null;

function clearDropMarks() {
  for (const c of document.querySelectorAll(".acct-row")) c.classList.remove("drop-before", "drop-after");
}

function attachDrag(card, id) {
  const handle = card.querySelector(".handle");
  // Only the handle starts a drag, so buttons and the rename box keep working.
  handle.addEventListener("mousedown", () => (card.draggable = true));
  handle.addEventListener("mouseup", () => (card.draggable = false));

  card.addEventListener("dragstart", (e) => {
    dragId = id;
    card.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", id);
  });

  card.addEventListener("dragend", () => {
    dragId = null;
    card.draggable = false;
    card.classList.remove("dragging");
    clearDropMarks();
  });

  card.addEventListener("dragover", (e) => {
    if (!dragId || dragId === id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const r = card.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    clearDropMarks();
    card.classList.add(after ? "drop-after" : "drop-before");
  });

  card.addEventListener("drop", async (e) => {
    e.preventDefault();
    if (!dragId || dragId === id) return;
    const r = card.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    const moving = state.profiles.find((p) => p.id === dragId);
    const rest = state.profiles.filter((p) => p.id !== dragId);
    let idx = rest.findIndex((p) => p.id === id);
    if (after) idx += 1;
    rest.splice(idx, 0, moving);
    state.profiles = rest;
    dragId = null;
    await saveProfiles();
    renderList();
  });
}


// ---------- boot ----------

async function init() {
  // Entrance animations play once per popup open; cards re-rendered later stay still.
  document.body.classList.add("intro");
  setTimeout(() => document.body.classList.remove("intro"), 1400);
  try {
    await sendBg({ type: "ready" }); // the worker finishes upgrading old data first
  } catch {
    /* the worker is starting; storage is readable anyway */
  }
  await load();

  $("#resetBtn").addEventListener("click", resetAll);
  $("#restoreBtn").addEventListener("click", restoreHidden);
  $("#otherBtn").addEventListener("click", addAccount);
  $("#refreshAllBtn").addEventListener("click", refreshAllNow);
  $("#settingsBtn").addEventListener("click", () => {
    show("settings");
    renderSettings();
  });
  $("#backBtn").addEventListener("click", () => {
    show("main");
    renderAll();
  });

  $("#sortBtn").addEventListener("click", toggleSort);
  $("#diagToggle").addEventListener("click", async () => {
    state.meta.diagOpen = !state.meta.diagOpen;
    applyDiagOpen();
    await saveMeta();
  });
  $("#clearDiagBtn").addEventListener("click", clearDiag);
  $("#pillInput").addEventListener("change", async (e) => {
    state.meta.pill = e.target.checked;
    await saveMeta();
  });
  $("#autoRefreshInput").addEventListener("change", async (e) => {
    state.meta.autoRefresh = e.target.checked;
    await saveMeta();
  });
  $("#maskInput").addEventListener("change", async (e) => {
    state.meta.maskEmail = e.target.checked;
    await saveMeta();
    renderAll();
  });
  $("#switchSeg").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-mode]");
    if (!b) return;
    state.meta.switchMode = b.dataset.mode;
    await saveMeta();
    renderSettings();
  });
  $("#notifyInput").addEventListener("change", async (e) => {
    state.meta.notify = e.target.checked;
    await saveMeta();
  });
  $("#loudInput").addEventListener("change", async (e) => {
    state.meta.loudLimit = e.target.checked;
    await saveMeta();
  });
  $("#testNotifyBtn").addEventListener("click", sendTestNotification);
  $("#notifyErrTest").addEventListener("click", sendTestNotification);
  $("#notifyErrDismiss").addEventListener("click", async () => {
    state.notifyError = null;
    await chrome.storage.local.remove("notifyError");
    renderNotifyErr();
  });
  renderNotifyErr();

  document.addEventListener("click", (e) => {
    if (openMenu && !openMenu.contains(e.target) && !e.target.closest(".kebab")) closeMenu();
  });
  document.addEventListener("keydown", (e) => e.key === "Escape" && closeMenu());

  // Show what is stored at once, then ask Google who is signed in right now.
  show("main");
  renderSettings();
  renderAll();
  startLive();
  await refreshAccounts(true);
  if (currentView === "main" && !noteEditing) renderAll();
  setTimeout(autoRefresh, 300);
}

// Keep countdowns live, and pick up what the background worker records.
let live = false;
function startLive() {
  if (live) return;
  live = true;
  setInterval(tickTimers, 1000);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.diag) {
      state.diag = changes.diag.newValue || {};
      if (currentView === "settings") renderDiag();
    }
    if (changes.notifyError) {
      state.notifyError = changes.notifyError.newValue || null;
      renderNotifyErr();
    }
    if (changes.usage) state.usage = changes.usage.newValue || {};
    let again = false;
    if (changes.profiles) {
      state.profiles = changes.profiles.newValue || [];
      again = true;
    }
    if (changes.signedIn) {
      state.signedIn = normSignedIn(changes.signedIn.newValue);
      again = true;
    }
    if (changes.activeId || changes.activeKind) {
      if (changes.activeId) state.activeId = changes.activeId.newValue || null;
      if (changes.activeKind) state.activeKind = changes.activeKind.newValue || "default";
      again = true;
    }
    if (again && currentView === "main" && !noteEditing && !dragId) renderAll();
    else if (changes.usage) tickTimers();
  });
}

init();
