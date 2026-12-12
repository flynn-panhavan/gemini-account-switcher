<div align="center">

# Gemini Account Switcher

**Switch between your own Google accounts on Gemini in one click, see your real Gemini usage per account, and get alerted before you hit a limit.**

![Manifest V3](https://img.shields.io/badge/Manifest-V3-4285F4?logo=googlechrome&logoColor=white)
![Chrome](https://img.shields.io/badge/Chrome-111%2B-4285F4?logo=googlechrome&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-ES2022-F7DF1E?logo=javascript&logoColor=black)
![Tests](https://img.shields.io/badge/Tests-78%20passing-2EA44F)
![Version](https://img.shields.io/badge/Version-1.1.0-9B72CB)

</div>

> **Unofficial project.** Not affiliated with or endorsed by Google. See [Legal](#legal).

A Manifest V3 Chrome extension for people who use Gemini (gemini.google.com) with more than one Google account. It saves your logins locally, switches between them, shows your **real usage** (the numbers on Gemini's own *Usage limits* page: current usage %, reset time and weekly limit), and notifies you when you get near or reach a limit.

It is a port of *Claude Account Switcher*: same popup, same local-only storage, same optional passphrase encryption, adapted to how Gemini signs in and how Gemini reports limits.

- **Local only.** No server, no analytics, no uploads. Everything stays in `chrome.storage.local`.
- **No build step.** Plain JavaScript; load the folder and go.
- **Tested.** Notice parsing, cookie rules, sorting and the background logic are covered by a Node test suite.

## Read this first: Gemini has no login of its own

This is the one big difference from the Claude version, and it affects how you use the extension.

Gemini signs you in with your **Google account**. The login is a set of cookies on `google.com`, shared by Gmail, YouTube, Drive and everything else Google. So:

| What you do | What happens |
| --- | --- |
| **Switch** to another saved account | The Google login for the **whole browser profile** changes, not only Gemini. Open Gmail or YouTube tabs will be signed in as the new account after a reload. |
| **Add another account** | The current Google login is signed out of this browser profile first (a saved account's stored copy is refreshed before that; an unsaved login asks you to confirm), then you sign in to the next one. |
| Be signed in to **several Google accounts at once** (Google's own account chooser) | Not supported for saving. Those accounts share one combined login, so the extension cannot tell them apart. Keep one account signed in at a time. |

Recommended: use a **dedicated Chrome profile** for this extension so your day-to-day Google login is never touched. The **private window** feature (below) is the only way to have two accounts open at the same time.

## Features

| Feature | Description |
| --- | --- |
| **One-click switching** | Save any number of your own Google logins and switch between them. Gemini tabs reload on the new account. |
| **Private-window account** | Open a second account in a private window and use it next to your normal login. |
| **Real usage** | Reads Gemini's *Usage limits* page (`gemini.google.com/usage`): **current usage %**, its **reset time**, and the **weekly limit %** with its reset. Nothing is counted or guessed. |
| **Gemini's own notices** | Follows Gemini's *nearing your limit* warning and *limit reached* notice, and reads the refresh time from the notice. |
| **Usage ring** | Fills with the real usage % from Gemini. Turns amber from 80% and red at 100%. A ↻ button reads the page again; it also refreshes by itself every 10 minutes while a Gemini tab is open (switch off in Settings). |
| **Alerts** | Notifications for the warning, the limit and the window refresh. Toolbar badge shows `MAX` at the limit, and `NEAR` (or the percentage, if Gemini names one) when warned. |
| **Usage pill** | A small in-page indicator on Gemini with the real usage %, and the reset countdown. Collapsible, or turn it off. |
| **Smart sort** | Accounts that can chat come first, warned accounts below them, limited ones last by soonest refresh. Manual drag order is available. |
| **Security options** | Passphrase encryption (PBKDF2 → AES-GCM), auto-lock, masked emails, optional passphrase prompt before every switch. |
| **Notes, logs** | Per-account notes, a detection log (with the exact notice text). |
| **Self-healing** | A successful reply clears a limit flag that should not be there. **Mark as available** does the same by hand. |

## Requirements

- Chrome 111 or newer (or another Chromium browser with Manifest V3 support)
- One or more Google accounts that you own
- *Optional, for development:* Node.js 20+ to run the tests, Python + Pillow to regenerate the icons

## Quick start

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select this folder (the one containing `manifest.json`).
3. Pin the extension to the toolbar.
4. Sign in at [gemini.google.com](https://gemini.google.com), open the popup, name the account and press **Add**.
5. Press **Add another account**, sign in to the second Google account, then press **Add** again.

> **Updating:** press reload on the extension in `chrome://extensions`, using the same folder path. Saved accounts live in `chrome.storage.local` and are kept as long as the extension ID does not change. Loading from a different folder can produce a new ID and an empty store.

## Usage

1. Sign in to Gemini, open the popup, type a name and press **Add**.
2. **Add another account** signs out of Google here, so you can sign in to the next one. Then press **Add**.
3. Press **Switch** on any saved account. Gemini tabs reload on that account.
4. Use the **⋮** menu to open an account in a private window, rename it, add a note, mark it available, or delete it.

After a switch, a Gemini tab that was on a chat or Gem opens a **new chat** instead, because that address belongs to the previous account. Other pages just reload.

### Two accounts at once (private window)

Press **⋮ → Open in a private window** (or the window button next to Switch). A private window has its own cookies and storage, so it runs next to your normal login without either signing the other out.

- **One-time setup:** `chrome://extensions` → **Details** → turn on **Allow in Incognito**.
- **One private account at a time.** All private windows share one cookie jar. Close the private window before opening a different account in it.
- **Independent of Switch.** Switching the browser login never touches the private window, and the other way round.
- **Credited per account.** Usage readings and notices from the private window are credited to *its* account (open Gemini's Usage page in that window to read it).
- **Ends with the window.** Closing it discards its cookies. The account stays saved.

## How detection works

| Signal | Method |
| --- | --- |
| **Usage reading** | `content.js` runs on `gemini.google.com/usage`, reads the *Current usage* and *Weekly limit* rows (`data-testid="current-usage"` / `"weekly-usage"`) and sends `{pct, resetAt}` to the background worker. The popup's ↻ button (and the 10-minute auto-refresh) opens that page in a background tab for a few seconds, reads it, and closes the tab. |
| **Gemini's notices** | `content/content.js` watches the page for the near-limit and limit-reached notices and reports them, with the refresh time parsed from the notice text. |
| **Which account is active** | The hash of the `__Secure-1PSID` cookie identifies a saved login. If Google replaced that cookie, the signed-in email (read from Gemini's own page, or from the account button) is matched instead. |

**Strict matching.** A notice only counts when it **starts** a short block of text (200 characters at most) and matches one of the known phrasings, for example *You've reached your usage limit* or *You're approaching your limit*. Text in your prompts and in Gemini's answers is skipped, so chat that merely mentions limits does not match.

**HTTP errors never flag a limit.** Only Gemini's own numbers and notices do: 100% used on the Usage page is the limit, and any later reading below 100% removes the flag again.

### Honest limits of this approach

- **The Usage page's layout is Google's, and can change.** The reader looks for `data-testid="current-usage"` / `"weekly-usage"`, then for the list labelled *Usage windows*, and reads the `NN% used` and `Resets …` text (English). If the popup says *No reading*, open `gemini.google.com/usage` yourself and check it shows the same wording; fix the selectors in `readUsage()` in `content/content.js`. Gemini's notice wording is also undocumented; the patterns for the near-limit / limit-reached notices accept several phrasings (see **Settings → Detection log**).
- **A warning with no percentage** is treated as "near the limit" (about 90% for the ring). The badge says `NEAR` rather than inventing a number.
- **Readings are a snapshot.** The numbers are exact when they are read, then age. The popup shows when each was read ("Read 2m ago"). After an account's reset time passes, its usage shows as 0% until the next reading.
- **Only the signed-in account can be read.** The Usage page shows the account that is signed in. Other saved accounts keep their last reading (with its age) until you switch to them, or open the Usage page in their tab session / private window.
- **Saved logins can go stale.** Google rotates some cookies (`__Secure-1PSIDTS` and friends) every few minutes. The account you are using refreshes its saved copy whenever you switch away from it, but an account you have not used for a long time may have expired; if **Switch** lands on a signed-out page, sign in again and re-save it.

## Configuration

Open ⚙️ in the popup: usage pill, usage alerts, auto-refresh, detection log, security (enable / lock / remove passphrase), and **Reset all data**.

## Permissions

| Permission | Why it is needed |
| --- | --- |
| `cookies` | Save, restore and compare the Google sign-in cookies to switch accounts and detect which one is active. Only sign-in cookies are touched (`SID`, `HSID`, `SSID`, `APISID`, `SAPISID`, `LSID`, `__Secure-1PSID`, `__Secure-3PSID` and their companions). Consent and preference cookies are left alone. |
| `storage` | Keep accounts, usage readings and settings on this device. |
| `alarms` | Schedule refresh notifications and a once-a-minute housekeeping tick. |
| `notifications` | Show the warning, limit and refresh alerts. |
| `declarativeNetRequestWithHostAccess` | Inherited from the Claude version: the worker can give one tab its own login by rewriting its `Cookie` header. **The popup does not use it**, because Google's rotating cookies make it the most fragile option; the private window is used instead. You can delete this permission and the `bindTab` code if you want the smallest footprint. |
| Host `https://gemini.google.com/*` | Read the Usage page, run the in-page notice detector, and show the usage pill on Gemini only. |
| Host `https://*.google.com/*` | Needed because the Google login cookies live on `google.com` and `accounts.google.com`, not on `gemini.google.com`. The extension uses it for cookies and to read your signed-in email from Gemini's page, and nothing else. |

## Privacy and security

- All data is stored in `chrome.storage.local` and is never uploaded. The extension makes two kinds of request of its own, both to Gemini with your existing session: it loads `gemini.google.com/app` to read which account is signed in, and it opens `gemini.google.com/usage` in a background tab to read your usage.
- **Saved logins are session cookies, which work like passwords.** A saved Google login can open that Google account, not only Gemini. Turn on passphrase encryption, lock the extension when you step away, and never share the extension's data or your browser profile.
- The passphrase-derived key is held in `chrome.storage.session` only while unlocked. A forgotten passphrase cannot be recovered; you would add your accounts again.
- Encryption uses PBKDF2 (SHA-256, 250,000 iterations) to derive an AES-GCM 256-bit key.
- Without a passphrase, anyone who can open your browser profile can read your saved logins.

## Design

The popup keeps the **Soft Glass** design of the original (warm ivory and charcoal, frosted bars, soft shadows, JetBrains Mono for numbers) with a Gemini colour scheme: blue accent `#4285f4`, violet for the locked state, and a blue → violet → coral logo gradient. Everything is CSS variables in `popup/popup.css`, so re-theming is a matter of changing the `--accent*` and `--lock*` tokens. The in-page pill (`content/content.js`) is in a closed Shadow DOM and carries its own copy of the colours. The toolbar icons are drawn by `tools/make_icons.py`.

## Project structure

```
gemini-account-switcher/
├── manifest.json        # Manifest V3 definition (must stay in the root)
├── background/
│   └── background.js    # Service worker: usage readings, notices, account detection, private window, alerts, logs
├── content/
│   └── content.js       # Usage-page reader, notice detector, account-email reporter and usage pill on Gemini
├── popup/               # popup.html / popup.css / popup.js
├── lib/
│   ├── google.js        # Which cookies are "the Google login", and which one identifies it
│   ├── cookieheader.js  # Cookie header / merged cookies (browser-bound cookies come from the live browser)
│   ├── sort.js          # Smart ordering and the "next up" hint
│   ├── crypto.js        # PBKDF2 and AES-GCM helpers
│   └── strength.js      # Passphrase strength estimate
├── icons/  vendor/      # Icons; bundled JetBrains Mono and Font Awesome Free (no CDN)
├── tools/make_icons.py  # Regenerates icons/
├── tests/               # Node test suite
└── package.json
```

## Development

No build step. Edit the files and reload the extension in `chrome://extensions`.

```bash
npm test
```

The suite (78 tests, Node 20+) covers the Usage-page parser (percentages and reset wording), the notice parser (including chat text that must **not** match), the Google cookie rules, the sort helpers, and the background logic (usage readings, warning/limit flags, the background refresh tab, notices, account-email handling, private window) against a mocked `chrome` API. The mock cannot prove that Chrome or Google behave the same way, so try the steps under *Troubleshooting* after loading the extension.

`background.js` is a classic service worker and cannot import `lib/google.js`, so it carries a copy of the cookie rules; `tests/google.test.mjs` fails if the two drift apart.

| Target | Where to look |
| --- | --- |
| Service worker | `chrome://extensions` → this extension → *service worker* |
| Content script | DevTools on a Gemini tab |
| Event history | Popup → Settings → Detection log |

## Troubleshooting

<details>
<summary><strong>The popup says "No reading" or the numbers do not move</strong></summary>
Press the ↻ button in the popup. Then open <code>gemini.google.com/usage</code> yourself: it must show <em>Current usage</em> with "NN% used" and "Resets …". If it does but the popup still has no reading, Google changed the page; see the Usage-page note under Limitations.
</details>

<details>
<summary><strong>A real notice was not detected</strong></summary>
Check the Detection log. If it is empty, Gemini's wording or markup differs from the patterns. Copy the notice text into <code>WARN_RE</code> / <code>LIMIT_RE</code> in <code>content/content.js</code>.
</details>

<details>
<summary><strong>An account shows "Limit reached" but you can still chat</strong></summary>
Press ↻ in the popup: a Usage page reading below 100% clears the flag. Or use <strong>⋮ → Mark as available</strong>. The Detection log shows the exact text that triggered it.
</details>

<details>
<summary><strong>After Switch, Gemini shows the signed-out page</strong></summary>
That account's saved cookies expired. Press <strong>Add another account</strong>, sign in to it again, and press <strong>Add</strong> (or use the banner that offers to save the signed-in login).
</details>

<details>
<summary><strong>Gmail / YouTube changed account after I switched</strong></summary>
Expected: the Google login is shared by every Google site in this browser profile. Use a dedicated Chrome profile for this extension, or the private window for a second account.
</details>

<details>
<summary><strong>Private window check</strong></summary>
1. Turn on <strong>Allow in Incognito</strong> for the extension.
2. Stay signed in to account A in a normal tab, then press <strong>⋮ → Open in a private window</strong> on account B.
3. The private window must show B, and the normal tab must still show A after a reload.
4. Press <strong>Switch</strong> to a third account. The private window must keep B.
</details>

## Legal

Gemini and Google are trademarks of Google LLC. This project is independent, is not affiliated with or endorsed by Google, and is meant for managing **your own** accounts. Using several accounts must still comply with Google's and Gemini's terms of service; this tool does not make that call for you. Font Awesome Free and JetBrains Mono are bundled under their own licenses (`vendor/`).

## License

Add the license of your choice (for example MIT) as `LICENSE` before publishing.
