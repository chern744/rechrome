# ReChrome

A minimalistic Chromium-based desktop browser, built with Electron, that looks and behaves
like Google Chrome in its light theme. Chrome-like tab strip, omnibox with URL autofill,
saved passwords, a configurable homepage and a browsable history — nothing else.

```
┌──────────────────────────────────────────────────────────────────┐
│  ● Google  ✕ │ Wikipedia ✕ │ +                         –  ▢  ✕ │  tab strip
├──────────────────────────────────────────────────────────────────┤
│  ← → ⟳ ⌂   🔒 www.google.com                        ☆  ⋮  (B)   │  toolbar
├──────────────────────────────────────────────────────────────────┤
│                                                                  │
│                         page content                             │
│                                                                  │
└──────────────────────────────────────────────────────────────────┘
```

## Features

**Clicking links**
- A plain left-click on a link opens it in the **current tab** — like a normal
  browser tab bar. Ctrl+click still opens a new tab (and so does middle-click).
- **Settings → General → Open links in a new tab** flips the default to opening
  every plain click in a new tab instead.
- `mailto:`, `tel:`, download links, `javascript:` handlers and same-page anchors
  keep their normal behavior; `target="_blank"` links open in a new tab as before.

**Popups**
- Sites may open popup windows, which is what popup-based sign-in such as "Sign in
  with Google" on other sites needs. A `window.open(url, name, features)` popup
  becomes a real child window in the same session, so it is signed in wherever
  ReChrome is, and it can pass its result back to the page that opened it.
- `target="_blank"` and ctrl+click still open a tab rather than a window, and
  **Settings → General → Allow popups** turns popups off completely.

**Google sign-in, including "Sign in with Google" on other sites**
- Google refuses account sign-in from Electron-based browsers, both on
  `accounts.google.com` itself and on third-party sites whose "Sign in with
  Google" button runs the same Google Identity flow.
- On any such page, a bar offers **Sign in here**: ReChrome opens the sign-in in a
  *helper* Google Chrome window it owns, you sign in there, then **Finish sign-in**
  copies the session cookies into ReChrome and closes the window. The third-party
  site you started from is reloaded with the session, so its login works — and
  stays signed in across restarts.
- The ⋮ menu also lists every open page that renders a Google sign-in button
  ("Sign in with Google on example.com"), plus the last one you used, so you can
  start the flow from the menu at any time.
- The whole feature can be switched off in **Settings → General → Google sign-in
  through Chrome**.

**Password storing**
- Detects sign-in forms, and when one is submitted offers a Chrome-style *“Save password?”*
  bubble with **Save / Never / dismiss**.
- Saved credentials are filled into the sign-in form the next time you open it (no click
  needed), including single-page apps that render their form after load.
- Stored encrypted with the OS keychain via Electron `safeStorage` — DPAPI on Windows,
  Keychain on macOS, libsecret on Linux. If no OS backend exists, the value is kept
  base64-encoded and the Passwords page warns you.
- `rechrome://passwords` lists every saved account, with reveal, copy, delete and a global
  “Offer to save passwords” switch.

**URL autofill**
- Inline completion in the address bar: type `git` and the best history match completes to
  `gitlab.com/explore` in grey; press **Tab** to accept.
- Ranked suggestion dropdown over history and bookmarks (host prefix > URL prefix > title)
  with matched text highlighted, a bookmark row, and a “search with …” row at the bottom.
- Arrow keys to move, Enter to open, Esc to close. Anything that is not a URL is sent to the
  search engine (Google by default, DuckDuckGo/Bing available in Settings).

**Custom homepage**
- Defaults to `https://www.google.com/`.
- New tabs, the Home button and the startup tab all use it.
- Change it in `rechrome://settings` (Save / Reset to Google).

**History browsing**
- Every navigation is recorded; rapid repeat visits collapse into one entry with a visit
  count that makes it rank higher in autofill.
- `rechrome://history` (Ctrl+H): grouped by day (Today / Yesterday / date), searchable,
  open in a new tab, delete a single entry or clear everything.
- Also reachable from the ⋮ menu, and “Clear browsing data” is in the menu and Settings.

**Extras that come with a browser**: multiple tabs (Ctrl+T, Ctrl+W, middle-click to close),
back/forward/reload/stop, find-in-page (Ctrl+F), bookmarks (star or Ctrl+D,
`rechrome://bookmarks`), a friendly error page, and a light theme with an optional dark mode.

**Opening files and links**: double-click a `.html` file (or use *Open with*), or pass one on
the command line — `ReChrome.exe page.html https://example.com/` — and each target opens as a
tab instead of the homepage. A second launch forwards its targets to the running window
(one instance per profile, so two copies never fight over the cookie database). Local files
render in place, with their own scripts and relative assets.

## Run it

Requires Node.js 18+.

```bash
npm install
npm start
```

Only one runtime dependency: the Electron package, which bundles Chromium.

## Build a Windows executable

```bash
npm run build
```

Produces `dist/ReChrome-win32-x64/ReChrome.exe` (~270 MB folder). Double-click it, or copy the
folder anywhere — everything needed is inside. The build script simply reassembles the installed
Electron runtime with `src/` as the app payload, so it needs no extra tooling or downloads.
Re-run it after changing the source. The executable is unsigned, so Windows SmartScreen may ask
for confirmation the first time.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+T` | New tab (homepage) |
| `Ctrl+W` | Close tab |
| `Ctrl+L` | Focus the address bar |
| `Ctrl+R` / `F5` | Reload (stops the load while loading) |
| `Alt+←` / `Alt+→` | Back / forward |
| `Ctrl+H` | History |
| `Ctrl+Shift+P` | Passwords |
| `Ctrl+,` | Settings |
| `Ctrl+F` | Find in page |
| `Ctrl+D` | Bookmark the current page |
| `Esc` | Close suggestions / find bar / menu |

## Where your data lives

One JSON file in the Electron `userData` directory (e.g.
`%APPDATA%\ReChrome\rechrome-data.json` on Windows):

```jsonc
{
  "settings":    { "homepage": "https://www.google.com/", "searchEngine": "google",
                   "theme": "light", "savePasswords": true, "linkClickOpensNewTab": false,
                   "googleSignInViaChrome": true, "allowPopups": true },
  "history":     [ { "id", "url", "title", "favicon", "time", "visits" } ],
  "credentials": [ { "id", "origin", "username", "secret", "method", "createdAt" } ],
  "neverSave":   [ "https://example.com" ],
  "bookmarks":   [ { "url", "title", "favicon", "time" } ]
}
```

`secret` is the OS-encrypted (or base64) password. Cookies, cache and logins live in the
normal Chromium profile under `Partitions/rechrome` because pages run in a
`persist:rechrome` session.

## How it is put together

```
src/
  main.js              Electron main process: frameless window, IPC, shortcuts,
                       popups -> new tab, permission policy, sign-in helper
  preload.js           contextBridge API for the browser UI (no node in the UI)
  webview-preload.js   injected into pages: login-form detection, autofill,
                       credential capture, link-click handling, Google
                       sign-in-button detection (isolated world, sandboxed)
  cdp.js               raw-WebSocket CDP client for the helper Chrome sync
  store.js             JSON persistence, history/bookmarks, safeStorage crypto
  renderer/
    index.html         Chrome-like chrome: tab strip, toolbar, omnibox, menu
    styles.css         light theme (default) + dark theme variables
    app.js             tabs, omnibox suggestions, internal pages, save bubble
scripts/
  dev-capture.js       dev-only screenshot harness (see below)
```

Design choices worth knowing:

- Each tab is a `<webview>` in a `persist:rechrome` session, so pages are isolated from the
  UI process (`contextIsolation`, no `nodeIntegration`) and keep logins between runs.
- The UI and all internal pages are plain HTML/CSS/JS — no framework, no build step.
- Internal pages (`rechrome://history`, `/passwords`, `/bookmarks`, `/settings`) are rendered
  by the UI itself, not as remote content, so they can never be spoofed by a website.
- Shortcuts are intercepted in the main process (`before-input-event`) so they keep working
  while a page has keyboard focus.

### Screenshot harness

```bash
set SCENARIO=history && npx electron scripts/dev-capture.js
```

Runs against a throwaway profile (`.shots/profile`) and writes `.shots/<scenario>.png`.
Scenarios: `default`, `history`, `settings`, `passwords`, `omnibox`, `ghost`, `login`,
`autofill`, `bookmarks`, `menu`, `error`, `dark`, `tabs`.

### Smoke test

```bash
npm test
```

Boots the app against a throwaway profile and asserts URL parsing/autofill candidates,
tab creation, homepage handling, history CRUD, password encryption round-trip and the
bookmark star. Prints PASS/FAIL per check and exits non-zero on failure.

## Notes and limits

### Google sign-in

Google's identity service refuses sign-in from Electron-based browsers — the page ends on
`accounts.google.com/v3/signin/rejected` with *“This browser or app may not be secure.”*

ReChrome already presents the full identity of a real Chrome install:

- reduced user agent `Chrome/130.0.0.0` (Electron's default leaks a 4-part Chromium version
  and its own tokens),
- `Sec-CH-UA*` client hints including the **Google Chrome** brand (Electron only ever sends
  `Chromium`), rewritten on every request,
- a matching `navigator.userAgentData` (brands, platform, `getHighEntropyValues`) injected
  into the page before its own scripts run.

Google still rejects the login, and it is not a version problem either: the same rejection
happens while claiming `Chrome/155`. The remaining checks are server-side policy against
non-allowlisted/embedded browser engines, which UA spoofing does not satisfy — Google only
supports a known list of browsers for account sign-in.

Practical options:

- **Sign in here** (the bar that appears on `accounts.google.com` / `accounts.youtube.com`,
  and on third-party pages that render a "Sign in with Google" button):
  ReChrome opens the sign-in page in a *helper* Google Chrome window it owns
  (`%APPDATA%\ReChrome\chrome-sync-profile`, debug port 9223). The window stays open while
  you sign in — nothing closes it. Then press **Finish sign-in** (the same button, relabelled):
  ReChrome copies the Google session cookies into its own session, closes the helper window
  and returns you to the site you started from (reloaded, so it picks up the session). The
  session then persists in ReChrome across restarts, which is what makes "Sign in with
  Google" on third-party sites work: their buttons read the same `.google.com` session
  cookies (APISID/SAPISID/SSID/LSID) that were copied over.
- The ⋮ menu lists every open page with a Google sign-in button ("Sign in with Google on
  example.com") plus the last one you used, so the flow can be started from anywhere.
- **Open in Chrome** on the same bar opens the page in your everyday Chrome profile and copies
  nothing — handy when you only want to be signed in there. The ⋮ menu item does the same.
- Nothing runs on its own: ReChrome never starts Chrome at launch or in the background, and no
  cookies are copied unless you press **Finish sign-in**. The whole feature can be switched off
  in **Settings → General → Google sign-in through Chrome**.
- Why a helper profile instead of your real one: Chrome 136+ ignores
  `--remote-debugging-port` on the default profile, and since Chrome 127 cookie values are
  **App-Bound Encrypted** (`v20` keys, see `os_crypt.app_bound_encrypted_key` in
  `User Data/Local State`) — the key only unwraps inside Chrome's own process. A profile
  ReChrome launched itself is the only one whose cookies it can read back. Reading the values
  happens over the Chrome DevTools Protocol, which hands them out as plaintext from inside
  Chrome; the encrypted store is never touched.
- Trade-off: the copied session then exists in two browsers, and Google may invalidate a
  session it sees used from both. If you get signed out, run **Sign in here → Finish sign-in**
  again — the helper profile stays signed in, so the second sync is one click.
- The copy is **scope-faithful and replaces the old set**. Chrome distinguishes a host-only
  cookie (`accounts.google.com`) from a domain cookie (`.accounts.google.com`); writing both
  forms of the same name into one jar makes Chromium send `LSID=a; LSID=b`, and Google then
  answers every sign-in attempt — including Drive's — with
  *"We've detected a problem with your cookie settings"*
  (`accounts.google.com/CookieMismatch`). So `toElectronCookies` keeps host-only cookies
  host-only, and **Finish sign-in** clears the previous Google cookies (every scope of them)
  before installing the new set. If you ever land on that Google error page, press
  **Finish sign-in** once: the sync repairs the jar in place.
- Password saving and autofill still work normally on other services — verified end-to-end
  against `github.com/login`, and in the local login fixture used by the screenshot harness.

Reproduce the diagnosis with:

```bash
set SCENARIO=google && npx electron scripts/dev-capture.js
```

### Popups

- Pages can open popups. A scripted popup — `window.open(url, name, features)`, which is what
  "Sign in with Google" and other OAuth flows use — becomes a real child window sized from the
  page's own features (500×640 by default) in the same session, so it is signed in wherever
  ReChrome is, and it can hand its result back to the opener through `window.opener`.
  `target="_blank"` and ctrl+click still open a tab instead, and non-`http(s)` targets are
  dropped.
- **Settings → General → Allow popups** turns this off; `window.open` then returns `null` and
  sites that depend on a popup say so themselves (Desmos, for instance, prints "Login window
  blocked"). There is no per-site list and no blocked-popup bubble.
- Popups share the window's session but not its tab strip: they do not appear as tabs, and they
  close with the main window.

### Other limits

- Password capture applies to top-level frames only (no cross-origin iframe forms), which is
  also how the page-facing preload is injected.
- Chromium blocks “unsafe ports” (e.g. `:9`), and a few sites gate on client hints; ReChrome
  answers those as Chrome does.
- The browser has no extensions, sync, profiles or download manager — it is deliberately
  minimal.
