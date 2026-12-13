// Helpers for Google's own multi-account sign-in.
//
// Google lets one browser be signed in to several accounts at once ("Add another account").
// Gemini then addresses them by position: gemini.google.com/u/0/app, /u/1/app, /u/2/app ...
// So switching accounts never needs a sign-out: it only needs the right /u/N/ address.
//
// The position of an account can change (the account you signed in to last becomes the
// default, and signing one out shifts the others), so it is always looked up by EMAIL at the
// moment it is needed and never stored.

export const ORIGIN = "https://gemini.google.com";
export const ACCOUNTS_ORIGIN = "https://accounts.google.com";

// The list Chrome itself uses to show "who is signed in". Order = the /u/N/ position.
export const LIST_URL = ACCOUNTS_ORIGIN + "/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard";

const EMAIL_RE = /^[^@\s"'\\<>]+@[^@\s"'\\<>]+\.[^@\s"'\\<>]+$/;

export const isEmail = (s) => typeof s === "string" && EMAIL_RE.test(s.trim());
export const normEmail = (s) => String(s || "").trim().toLowerCase();
export const sameEmail = (a, b) => !!normEmail(a) && normEmail(a) === normEmail(b);

// ---------- addresses ----------

export const accountUrl = (index, page = "app") => `${ORIGIN}/u/${Number(index) || 0}/${page}`;

// Fallback when the position is unknown: Google also accepts the email itself.
export const authuserUrl = (email, page = "app") => `${ORIGIN}/${page}?authuser=${encodeURIComponent(email)}`;

// "Add another account": Google's own sign-in, which ADDS a session and keeps the others.
export function addAccountUrl(email) {
  const u = new URL(ACCOUNTS_ORIGIN + "/AddSession");
  u.searchParams.set("continue", ORIGIN + "/app");
  if (isEmail(email)) {
    u.searchParams.set("Email", email.trim());
    u.searchParams.set("login_hint", email.trim());
  }
  return u.toString();
}

// Which signed-in position does this Gemini address belong to?
//   /u/2/app            -> 2
//   /app, /usage        -> 0   (no prefix = the default account)
//   /app?authuser=1     -> 1
//   /app?authuser=a@b.c -> null (named by email; position unknown)
//   anything else       -> null
export function geminiIndex(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.origin !== ORIGIN) return null;
  const m = /^\/u\/(\d+)(?:\/|$)/.exec(u.pathname);
  if (m) return Number(m[1]);
  const a = u.searchParams.get("authuser");
  if (a != null && a !== "") return /^\d+$/.test(a) ? Number(a) : null;
  return 0;
}

export const isUsagePage = (url) => {
  try {
    return /(?:^|\/)usage\/?$/.test(new URL(url).pathname);
  } catch {
    return false;
  }
};

// ---------- the signed-in list ----------

// Entries look like ["gaia.l.a",1,"Display Name","user@gmail.com","//lh3.googleusercontent.com/...",1,1,0,...].
// The layout is Google's, so the parser looks for the email and takes the string before it as
// the name and the next address-like string as the picture, instead of trusting fixed positions.
function fromEntry(e) {
  if (!Array.isArray(e)) return null;
  const i = e.findIndex((x) => typeof x === "string" && isEmail(x));
  if (i < 0) return null;
  const before = typeof e[i - 1] === "string" ? e[i - 1] : "";
  const name = before.startsWith("gaia.l.a") ? "" : before.trim();
  const pic = e.slice(i + 1).find((x) => typeof x === "string" && /^(?:https?:)?\/\//.test(x)) || "";
  return { email: normEmail(e[i]), name, avatar: pic.startsWith("//") ? "https:" + pic : pic };
}

// Cuts the first balanced [...] out of text, starting at `from`, aware of strings.
function balanced(text, from) {
  let depth = 0;
  let inStr = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return text.slice(from, i + 1);
  }
  return "";
}

const unescapeJson = (s) => {
  try {
    return JSON.parse('"' + s + '"');
  } catch {
    return s;
  }
};

// -> { accounts: [{index, email, name, avatar}], recognised }
// recognised = the answer had Google's list marker, so an empty list really means "signed out".
export function parseListAccounts(text) {
  const s = String(text || "");
  const recognised = s.includes("gaia.l.a.r");
  const found = [];
  const add = (a) => {
    if (a && !found.some((f) => f.email === a.email)) found.push(a);
  };

  const start = s.indexOf('["gaia.l.a.r"');
  if (start >= 0) {
    try {
      const j = JSON.parse(balanced(s, start));
      for (const e of Array.isArray(j[1]) ? j[1] : []) add(fromEntry(e));
    } catch {
      /* fall through to the pattern below */
    }
  }
  if (!found.length && recognised) {
    const re = /"gaia\.l\.a"\s*,\s*-?\d+\s*,\s*"((?:[^"\\]|\\.)*)"\s*,\s*"([^"\\\s]+@[^"\\\s]+)"(?:\s*,\s*"((?:https?:)?\/\/[^"]*)")?/g;
    for (let m = re.exec(s); m; m = re.exec(s)) {
      if (!isEmail(m[2])) continue;
      const pic = m[3] || "";
      add({ email: normEmail(m[2]), name: unescapeJson(m[1]).trim(), avatar: pic.startsWith("//") ? "https:" + pic : pic });
    }
  }
  return { accounts: found.map((a, index) => ({ index, ...a })), recognised };
}

// Gemini's page embeds the signed-in address in its startup data.
export function emailFromGeminiHtml(html) {
  const m = /"oPEP7c":"([^"]+)"/.exec(String(html || ""));
  const found = m ? m[1].replace(/\\u0040/gi, "@").trim().toLowerCase() : "";
  return isEmail(found) ? found : null;
}

export const indexOfEmail = (list, email) => (list || []).findIndex((a) => sameEmail(a.email, email));
