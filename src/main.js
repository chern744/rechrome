'use strict';

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { app, BrowserWindow, ipcMain, shell, Menu, session, safeStorage } = require('electron');
const { pathToFileURL } = require('url');
const { Store } = require('./store');
const { ChromeCdp, clearCookiesFor, domainMatchesUrls } = require('./cdp');

let packageVersion = '';
try {
  packageVersion = require('../package.json').version || '';
} catch (_) {
  /* ignore */
}

/** Locate the installed Google Chrome binary, if any. */
function findChrome() {
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'];

  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch (_) {
      /* ignore */
    }
  }
  return null;
}

const WEBVIEW_PRELOAD_URL = pathToFileURL(path.join(__dirname, 'webview-preload.js')).href;
const isMac = process.platform === 'darwin';

let mainWindow = null;
let store = null;

/* ----------------------------------------------- opening files and links */

/**
 * Files and links reach ReChrome three ways: as arguments on the command line
 * ("Open with", double-click, `ReChrome.exe page.html`), through the
 * `second-instance` event when an instance is already running, and through
 * macOS's `open-file` event. They all funnel into `queueLaunchTargets`.
 *
 * Arguments are parsed by hand rather than with a switch parser: only the
 * first argument can be the app itself, and everything else is either a URL or
 * a path the OS wants opened.
 */
const LAUNCH_SCHEME = /^(https?|file|rechrome):/i;

/** Whether an argv entry is the app/script this process was started with. */
function isAppEntryArg(arg) {
  try {
    if (path.resolve(arg) === path.resolve(app.getAppPath())) return true;
  } catch (_) {
    /* ignore */
  }
  return path.resolve(arg) === path.resolve(process.execPath);
}

/** One argument → a URL ReChrome can open, or null when it is not a target. */
function launchTargetFromArg(arg) {
  const raw = String(arg || '').trim();
  if (!raw) return null;

  if (LAUNCH_SCHEME.test(raw)) {
    if (/^rechrome:/i.test(raw)) return raw; // internal page, resolved by the UI
    try {
      return new URL(raw).href;
    } catch (_) {
      return null;
    }
  }

  // Windows and Linux hand over plain filesystem paths.
  try {
    const resolved = path.resolve(raw);
    if (fs.statSync(resolved).isFile()) return pathToFileURL(resolved).href;
  } catch (_) {
    /* not a readable path */
  }
  return null;
}

/** Every file/link ReChrome was asked to open by this process's argv. */
function launchTargetsFromArgv(argv) {
  const args = Array.isArray(argv) ? argv.slice(1) : [];
  const targets = [];
  // In development argv[1] is the entry script ("." or "scripts/x.js"), which
  // is not something to open; a packaged app has no such entry.
  const skipFirst = !app.isPackaged && args.length > 0;
  for (const arg of args) {
    if (arg === '.' || arg.startsWith('-')) continue;
    if (skipFirst && arg === args[0]) continue;
    if (isAppEntryArg(arg)) continue;
    const target = launchTargetFromArg(arg);
    if (target && !targets.includes(target)) targets.push(target);
  }
  return targets;
}

/** Targets waiting for the UI to be ready for them. */
let pendingLaunchTargets = [];
/** Set once the renderer has asked for targets, i.e. its listeners are bound. */
let launchListenersReady = false;

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/* ------------------------------------------------------------- popups */

/** Every popup window a page opened, so they can be cleaned up with the app. */
const popupWindows = new Set();

/** `width=500,height=640,left=10` → `{ width: '500', height: '640', left: '10' }`. */
function parseWindowFeatures(features) {
  const out = {};
  for (const part of String(features || '').split(',')) {
    const [rawKey, rawValue] = part.split('=');
    const key = rawKey && rawKey.trim().toLowerCase();
    if (!key) continue;
    out[key] = rawValue === undefined ? true : rawValue.trim();
  }
  return out;
}

/**
 * Window options for a scripted popup (`window.open(url, name, features)`).
 *
 * Sign-in popups — Google Identity's included — refuse to run in a tab because
 * they finish by calling `window.opener.postMessage(...)`. A real child window
 * keeps that link, so the page that opened it receives the result.
 *
 * The size comes from the page's own features where it asked for one; Chrome's
 * defaults otherwise. The frame is native so the window can be moved and closed
 * like any other.
 */
function popupWindowOptions(features) {
  const opts = parseWindowFeatures(features);
  const size = (value, fallback, min, max) => {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
  };
  const theme = store.getSettings().theme;
  return {
    width: size(opts.width, 500, 320, 1600),
    height: size(opts.height, 640, 240, 1200),
    minWidth: 320,
    minHeight: 240,
    frame: true,
    autoHideMenuBar: true,
    title: 'ReChrome',
    backgroundColor: theme === 'dark' ? '#202124' : '#ffffff',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: true,
    },
  };
}

/**
 * Decide what a page's `window.open` / `target="_blank"` becomes.
 *
 *   - a scripted popup (window features, or a shift+clicked link) opens a real
 *     child window, so popup-based sign-in flows can hand their result back to
 *     the opener through `window.opener`
 *   - a plain `target="_blank"` or ctrl+click stays a tab, as before
 *   - `javascript:`, `file:` and friends are dropped
 *
 * Turning "Allow popups" off keeps the tab behaviour and drops real popups.
 */
function handleWindowOpen({ url, disposition, features }) {
  const target = String(url || '');
  const isWeb = /^https?:/i.test(target);
  const isBlank = /^about:blank$/i.test(target);
  if (!isWeb && !isBlank) return { action: 'deny' };

  const wantsPopup = !!(features && String(features).trim()) || disposition === 'new-window';
  const allowed = store.getSettings().allowPopups !== false;

  if (wantsPopup && allowed) {
    return { action: 'allow', overrideBrowserWindowOptions: popupWindowOptions(features) };
  }
  if (isWeb && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('rechrome:open-tab', target);
  }
  return { action: 'deny' };
}

function queueLaunchTargets(targets) {
  if (!targets || !targets.length) return;
  if (!launchListenersReady || !mainWindow || mainWindow.isDestroyed()) {
    for (const url of targets) if (!pendingLaunchTargets.includes(url)) pendingLaunchTargets.push(url);
    return;
  }
  focusMainWindow();
  for (const url of targets) mainWindow.webContents.send('rechrome:open-tab', url);
}

/* ------------------------------------------------------------------ CDP */

/**
 * Chrome DevTools Protocol bridge, used only when the user already runs a
 * Chrome with --remote-debugging-port=9222. ReChrome never launches Chrome on
 * its own: an earlier version spawned a debug-enabled Chrome at startup to
 * copy cookies, which started Chrome unasked and made Google invalidate the
 * account session in both browsers.
 */
const cdp = new ChromeCdp({
  manageLaunch: false,
  userDataDir: path.join(app.getPath('userData'), 'chrome-cdp-profile'),
});

/**
 * The one-shot sync (user-initiated only) runs its own debug-enabled Chrome on a
 * dedicated, persistent profile and a port of its own, so it never collides with
 * a debug Chrome the user started on 9222. Nothing here runs at startup.
 */
const cdpSync = new ChromeCdp({
  port: 9223,
  manageLaunch: true,
  userDataDir: path.join(app.getPath('userData'), 'chrome-sync-profile'),
});

/**
 * Copy cookies for `urls` from the CDP Chrome into the given Electron session.
 * Returns the number of cookies transferred, or null when Chrome/CDP is
 * unavailable (never throws).
 *
 * The old cookies for `urls` are deleted first. Overwriting them one at a time
 * leaves a half-replaced Google session (old SID + new HSID, stale __Secure-*
 * copies), and accounts.google.com then fails to render — a clean swap is the
 * only state the sign-in page accepts.
 */
async function syncCookiesFromChrome(urls, targetSession) {
  if (!urls || !urls.length || !targetSession) return null;
  try {
    await cdp.ensureStarted();
    const cookies = await cdp.getCookies(urls);
    // Nothing to install: leave the existing session untouched rather than
    // wiping a working login because Chrome had no cookies to offer.
    if (!cookies.length) return 0;
    const mapped = cdp.toElectronCookies(cookies);
    if (!mapped.length) return 0;

    const cleared = await clearCookiesFor(targetSession, urls);
    if (cleared) console.log(`[cdp] cleared ${cleared} stale cookies before sync`);

    // session.cookies.set takes a single cookie; arrays fail conversion.
    let synced = 0;
    let firstError = null;
    for (const cookie of mapped) {
      try {
        await targetSession.cookies.set(cookie);
        synced++;
      } catch (err) {
        if (!firstError) firstError = `${cookie.name}: ${err.message}`;
      }
    }
    if (firstError) console.warn('[cdp] cookie sync skipped some:', firstError);
    return synced;
  } catch (err) {
    console.error('[cdp] cookie sync failed:', err.message);
    return null;
  }
}

/**
 * Copy cookies for `urls` from an Electron session into the CDP Chrome, so a
 * login the user finished inside ReChrome also lands in real Chrome.
 */
async function syncCookiesToChrome(urls, sourceSession) {
  if (!urls || !urls.length || !sourceSession) return null;
  try {
    await cdp.ensureStarted();
    const raw = await sourceSession.cookies.get({});
    // RFC 6265 domain-match: a cookie for `.google.com` applies to
    // `accounts.google.com`, which is where the session cookies live
    // (SID/HSID/NID/SAPISID all sit on .google.com).
    const wanted = raw.filter((c) => domainMatchesUrls(c.domain, urls));
    if (!wanted.length) return 0;
    const mapped = cdp.fromElectronCookies(wanted, 'localhost');
    await cdp.setCookies(mapped);
    return mapped.length;
  } catch (err) {
    console.error('[cdp] cookie sync to Chrome failed:', err.message);
    return null;
  }
}

/** The session every <webview> runs in — keep in sync with buildWebview(). */
function appSession() {
  return session.fromPartition('persist:rechrome');
}

/* ------------------------------------------------- Google sign-in one-shot */

/**
 * Google pages whose cookies belong to the sign-in session. Copied from Chrome
 * into the app's session in one shot; the app reloads its sign-in tab after.
 */
const SIGNIN_COOKIE_URLS = [
  'https://accounts.google.com',
  'https://accounts.youtube.com',
  'https://mail.google.com',
  'https://www.google.com',
  'https://www.youtube.com',
];

/**
 * One-shot Google session sync, in two explicit steps.
 *
 * Step 1 (signin:open) starts a debug-enabled Chrome on a dedicated, persistent
 * profile and shows the sign-in page in it. The window stays open — the user
 * signs in there at their own pace. This profile is separate from the user's
 * everyday Chrome on purpose: Chrome 136+ refuses --remote-debugging-port on the
 * default profile, so a throwaway/debug profile is the only one whose cookies
 * can be read back.
 *
 * Step 2 (signin:sync) copies those cookies into the app's session and closes
 * the helper Chrome. Nothing is copied automatically and nothing runs at startup.
 *
 * The same helper serves every Google login on the web: the copied cookies
 * cover `.google.com`, so a third-party site that offers "Sign in with Google"
 * (Google Identity / Accounts for SSO) accepts the session afterwards too.
 */
async function openSignInWindow(url) {
  await cdpSync.ensureStarted();
  await cdpSync.openApp(url);
  return { ok: true, profile: cdpSync.userDataDir };
}

/** Is the helper sign-in Chrome running? */
async function signInWindowOpen() {
  return !!(await cdpSync.probe());
}

/**
 * Google Identity services: sites with a "Sign in with Google" button embed
 * this frame and post back to the origin. The SSO session it reads is the
 * `.google.com` cookie set (APISID/SAPISID/SSID/LSID/SOAP), which the sign-in
 * sync already copies into the app's session — so once the user is signed in,
 * these sites work without extra copying. The button may still render an
 * embedded prompt for consent; that part cannot be faked from outside Google.
 */
const GOOGLE_IDENTITY_HOSTS = /(^|\.)accounts\.google\.com$|(^|\.)google\.com$|(^|\.)googleusercontent\.com$/i;

const GOOGLE_LOGIN_HINT = /accounts\.google\.com\/sign-in|signin\/v2|accounts\.google\.com\/login/i;

function googleLoginHintFromUrl(url) {
  try {
    const parsed = new URL(url);
    if (!GOOGLE_IDENTITY_HOSTS.test(parsed.hostname)) return null;
    return GOOGLE_LOGIN_HINT.test(parsed.pathname) || GOOGLE_LOGIN_HINT.test(parsed.search) ? parsed.origin : null;
  } catch (_) {
    return null;
  }
}

/**
 * When a tab lands on a Google sign-in URL, remember its origin: the site the
 * user clicked "Sign in with Google" on. After the session sync ReChrome sends
 * that origin back to the UI, which reloads the originating tab so it picks up
 * the new SSO cookies.
 */
const lastGoogleLoginOrigin = { origin: null };

/**
 * Finish the sign-in helper flow for whatever Google URL the user was on:
 * copies the session, then tells the UI to send the originating third-party
 * page back so it can reload with the new session.
 */
async function finishSignInSync() {
  const cookies = await cdpSync.getCookies(SIGNIN_COOKIE_URLS);
  const signedIn = cookies.some((c) => c && AUTH_COOKIE_NAMES.has(c.name));
  if (!signedIn) {
    // Consent/anti-bot cookies exist without an account: keep the window open so
    // the user can finish signing in rather than losing the flow.
    cdpSync.disconnect();
    return { ok: true, signedIn: false, synced: 0 };
  }
  const synced = await copyCookiesToApp(cookies);
  cdpSync.disconnect();

  // The session is in the app now; the helper window has done its job. Only the
  // instance ReChrome launched is closed — a user-owned debug Chrome is reused,
  // never killed.
  cdpSync.stop();
  return { ok: true, signedIn: true, synced, returnTo: lastGoogleLoginOrigin.origin };
}

/** Cookies that only exist once a Google account session is established. */
const AUTH_COOKIE_NAMES = new Set([
  'SID',
  'HSID',
  'SSID',
  'APISID',
  'SAPISID',
  '__Secure-1PSID',
  '__Secure-3PSID',
  '__Secure-1PAPISID',
  '__Secure-3PAPISID',
]);

/**
 * Copy the helper Chrome's Google cookies into the app session.
 *
 * The old Google cookies are cleared first. Overlaying them leaves the jar with
 * the same name at two scopes — a host-only copy from an earlier sync next to a
 * domain copy from this one — and Chromium then sends `LSID=a; LSID=b`. Google's
 * sign-in treats that as a broken cookie jar: it bounces every sign-in attempt,
 * including Drive's, to accounts.google.com/CookieMismatch. Installing one
 * coherent set instead is what makes the copied session usable.
 */
async function copyCookiesToApp(cookies) {
  const target = appSession();
  const mapped = cdp.toElectronCookies(cookies);
  const cleared = await clearCookiesFor(target, SIGNIN_COOKIE_URLS);
  if (cleared) console.log(`[sync] cleared ${cleared} old Google cookies before install`);
  // session.cookies.set takes a single cookie; arrays fail conversion.
  let synced = 0;
  let firstError = null;
  for (const cookie of mapped) {
    try {
      await target.cookies.set(cookie);
      synced++;
    } catch (err) {
      if (!firstError) firstError = `${cookie.name}: ${err.message}`;
    }
  }
  if (firstError) console.warn('[sync] some cookies skipped:', firstError);
  return synced;
}

/* A plausible desktop Chrome user agent. Electron's default UA contains
 * "Electron/x.y.z" and a full 4-part Chromium version; real Chrome ships a
 * reduced "major.0.0.0" version. Google's sign-in refuses embedded browsers,
 * so we present the same identity a normal Chrome install would. */
const CHROME_FULL_VERSION = process.versions.chrome || '124.0.0.0';
const CHROME_MAJOR_VERSION = CHROME_FULL_VERSION.split('.')[0];

function chromePlatform() {
  const os = require('os');
  if (process.platform === 'win32') {
    // Keep this in sync with webview-preload.js so headers and JS agree.
    return { platform: 'Windows', platformVersion: '15.0.0' };
  }
  if (process.platform === 'darwin') return { platform: 'macOS', platformVersion: '14.0.0' };
  return { platform: 'Linux', platformVersion: '6.5.0' };
}

function chromeUserAgent() {
  const platform =
    process.platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : process.platform === 'darwin'
        ? 'Macintosh; Intel Mac OS X 10_15_7'
        : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR_VERSION}.0.0.0 Safari/537.36`;
}

/** Client hints (Sec-CH-UA*) exactly as Chrome sends them, incl. the Google Chrome brand. */
function chromeUserAgentMetadata() {
  const { platform, platformVersion } = chromePlatform();
  return {
    brands: [
      { brand: 'Not=A?Brand', version: '99' },
      { brand: 'Chromium', version: CHROME_MAJOR_VERSION },
      { brand: 'Google Chrome', version: CHROME_MAJOR_VERSION },
    ],
    fullVersionList: [
      { brand: 'Not=A?Brand', version: '99.0.0.0' },
      { brand: 'Chromium', version: CHROME_FULL_VERSION },
      { brand: 'Google Chrome', version: CHROME_FULL_VERSION },
    ],
    fullVersion: CHROME_FULL_VERSION,
    platform,
    platformVersion,
    architecture: 'x86',
    model: '',
    mobile: false,
    bitness: '64',
    wow64: false,
  };
}

/** Sec-CH-UA values exactly as Chrome sends them. */
function chromeClientHints() {
  const { platform, platformVersion } = chromePlatform();
  const q = (value) => `"${value}"`;
  return {
    low: {
      'sec-ch-ua': `${q('Not=A?Brand')};v="99", ${q('Chromium')};v="${CHROME_MAJOR_VERSION}", ${q(
        'Google Chrome'
      )};v="${CHROME_MAJOR_VERSION}"`,
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': q(platform),
    },
    high: {
      'sec-ch-ua-platform-version': q(platformVersion),
      'sec-ch-ua-arch': q('x86'),
      'sec-ch-ua-bitness': q('64'),
      'sec-ch-ua-model': q(''),
      'sec-ch-ua-wow64': '?0',
      'sec-ch-ua-full-version': q(CHROME_FULL_VERSION),
      'sec-ch-ua-full-version-list': `${q('Not=A?Brand')};v="99.0.0.0", ${q('Chromium')};v="${CHROME_FULL_VERSION}", ${q(
        'Google Chrome'
      )};v="${CHROME_FULL_VERSION}"`,
    },
  };
}

/**
 * Electron advertises itself through client hints ("Chromium" only, no
 * "Google Chrome" brand), which sites like Google's sign-in treat as an
 * embedded browser and refuse. Rewrite them to what Chrome sends: the three
 * low-entropy hints on every request, and the high-entropy ones only when the
 * site asked for them (Accept-CH), exactly like Chrome behaves.
 */
const GOOGLE_HOSTS = /(^|\.)google\.[a-z]{2,4}$|(^|\.)gstatic\.com$|(^|\.)googleusercontent\.com$/i;

function withChromeClientHints(headers, url) {
  const hints = chromeClientHints();
  const findKey = (name) => Object.keys(headers).find((key) => key.toLowerCase() === name);
  const set = (name, value) => {
    headers[findKey(name) || name] = value;
  };

  for (const [name, value] of Object.entries(hints.low)) set(name, value);

  // Chrome sends the high-entropy hints to a site only after that site asks for
  // them via Accept-CH. Electron's UA metadata is incomplete, so Google's
  // properties (which do ask) are the one place we add them unconditionally.
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch (_) {
    /* ignore */
  }
  const wantsHighEntropy = GOOGLE_HOSTS.test(host);
  for (const [name, value] of Object.entries(hints.high)) {
    if (wantsHighEntropy || findKey(name)) set(name, value);
  }
  return headers;
}

const USER_AGENT = chromeUserAgent();
app.userAgentFallback = USER_AGENT;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 880,
    minHeight: 500,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: store.getSettings().theme === 'dark' ? '#202124' : '#ffffff',
    trafficLightPosition: { x: 12, y: 13 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
      spellcheck: true,
    },
  });

  Menu.setApplicationMenu(null);
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => mainWindow.show());

  const emitMaximized = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('rechrome:window-state', {
        maximized: mainWindow.isMaximized(),
        fullScreen: mainWindow.isFullScreen(),
      });
    }
  };
  mainWindow.on('maximize', emitMaximized);
  mainWindow.on('unmaximize', emitMaximized);
  mainWindow.on('enter-full-screen', emitMaximized);
  mainWindow.on('leave-full-screen', emitMaximized);
  mainWindow.on('closed', () => {
    // Popups belong to a page in this window; leaving them behind would keep a
    // browser process alive after the last tab is gone.
    for (const popup of popupWindows) {
      if (!popup.isDestroyed()) popup.close();
    }
    popupWindows.clear();
    mainWindow = null;
  });

  // The UI itself must never open popups.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) mainWindow.webContents.send('rechrome:open-tab', url);
    return { action: 'deny' };
  });
}

function handleShortcut(event, input) {
  if (input.type !== 'keyDown') return;
  const mod = isMac ? input.meta : input.control;
  const send = (command, payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('rechrome:command', { command, ...payload });
    }
    event.preventDefault();
  };

  if (mod && input.key.toLowerCase() === 't') return send('new-tab');
  if (mod && input.key.toLowerCase() === 'w') return send('close-tab');
  if (mod && input.key.toLowerCase() === 'l') return send('focus-omnibox');
  if (mod && input.key.toLowerCase() === 'r') return send('reload');
  if (mod && input.key.toLowerCase() === 'h') return send('history');
  if (mod && input.shift && input.key.toLowerCase() === 'p') return send('passwords');
  if (mod && input.key === ',') return send('settings');
  if (input.alt && input.key === 'ArrowLeft') return send('back');
  if (input.alt && input.key === 'ArrowRight') return send('forward');
  if (input.key === 'F5') return send('reload');
  if (mod && input.key.toLowerCase() === 'f') return send('find');
}

function registerSessionHandlers() {
  // Do not let pages grab capabilities nobody asked for.
  const allowedPermissions = new Set([
    'fullscreen',
    'clipboard-sanitized-write',
    'media',
    'pointerLock',
    'notifications',
  ]);

  const applyTo = (target) => {
    if (!target) return;
    // UA + client hints (Sec-CH-UA / navigator.userAgentData) as real Chrome.
    target.setUserAgent(USER_AGENT, 'en-US,en', chromeUserAgentMetadata());
    target.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = withChromeClientHints(details.requestHeaders, details.url);
      if (process.env.RECHROME_DEBUG_HEADERS) {
        const pick = (name) => Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
        console.log('[hints]', details.url.slice(0, 70), '|', pick('sec-ch-ua'), '|', pick('sec-ch-ua-platform-version'));
      }
      callback({ requestHeaders: headers });
    });
    target.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(allowedPermissions.has(permission));
    });
    // Remember where a "Sign in with Google" flow started, so the sync can
    // send the user back to that site afterwards. Sessions have no
    // webContents of their own; watch every page that navigates in them.
    target.on('web-contents-created', (_event, contents) => {
      contents.on('did-navigate', (_navEvent, url) => {
        const origin = googleLoginHintFromUrl(url);
        if (origin) lastGoogleLoginOrigin.origin = origin;
      });
    });
  };

  applyTo(session.defaultSession);
  applyTo(session.fromPartition('persist:rechrome'));
}

/* ------------------------------------------------------------------ IPC */

function registerIpc() {
  ipcMain.handle('rechrome:bootstrap', () => ({
    settings: store.getSettings(),
    history: store.getHistory(),
    credentials: store.listCredentials(),
    bookmarks: store.listBookmarks(),
    webviewPreload: WEBVIEW_PRELOAD_URL,
    encryptionAvailable: safeStorage.isEncryptionAvailable(),
    appVersion: packageVersion || app.getVersion(),
    platform: process.platform,
    versions: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    },
  }));

  /* settings */
  ipcMain.handle('settings:get', () => store.getSettings());
  ipcMain.handle('settings:update', (_e, patch) => store.updateSettings(patch || {}));

  /**
   * "Open links in a new tab" changes must reach every open page (the
   * page-facing preload caches the flag).
   */
  ipcMain.on('settings:link-mode', (_e, openInNewTab) => {
    const value = !!openInNewTab;
    for (const contents of session.fromPartition('persist:rechrome').getAllWebContents()) {
      try {
        if (contents && !contents.isDestroyed()) contents.send('rechrome:link-mode', value);
      } catch (_) {
        /* closed frame */
      }
    }
  });

  /** A page just became ready and wants the current link-click mode. */
  ipcMain.on('rechrome:link-mode-request', (event) => {
    try {
      event.sender.send('rechrome:link-mode', !!store.getSettings().linkClickOpensNewTab);
    } catch (_) {
      /* ignore */
    }
  });

  /**
   * The UI pulls the files/links this process was started with once its tab
   * listeners are bound. Afterwards `second-instance` targets arrive as
   * `rechrome:open-tab` messages instead.
   */
  ipcMain.handle('rechrome:launch-targets', () => {
    launchListenersReady = true;
    const targets = pendingLaunchTargets;
    pendingLaunchTargets = [];
    return targets;
  });

  /* history */
  ipcMain.handle('history:list', () => store.getHistory());
  ipcMain.handle('history:add', (_e, entry) => store.addHistory(entry));
  ipcMain.handle('history:title', (_e, url, title) => store.updateHistoryTitle(url, title));
  ipcMain.handle('history:remove', (_e, id) => {
    store.removeHistory(id);
    return store.getHistory();
  });
  ipcMain.handle('history:clear', () => {
    store.clearHistory();
    return [];
  });

  /* passwords */
  ipcMain.handle('creds:list', () => store.listCredentials());  ipcMain.handle('creds:for-origin', (_e, origin) => store.credentialsForOrigin(origin));
  ipcMain.handle('creds:save', (_e, cred) => store.saveCredential(cred || {}));
  ipcMain.handle('creds:remove', (_e, id) => {
    store.removeCredential(id);
    return store.listCredentials();
  });
  ipcMain.handle('creds:reveal', (_e, id) => store.revealCredential(id));
  ipcMain.handle('creds:never-save', (_e, origin) => {
    store.neverSaveOrigin(origin);
    return true;
  });
  ipcMain.handle('creds:is-never', (_e, origin) => store.isNeverSaveOrigin(origin));

  /* bookmarks */
  ipcMain.handle('bookmarks:list', () => store.listBookmarks());
  ipcMain.handle('bookmarks:add', (_e, entry) => store.addBookmark(entry || {}));
  ipcMain.handle('bookmarks:remove', (_e, url) => store.removeBookmark(url));

  /* window controls */
  ipcMain.on('win:minimize', () => mainWindow && mainWindow.minimize());
  ipcMain.on('win:maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('win:close', () => mainWindow && mainWindow.close());
  ipcMain.handle('win:is-maximized', () => !!mainWindow && mainWindow.isMaximized());

  /**
   * A page asked to navigate itself (a "Sign in with Google" button, a form
   * submit that leaves the page). Routed to the renderer, which decides
   * same-tab vs new-tab according to the "Open links in a new tab" setting.
   */
  ipcMain.on('rechrome:navigate', (event, url, openInNewTab) => {
    const href = String(url || '');
    if (!/^https?:/i.test(href)) return;
    if (openInNewTab) {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('rechrome:open-tab', href);
      return;
    }
    // Same-tab: let the page that asked navigate itself.
    try {
      if (event.sender && !event.sender.isDestroyed()) event.sender.loadURL(href);
    } catch (_) {
      /* ignore */
    }
  });

  /* misc */
  ipcMain.handle('app:open-external', (_e, url) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });

  /**
   * Hand a page over to the real Google Chrome. Used for Google sign-in, which
   * refuses to run inside embedded/Electron browsers.
   *
   * This opens a focused app window in the user's normal Chrome profile — no
   * debug port, no separate profile, and nothing is copied between browsers,
   * because sharing Google session cookies gets both sides signed out.
   */
  ipcMain.handle('app:open-in-chrome', async (_e, url) => {
    if (!/^https?:/i.test(String(url || ''))) return { browser: 'none' };
    const chrome = findChrome();
    if (chrome) {
      try {
        const child = spawn(chrome, [`--app=${url}`], { detached: true, stdio: 'ignore' });
        child.on('error', (err) => console.error('[chrome] launch failed:', err.message));
        child.unref();
        return { browser: 'chrome' };
      } catch (err) {
        console.error('[chrome] launch failed:', err.message);
      }
    }
    await shell.openExternal(url);
    return { browser: 'default' };
  });

  /* -------------------------------------------------------------- CDP sync */

  /** Pull cookies for `urls` from real Chrome into the app's session. */
  ipcMain.handle('cdp:sync-from-chrome', async (_e, urls, where = 'default') => {
    const target = where === 'rechrome' ? session.fromPartition('persist:rechrome') : session.defaultSession;
    return { synced: await syncCookiesFromChrome(Array.isArray(urls) ? urls : [urls], target) };
  });

  /** Push cookies for `urls` from the app's session into real Chrome. */
  ipcMain.handle('cdp:sync-to-chrome', async (_e, urls, where = 'default') => {
    const source = where === 'rechrome' ? session.fromPartition('persist:rechrome') : session.defaultSession;
    return { synced: await syncCookiesToChrome(Array.isArray(urls) ? urls : [urls], source) };
  });

  /** Is a debug-enabled Chrome already running? Never launches one. */
  ipcMain.handle('cdp:status', async () => {
    const available = await cdp.probe();
    return { available, launched: false };
  });

  /**
   * Google sign-in helper, in two user-initiated steps:
   *   signin:status → is the helper Chrome window open?
   *   signin:open   → open the sign-in page in it (the window stays open)
   *   signin:sync   → copy its cookies into the app session, then close it
   * Nothing runs at startup and nothing is copied without the user asking.
   * The sync result also carries `returnTo`: the origin of the site the user
   * started the Google flow from, which the UI reloads afterwards.
   */
  ipcMain.handle('signin:status', async () => ({ windowOpen: await signInWindowOpen() }));

  ipcMain.handle('signin:open', async (_e, url) => {
    const target = /^https?:/i.test(String(url || '')) ? url : 'https://accounts.google.com/';
    try {
      return await openSignInWindow(target);
    } catch (err) {
      console.error('[signin] could not open the Chrome window:', err.message);
      return { ok: false, reason: err.message };
    }
  });

  ipcMain.handle('signin:sync', async () => {
    try {
      return await finishSignInSync();
    } catch (err) {
      console.error('[signin] sync failed:', err.message);
      return { ok: false, reason: err.message, synced: 0 };
    }
  });

  ipcMain.on('app:quit', () => app.quit());
  ipcMain.handle('app:version', () => app.getVersion());
}

/* ------------------------------------------------------------------- app */

/**
 * One ReChrome per profile: a second launch (double-click a file, click a link)
 * forwards its arguments to the running window instead of starting a rival
 * instance. Two instances sharing userData also fight over the cookie DB, which
 * corrupts syncs.
 */
const haveSingleInstance = app.requestSingleInstanceLock();
if (!haveSingleInstance) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    queueLaunchTargets(launchTargetsFromArgv(argv));
    focusMainWindow();
  });

  // macOS delivers documents through this event instead of argv.
  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    const target = launchTargetFromArg(filePath);
    if (target) queueLaunchTargets([target]);
  });
}

app.whenReady().then(() => {
  if (!haveSingleInstance) return;
  store = new Store();
  registerSessionHandlers();
  registerIpc();

  // Whatever the OS asked us to open before the window existed.
  pendingLaunchTargets = launchTargetsFromArgv(process.argv);

  // A <webview> that wants a popup (target=_blank, window.open) gets a new tab,
  // and a scripted popup gets a real child window so popup-based sign-in flows
  // can answer through window.opener. Only the latter needs `allowpopups` on
  // the webview element; see handleWindowOpen() for the split.
  // Keyboard shortcuts are captured for every webContents (UI + pages) so they
  // keep working while a page has focus.
  const wiredContents = new Set();
  app.on('web-contents-created', (_event, contents) => {
    if (!wiredContents.has(contents.id)) {
      wiredContents.add(contents.id);
      contents.on('before-input-event', handleShortcut);
    }
    contents.setWindowOpenHandler(handleWindowOpen);

    // Keep track of allowed popups: they must not outlive the main window.
    contents.on('did-create-window', (popup) => {
      popupWindows.add(popup);
      popup.on('closed', () => popupWindows.delete(popup));
    });

    // Plain left-clicks on links: Electron does not navigate webviews on its
    // own (a link click would spawn a window we then deny), which left links
    // dead unless the user ctrl+clicked. The page-facing preload intercepts
    // them: plain click navigates the current tab (or opens a new tab, per the
    // "Open links in a new tab" setting); ctrl/middle/shift clicks keep
    // Chromium's own behavior (new tab).
  });

  createWindow();

  // Nothing here launches Chrome. Earlier builds primed a CDP Chrome at startup
  // and re-synced cookies every minute, which started Chrome unasked and got the
  // user's Google session invalidated; both are gone. A debug-enabled Chrome is
  // only used if the user already runs one, or for the few seconds of a
  // user-initiated one-shot sync (which always kills the instance it spawned).

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (store) store.flush();
  cdp.stop();
  cdpSync.stop();
  if (!isMac) app.quit();
});

app.on('before-quit', () => {
  if (store) store.flush();
  cdp.stop();
  cdpSync.stop();
});
