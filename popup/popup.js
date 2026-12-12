import { smartSort, nextUp } from "../lib/sort.js";
import { passphraseStrength, MIN_PASSPHRASE } from "../lib/strength.js";
import { deriveKey, exportKey, importKey, encrypt, decrypt, randomSalt, sha256hex } from "../lib/crypto.js";
import { mergeCookies } from "../lib/cookieheader.js";
import { isAuthCookie, sessionCookie, hasSession } from "../lib/google.js";

const WINDOW_MS = 5 * 60 * 60 * 1000;
const ORIGIN = "https://gemini.google.com";
// Where "add another account" sends you after the Google login has been cleared.
const SIGN_IN = "https://accounts.google.com/ServiceLogin?continue=" + encodeURIComponent(ORIGIN + "/app");
const NEW_CHAT = ORIGIN + "/app";

const $ = (sel) => document.querySelector(sel);
const state = { meta: {}, profiles: [], activeId: null, usage: {}, key: null, priv: { allowed: true, profileId: null } };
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
  for (const id of ["setup", "lock", "main", "settings"]) $("#" + id).hidden = id !== screen;
  const titles = {
    setup: ["Master Passphrase", "AES-256 · stays on this device"],
    lock: ["Vault Encrypted", "Locked"],
    main: ["Gemini Accounts", subtitleForMain()],
    settings: ["Settings", "Preferences and security"],
  };
  $("#title").textContent = titles[screen][0];
  $("#subtitle").textContent = titles[screen][1];
  $("#backBtn").hidden = screen !== "settings";
  $("#logo").hidden = screen === "settings";
  $("#logo").classList.toggle("locked", screen === "lock");
  $("#logo").replaceChildren(icon(screen === "lock" ? "lock" : screen === "setup" ? "shield-halved" : "layer-group"));
  $("#topActions").hidden = screen !== "main";
  $("#lockBtn").hidden = !(screen === "main" && state.meta.encrypted);
  $("#footer").hidden = screen !== "main";
}

function subtitleForMain() {
  const n = state.profiles.length;
  if (!n) return "No accounts saved yet";
  const limited = state.profiles.filter((p) => windowInfo(p.id).limited).length;
  return `${n} total · ${n - limited} available · ${limited} limit reached`;
}

function askConfirm({ title, text, okLabel = "Continue", danger = false, passphrase = false }) {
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
    const pw = $("#modalPass");
    $("#modalPassWrap").hidden = !passphrase;
    $("#modalErr").hidden = true;
    pw.value = "";
    pw.classList.remove("is-bad");
    modal.hidden = false;
    (passphrase ? pw : ok).focus();
    const done = (v) => {
      modal.hidden = true;
      ok.removeEventListener("click", onOk);
      $("#modalCancel").removeEventListener("click", onNo);
      document.removeEventListener("keydown", onKey);
      pw.removeEventListener("keydown", onPwKey);
      pw.value = "";
      resolve(v);
    };
    const onOk = async () => {
      if (!passphrase) return done(true);
      try {
        const key = await deriveKey(pw.value, state.meta.salt);
        await decrypt(key, state.meta.verifier);
        done(true);
      } catch {
        $("#modalErr").hidden = false;
        pw.classList.add("is-bad");
        pw.select();
      }
    };
    const onPwKey = (e) => e.key === "Enter" && onOk();
    pw.addEventListener("keydown", onPwKey);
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

// Adds a Show/Hide button to a password input.
function addPwToggle(input) {
  const btn = el("button", { type: "button", class: "pwtoggle", tabindex: "-1", title: "Show password", "aria-label": "Show password" }, icon("eye"));
  const wrap = el("div", { class: "pw" });
  input.replaceWith(wrap);
  wrap.append(input, btn);
  btn.addEventListener("click", () => {
    const hidden = input.type === "password";
    input.type = hidden ? "text" : "password";
    btn.replaceChildren(icon(hidden ? "eye-slash" : "eye"));
    btn.title = btn.ariaLabel = hidden ? "Hide password" : "Show password";
    input.focus();
  });
}

// Live strength meter under a passphrase input; optional confirm input gets a match tint.
function attachStrength(input, host, confirm) {
  const label = el("span", { class: "strength-label" });
  const bits = el("span", { class: "mono" });
  const meter = el(
    "div",
    { class: "strength", "data-score": "0" },
    el("div", { class: "strength-head" }, el("span", {}, "Passphrase strength: ", label), bits),
    el("div", { class: "strength-bars" }, el("span"), el("span"), el("span"), el("span"))
  );
  host.replaceChildren(meter);
  const update = () => {
    const r = passphraseStrength(input.value);
    meter.dataset.score = r.score;
    label.textContent = r.label;
    bits.textContent = r.bits && input.value ? `≈ ${r.bits} bits (estimate)` : "";
    meter.hidden = !input.value;
    if (confirm) {
      confirm.classList.toggle("is-ok", !!confirm.value && confirm.value === input.value);
      confirm.classList.toggle("is-bad", !!confirm.value && confirm.value !== input.value);
    }
  };
  input.addEventListener("input", update);
  if (confirm) confirm.addEventListener("input", update);
  update();
}

// ---------- storage ----------

async function load() {
  const d = await chrome.storage.local.get(["meta", "profiles", "activeId", "usage", "diag", "notifyError"]);
  state.notifyError = d.notifyError || null;
  state.diag = d.diag || {};
  state.meta = d.meta || {};
  state.profiles = d.profiles || [];
  state.activeId = d.activeId || null;
  state.usage = d.usage || {};
}

const saveProfiles = () => chrome.storage.local.set({ profiles: state.profiles });
const saveMeta = () => chrome.storage.local.set({ meta: state.meta });
const saveActive = () => chrome.storage.local.set({ activeId: state.activeId });
const saveUsage = () => chrome.storage.local.set({ usage: state.usage });

// ---------- cookies ----------

// The Google sign-in cookies only (see lib/google.js). Consent and preference cookies are
// not part of an account and are never touched.
const getGoogleCookies = async () => (await chrome.cookies.getAll({ domain: "google.com" })).filter(isAuthCookie);

function cookieUrl(c) {
  return `http${c.secure ? "s" : ""}://${c.domain.replace(/^\./, "")}${c.path}`;
}

async function clearGoogleCookies() {
  const all = await getGoogleCookies();
  await Promise.all(all.map((c) => chrome.cookies.remove({ url: cookieUrl(c), name: c.name })));
}

async function restoreCookies(list) {
  for (const c of list) {
    const d = {
      url: cookieUrl(c),
      name: c.name,
      value: c.value,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite,
    };
    if (!c.hostOnly) d.domain = c.domain;
    if (!c.session && c.expirationDate) d.expirationDate = c.expirationDate;
    try {
      await chrome.cookies.set(d);
    } catch (e) {
      console.warn("cookie not restored", c.name, e);
    }
  }
}

async function pack(cookies) {
  return state.meta.encrypted ? encrypt(state.key, cookies) : cookies;
}

async function unpack(profile) {
  return state.meta.encrypted ? decrypt(state.key, profile.data) : profile.data;
}

async function currentSession() {
  const cookies = await getGoogleCookies();
  const sk = sessionCookie(cookies);
  if (!sk) return null;
  return { cookies, fp: await sha256hex(sk.value) };
}

// Email of the Google account signed in right now, or null if it can't be read. The background
// worker does the lookup (it reads Gemini's own page, or what an open Gemini tab reported).
async function lookupEmail() {
  try {
    const r = await sendBg({ type: "lookup-email" });
    return r.email ? String(r.email).trim() : null;
  } catch {
    return null;
  }
}

const sameEmail = (a, b) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

// Every ordinary Gemini tab follows the new login. A tab sitting on one account's chat goes to
// a fresh chat (that address does not exist for the other account); other pages reload.
// Private windows keep their own account. Done in the background worker so it finishes even
// if this popup closes first.
async function reloadGeminiTabs(openIfNone = true, url = NEW_CHAT) {
  try {
    await sendBg({ type: "refresh-shared-tabs", openIfNone, url });
  } catch {
    // worker unavailable: fall back to a plain reload of the normal tabs
    const tabs = (await chrome.tabs.query({ url: ORIGIN + "/*" })).filter((t) => !t.incognito);
    if (!tabs.length && openIfNone) await chrome.tabs.create({ url });
    for (const t of tabs) await chrome.tabs.update(t.id, { url: NEW_CHAT });
  }
}

// ---------- tab sessions (one tab, its own account) ----------

const sendBg = (msg) =>
  new Promise((resolve, reject) =>
    chrome.runtime.sendMessage(msg, (r) => {
      const err = chrome.runtime.lastError;
      if (err) return reject(new Error(err.message));
      if (r && r.error) return reject(new Error(r.error));
      resolve(r || {});
    })
  );

// The cookies for this account. The account that is logged in right now uses its live
// cookies (the freshest copy) and refreshes the saved ones; any other uses its saved copy.
async function cookiesFor(profile) {
  const live = await getGoogleCookies();
  const sess = await currentSession();
  const cur = sess ? state.profiles.find((p) => p.fp === sess.fp) : null;
  let cookies;
  if (cur && cur.id === profile.id) {
    cookies = live;
    await refreshSaved(cur, sess);
    await saveProfiles();
  } else {
    cookies = await unpack(profile);
  }
  const merged = mergeCookies(cookies, live);
  if (!hasSession(merged)) {
    throw new Error(`"${profile.name}" has no saved login. Switch to it once and sign in, then try again.`);
  }
  return merged;
}

async function confirmTabAccess(profile) {
  if (!(state.meta.confirmSwitch && state.meta.encrypted)) return true;
  return askConfirm({
    title: "Confirm",
    text: `Enter your passphrase to open "${profile.name}" in a private window.`,
    okLabel: "Continue",
    passphrase: true,
  });
}

// What the private-window button does for this account right now. Pressing it when it
// could only fail (Incognito access off, or another account already in that window) is
// replaced by a plain explanation, so no error page or error entry appears.
function privateAction(p) {
  const { allowed, profileId } = state.priv;
  const other = profileId && profileId !== p.id ? state.profiles.find((x) => x.id === profileId) : null;
  if (!allowed) {
    return { mode: "off", label: "Private window: turn on Incognito access", title: "Turn on \u201cAllow in Incognito\u201d for this extension (chrome://extensions \u2192 Details) to use private windows", run: () => toast("Turn on \u201cAllow in Incognito\u201d for this extension (chrome://extensions \u2192 Details), then try again.", true) };
  }
  if (profileId === p.id) {
    return { mode: "open", label: "Show private window", title: `${p.name} is open in the private window. Click to show it`, run: focusPrivateWindow };
  }
  if (profileId) {
    const who = other ? other.name : "another account";
    return { mode: "busy", label: `Private window busy (${who})`, title: `The private window is using ${who}. Close it first`, run: () => toast(`The private window is using "${who}". Close it first, then open this one.`, true) };
  }
  return { mode: "free", label: "Open in a private window", title: `Open ${p.name} in a private window`, run: () => openInOwnTab(p.id) };
}

async function loadPrivate() {
  try {
    state.priv = await sendBg({ type: "private-status" });
  } catch {
    /* worker unavailable: keep the last known state */
  }
}

async function focusPrivateWindow() {
  try {
    await sendBg({ type: "focus-private" });
  } catch (e) {
    toast(e.message || String(e), true);
    await loadPrivate();
    renderAll();
  }
}

// Opens the account in a private window: its own cookies and storage, so it can run next to
// the browser login without either one signing the other out.
async function openInOwnTab(id) {
  const p = state.profiles.find((x) => x.id === id);
  if (!p || busy) return;
  const act = privateAction(p);
  if (act.mode !== "free") return act.run();
  busy = true;
  try {
    if (!(await confirmTabAccess(p))) return;
    await sendBg({ type: "open-private-tab", profileId: id, cookies: await cookiesFor(p), url: NEW_CHAT });
    toast(`Opened "${p.name}" in a private window.`);
  } catch (e) {
    const msg = e.message || String(e);
    // Not bugs: a browser setting, or the window being in use. Say so without logging an error.
    if (/Allow in Incognito|already signed in as another/.test(msg)) toast(msg, true);
    else {
      console.error(e);
      toast(msg, true);
    }
    await loadPrivate();
    renderAll();
  } finally {
    busy = false;
  }
}

// ---------- actions ----------

async function addCurrent() {
  const name = $("#newName").value.trim();
  if (!name) return toast("Enter a name first.", true);
  const sess = await currentSession();
  if (!sess) return toast("No Google login found. Sign in at gemini.google.com first.", true);
  const email = await lookupEmail();
  const dup = state.profiles.find((p) => p.fp === sess.fp || sameEmail(p.email, email));
  if (dup) return toast(`This login is already saved as "${dup.name}".`, true);

  const profile = {
    id: crypto.randomUUID(),
    name,
    email: email || "",
    fp: sess.fp,
    data: await pack(sess.cookies),
    savedAt: Date.now(),
  };
  state.profiles.push(profile);
  state.activeId = profile.id;
  await Promise.all([saveProfiles(), saveActive()]);
  $("#newName").value = "";
  renderAll();
  toast(`Saved "${name}".`);
}

// Which saved profile does the current browser session belong to?
// Fingerprint first; if Google replaced the cookie, match by the signed-in email instead.
async function profileForSession(sess) {
  if (!sess) return null;
  let cur = state.profiles.find((p) => p.fp === sess.fp);
  const email = !cur || !cur.email ? await lookupEmail() : null;

  if (cur) {
    if (!cur.email && email) {
      cur.email = email; // fill in an email that was missing when the account was saved
      await saveProfiles();
    }
    return cur;
  }
  if (email) {
    cur = state.profiles.find((p) => sameEmail(p.email, email));
    if (cur) {
      cur.fp = sess.fp;
      await saveProfiles();
    }
    return cur || null; // null = logged in to an account that is not saved
  }
  // The email could not be read: fall back to the last known account.
  return state.profiles.find((p) => p.id === state.activeId) || null;
}

async function refreshSaved(profile, sess) {
  profile.data = await pack(sess.cookies);
  profile.fp = sess.fp;
  profile.savedAt = Date.now();
}

async function switchTo(id) {
  if (busy) return;
  const target = state.profiles.find((p) => p.id === id);
  if (!target) return;
  busy = true;
  try {
    if (state.meta.confirmSwitch && state.meta.encrypted) {
      const sure = await askConfirm({
        title: "Confirm switch",
        text: `Enter your passphrase to switch to "${target.name}".`,
        okLabel: "Switch",
        passphrase: true,
      });
      if (!sure) return;
    }
    // Decrypt first so a wrong key can't leave you logged out.
    const targetCookies = await unpack(target);

    const sess = await currentSession();
    const cur = await profileForSession(sess);
    if (sess && !cur) {
      const ok = await askConfirm({
        title: "Unsaved login",
        text: "The current login is not saved and will be signed out. Continue?",
        okLabel: "Sign out and switch",
      });
      if (!ok) return;
    }
    if (sess && cur) await refreshSaved(cur, sess);

    await clearGoogleCookies();
    await restoreCookies(targetCookies);

    state.activeId = id;
    await Promise.all([saveProfiles(), saveActive()]);
    await reloadGeminiTabs();
    renderAll();
    toast(`Switched to "${target.name}".`);
  } catch (e) {
    console.error(e);
    toast("Switch failed: " + (e.message || e), true);
  } finally {
    busy = false;
  }
}

async function signInOther() {
  if (busy) return;
  busy = true;
  try {
    const sess = await currentSession();
    const cur = await profileForSession(sess);
    if (sess && !cur) {
      const ok = await askConfirm({
        title: "Unsaved login",
        text: "The current login is not saved and will be signed out. Continue?",
        okLabel: "Sign out",
      });
      if (!ok) return;
    }
    if (sess && cur) await refreshSaved(cur, sess);
    await clearGoogleCookies();
    state.activeId = null;
    await Promise.all([saveProfiles(), saveActive()]);
    await reloadGeminiTabs(true, SIGN_IN);
    renderAll();
    toast("Signed out. Log in to the other account, then press Add.");
  } finally {
    busy = false;
  }
}

async function markAvailable(id) {
  delete state.usage[id];
  await saveUsage();
  chrome.alarms.clear("reset:" + id);
  chrome.action.setBadgeText({ text: "" });
  tickTimers();
  toast("Marked as available");
}

async function deleteProfile(id) {
  const p = state.profiles.find((x) => x.id === id);
  if (!p) return;
  const ok = await askConfirm({
    title: `Delete "${p.name}"?`,
    text: "It is removed from this extension only. You stay logged in if it is the current account.",
    okLabel: "Delete",
    danger: true,
  });
  if (!ok) return;
  state.profiles = state.profiles.filter((x) => x.id !== id);
  delete state.usage[id];
  if (state.activeId === id) state.activeId = null;
  await Promise.all([saveProfiles(), saveUsage(), saveActive()]);
  chrome.alarms.clear("reset:" + id);
  renderAll();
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

function makeAvatar(p, large = false) {
  return el(
    "div",
    { class: "avatar" + (large ? " lg" : ""), "aria-hidden": "true" },
    initial(p.name)
  );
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

// One-click "open this account in a private window", shown next to Switch.
function tabBtn(p) {
  const act = privateAction(p);
  return el(
    "button",
    {
      class: "icon-btn tab-btn is-" + act.mode,
      type: "button",
      title: act.title,
      "aria-label": act.title,
      onclick: act.run,
    },
    icon(act.mode === "open" ? "window-maximize" : "window-restore")
  );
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

function kebab(p, nameNode) {
  const btn = el("button", { class: "icon-btn kebab", title: "More actions", "aria-label": "More actions", "aria-haspopup": "menu" }, icon("ellipsis-vertical"));
  btn.addEventListener("click", () => {
    showMenu(btn, [
      { icon: "window-restore", label: privateAction(p).label, run: privateAction(p).run },
      { icon: "pen", label: "Rename", run: () => startRename(p, nameNode) },
      { icon: "note-sticky", label: p.note ? "Edit note" : "Add note", run: () => editNoteFor(p.id) },
      ...(p.note ? [{ icon: "eraser", label: "Clear note", run: () => saveNote(p, "") }] : []),
      ...(windowInfo(p.id).limited ? [{ icon: "circle-check", label: "Mark as available", run: () => markAvailable(p.id) }] : []),
      isMuted(p.id)
        ? { icon: "bell", label: "Unmute alerts", run: () => setMuted(p.id, false) }
        : { icon: "bell-slash", label: "Mute alerts", run: () => setMuted(p.id, true) },
      { icon: "trash-can", label: "Delete account", danger: true, run: () => deleteProfile(p.id) },
    ]);
  });
  return btn;
}

// ----- session area (active account / unsaved / signed out) -----
let sessionToken = 0;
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
        p.email ? emailEl(p.email) : el("div", { class: "email" }, "Current session")
      ),
      el("span", { class: "badge" }, "Active"),
      tabBtn(p),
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

function unsavedBanner() {
  const input = el("input", { id: "newName", type: "text", placeholder: "Account name, e.g. Work", maxlength: "40" });
  const btn = btnContent(el("button", { id: "addBtn", class: "btn primary" }), "floppy-disk", "Save");
  btn.addEventListener("click", addCurrent);
  input.addEventListener("keydown", (e) => e.key === "Enter" && addCurrent());
  return el(
    "div",
    { class: "banner" },
    el(
      "div",
      { class: "banner-head" },
      el("div", { class: "banner-icon" }, icon("user-plus")),
      el(
        "div",
        {},
        el("div", { class: "banner-title" }, "Save this login"),
        el("div", { class: "banner-desc" }, "You are signed in to Google, but this account is not saved yet.")
      )
    ),
    el("div", { class: "banner-form" }, input, btn)
  );
}

function signedOutBanner() {
  const btn = btnContent(el("button", { class: "btn block" }), "arrow-up-right-from-square", "Open Gemini sign-in");
  btn.addEventListener("click", () => reloadGeminiTabs(true, SIGN_IN));
  return el(
    "div",
    { class: "banner" },
    el(
      "div",
      { class: "banner-head" },
      el("div", { class: "banner-icon info" }, icon("right-to-bracket")),
      el(
        "div",
        {},
        el("div", { class: "banner-title" }, "Not signed in"),
        el("div", { class: "banner-desc" }, "Sign in at gemini.google.com, then come back to save the account. Or switch to a saved one below.")
      )
    ),
    btn
  );
}

async function renderSession() {
  const my = ++sessionToken;
  const sess = await currentSession();
  if (my !== sessionToken) return;
  const cur = await profileForSession(sess);
  const box = $("#session");
  box.replaceChildren();
  shownActiveId = cur ? cur.id : null;
  if (shownActiveId !== state.activeId) {
    state.activeId = shownActiveId; // keep the stored active account in step with who is logged in
    await saveActive();
  }
  if (cur) box.append(activeCard(cur));
  else if (sess) box.append(unsavedBanner());
  else box.append(signedOutBanner());
  tickTimers();
}

// ----- account list -----
function accountRow(p) {
  const nameNode = el("div", { class: "name", title: p.name }, p.name);
  const switchBtn = btnContent(el("button", { class: "btn small", onclick: () => switchTo(p.id) }), "right-left", "Switch");
  return el(
    "div",
    { class: "acct-row", dataset: { id: p.id } },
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
      tabBtn(p),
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
  const others = state.profiles.filter((p) => p.id !== shownActiveId);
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
    el("div", { class: "next-sub" }, free ? (n.pct == null ? "Ready to switch" : `${Math.round(n.pct)}% used · Ready to switch`) : `Available in ${fmtDur(n.end - Date.now())}`)
  );
  const kids = [el("div", { class: "next-ico" }, icon(free ? "bolt" : "clock")), body];
  if (free) {
    kids.push(tabBtn(n.profile));
    kids.push(btnContent(el("button", { class: "btn small", type: "button", onclick: () => switchTo(n.profile.id) }), null, "Switch"));
  }
  const sig = `${free}|${n.profile.id}|${free ? Math.round(n.pct == null ? -1 : n.pct) : fmtDur(n.end - Date.now())}|${state.priv.allowed}|${state.priv.profileId}`;
  if (node.dataset.sig !== sig) {
    node.dataset.sig = sig;
    node.replaceChildren(...kids);
  }
}

function renderList() {
  const list = $("#list");
  list.replaceChildren();
  const smart = state.meta.sort !== "manual";
  let rows = state.profiles.filter((p) => p.id !== shownActiveId);
  if (smart) rows = smartSort(rows, (id) => windowInfo(id));
  renderedOrder = smart ? rows.map((p) => p.id).join() : "";
  list.classList.toggle("smart", smart);
  updateSortBtn();
  $("#count").textContent = rows.length;
  $("#listTitle").textContent = shownActiveId ? "Other accounts" : "Saved accounts";
  $("#subtitle").textContent = currentView === "main" ? subtitleForMain() : $("#subtitle").textContent;
  if (!rows.length) {
    list.append(
      el(
        "div",
        { class: "empty" },
        $("#tplMascotKey").content.firstElementChild.cloneNode(true),
        el("b", {}, state.profiles.length ? "No other accounts yet" : "No accounts added yet"),
        el(
          "div",
          {},
          state.profiles.length
            ? "Use “Add another account” to save a second login."
            : "Sign in to Gemini, then save the account here for one-click switching."
        )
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

// Which account each window is using right now: the normal browser login, and the private window.
function renderInUse() {
  const box = $("#inUse");
  if (!box) return;
  if (!state.profiles.length) {
    box.hidden = true;
    return;
  }
  const nameOf = (id) => (state.profiles.find((x) => x.id === id) || {}).name || null;
  const pill = (ico, label, text, tone, title) =>
    el(
      "div",
      { class: "iu-pill" + (tone ? " " + tone : ""), title },
      icon(ico),
      el("div", { class: "iu-text" }, el("span", { class: "iu-label" }, label), el("span", { class: "iu-name" }, text))
    );
  const browser = nameOf(shownActiveId);
  const { allowed, profileId } = state.priv;
  const priv = profileId ? nameOf(profileId) : null;
  box.replaceChildren(
    pill("globe", "Browser", browser || "Not saved", browser ? "on" : "", browser ? `Normal tabs use ${browser}` : "Normal tabs are signed out or use an account that is not saved"),
    pill(
      "window-restore",
      "Private window",
      !allowed ? "Incognito off" : priv || "Not open",
      priv ? "on" : "",
      !allowed ? "Turn on Allow in Incognito for this extension to use a private window" : priv ? `The private window uses ${priv}` : "No account is open in a private window"
    )
  );
  box.hidden = false;
}

async function renderAll() {
  await loadPrivate();
  await renderSession();
  renderInUse();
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
  // Smart order only changes when an account is warned, becomes limited, or is free again.
  if (currentView === "main" && state.meta.sort !== "manual" && !dragId && !noteEditing) {
    const rows = state.profiles.filter((p) => p.id !== shownActiveId);
    const key = smartSort(rows, (id) => windowInfo(id)).map((p) => p.id).join();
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
      badge.textContent = info.limited ? "Limit reached" : info.warn ? `Over ${info.warn}%` : "Active";
    } else {
      const chip = node.querySelector(".row-chip");
      chip.textContent = info.limited ? `Limited \u00b7 ${info.end ? fmtDur(info.end - Date.now()) : "now"}` : info.warn ? `${info.warn}% used` : info.read ? `${Math.round(info.pct)}% used` : "No reading";
      chip.classList.toggle("limited", info.limited);
      chip.classList.toggle("warn", !info.limited && !!info.warn);
      const bar = node.querySelector(".bar");
      bar.style.width = fill + "%";
      bar.className = "bar" + (level ? " " + level : "");
      const cnt = node.querySelector(".r-count");
      cnt.classList.toggle("limited", info.limited);
      cnt.textContent = info.limited
        ? "Limit reached"
        : info.read
          ? `${pctText(info.pct)}${info.weekly != null ? ` \u00b7 weekly ${Math.round(info.weekly)}%` : ""}${info.readAt ? ` \u00b7 ${ago(info.readAt)}` : ""}`
          : "No reading yet \u00b7 switch to it to read";
      set(".r-reset", resetText(info) || "");
    }
  }
}

// Ask the background worker to open Gemini's Usage page in a background tab and read it.
async function refreshNow(btn) {
  if (btn) {
    if (btn.classList.contains("spin")) return;
    btn.classList.add("spin");
  }
  try {
    await sendBg({ type: "refresh-usage" }); // a failed read comes back as an error message
  } catch (e) {
    toast((e && e.message) || "Could not read Gemini's Usage page.", true);
  } finally {
    if (btn) btn.classList.remove("spin");
  }
}

// On opening the popup: if the last reading is old, read the Usage page again.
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
  renderDiag();
  applyDiagOpen();
  $("#about").textContent = `Gemini Account Switcher v${chrome.runtime.getManifest().version} · Data stays on this device`;

  const enc = !!state.meta.encrypted;
  $("#maskInput").checked = state.meta.maskEmail !== false;
  $("#confirmInput").checked = !!state.meta.confirmSwitch && enc;
  $("#autoLockRow").classList.toggle("disabled", !enc);
  $("#confirmRow").classList.toggle("disabled", !enc);
  const al = String(state.meta.autoLock ?? 15);
  for (const b of document.querySelectorAll("#autoLockSeg button")) b.classList.toggle("on", b.dataset.min === al);
  $("#encTitle").textContent = enc ? "Encryption is on" : "Encryption is off";
  $("#encDesc").textContent = enc
    ? "Saved logins are encrypted with your passphrase."
    : "Saved logins are stored unencrypted on this device.";
  const ic = $("#encIcon");
  ic.className = "pref-icon" + (enc ? " ok" : "");
  ic.replaceChildren(icon(enc ? "shield-halved" : "shield"));
  $("#encForm").replaceChildren();

  const box = $("#encBox");
  box.replaceChildren(
    enc
      ? el("div", { class: "row-actions" },
          btnContent(el("button", { class: "btn small", onclick: lockNow }), "lock", "Lock"),
          btnContent(el("button", { class: "btn small danger-outline", onclick: removePassphrase }), "lock-open", "Remove")
        )
      : btnContent(el("button", { class: "btn small primary", onclick: enableEncryptionLater }), "lock", "Enable")
  );
}

// Turn encryption off: ask for the passphrase, decrypt every saved login, and drop the passphrase.
async function removePassphrase() {
  const ok = await askConfirm({
    title: "Remove passphrase?",
    text: "Enter your passphrase to confirm. Saved logins will be stored unencrypted on this device, and no passphrase will be asked any more.",
    okLabel: "Remove passphrase",
    danger: true,
    passphrase: true,
  });
  if (!ok) return;
  try {
    const plain = [];
    for (const p of state.profiles) plain.push(await decrypt(state.key, p.data));
    for (let i = 0; i < state.profiles.length; i++) state.profiles[i].data = plain[i];
    const { salt, verifier, ...rest } = state.meta;
    state.meta = { ...rest, encrypted: false, confirmSwitch: false };
    await Promise.all([saveProfiles(), saveMeta()]);
    await chrome.storage.session.remove(["k", "lastActive"]);
    state.key = null;
    renderSettings();
    toast("Passphrase removed. Saved accounts are now unencrypted.");
  } catch (err) {
    toast("Could not remove the passphrase. Nothing was changed.", true);
  }
}

async function lockNow() {
  await chrome.storage.session.remove("k");
  state.key = null;
  show("lock");
  $("#lockPass").focus();
}

function enableEncryptionLater() {
  $("#encBox").replaceChildren();
  const form = $("#encForm");
  const p1 = el("input", { type: "password", placeholder: "Passphrase (min 6 characters)", autocomplete: "new-password" });
  const p2 = el("input", { type: "password", placeholder: "Repeat passphrase", autocomplete: "new-password" });
  const go = btnContent(el("button", { class: "btn small primary" }), "lock", "Encrypt");
  const cancel = btnContent(el("button", { class: "btn small ghost" }), null, "Cancel");
  const meterHost = el("div");
  form.replaceChildren(p1, meterHost, p2, el("div", { class: "row-actions" }, go, cancel));
  attachStrength(p1, meterHost, p2);
  addPwToggle(p1);
  addPwToggle(p2);
  p1.focus();

  cancel.addEventListener("click", renderSettings);
  go.addEventListener("click", async () => {
    if (p1.value.length < MIN_PASSPHRASE) return toast(`Use at least ${MIN_PASSPHRASE} characters.`, true);
    if (p1.value !== p2.value) return toast("Passphrases did not match.", true);
    const plain = state.profiles.map((p) => p.data);
    await startEncryption(p1.value);
    for (let i = 0; i < state.profiles.length; i++) state.profiles[i].data = await encrypt(state.key, plain[i]);
    await Promise.all([saveProfiles(), saveMeta()]);
    renderSettings();
    toast("Saved accounts are now encrypted. A forgotten passphrase cannot be recovered.");
  });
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

// ---------- encryption setup / unlock ----------

async function startEncryption(pass) {
  const salt = randomSalt();
  const key = await deriveKey(pass, salt);
  state.meta = { ...state.meta, setupDone: true, encrypted: true, salt, verifier: await encrypt(key, { ok: 1 }) };
  state.key = key;
  await chrome.storage.session.set({ k: await exportKey(key) });
}

async function setupEncrypt() {
  const p1 = $("#setupPass").value;
  if (p1.length < MIN_PASSPHRASE) return toast(`Use at least ${MIN_PASSPHRASE} characters.`, true);
  if (p1 !== $("#setupPass2").value) return toast("Passphrases did not match.", true);
  await startEncryption(p1);
  await saveMeta();
  enterMain();
}

async function setupSkip() {
  state.meta = { ...state.meta, setupDone: true, encrypted: false };
  await saveMeta();
  enterMain();
}

async function unlock() {
  try {
    const key = await deriveKey($("#lockPass").value, state.meta.salt);
    await decrypt(key, state.meta.verifier);
    state.key = key;
    await chrome.storage.session.set({ k: await exportKey(key) });
    $("#lockPass").value = "";
    $("#lockErr").hidden = true;
    $("#lockPass").classList.remove("is-bad");
    enterMain();
  } catch {
    const inp = $("#lockPass");
    $("#lockErr").hidden = false;
    inp.classList.add("is-bad");
    const f = $("#lockForm");
    f.classList.remove("shake");
    void f.offsetWidth; // restart the animation
    f.classList.add("shake");
    inp.select();
  }
}

async function resetAll() {
  const ok = await askConfirm({
    title: "Reset all data?",
    text: "This deletes all saved accounts and the passphrase from this extension.",
    okLabel: "Reset everything",
    danger: true,
  });
  if (!ok) return;
  await chrome.storage.local.clear();
  await chrome.storage.session.clear();
  await chrome.alarms.clearAll();
  state.key = null;
  await load();
  show("setup");
}


// ---------- auto-lock activity ----------
// The background worker locks after the chosen idle time; the popup says when it was last used.
let lastTouch = 0;
function touch(force = false) {
  const now = Date.now();
  if (!state.meta.encrypted || (!force && now - lastTouch < 10000)) return;
  lastTouch = now;
  chrome.storage.session.set({ lastActive: now }).catch(() => {});
}

// ---------- boot ----------

function enterMain() {
  touch(true);
  show("main");
  renderSettings();
  renderAll();
  startLive();
  setTimeout(autoRefresh, 400);
}

async function init() {
  // Entrance animations play once per popup open; cards re-rendered later stay still.
  document.body.classList.add("intro");
  setTimeout(() => document.body.classList.remove("intro"), 1400);
  await load();
  document.querySelectorAll('input[type="password"]').forEach(addPwToggle);

  $("#setupEncrypt").addEventListener("click", setupEncrypt);
  $("#setupSkip").addEventListener("click", setupSkip);
  $("#setupPass2").addEventListener("keydown", (e) => e.key === "Enter" && setupEncrypt());
  attachStrength($("#setupPass"), $("#setupMeter"), $("#setupPass2"));
  $("#lockPass").addEventListener("input", () => {
    $("#lockErr").hidden = true;
    $("#lockPass").classList.remove("is-bad");
  });
  $("#unlockBtn").addEventListener("click", unlock);
  $("#lockPass").addEventListener("keydown", (e) => e.key === "Enter" && unlock());
  $("#closeLockBtn").addEventListener("click", () => window.close());
  $("#lockPass").addEventListener("keydown", (e) => e.key === "Escape" && window.close());
  $("#resetAllBtn").addEventListener("click", resetAll);
  $("#resetBtn").addEventListener("click", resetAll);
  $("#otherBtn").addEventListener("click", signInOther);
  $("#lockBtn").addEventListener("click", lockNow);
  $("#settingsBtn").addEventListener("click", () => show("settings"));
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
  $("#confirmInput").addEventListener("change", async (e) => {
    state.meta.confirmSwitch = e.target.checked;
    await saveMeta();
  });
  $("#autoLockSeg").addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-min]");
    if (!b) return;
    state.meta.autoLock = Number(b.dataset.min);
    await saveMeta();
    touch(true);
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
  for (const ev of ["click", "keydown", "mousemove"]) document.addEventListener(ev, () => touch());

  if (!state.meta.setupDone) return show("setup");
  if (state.meta.encrypted) {
    const s = await chrome.storage.session.get(["k", "lastActive"]);
    const mins = Number(state.meta.autoLock ?? 15);
    if (s.k && mins > 0 && s.lastActive && Date.now() - s.lastActive > mins * 60000) {
      await chrome.storage.session.remove(["k", "lastActive"]); // idle too long: lock now
      s.k = null;
    }
    if (!s.k) {
      show("lock");
      return $("#lockPass").focus();
    }
    state.key = await importKey(s.k);
  }
  enterMain();
}

// Keep countdowns live, and pick up counts recorded by the background worker.
let live = false;
function startLive() {
  if (live) return;
  live = true;
  setInterval(tickTimers, 1000);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.diag) {
      state.diag = changes.diag.newValue || {};
      if (currentView === "settings") renderDiag();
    }
    if (area === "local" && changes.notifyError) {
      state.notifyError = changes.notifyError.newValue || null;
      renderNotifyErr();
    }
    if (area !== "local" || !(changes.usage || changes.activeId)) return;
    if (changes.usage) state.usage = changes.usage.newValue || {};
    if (changes.activeId) {
      state.activeId = changes.activeId.newValue || null;
      if (currentView === "main" && !noteEditing) renderAll();
    } else {
      tickTimers();
    }
  });
}

init();
