<div align="center">

# Gemini Account Switcher

**Switch between your Google accounts on Gemini without signing out of any of them, and see each account's real Gemini usage.**

![Manifest V3](https://img.shields.io/badge/Manifest-V3-4285F4?logo=googlechrome&logoColor=white)
![Chrome](https://img.shields.io/badge/Chrome-111%2B-4285F4?logo=googlechrome&logoColor=white)
![Version](https://img.shields.io/badge/Version-2.0.0-9B72CB)

</div>

> **Unofficial project.** Not affiliated with or endorsed by Google.

## What changed in 2.0

Version 1 saved your Google login cookies and swapped them, which signed you out of everything else. Version 2 uses **Google's own multi-account sign-in** instead, the same thing as the account chooser on Google's pages ("Add another account"):

- All your accounts stay **signed in at the same time**.
- Gemini addresses them by position: `gemini.google.com/u/0/app`, `/u/1/app`, `/u/2/app` ...
- **Switch** simply opens (or shows) the Gemini tab for that account. Nothing is signed out, no other tab reloads.
- **No cookies and no passphrase.** The extension never reads, copies or stores a login, so there is nothing to encrypt. The old saved logins are deleted when you update.

## How to use

1. Install (see below) and open the popup. Every Google account already signed in to your browser is listed by itself, with its Google picture.
2. **Add another account** opens Google's sign-in in a new tab and *adds* the account next to the others. When you come back, it is in the list.
3. **Switch** on an account opens its Gemini in a new tab, or shows the tab it already has. Gemini does the same when you pick an account in its own chooser.
4. Settings → **Switch opens in → This tab** reuses the current Gemini tab instead of opening a new one.

An account that is saved but no longer signed in to Google shows **Signed out** with a **Sign in** button.

## Features

| Feature | Description |
| --- | --- |
| **Switch without signing out** | One click per account; each account keeps its own tab. |
| **Automatic account list** | Names, emails and pictures come from Google's signed-in list. Remove one from the list with ⋮ → *Remove from list* (Settings → *Bring back* restores it). |
| **Real usage for every account** | Reads each account's own Usage limits page (`/u/N/usage`) in a background tab: current usage %, reset time, weekly limit. Works for accounts you are not looking at. ↻ in the list title reads all of them. |
| **Right account, always** | Notices and readings are credited using the email the page itself shows, so two accounts open in two tabs never mix up. |
| **Alerts** | Notifications for Gemini's near-limit warning, limit reached, and window reset. Toolbar badge: `MAX` / `NEAR` / percentage for the account you are looking at. |
| **Usage pill** | Small indicator on each Gemini tab for *that tab's* account. |
| **Smart sort, notes, mute, drag order** | As before. Signed-out accounts sort last. |

## Install

1. `chrome://extensions` → turn on **Developer mode**.
2. **Load unpacked** → select this folder (the one with `manifest.json`).
3. Pin the extension, open the popup.

**Updating from 1.x:** press reload on the extension, using the same folder. Names, emails and notes are kept; saved cookies and the passphrase are removed.

## Honest limits

- **Google's formats are undocumented.** The account list comes from Google's `ListAccounts` endpoint (the one Chrome uses). If its answer ever changes shape, the extension asks each `/u/N/app` page for its email instead. If both fail, the popup says *Couldn't read your Google accounts* and keeps the last known list.
- **Positions change.** The account you sign in to last becomes the default (`/u/0/`), and signing one out shifts the rest. The extension therefore looks the position up by **email** every time, and corrects a tab once if the order changed in between.
- **Sign-in prefill.** *Sign in* passes the email to Google's sign-in page; Google may or may not prefill it.
- **Readings are a snapshot** (shown with their age). Gemini's Usage page layout and notice wording are Google's and can change; see *Troubleshooting*.
- **Usage reads open a tab for a few seconds** (inactive, then closed). Auto-refresh only does this for accounts that have a Gemini tab open.
- This was tested against a mocked browser, not against live Google. Try the checklist below after loading.

## Try it (5 minutes)

1. Sign in to two Google accounts (Google's *Add another account*) and open `gemini.google.com`.
2. Open the popup: both accounts should be listed with the right emails.
3. Press **Switch** on the other account: a new tab opens on it, and the first tab is untouched.
4. Press **Switch** again: the same tab is shown, no third tab.
5. Press ↻ next to *Other accounts*: a tab flashes open and closes, and both accounts show a usage %.
6. Sign one account out of Google: it shows **Signed out** within a moment of opening the popup.

## Permissions

| Permission | Why |
| --- | --- |
| `storage` | Names, notes, usage readings and settings, on this device. |
| `alarms` | Reset notifications and a once-a-minute housekeeping tick. |
| `notifications` | Warning, limit and reset alerts. |
| Host `gemini.google.com` | Read the Usage page, detect notices, show the pill, open accounts. |
| Host `accounts.google.com` | Ask Google which accounts are signed in. |

**Removed in 2.0:** `cookies` and `declarativeNetRequestWithHostAccess` (no cookies are touched, no requests rewritten), and the broad `*.google.com` access.

## Privacy

Everything stays in `chrome.storage.local`. The only requests are to Google itself, with your existing session: the signed-in list, Gemini pages for the fallback, and the Usage page. Google's profile pictures are loaded from Google for display only.

## Project structure

```
manifest.json            Manifest V3 (module service worker)
background/background.js Account list, switching, per-account usage, notices, alerts
content/content.js       On Gemini: notices, Usage page reader, account identity, usage pill
popup/                   popup.html / popup.css / popup.js
lib/accounts.js          Parse Google's account list, /u/N/ addresses, email helpers
lib/sort.js              Smart ordering
tests/                   Node tests (npm test)
```

## Development

No build step; edit and reload the extension. `npm test` (Node 20+) covers the account-list parser, address helpers, the sort helpers, the notice/usage parsers, and the background worker (upgrade from 1.x, switching, per-account crediting, background usage reads) against a mocked `chrome` API.

## Troubleshooting

<details><summary><strong>The wrong account opened</strong></summary>
The order changed between the list and the page. The extension corrects the tab once by itself; if it still shows the wrong one, press Switch again.
</details>

<details><summary><strong>"No reading" for an account</strong></summary>
Press ↻. Then open <code>gemini.google.com/u/N/usage</code> for it: it must show <em>Current usage</em> with "NN% used". If it does and the popup still has no reading, the page layout changed; fix the selectors in <code>readUsage()</code> in <code>content/content.js</code>.
</details>

<details><summary><strong>An account is missing from the list</strong></summary>
It may have been removed earlier (Settings → <em>Bring back</em>), or Google no longer lists it as signed in. Use <em>Add another account</em>.
</details>

## Legal

Gemini and Google are trademarks of Google LLC. This project is independent and meant for managing **your own** accounts; using several accounts must comply with Google's and Gemini's terms. Font Awesome Free and JetBrains Mono are bundled under their own licenses (`vendor/`).
