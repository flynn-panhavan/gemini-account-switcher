// Watches Gemini (gemini.google.com) for the two notices Gemini itself shows and reports them
// to the background worker. Several Google accounts can be open in different tabs at once
// (gemini.google.com/u/0/..., /u/1/...), so every message says which account it comes from:
// the email read from the page and the /u/N/ position of the address.
//   1. warning: Gemini tells you that you are nearing your usage limit
//   2. limit:   Gemini tells you that you have reached it, and when it refreshes
// Gemini's exact wording is not documented and changes, so the patterns below are strict
// about WHERE a notice may start (the first words of a short block) but allow several
// phrasings. The patterns must match the START of a short text block, so chat text that
// merely talks about limits cannot trigger them. Each distinct notice is reported once per
// page load. Also reports which Google account the page is signed in as, and draws the
// usage pill.
//
// On Gemini's own "Usage limits" page (gemini.google.com/usage) it reads the real numbers
// Gemini shows (current usage % + reset time, weekly limit % + reset time) and reports them.
// Those numbers are what the popup and the pill show. Nothing is counted or guessed.

(() => {
  const WINDOW_MS = 5 * 60 * 60 * 1000;
  const MAX_NOTICE_LEN = 200;

  // "Over 90% of your usage limit used" (a percentage is named)
  const WARN_PCT_RE = /^(?:over|about|nearly|almost|more than)?\s*(\d{1,3})\s*%\s+of\s+your\b[^.]{0,50}\blimit\b/i;
  // "You're approaching your usage limit" / "You are nearing your limit for Pro" (no percentage)
  const WARN_RE =
    /^(?:you(?:['\u2019]re|\s+are)\s+(?:approaching|nearing|close\s+to|almost\s+at|running\s+low\s+on)|you(?:['\u2019]ve|\s+have)\s+(?:almost|nearly)\s+(?:reached|hit|used)|(?:approaching|nearing)\s+(?:your|the))\b[^.]{0,80}\b(?:limits?|usage)\b/i;
  // "You've reached your usage limit" / "You've hit your limit for Pro" / "You are out of prompts"
  const LIMIT_RE =
    /^you(?:['\u2019]ve|\s+have)\s+(?:hit|reached)\s+(?:your|the)\b[^.]{0,60}\blimits?\b|^you(?:['\u2019]re|\s+are)\s+out\s+of\s+(?:\w+\s+)?(?:prompts|messages|usage)\b|^(?:usage\s+)?limit\s+reached\b[^.]{0,80}(?:reset|refresh|until|try\s+again)/i;

  // Returns {kind: "warning", pct, explicit} | {kind: "limit"} | null
  // `pct` is the percentage the notice names; with none, a warning counts as 90 (explicit: false).
  function classify(text) {
    const t = String(text || "").trim();
    if (!t || t.length > MAX_NOTICE_LEN) return null;
    const w = WARN_PCT_RE.exec(t);
    if (w) return +w[1] >= 80 && +w[1] <= 100 ? { kind: "warning", pct: +w[1], explicit: true } : null;
    if (LIMIT_RE.test(t)) return { kind: "limit" };
    if (WARN_RE.test(t)) return { kind: "warning", pct: 90, explicit: false };
    return null;
  }

  // Returns a timestamp (ms) or null.
  function parseReset(text, now = Date.now()) {
    let t = null;
    const WORD = "(?:reset(?:s)?|refresh(?:es)?|renew(?:s)?|until|again\\s+(?:at|after)|available\\s+(?:again\\s+)?at)";

    // "resets in 3 hours 20 minutes", "try again in 45 min"
    if (/\bin\s+\d+\s*(h\b|hr|hour|m\b|min)/i.test(text)) {
      const h = /(\d+)\s*(?:h\b|hr|hrs|hours?)/i.exec(text);
      const m = /(\d+)\s*(?:m\b|min|mins|minutes?)/i.exec(text);
      const ms = ((h ? +h[1] : 0) * 60 + (m ? +m[1] : 0)) * 60000;
      if (ms > 0) t = now + ms;
    }

    // "refreshes at 3:00 PM", "until 11pm", "resets 11 pm"
    if (t == null) {
      const c = new RegExp(WORD + "(?:\\s+(?:at|on))?\\s*(\\d{1,2})(?::(\\d{2}))?\\s*([ap])\\.?m\\.?", "i").exec(text);
      if (c) {
        let hr = +c[1] % 12;
        if (c[3].toLowerCase() === "p") hr += 12;
        t = atClock(hr, c[2] ? +c[2] : 0, now);
      }
    }

    // 24-hour "refreshes at 15:30"
    if (t == null) {
      const c = new RegExp(WORD + "(?:\\s+(?:at|on))?\\s*([01]?\\d|2[0-3]):([0-5]\\d)\\b", "i").exec(text);
      if (c) t = atClock(+c[1], +c[2], now);
    }

    if (t == null || t <= now || t > now + WINDOW_MS + 60 * 60000) return null;
    return t;
  }

  function atClock(h, m, now) {
    const d = new Date(now);
    d.setHours(h, m, 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }


  // ---- Gemini's "Usage limits" page ----
  // "16% used" -> 16
  function parsePct(text) {
    const m = /(\d{1,3}(?:[.,]\d+)?)\s*%\s*used/i.exec(String(text || ""));
    if (!m) return null;
    const n = parseFloat(m[1].replace(",", "."));
    return n >= 0 && n <= 100 ? n : null;
  }

  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

  function clockOf(text) {
    const m = /(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?/i.exec(text);
    if (m) return { h: (+m[1] % 12) + (m[3].toLowerCase() === "p" ? 12 : 0), min: m[2] ? +m[2] : 0 };
    const k = /\b([01]?\d|2[0-3]):([0-5]\d)\b/.exec(text);
    return k ? { h: +k[1], min: +k[2] } : null;
  }

  // The usage page's reset wording: "Resets at 12:55 PM", "Resets Dec 13 at 8:55 PM",
  // "Resets Mon at 8:55 PM", "Resets tomorrow at 9 AM", "Resets in 2 days 3 hr". -> ms or null.
  function parseUsageReset(text, now = Date.now()) {
    const t = String(text || "");
    const rel = /\bin\s+(?:(\d+)\s*d(?:ays?)?\b)?\s*(?:(\d+)\s*h(?:ours?|rs?)?\b)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?\b)?/i.exec(t);
    if (rel && (rel[1] || rel[2] || rel[3])) {
      const ms = (((+rel[1] || 0) * 24 + (+rel[2] || 0)) * 60 + (+rel[3] || 0)) * 60000;
      if (ms > 0) return now + ms;
    }
    const c = clockOf(t);
    if (!c) return null;
    const d = new Date(now);
    const md = new RegExp("\\b(" + MONTHS.join("|") + ")[a-z]*\\.?\\s+(\\d{1,2})\\b", "i").exec(t);
    if (md) {
      d.setMonth(MONTHS.indexOf(md[1].toLowerCase()), +md[2]);
      d.setHours(c.h, c.min, 0, 0);
      if (d.getTime() < now - 36 * 3600000) d.setFullYear(d.getFullYear() + 1); // "Jan 2" read in December
      return d.getTime();
    }
    const wd = new RegExp("\\b(" + DAYS.join("|") + ")[a-z]*\\b", "i").exec(t);
    if (wd) {
      const add = (DAYS.indexOf(wd[1].toLowerCase()) - d.getDay() + 7) % 7;
      d.setDate(d.getDate() + add);
      d.setHours(c.h, c.min, 0, 0);
      if (d.getTime() <= now) d.setDate(d.getDate() + 7);
      return d.getTime();
    }
    d.setHours(c.h, c.min, 0, 0);
    if (/\btomorrow\b/i.test(t)) d.setDate(d.getDate() + 1);
    else if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }

  // One usage row's text (and its bar's width as a fallback) -> { pct, resetAt } or null.
  function parseUsageBlock(text, barPct, now = Date.now()) {
    const t = String(text || "").replace(/\s+/g, " ").trim();
    let pct = parsePct(t);
    if (pct == null && barPct != null) pct = barPct;
    if (pct == null) return null;
    // Only the part after "Resets" is the reset time (the row also says "16% used").
    const r = /\bresets?\b(.*)$/i.exec(t);
    const resetAt = r ? parseUsageReset(r[1].replace(/\d{1,3}(?:[.,]\d+)?\s*%\s*used/gi, ""), now) : null;
    return { pct, resetAt };
  }

  // Exposed for testing in Node, where there is no DOM to watch.
  if (typeof module !== "undefined") module.exports = { parseReset, classify, parsePct, parseUsageReset, parseUsageBlock };
  if (typeof document === "undefined") return;

  // Which signed-in position this page's address is: /u/2/app -> 2, no prefix -> 0 (the default account).
  function urlIndex() {
    const m = /^\/u\/(\d+)(?:\/|$)/.exec(location.pathname);
    if (m) return +m[1];
    const a = new URLSearchParams(location.search).get("authuser");
    return a && /^\d+$/.test(a) ? +a : 0;
  }
  // Sent with every message so the background worker credits the right account.
  const ident = () => ({ email: findEmail(), index: urlIndex() });

  // Skip the chat transcript and the prompt box. Gemini renders what you type in <user-query>
  // and what it writes in .markdown blocks; the prompt box is a <rich-textarea>.
  function excluded(n) {
    return !!(
      n.closest('#gas-pill-host, [contenteditable="true"], textarea, rich-textarea, pre, code, user-query, .query-text, .markdown, code-block') ||
      n.querySelector('[contenteditable="true"], textarea, rich-textarea')
    );
  }

  const NOTICE_SEL =
    '[role="alert"], [role="alertdialog"], [role="status"], [role="dialog"], snack-bar-container, simple-snack-bar, .mat-mdc-snack-bar-container, .mdc-snackbar, mat-dialog-container, [class*="snack"], [class*="toast"], [class*="banner"]';
  const reported = new Set(); // one report per distinct notice per page load

  function check(n) {
    if (!(n instanceof HTMLElement) || excluded(n)) return;
    const text = (n.innerText || "").replace(/\s+/g, " ").trim();
    const hit = classify(text);
    if (!hit) return;
    const resetAt = parseReset(text);
    const key = hit.kind + (hit.pct || "") + "|" + text.slice(0, 80) + "|" + (resetAt ? Math.round(resetAt / 60000) : "");
    if (reported.has(key)) return;
    reported.add(key);
    try {
      chrome.runtime.sendMessage(
        hit.kind === "warning"
          ? { ...ident(), type: "usage-warning", pct: hit.pct, explicit: hit.explicit, resetAt, text: text.slice(0, 200) }
          : { ...ident(), type: "limit-detected", resetAt, text: text.slice(0, 200) }
      );
    } catch {
      /* extension was reloaded; ignore */
    }
  }

  // A notice container may hold more than the notice, so look at its children too.
  function checkDeep(n) {
    if (!(n instanceof HTMLElement)) return;
    check(n);
    if (n.matches(NOTICE_SEL)) [...n.querySelectorAll("div, span, p")].slice(0, 40).forEach(check);
    n.querySelectorAll(NOTICE_SEL).forEach((c) => {
      check(c);
      [...c.querySelectorAll("div, span, p")].slice(0, 40).forEach(check);
    });
  }

  let pending = new Set();
  let timer = null;

  function queue(n) {
    if (n && n.nodeType === 3) n = n.parentElement; // text node -> its element
    if (n && n.nodeType === 1 && pending.size < 200) pending.add(n);
  }

  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "characterData") queue(r.target);
      else r.addedNodes.forEach(queue);
    }
    if (timer) return;
    timer = setTimeout(() => {
      const nodes = [...pending];
      pending = new Set();
      timer = null;
      nodes.forEach(checkDeep);
    }, 150);
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });

  // Notices already on screen at load, and ones edited in place.
  const scan = () => {
    if (!document.hidden) document.querySelectorAll(NOTICE_SEL).forEach(checkDeep); // background tabs stay quiet
  };
  setTimeout(scan, 1500);
  setInterval(scan, 5000);

  // ---- Which Google account is this page signed in as? ----
  // The account button in the page header carries the address in its label, for example
  // "Google Account: Name (name@gmail.com)". The label is translated, but the address in
  // brackets at the end is not, so only that part is read. It is the page's own word on which
  // account it shows, so it wins over the /u/N/ position when the two disagree.
  function findEmail() {
    const els = document.querySelectorAll('a[href*="accounts.google.com"][aria-label], button[aria-label*="@"], a[aria-label*="@"]');
    for (const el of [...els].slice(0, 30)) {
      const m = /\(([^()\s]+@[^()\s]+)\)\s*$/.exec(el.getAttribute("aria-label") || "");
      if (m) return m[1];
    }
    return null;
  }

  let sentEmail = "";
  let sentAt = 0;
  function reportEmail() {
    if (document.hidden) return;
    const email = findEmail();
    if (!email || (email === sentEmail && Date.now() - sentAt < 10 * 60000)) return;
    try {
      chrome.runtime.sendMessage({ type: "account-email", email, index: urlIndex() });
      sentEmail = email;
      sentAt = Date.now();
    } catch {
      /* extension was reloaded; ignore */
    }
  }
  setTimeout(reportEmail, 2500);
  setInterval(reportEmail, 15000);


  // ---- Read the numbers on Gemini's Usage limits page ----
  const onUsagePage = /(?:^|\/)usage\/?$/.test(location.pathname);

  function barWidth(el) {
    const b = el && el.querySelector('[style*="--x-width"]');
    const m = b && /--x-width:\s*([\d.]+)%/.exec(b.getAttribute("style") || "");
    return m ? +m[1] : null;
  }

  // Text of an element with a space between text nodes, so "usedResets" can never happen.
  function textOf(el) {
    const out = [];
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) out.push(n.nodeValue);
    return out.join(" ");
  }

  function readUsage() {
    const list = document.querySelector('ul[aria-label="Usage windows"]');
    const rows = list ? [...list.children] : [];
    const cur = document.querySelector('[data-testid="current-usage"]') || rows[0] || null;
    const wk = document.querySelector('[data-testid="weekly-usage"]') || rows[1] || null;
    const read = (el) => (el ? parseUsageBlock(textOf(el), barWidth(el)) : null);
    const session = read(cur);
    const weekly = read(wk);
    return session || weekly ? { session, weekly } : null;
  }

  let lastUsageKey = "";
  let lastUsageAt = 0;
  function reportUsage() {
    if (!onUsagePage) return;
    const u = readUsage();
    if (!u) return;
    const key = JSON.stringify([u.session && [u.session.pct, u.session.resetAt && Math.round(u.session.resetAt / 60000)], u.weekly && [u.weekly.pct, u.weekly.resetAt && Math.round(u.weekly.resetAt / 60000)]]);
    // Report changes at once, and the same reading again at most once a minute (keeps "updated" fresh).
    if (key === lastUsageKey && Date.now() - lastUsageAt < 60000) return;
    lastUsageKey = key;
    lastUsageAt = Date.now();
    try {
      chrome.runtime.sendMessage({ ...ident(), type: "gemini-usage", session: u.session, weekly: u.weekly });
    } catch {
      /* extension was reloaded; ignore */
    }
  }
  if (onUsagePage) {
    // The page draws its numbers after load, and updates them in place.
    let t2 = null;
    new MutationObserver(() => {
      if (t2) return;
      t2 = setTimeout(() => {
        t2 = null;
        reportUsage();
      }, 400);
    }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    setTimeout(reportUsage, 800);
    setInterval(reportUsage, 5000);
  }

  // ---- Usage pill (shadow DOM, so the notice scan above never sees it) ----
  let st = {};
  let collapsed = false;
  let myProfileId = null; // the saved account this tab shows

  const host = document.createElement("div");
  host.id = "gas-pill-host";
  host.style.cssText = "all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483000;";
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `
    <style>
      :host{all:initial}
      .pill{--bg:rgba(255,255,255,.82);--bd:rgba(255,255,255,.9);--tx:#201d1a;--mut:#666054;--track:#e6e0d5;--c:#3b8262;--chip:#e8f3ed;--chipx:#2f6e52;
        position:relative;display:flex;align-items:center;gap:10px;max-width:340px;padding:7px 12px 7px 8px;border-radius:999px;
        font:600 12px/1.2 "Plus Jakarta Sans",system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--tx);cursor:pointer;user-select:none;
        background:var(--bg);border:1px solid var(--bd);box-shadow:0 16px 36px -6px rgba(45,30,20,.22),0 4px 12px -2px rgba(0,0,0,.06);
        -webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);transition:transform .25s cubic-bezier(.16,1,.3,1)}
      .pill:hover{transform:scale(1.04)}
      .warn{--c:#d97706;--chip:rgba(217,119,6,.16);--chipx:#b45f06}
      .full{--c:#dc2626;--chip:rgba(220,38,38,.14);--chipx:#b91c1c}
      @media (prefers-color-scheme:dark){
        .pill{--bg:rgba(26,24,21,.84);--bd:rgba(255,255,255,.1);--tx:#f3f1ee;--mut:#a8a196;--track:#38342d;--c:#5cc596;--chip:rgba(59,130,98,.25);--chipx:#7ad6ac}
        .warn{--c:#e59a2e;--chip:rgba(217,119,6,.25);--chipx:#f0b45a}
        .full{--c:#ef6a5f;--chip:rgba(220,38,38,.25);--chipx:#f59b92}
      }
      .ringw{position:relative;flex:none;width:26px;height:26px;display:grid;place-items:center}
      svg{width:26px;height:26px;transform:rotate(-90deg)}
      circle{fill:none;stroke-width:2.6}
      .tr{stroke:var(--track)}
      .fg{stroke:var(--c);stroke-linecap:round;stroke-dasharray:56.55;transition:stroke-dashoffset .8s cubic-bezier(.16,1,.3,1)}
      .num{position:absolute;font:700 9px "JetBrains Mono",ui-monospace,Menlo,monospace;color:var(--c)}
      .main{display:flex;align-items:baseline;gap:6px;min-width:0}
      .nm{max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:700}
      .ct{font:500 11px "JetBrains Mono",ui-monospace,Menlo,monospace;color:var(--mut);white-space:nowrap}
      .chip{display:flex;align-items:center;gap:6px;padding-left:9px;border-left:1px solid rgba(128,120,110,.28)}
      .dot{width:7px;height:7px;border-radius:50%;background:var(--c);flex:none}
      .tm{font:700 10px "JetBrains Mono",ui-monospace,Menlo,monospace;padding:2px 7px;border-radius:999px;background:var(--chip);color:var(--chipx);white-space:nowrap}
      .chev{flex:none;width:9px;height:9px;border-right:2px solid var(--mut);border-bottom:2px solid var(--mut);transform:rotate(45deg) translate(-2px,-2px);opacity:.7}
      .warn:not(.col){animation:pulse 2.4s ease-in-out infinite}
      @keyframes pulse{50%{box-shadow:0 0 22px rgba(66,133,244,.3),0 4px 12px -2px rgba(0,0,0,.06)}}
      /* collapsed: icon-only circle */
      .col{padding:6px;gap:0;max-width:none}
      .col .main,.col .chip,.col .chev{display:none}
      .col .ringw{width:30px;height:30px}.col svg{width:30px;height:30px}
      .col::after{content:"";position:absolute;top:0;right:0;width:10px;height:10px;border-radius:50%;background:var(--c);border:2px solid var(--bg)}
      @media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
    </style>
    <div class="pill" role="status" aria-live="off" title="Click to collapse or expand">
      <span class="ringw"><svg viewBox="0 0 24 24"><circle class="tr" cx="12" cy="12" r="9"/><circle class="fg" cx="12" cy="12" r="9"/></svg><span class="num"></span></span>
      <span class="main"><span class="nm"></span><span class="ct"></span></span>
      <span class="chip"><span class="dot"></span><span class="tm"></span></span>
      <span class="chev"></span>
    </div>`;
  const pillEl = root.querySelector(".pill");
  const q = (s) => root.querySelector(s);

  const dur = (ms) => {
    const m = Math.max(0, Math.ceil(ms / 60000));
    const h = Math.floor(m / 60);
    return h ? `${h}h ${m % 60}m` : `${m}m`;
  };

  function render() {
    // After the extension is reloaded or updated, this page's old script is cut off from it.
    if (!chrome.runtime?.id) {
      if (host.isConnected) {
        pillEl.className = "pill warn";
        q(".nm").textContent = "Reload this page";
        q(".ct").textContent = "";
        q(".tm").textContent = "Extension updated";
        q(".num").textContent = "!";
        q(".fg").style.strokeDashoffset = "0";
      }
      return;
    }
    const meta = st.meta || {};
    const p = (st.profiles || []).find((x) => x.id === myProfileId);
    const u = p && (st.usage || {})[p.id];
    if (meta.pill === false || !p) {
      host.remove();
      return;
    }
    if (!host.isConnected) document.documentElement.append(host);

    // The real reading from Gemini's Usage limits page. After its reset time the window is
    // fresh again, so it counts as 0% until the next reading.
    const end = u && (u.resetAt || u.windowStart + WINDOW_MS);
    const read = !!(u && typeof u.pct === "number");
    const expired = !!(u && end && Date.now() >= end);
    const limited = !!(u && u.limited && !expired);
    const pct = limited ? 100 : read ? (expired ? 0 : u.pct) : null;
    const level = pct == null ? "" : pct >= 100 ? "full" : pct >= 80 || (u && u.warn && !expired) ? "warn" : "";

    pillEl.className = "pill " + level + (collapsed ? " col" : "");
    q(".fg").style.strokeDashoffset = String(56.55 * (1 - (pct == null ? 0 : Math.min(100, pct) / 100)));
    q(".num").textContent = pct == null ? "–" : String(Math.round(pct));
    q(".nm").textContent = p.name;
    q(".ct").textContent = pct == null ? "No reading yet" : limited ? "Limit reached" : `${Math.round(pct)}% used`;
    q(".tm").textContent =
      pct == null ? "Open Usage" : expired ? "Reset" : u.resetKnown === false ? "\u2014" : dur(end - Date.now());
    pillEl.title =
      (u && u.readAt ? `Read from Gemini's Usage page ${dur(Date.now() - u.readAt)} ago. ` : "Open Gemini's Usage page to read your usage. ") +
      (collapsed ? "Click to expand" : "Click to collapse");
  }

  // Ask the background which saved account this tab shows.
  async function whoami() {
    try {
      const r = await chrome.runtime.sendMessage({ ...ident(), type: "whoami" });
      myProfileId = (r && r.profileId) || null;
    } catch {
      /* extension was reloaded */
    }
  }

  async function load() {
    try {
      await whoami();
      st = await chrome.storage.local.get(["usage", "profiles", "meta"]);
      render();
    } catch {
      /* extension was reloaded */
    }
  }

  pillEl.addEventListener("click", () => {
    collapsed = !collapsed;
    try {
      chrome.storage.local.set({ pillCollapsed: collapsed }); // own key, so it never clobbers settings
    } catch {
      /* ignore */
    }
    render();
  });

  chrome.storage.local.get("pillCollapsed").then((d) => {
    collapsed = !!d.pillCollapsed;
    load();
  });
  chrome.storage.onChanged.addListener((c, area) => {
    if (area !== "local") return;
    if (c.pillCollapsed) collapsed = !!c.pillCollapsed.newValue;
    if (c.usage || c.signedIn || c.profiles || c.meta || c.pillCollapsed) load();
  });
  setInterval(() => !document.hidden && render(), 1000);
  setInterval(() => !document.hidden && load(), 10000); // the account order can change when accounts are added or removed
})();
