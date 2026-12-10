'use strict';

/**
 * ReChrome renderer: tab strip, toolbar, omnibox with autofill suggestions,
 * internal pages (history / settings / passwords), password save bubble and
 * find-in-page. Talks to the main process through window.rechrome.
 */

const api = window.rechrome;

/* ------------------------------------------------------------- utilities */

const SVG_NS = 'http://www.w3.org/2000/svg';
const $ = (id) => document.getElementById(id);

function icon(name, cls = 'icon') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', cls);
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

/** Minimal hyperscript helper. */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else node.setAttribute(key, value);
  }
  for (const child of children.flat(3)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

const SEARCH_ENGINES = {
  google: { name: 'Google', url: 'https://www.google.com/search?q=%s' },
  duckduckgo: { name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=%s' },
  bing: { name: 'Bing', url: 'https://www.bing.com/search?q=%s' },
};

const INTERNAL_PAGES = {
  history: 'History',
  settings: 'Settings',
  passwords: 'Passwords',
  bookmarks: 'Bookmarks',
};

const DEFAULT_HOMEPAGE = 'https://www.google.com/';

const dom = {
  tabs: $('tabs'),
  newTab: $('new-tab-btn'),
  content: $('content'),
  webviews: $('webviews'),
  internal: $('internal'),
  omnibox: $('omnibox'),
  wrap: $('omnibox-wrap'),
  input: $('omnibox-input'),
  ghost: $('omnibox-ghost'),
  suggestions: $('suggestions'),
  security: $('security'),
  back: $('btn-back'),
  forward: $('btn-forward'),
  reload: $('btn-reload'),
  home: $('btn-home'),
  star: $('btn-star'),
  menuBtn: $('btn-menu'),
  menu: $('app-menu'),
  wcMin: $('wc-min'),
  wcMax: $('wc-max'),
  wcClose: $('wc-close'),
  bubble: $('save-bubble'),
  bubbleTitle: $('save-bubble-title'),
  bubbleText: $('save-bubble-text'),
  bubbleClose: $('save-bubble-close'),
  bubbleSave: $('save-confirm'),
  bubbleNever: $('save-never'),
  findBar: $('find-bar'),
  findInput: $('find-input'),
  findCount: $('find-count'),
  findPrev: $('find-prev'),
  findNext: $('find-next'),
  findClose: $('find-close'),
  toast: $('toast'),
  infobar: $('infobar'),
  infobarText: $('infobar-text'),
  infobarSync: $('infobar-sync'),
  infobarOpen: $('infobar-open'),
  infobarClose: $('infobar-close'),
};

const state = {
  settings: {
    homepage: DEFAULT_HOMEPAGE,
    searchEngine: 'google',
    theme: 'light',
    openInChrome: true,
    linkClickOpensNewTab: false,
    googleSignInViaChrome: true,
    allowPopups: true,
  },
  history: [],
  credentials: [],
  bookmarks: [],
  preloadUrl: '',
  encryptionAvailable: true,
  versions: {},
  platform: '',
  tabs: [],
  activeId: null,
  seq: 1,
  suggestItems: [],
  suggestIndex: -1,
  ghostValue: '',
  saveCandidate: null,
  find: { open: false, matches: 0 },
  ui: { historyQuery: '', revealed: new Set() },
  signInDismissed: new Set(),
  signInWindowOpen: false,
  signInStatusPending: false,
  googleSigninSites: new Map(), // origin -> { url, title }
};

const getTab = (id) => state.tabs.find((t) => t.id === id) || null;
const activeTab = () => getTab(state.activeId);

/* ------------------------------------------------------------------- urls */

function engine() {
  return SEARCH_ENGINES[state.settings.searchEngine] || SEARCH_ENGINES.google;
}

function searchUrl(query) {
  return engine().url.replace('%s', encodeURIComponent(query));
}

function homepageUrl() {
  const value = (state.settings.homepage || '').trim();
  const resolved = value ? resolveInput(value) : null;
  return resolved && resolved.url ? resolved.url : DEFAULT_HOMEPAGE;
}

function parseInternal(text) {
  const match = /^(?:rechrome|chrome):\/\/([a-z]+)/i.exec(String(text).trim());
  if (!match) return null;
  const key = match[1].toLowerCase();
  const alias = { password: 'passwords', setting: 'settings', bookmark: 'bookmarks' };
  const page = alias[key] || key;
  return Object.prototype.hasOwnProperty.call(INTERNAL_PAGES, page) ? page : null;
}

const URL_LIKE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)+(?::\d+)?(?:[/?#].*)?$/i;
const IP_LIKE = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:[/?#].*)?$/;

/** Turn whatever the user typed into {url} or {internal}. */
function resolveInput(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;

  const internal = parseInternal(text);
  if (internal) return { internal };

  if (/^(https?|file|data|about|blob):/i.test(text)) return { url: text };
  if (/^localhost(?::\d+)?(?:[/?#].*)?$/i.test(text)) return { url: `http://${text}` };
  if (IP_LIKE.test(text)) return { url: `http://${text}` };
  if (!/\s/.test(text) && URL_LIKE.test(text)) return { url: `https://${text}` };
  return { url: searchUrl(text) };
}

function prettyUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return url;
    const host = parsed.host;
    const path = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${host}${path}${parsed.search}${parsed.hash}`;
  } catch (_) {
    return url;
  }
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch (_) {
    return url;
  }
}

/** Compare-friendly URL: strips the root "/" so example.com and example.com/ match. */
function canonicalUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.pathname === '/' && !parsed.search && !parsed.hash) return parsed.origin;
    return parsed.href;
  } catch (_) {
    return String(url || '');
  }
}

function displayUrlFor(tab) {
  if (!tab) return '';
  if (tab.kind === 'internal') return `rechrome://${tab.internal}`;
  return prettyUrl(tab.url || '');
}

function internalTitle(page) {
  return INTERNAL_PAGES[page] || 'Internal page';
}

function internalUrl(page) {
  return `rechrome://${page}`;
}

/* ---------------------------------------------------------------- toasts */

let toastTimer = null;
function toast(message) {
  dom.toast.textContent = message;
  dom.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom.toast.hidden = true;
  }, 2600);
}

/* ------------------------------------------------------------------ tabs */

function createTab(target, options = {}) {
  const internal = options.internal || null;
  const url = options.url || target || homepageUrl();
  const tab = {
    id: `tab-${state.seq++}`,
    kind: internal ? 'internal' : 'web',
    internal,
    url: internal ? internalUrl(internal) : url,
    title: internal ? internalTitle(internal) : 'Loading…',
    favicon: '',
    loading: false,
    canBack: false,
    canForward: false,
    error: null,
    webview: null,
    errorEl: null,
    autofilledFor: '',
    el: null,
  };

  state.tabs.push(tab);
  buildTabElement(tab);

  if (tab.kind === 'web') {
    buildWebview(tab, tab.url);
    if (/^https?:/i.test(tab.url)) recordVisit(tab.url, tab.url, '');
  }

  if (options.activate !== false) activateTab(tab.id);
  else syncTab(tab);

  return tab;
}

function buildTabElement(tab) {
  const favicon = h('div', { class: 'tab-favicon' }, icon('globe'));
  const title = h('div', { class: 'tab-title', text: tab.title });
  const close = h('button', { class: 'tab-close', title: 'Close tab', 'aria-label': 'Close tab' }, icon('close'));
  const root = h('div', { class: 'tab', 'data-id': tab.id, title: tab.title }, favicon, title, close);

  root.addEventListener('mousedown', (event) => {
    if (event.button !== 0) return;
    if (event.target.closest('.tab-close')) return;
    activateTab(tab.id);
    if (tab.webview) setTimeout(() => tab.webview.focus(), 0);
  });
  root.addEventListener('auxclick', (event) => {
    if (event.button === 1) {
      event.preventDefault();
      closeTab(tab.id);
    }
  });
  close.addEventListener('mousedown', (event) => event.stopPropagation());
  close.addEventListener('click', (event) => {
    event.stopPropagation();
    closeTab(tab.id);
  });

  tab.el = { root, favicon, title, close };
  dom.tabs.append(root);
}

function syncTab(tab) {
  if (!tab.el) return;
  const { root, favicon, title } = tab.el;
  root.title = tab.title || tab.url;
  title.textContent = tab.title || prettyUrl(tab.url) || 'New tab';
  root.classList.toggle('loading', !!tab.loading);

  if (tab.loading) {
    if (!favicon.querySelector('.spinner')) favicon.replaceChildren(h('div', { class: 'spinner' }));
    tab.el.faviconUrl = null;
    return;
  }

  if (tab.el.faviconUrl !== tab.favicon) {
    tab.el.faviconUrl = tab.favicon;
    favicon.replaceChildren();
    if (tab.favicon && /^https?:|^data:/i.test(tab.favicon)) {
      const img = h('img', { src: tab.favicon, alt: '' });
      img.addEventListener('error', () => favicon.replaceChildren(icon('globe')));
      favicon.append(img);
    } else if (tab.kind === 'internal') {
      const pageIcon = { settings: 'settings', passwords: 'key', bookmarks: 'star', history: 'history' };
      favicon.append(icon(pageIcon[tab.internal] || 'history'));
    } else {
      favicon.append(icon('globe'));
    }
  }
}

function activateTab(id) {
  const tab = getTab(id);
  if (!tab) return;
  state.activeId = id;

  for (const other of state.tabs) {
    const isActive = other.id === id;
    other.el.root.classList.toggle('active', isActive);
    if (other.webview) other.webview.classList.toggle('active', isActive);
    if (other.errorEl) other.errorEl.classList.toggle('active', isActive && !!other.error);
  }

  const isInternal = tab.kind === 'internal';
  dom.internal.hidden = !isInternal;
  if (isInternal) renderInternal(tab);

  closeSuggestions();
  hideFindBar();
  updateToolbar();
  updateOmnibox(true);
  updateSignInBar(tab);
  updateWindowTitle();
}

function closeTab(id) {
  const index = state.tabs.findIndex((t) => t.id === id);
  if (index === -1) return;
  const [tab] = state.tabs.splice(index, 1);

  if (tab.webview) {
    try {
      tab.webview.remove();
    } catch (_) {
      /* already gone */
    }
  }
  if (tab.errorEl) tab.errorEl.remove();
  if (tab.el) tab.el.root.remove();

  if (state.activeId === id) {
    const next = state.tabs[index] || state.tabs[index - 1] || null;
    if (next) activateTab(next.id);
    else {
      state.activeId = null;
      createTab(homepageUrl());
    }
  }
  if (!state.tabs.length) createTab(homepageUrl());
}

/* --------------------------------------------------------------- webview */

function buildWebview(tab, url) {
  const wv = document.createElement('webview');
  wv.className = 'webview';
  wv.setAttribute('partition', 'persist:rechrome');
  // Without this the guest cannot call window.open at all, which is what left
  // popup-based sign-in ("Login window blocked... allow popups") stuck. The main
  // process still decides what a popup becomes, and drops it when the
  // "Allow popups" setting is off.
  wv.setAttribute('allowpopups', '');
  if (state.preloadUrl) wv.setAttribute('preload', state.preloadUrl);
  wv.setAttribute('src', url);
  wv.dataset.tab = tab.id;
  dom.webviews.append(wv);
  tab.webview = wv;
  attachWebviewEvents(tab);
  if (state.activeId === tab.id) wv.classList.add('active');
  return wv;
}

function destroyWebview(tab) {
  if (tab.webview) {
    try {
      tab.webview.remove();
    } catch (_) {
      /* ignore */
    }
    tab.webview = null;
  }
  if (tab.errorEl) {
    tab.errorEl.remove();
    tab.errorEl = null;
  }
  tab.error = null;
}

function attachWebviewEvents(tab) {
  const wv = tab.webview;

  wv.addEventListener('dom-ready', () => {
    if (state.activeId === tab.id) updateToolbar();
  });

  wv.addEventListener('did-start-loading', () => {
    tab.loading = true;
    syncTab(tab);
    if (state.activeId === tab.id) updateToolbar();
  });

  wv.addEventListener('did-stop-loading', () => {
    tab.loading = false;
    syncTab(tab);
    if (state.activeId === tab.id) {
      updateToolbar();
      updateNavButtons(tab);
    }
  });

  wv.addEventListener('page-title-updated', (event) => {
    tab.title = event.title || tab.url;
    syncTab(tab);
    if (state.activeId === tab.id) updateWindowTitle();
    if (/^https?:/i.test(tab.url)) api.history.setTitle(tab.url, tab.title);
    const entry = state.history.find((row) => row.url === tab.url);
    if (entry) entry.title = tab.title;
  });

  wv.addEventListener('page-favicon-updated', (event) => {
    const next = (event.favicons || [])[0] || '';
    if (next && next !== tab.favicon) {
      tab.favicon = next;
      tab.el.faviconUrl = null;
      syncTab(tab);
      const entry = state.history.find((row) => row.url === tab.url);
      if (entry) entry.favicon = next;
    }
  });

  wv.addEventListener('did-navigate', (event) => {
    tab.url = event.url;
    tab.autofilledFor = '';
    clearError(tab);
    if (/^https?:/i.test(event.url)) recordVisit(event.url, event.url, tab.favicon || '');
    if (state.activeId === tab.id) {
      updateOmnibox();
      updateToolbar();
      updateNavButtons(tab);
      updateSignInBar(tab);
    }
  });

  wv.addEventListener('did-navigate-in-page', (event) => {
    if (!event.isMainFrame) return;
    tab.url = event.url;
    if (state.activeId === tab.id) {
      updateOmnibox();
      updateSignInBar(tab);
    }
  });

  wv.addEventListener('did-fail-load', (event) => {
    if (event.errorCode === -3 || !event.isMainFrame) return; // user aborted
    showError(tab, { url: event.validatedURL || tab.url, description: event.errorDescription, code: event.errorCode });
  });

  wv.addEventListener('found-in-page', (event) => {
    const result = event.result || {};
    state.find.matches = result.matches || 0;
    dom.findCount.textContent = `${result.activeMatchOrdinal || 0}/${result.matches || 0}`;
    if (!result.matches) dom.findCount.textContent = '0/0';
  });

  wv.addEventListener('ipc-message', (event) => {
    if (event.channel !== 'rechrome:ipc') return;
    handlePageMessage(tab, event.args[0]);
  });

  wv.addEventListener('render-process-gone', () => {
    showError(tab, { url: tab.url, description: 'The page stopped responding.', code: 0 });
  });

  wv.addEventListener('crash', () => {
    showError(tab, { url: tab.url, description: 'The page crashed.', code: 0 });
  });
}

function updateNavButtons(tab) {
  if (!tab || !tab.webview) {
    dom.back.disabled = true;
    dom.forward.disabled = true;
    return;
  }
  try {
    dom.back.disabled = !tab.webview.canGoBack();
    dom.forward.disabled = !tab.webview.canGoForward();
  } catch (_) {
    dom.back.disabled = true;
    dom.forward.disabled = true;
  }
}

/* ----------------------------------------------------------------- errors */

function showError(tab, info) {
  tab.error = info;
  if (!tab.errorEl) {
    tab.errorEl = h('div', { class: 'error-page' });
    dom.webviews.append(tab.errorEl);
  }
  const retry = h(
    'button',
    {
      class: 'btn filled',
      onclick: () => {
        clearError(tab);
        if (tab.webview) tab.webview.loadURL(info.url);
      },
    },
    'Reload'
  );
  const home = h(
    'button',
    {
      class: 'btn outlined',
      onclick: () => {
        openInTab(tab, { url: homepageUrl() });
      },
    },
    'Go to homepage'
  );

  tab.errorEl.replaceChildren(
    h(
      'div',
      { class: 'error-card' },
      icon('info'),
      h('h1', { class: 'error-title', text: 'This page could not be loaded' }),
      h('p', { class: 'error-text', text: `${info.description || 'Unknown error'} (${info.code}) · ${prettyUrl(info.url)}` }),
      h('div', { style: 'display:flex;gap:8px;justify-content:center' }, retry, home)
    )
  );
  tab.errorEl.classList.toggle('active', state.activeId === tab.id);
  tab.title = 'Page not available';
  syncTab(tab);
}

function clearError(tab) {
  tab.error = null;
  if (tab.errorEl) {
    tab.errorEl.classList.remove('active');
    tab.errorEl.remove();
    tab.errorEl = null;
  }
}

/* --------------------------------------------------------------- history */

async function recordVisit(url, title, favicon) {
  if (!/^https?:/i.test(url)) return;
  try {
    const saved = await api.history.add({ url, title, favicon });
    if (!saved) return;
    state.history = [saved, ...state.history.filter((row) => row.id !== saved.id)].slice(0, 5000);
  } catch (err) {
    console.error('history add failed', err);
  }
}

/* ------------------------------------------------- Google sign-in handoff */

// Google refuses account sign-in from Electron-based browsers, so those pages
// get a one-click hand-off to the real Chrome instead of a dead end.
const GOOGLE_SIGNIN = /^https?:\/\/accounts\.(google|youtube)\.com\//i;

function signInBarKey(tab) {
  return `${tab.id}|${tab.url}`;
}

function updateSignInBar(tab = activeTab()) {
  // Trust the main process about whether the helper Chrome is still around.
  if (!state.signInStatusPending && !state.signInWindowOpen) {
    state.signInStatusPending = true;
    api
      .signinStatus()
      .then((status) => {
        state.signInWindowOpen = !!(status && status.windowOpen);
      })
      .catch(() => {})
      .finally(() => {
        state.signInStatusPending = false;
        if (!dom.infobar.hidden) applySignInBarLabels();
      });
  }

  const googlePage = !!tab && tab.kind === 'web' && GOOGLE_SIGNIN.test(tab.url || '');
  // Third-party sites that render a Google sign-in button get the same bar:
  // the helper Chrome opens the Google page and ReChrome returns to the site
  // with the session afterwards.
  const thirdParty =
    !!tab &&
    tab.kind === 'web' &&
    !googlePage &&
    state.settings.googleSignInViaChrome !== false &&
    state.googleSigninSites.has(canonicalSiteKey(tab.url));

  const show =
    !!tab &&
    tab.kind === 'web' &&
    (googlePage || thirdParty) &&
    state.settings.openInChrome !== false &&
    !state.signInDismissed.has(signInBarKey(tab));

  dom.infobar.hidden = !show;
  if (!show) return;

  applySignInBarLabels();
}

/** Wording depends on whether the helper window is already open. */
function applySignInBarLabels() {
  const tab = activeTab();
  const onGooglePage = tab && GOOGLE_SIGNIN.test(tab.url || '');
  dom.infobarText.textContent = state.signInWindowOpen
    ? 'Sign in the Chrome window, then click Finish sign-in — ReChrome takes the session over and returns you here.'
    : onGooglePage
      ? 'Google blocks sign-in in this browser. Sign in through a Chrome window, then finish here to use the session in ReChrome.'
      : 'This site offers Google sign-in, which ReChrome cannot complete itself. Sign in through a Chrome window, then finish here — the site will work in ReChrome afterwards.';
  dom.infobarSync.textContent = state.signInWindowOpen ? 'Finish sign-in' : 'Sign in here';
}

function dismissSignInBar() {
  const tab = activeTab();
  if (tab) state.signInDismissed.add(signInBarKey(tab));
  dom.infobar.hidden = true;
}

async function openInChrome(url) {
  if (!url) return;
  const result = await api.openInChrome(url);
  if (result.browser === 'chrome') toast('Opened in Google Chrome');
  else if (result.browser === 'default') toast('Opened in your default browser');
}

/**
 * Google sign-in helper, two clicks:
 *   1. "Sign in here"  → opens the sign-in page in a helper Chrome that stays
 *      open. The user signs in there at their own pace.
 *   2. "Finish sign-in" → copies those cookies into ReChrome, reloads the tab
 *      and closes the helper window.
 *
 * `googleUrl` defaults to the current tab's URL; it may be the button URL of a
 * third-party "Sign in with Google" flow, which the helper Chrome opens where
 * the user was. The main process remembers the origin of the Google sign-in
 * page and reopens the originating third-party tab after a successful sync.
 */
async function signInHere(googleUrl) {
  const syncBtn = dom.infobarSync;
  const tab = activeTab();
  const url =
    googleUrl ||
    (tab && /^https?:/i.test(tab.url || '') ? tab.url : 'https://accounts.google.com/');

  syncBtn.disabled = true;
  const label = syncBtn.textContent;
  syncBtn.textContent = state.signInWindowOpen ? 'Finishing…' : 'Opening…';
  try {
    if (state.signInWindowOpen) {
      const result = await api.signinSync();
      if (result && result.ok && result.signedIn) {
        state.signInWindowOpen = false;
        dismissSignInBar();
        // Back to the site the Google flow started from (third-party "Sign in
        // with Google" or a plain Google page), reloaded so it picks up the
        // session; otherwise just refresh whatever tab we are on.
        const returnTo = result.returnTo;
        let landed = false;
        if (returnTo && /^https?:/i.test(returnTo)) {
          for (const candidate of state.tabs) {
            if (candidate.kind !== 'web') continue;
            if (canonicalSiteKey(candidate.url) === canonicalSiteKey(returnTo)) {
              if (candidate.webview) candidate.webview.reload();
              landed = true;
              break;
            }
          }
          if (!landed) openLaunchTarget(returnTo);
        }
        if (!landed && tab && tab.webview) tab.webview.reload();
        toast(`Signed in — ${result.synced} Google cookies copied from Chrome`);
      } else if (result && result.ok) {
        toast('Not signed in yet — finish signing in the Chrome window, then click again');
      } else {
        toast('Sign-in sync failed');
      }
    } else {
      const result = await api.signinOpen(url);
      if (result && result.ok) {
        state.signInWindowOpen = true;
        toast('Sign in the Chrome window, then click Finish sign-in');
      } else {
        toast('Could not open Google Chrome');
      }
    }
  } catch (err) {
    console.error('sign-in helper failed', err);
    toast('Sign-in helper failed');
  } finally {
    syncBtn.disabled = false;
    syncBtn.textContent = state.signInWindowOpen ? 'Finish sign-in' : label;
    updateSignInBar();
  }
}

/**
 * Start the Google session helper from anywhere (the ⋮ menu): open the sign-in
 * page in the helper Chrome and, when it succeeds, return the user to the
 * third-party site that offered "Sign in with Google".
 */
async function signInViaChrome(googleUrl) {
  if (!state.settings.googleSignInViaChrome) {
    toast('Sign in through Chrome is off in Settings');
    return;
  }
  const result = await api.signinOpen(googleUrl || 'https://accounts.google.com/');
  if (result && result.ok) {
    state.signInWindowOpen = true;
    toast('Sign in the Chrome window — ReChrome finishes the sign-in for you');
  } else {
    toast('Could not open Google Chrome');
  }
}

/* ---------------------------------------------------- Google sign-in menu */

/**
 * The ⋮ menu grows a "Sign in with Google on <site>" entry for every open tab
 * whose page rendered a Google sign-in button (plus the last such site seen
 * in this session). Choosing one opens the sign-in helper Chrome at that
 * button's URL; after the session sync ReChrome returns to the site.
 */
function refreshGoogleSigninMenu() {
  const host = dom.menu.querySelector('.google-signin-host');
  if (!host) return;

  const entries = [];
  const seen = new Set();
  for (const tab of state.tabs) {
    if (tab.kind !== 'web') continue;
    const site = state.googleSigninSites.get(canonicalSiteKey(tab.url));
    if (!site || seen.has(site.origin)) continue;
    seen.add(site.origin);
    entries.push(site);
  }

  const last = state.lastGoogleSignin;
  if (last && last.origin && !seen.has(last.origin)) entries.unshift(last);

  host.replaceChildren();
  if (!entries.length) {
    host.hidden = true;
    return;
  }

  const sep = h('div', { class: 'menu-separator' });
  host.append(sep);
  for (const entry of entries.slice(0, 5)) {
    const item = h('button', { class: 'menu-item', title: entry.title || entry.origin });
    item.append(icon('globe'), `Sign in with Google on ${entry.title || hostOf(entry.url || entry.origin)}`);
    item.addEventListener('click', () => {
      toggleMenu(false);
      signInViaChrome(entry.url);
    });
    host.append(item);
  }
  host.hidden = false;
}

/** Origin part of a URL, for matching remembered sites against open tabs. */
function canonicalSiteKey(url) {
  try {
    return new URL(url).origin;
  } catch (_) {
    return String(url || '');
  }
}

/* --------------------------------------------------------------- toolbar */

function updateToolbar() {
  const tab = activeTab();
  updateNavButtons(tab);

  dom.reload.replaceChildren(icon(tab && tab.loading ? 'close' : 'reload'));
  dom.reload.title = tab && tab.loading ? 'Stop loading' : 'Reload (Ctrl+R)';

  const isWeb = tab && tab.kind === 'web';
  dom.star.disabled = !isWeb;
  const marked = isWeb && state.bookmarks.some((b) => canonicalUrl(b.url) === canonicalUrl(tab.url));
  dom.star.classList.toggle('marked', marked);
  dom.star.title = marked ? 'Remove bookmark' : 'Bookmark this page';

  dom.security.replaceChildren(icon(isWeb && /^http:/i.test(tab.url) ? 'info' : 'lock'));
  dom.security.classList.toggle('insecure', isWeb && /^http:/i.test(tab.url));
  if (!isWeb) dom.security.replaceChildren(icon('info'));
  dom.security.title = !isWeb
    ? 'ReChrome page'
    : /^https:/i.test(tab.url)
      ? 'Connection is secure'
      : 'Not secure — this site uses plain HTTP';

  dom.input.placeholder = `Search ${engine().name} or type a URL`;
}

function updateOmnibox(force = false) {
  const value = displayUrlFor(activeTab());
  if (!force && document.activeElement === dom.input) return;
  dom.input.value = value;
  clearGhost();
}

function updateWindowTitle() {
  const tab = activeTab();
  document.title = tab ? `${tab.title || 'Tab'} - ReChrome` : 'ReChrome';
}

/* -------------------------------------------------------------- navigate */

function openInTab(tab, resolved) {
  if (!tab || !resolved) return;

  if (resolved.internal) {
    destroyWebview(tab);
    tab.kind = 'internal';
    tab.internal = resolved.internal;
    tab.url = internalUrl(resolved.internal);
    tab.title = internalTitle(resolved.internal);
    tab.favicon = '';
    tab.loading = false;
    tab.el.faviconUrl = null;
    syncTab(tab);
    if (state.activeId === tab.id) activateTab(tab.id);
    return;
  }

  const url = resolved.url;
  if (tab.kind === 'internal') {
    tab.kind = 'web';
    tab.internal = null;
    tab.url = url;
    tab.title = 'Loading…';
    tab.favicon = '';
    tab.el.faviconUrl = null;
    buildWebview(tab, url);
    state.activeId = tab.id;
    syncTab(tab);
    activateTab(tab.id);
    recordVisit(url, url, '');
    return;
  }

  tab.url = url;
  tab.title = url;
  tab.error = null;
  if (tab.webview) tab.webview.loadURL(url);
  if (state.activeId === tab.id) {
    updateOmnibox(true);
    updateToolbar();
  }
  syncTab(tab);
  recordVisit(url, url, '');
}

function goActive(resolved) {
  const tab = activeTab();
  if (tab) openInTab(tab, resolved);
}

/* ----------------------------------------------- files and links from the OS */

/**
 * Open something handed to us from outside the UI — a file path, a link, or a
 * rechrome:// page from the command line or a second instance. Goes through
 * resolveInput so the same rules apply as when the user types it.
 */
function openLaunchTarget(raw, options = {}) {
  const resolved = resolveInput(raw);
  if (!resolved) return null;
  if (resolved.internal) return createTab(null, { internal: resolved.internal, activate: options.activate });
  return createTab(resolved.url, { activate: options.activate });
}

function navigateFromOmnibox(raw) {
  const resolved = resolveInput(raw);
  if (resolved) goActive(resolved);
  dom.input.blur();
}

/* -------------------------------------------------------------- omnibox UI */

function updateGhost() {
  clearGhost();
  if (document.activeElement !== dom.input) return;
  const typed = dom.input.value;
  if (!typed.trim()) return;

  const suggestion = state.suggestItems.find((item) => item.type === 'history');
  if (!suggestion) return;
  const completion = prettyUrl(suggestion.url);
  const typedLower = typed.trim().toLowerCase();
  if (!completion.toLowerCase().startsWith(typedLower) || completion.length <= typed.length) return;

  const remainder = completion.slice(typed.trim().length);
  dom.ghost.replaceChildren(
    h('span', { class: 'typed', text: typed }),
    h('span', { text: remainder })
  );
  dom.ghost.style.transform = `translateX(${-dom.input.scrollLeft}px)`;
  state.ghostValue = typed.trim() + remainder;
}

function clearGhost() {
  state.ghostValue = '';
  dom.ghost.replaceChildren();
  dom.ghost.style.transform = 'none';
}

function computeSuggestions(query) {
  const text = query.trim();
  const items = [];

  if (!text) {
    for (const entry of state.history.slice(0, 6)) {
      items.push({ type: 'history', title: entry.title || prettyUrl(entry.url), url: entry.url });
    }
    return items;
  }

  const lower = text.toLowerCase();
  const scored = [];
  const seen = new Set();

  for (const entry of state.history) {
    if (seen.has(entry.url)) continue;
    const url = entry.url.toLowerCase();
    const title = (entry.title || '').toLowerCase();
    const host = hostOf(entry.url).toLowerCase();
    let score = -1;
    if (host.startsWith(lower)) score = 120;
    else if (url.startsWith(lower)) score = 110;
    else if (host.includes(lower)) score = 80;
    else if (title.startsWith(lower)) score = 70;
    else if (url.includes(lower)) score = 60;
    else if (title.includes(lower)) score = 40;
    if (score < 0) continue;
    score += Math.min(entry.visits || 1, 8) * 2;
    score -= Math.min((Date.now() - entry.time) / 86400000, 60) * 0.4;
    scored.push({ entry, score });
    seen.add(entry.url);
  }

  scored.sort((a, b) => b.score - a.score);
  for (const { entry } of scored.slice(0, 8)) {
    items.push({ type: 'history', title: entry.title || prettyUrl(entry.url), url: entry.url });
  }

  const bookmark = state.bookmarks.find((b) => b.url.toLowerCase().includes(lower));
  if (bookmark && !seen.has(bookmark.url)) {
    items.push({ type: 'bookmark', title: bookmark.title || prettyUrl(bookmark.url), url: bookmark.url });
  }

  items.push({ type: 'search', query: text });
  return items;
}

function highlight(text, query) {
  const fragment = document.createDocumentFragment();
  const lower = text.toLowerCase();
  const needle = query.trim().toLowerCase();
  const index = needle ? lower.indexOf(needle) : -1;
  if (index === -1) {
    fragment.append(document.createTextNode(text));
    return fragment;
  }
  fragment.append(document.createTextNode(text.slice(0, index)));
  fragment.append(h('b', { text: text.slice(index, index + needle.length) }));
  fragment.append(document.createTextNode(text.slice(index + needle.length)));
  return fragment;
}

function renderSuggestions() {
  const query = dom.input.value;
  state.suggestItems = computeSuggestions(query);
  state.suggestIndex = -1;

  if (!state.suggestItems.length) {
    closeSuggestions();
    return;
  }

  dom.suggestions.replaceChildren(
    ...state.suggestItems.map((item, index) => {
      const parts = [];
      if (item.type === 'search') {
        parts.push(
          h('div', { class: 's-icon' }, icon('search')),
          h('div', { class: 's-text' }, h('span', {}, highlight(`${item.query}`, query) ), ' — ', h('span', { class: 's-hint', text: `search with ${engine().name}` }))
        );
      } else {
        parts.push(
          h('div', { class: 's-icon' }, icon(item.type === 'bookmark' ? 'star' : 'history')),
          h(
            'div',
            { class: 's-text' },
            h('span', { class: 's-title' }, highlight(item.title || prettyUrl(item.url), query)),
            h('span', { class: 's-url', text: prettyUrl(item.url) })
          )
        );
      }
      const row = h('div', { class: 'suggestion', 'data-index': String(index) }, ...parts);
      row.addEventListener('mousedown', (event) => event.preventDefault());
      row.addEventListener('click', () => chooseSuggestion(item));
      row.addEventListener('mouseenter', () => setSuggestionIndex(index, false));
      return row;
    })
  );
  dom.suggestions.hidden = false;
  updateGhost();
}

function setSuggestionIndex(index, scroll = true) {
  state.suggestIndex = index;
  const rows = [...dom.suggestions.children];
  rows.forEach((row, i) => row.classList.toggle('selected', i === index));
  if (scroll && rows[index]) rows[index].scrollIntoView({ block: 'nearest' });
}

function closeSuggestions() {
  dom.suggestions.hidden = true;
  state.suggestIndex = -1;
  clearGhost();
}

function chooseSuggestion(item) {
  if (!item) return;
  closeSuggestions();
  if (item.type === 'search') goActive({ url: searchUrl(item.query) });
  else goActive({ url: item.url });
  dom.input.blur();
}

function onOmniboxKey(event) {
  if (event.key === 'Enter') {
    event.preventDefault();
    const selected = state.suggestItems[state.suggestIndex];
    if (selected && state.suggestIndex >= 0) chooseSuggestion(selected);
    else navigateFromOmnibox(dom.input.value);
    return;
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    if (dom.suggestions.hidden) renderSuggestions();
    const next = Math.min(state.suggestIndex + 1, state.suggestItems.length - 1);
    setSuggestionIndex(next);
    updateGhost();
    return;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    const next = Math.max(state.suggestIndex - 1, -1);
    setSuggestionIndex(next);
    updateGhost();
    return;
  }
  if (event.key === 'Tab' && state.ghostValue) {
    event.preventDefault();
    dom.input.value = prettyUrl(state.ghostValue);
    renderSuggestions();
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    closeSuggestions();
    dom.input.value = displayUrlFor(activeTab());
    dom.input.blur();
  }
}

/* ------------------------------------------------------------- internal UI */

function renderInternal(tab) {
  if (!tab || tab.kind !== 'internal') return;
  dom.internal.hidden = false;

  const renderers = {
    history: renderHistoryPage,
    settings: renderSettingsPage,
    passwords: renderPasswordsPage,
    bookmarks: renderBookmarksPage,
  };
  const renderer = renderers[tab.internal];
  dom.internal.replaceChildren(renderer ? renderer() : h('div', { class: 'empty', text: 'Not found' }));
  dom.internal.scrollTop = 0;
}

function pageHeader(title, subtitle, actions = []) {
  return h(
    'div',
    { class: 'page-head' },
    h('div', {}, h('h1', { class: 'page-title', text: title }), subtitle ? h('p', { class: 'page-sub', text: subtitle }) : null),
    actions.length ? h('div', { style: 'display:flex;gap:8px;align-items:center' }, ...actions) : null
  );
}

function faviconBadge(entry) {
  if (entry.favicon && /^https?:|^data:/i.test(entry.favicon)) {
    const img = h('img', { src: entry.favicon, alt: '' });
    img.addEventListener('error', () => {
      img.replaceWith(document.createTextNode((entry.title || hostOf(entry.url) || '?').trim().charAt(0).toUpperCase()));
    });
    return h('div', { class: 'badge' }, img);
  }
  const letter = (entry.title || hostOf(entry.url) || '?').trim().charAt(0).toUpperCase();
  return h('div', { class: 'badge' }, h('span', { class: 'mono', text: letter }));
}

function timeLabel(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function dayKey(timestamp) {
  const date = new Date(timestamp);
  return date.toDateString();
}

function dayLabel(timestamp) {
  const date = new Date(timestamp);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Today';
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return date.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}

/* --------------------------------------------------------------- history */

function openEntry(url) {
  goActive({ url });
}

function renderHistoryPage() {
  const page = h('div', { class: 'page' });

  const clearAll = () => {
    if (!state.history.length) return;
    if (!window.confirm('Clear all browsing history? This cannot be undone.')) return;
    api.history.clear().then(() => {
      state.history = [];
      toast('Browsing history cleared');
      renderInternal(activeTab());
    });
  };

  const searchInput = h('input', {
    type: 'text',
    placeholder: 'Search your history',
    value: state.ui.historyQuery,
    spellcheck: 'false',
  });

  const list = h('div', { class: 'history-list' });

  const paint = () => {
    const query = state.ui.historyQuery.trim().toLowerCase();
    const rows = query
      ? state.history.filter((entry) => entry.url.toLowerCase().includes(query) || (entry.title || '').toLowerCase().includes(query))
      : state.history.slice();

    if (!rows.length) {
      list.replaceChildren(
        h('div', { class: 'empty' }, icon('history'), h('div', { text: query ? 'No history entries match your search.' : 'Pages you visit will appear here.' }))
      );
      return;
    }

    const groups = new Map();
    for (const entry of rows) {
      const key = dayKey(entry.time);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    }

    const nodes = [];
    for (const entries of groups.values()) {
      const group = h(
        'div',
        { class: 'day' },
        h('div', { class: 'day-label' }, h('span', { text: dayLabel(entries[0].time) }), h('span', { text: `${entries.length} ${entries.length === 1 ? 'page' : 'pages'}` }))
      );

      for (const entry of entries) {
        const row = h(
          'div',
          { class: 'row', title: entry.url },
          faviconBadge(entry),
          h('div', { class: 'row-main' }, h('div', { class: 'row-title', text: entry.title || prettyUrl(entry.url) }), h('div', { class: 'row-sub', text: prettyUrl(entry.url) })),
          h('div', { class: 'row-meta', text: timeLabel(entry.time) }),
          h(
            'div',
            { class: 'row-actions' },
            h(
              'button',
              { class: 'icon-btn', title: 'Open in new tab', onclick: (event) => { event.stopPropagation(); createTab(entry.url); } },
              icon('plus')
            ),
            h(
              'button',
              {
                class: 'icon-btn danger',
                title: 'Remove from history',
                onclick: (event) => {
                  event.stopPropagation();
                  api.history.remove(entry.id).then((history) => {
                    state.history = history;
                    paint();
                  });
                },
              },
              icon('trash')
            )
          )
        );
        row.addEventListener('click', () => openEntry(entry.url));
        group.append(row);
      }
      nodes.push(group);
    }
    list.replaceChildren(...nodes);
  };

  searchInput.addEventListener('input', () => {
    state.ui.historyQuery = searchInput.value;
    paint();
  });

  page.append(
    pageHeader('History', `${state.history.length} ${state.history.length === 1 ? 'page' : 'pages'} recorded`, [
      h('button', { class: 'btn plain destructive', onclick: clearAll }, icon('trash'), 'Clear all'),
    ]),
    h('div', { class: 'field', style: 'margin-bottom:18px' }, icon('search'), searchInput),
    list
  );

  paint();
  return page;
}

/* -------------------------------------------------------------- bookmarks */

function renderBookmarksPage() {
  const page = h('div', { class: 'page' });
  const list = h('div');

  if (!state.bookmarks.length) {
    list.append(
      h('div', { class: 'empty' }, icon('star'), h('div', { text: 'Bookmark pages with the star in the address bar.' }))
    );
  } else {
    for (const entry of state.bookmarks) {
      const row = h(
        'div',
        { class: 'row', title: entry.url },
        faviconBadge(entry),
        h('div', { class: 'row-main' }, h('div', { class: 'row-title', text: entry.title || prettyUrl(entry.url) }), h('div', { class: 'row-sub', text: prettyUrl(entry.url) })),
        h(
          'div',
          { class: 'row-actions' },
          h('button', { class: 'icon-btn danger', title: 'Remove bookmark', onclick: (event) => { event.stopPropagation(); toggleBookmark(entry.url, entry.title, entry.favicon, true); renderInternal(activeTab()); } }, icon('trash'))
        )
      );
      row.addEventListener('click', () => openEntry(entry.url));
      list.append(row);
    }
  }

  page.append(pageHeader('Bookmarks', `${state.bookmarks.length} saved`), list);
  return page;
}

async function toggleBookmark(url, title, favicon, forceRemove = false) {
  if (!/^https?:/i.test(url || '')) return;
  const key = canonicalUrl(url);
  const existing = state.bookmarks.find((b) => canonicalUrl(b.url) === key);

  if (existing || forceRemove) {
    if (!existing) return;
    await api.bookmarks.remove(existing.url);
    state.bookmarks = state.bookmarks.filter((b) => canonicalUrl(b.url) !== key);
    toast('Bookmark removed');
  } else {
    const entry = {
      url: key,
      title: title && title !== 'Loading…' ? title : prettyUrl(url),
      favicon: favicon || '',
    };
    await api.bookmarks.add(entry);
    state.bookmarks = [entry, ...state.bookmarks.filter((b) => canonicalUrl(b.url) !== key)];
    toast('Bookmark added');
  }
  updateToolbar();
}

/* -------------------------------------------------------------- passwords */

function renderPasswordsPage() {
  const page = h('div', { class: 'page' });
  const list = h('div');

  const saveToggle = h('div', {
    class: `switch ${state.settings.savePasswords ? 'on' : ''}`,
    role: 'switch',
    tabindex: '0',
    title: 'Toggle password saving',
  });
  const toggleSave = async () => {
    state.settings = await api.settings.update({ savePasswords: !state.settings.savePasswords });
    hideSaveBubble();
    renderInternal(activeTab());
  };
  saveToggle.addEventListener('click', toggleSave);
  saveToggle.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      toggleSave();
    }
  });

  if (!state.credentials.length) {
    list.append(
      h('div', { class: 'empty' }, icon('key'), h('div', { text: 'No saved passwords yet.' }), h('div', { style: 'margin-top:6px;font-size:12px', text: 'Sign in somewhere and choose “Save” when ReChrome offers to store the password.' }))
    );
  } else {
    const groups = new Map();
    for (const credential of state.credentials) {
      if (!groups.has(credential.origin)) groups.set(credential.origin, []);
      groups.get(credential.origin).push(credential);
    }

    for (const [origin, credentials] of groups) {
      const host = hostOf(origin);
      const group = h('div', { class: 'day' }, h('div', { class: 'day-label' }, h('span', { text: host }), h('span', { text: `${credentials.length} saved` })));

      for (const credential of credentials) {
        const revealed = state.ui.revealed.has(credential.id);
        const secretSlot = h('div', { class: 'row-sub mono' });

        const paintSecret = async () => {
          if (!state.ui.revealed.has(credential.id)) {
            secretSlot.textContent = '••••••••••';
            return;
          }
          const value = await api.creds.reveal(credential.id);
          secretSlot.textContent = value || '(unreadable)';
        };
        paintSecret();

        const row = h(
          'div',
          { class: 'row' },
          h('div', { class: 'badge' }, icon('globe')),
          h(
            'div',
            { class: 'row-main' },
            h('div', { class: 'row-title', text: credential.username || '(no username)' }),
            secretSlot
          ),
          h('div', { class: 'row-meta', text: credential.method === 'plain' ? 'unencrypted' : 'OS encrypted' }),
          h(
            'div',
            { class: 'row-actions' },
            h(
              'button',
              {
                class: 'icon-btn',
                title: revealed ? 'Hide password' : 'Show password',
                onclick: async (event) => {
                  event.stopPropagation();
                  if (state.ui.revealed.has(credential.id)) state.ui.revealed.delete(credential.id);
                  else state.ui.revealed.add(credential.id);
                  await paintSecret();
                  renderInternal(activeTab());
                },
              },
              icon(revealed ? 'eye' : 'eye')
            ),
            h(
              'button',
              {
                class: 'icon-btn',
                title: 'Copy password',
                onclick: async (event) => {
                  event.stopPropagation();
                  const value = await api.creds.reveal(credential.id);
                  if (value) {
                    await navigator.clipboard.writeText(value);
                    toast('Password copied');
                  }
                },
              },
              icon('copy')
            ),
            h(
              'button',
              {
                class: 'icon-btn danger',
                title: 'Delete password',
                onclick: async (event) => {
                  event.stopPropagation();
                  if (!window.confirm(`Delete the saved password for ${host}?`)) return;
                  state.credentials = await api.creds.remove(credential.id);
                  state.ui.revealed.delete(credential.id);
                  toast('Password deleted');
                  renderInternal(activeTab());
                },
              },
              icon('trash')
            )
          )
        );
        group.append(row);
      }
      list.append(group);
    }
  }

  page.append(
    pageHeader('Passwords', state.encryptionAvailable ? 'Stored with your operating system’s encryption' : 'OS encryption unavailable — passwords are stored unencrypted'),
    h(
      'div',
      { class: 'card' },
      h(
        'div',
        { class: 'setting' },
        h('div', {}, h('div', { class: 'setting-label', text: 'Offer to save passwords' }), h('div', { class: 'setting-hint', text: 'When you sign in to a site, ReChrome asks whether to remember the password. Saved passwords are filled in automatically the next time you visit the sign-in page.' })),
        h('div', { class: 'setting-control' }, saveToggle)
      )
    ),
    list
  );

  return page;
}

/* --------------------------------------------------------------- settings */

function renderSettingsPage() {
  const page = h('div', { class: 'page' });

  const homepageInput = h('input', { class: 'input', type: 'text', value: state.settings.homepage, spellcheck: 'false' });

  const saveHomepage = async () => {
    const raw = homepageInput.value.trim();
    const resolved = raw ? resolveInput(raw) : null;
    const url = resolved && resolved.url ? resolved.url : DEFAULT_HOMEPAGE;
    if (resolved && resolved.internal) {
      toast('Homepage must be a web address');
      return;
    }
    state.settings = await api.settings.update({ homepage: url });
    homepageInput.value = state.settings.homepage;
    updateToolbar();
    toast('Homepage saved');
  };
  homepageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') saveHomepage();
  });

  const engineSelect = h(
    'select',
    { class: 'input' },
    ...Object.entries(SEARCH_ENGINES).map(([key, value]) =>
      h('option', { value: key, selected: state.settings.searchEngine === key ? '' : null }, value.name)
    )
  );
  engineSelect.addEventListener('change', async () => {
    state.settings = await api.settings.update({ searchEngine: engineSelect.value });
    updateToolbar();
    toast(`Search engine: ${engine().name}`);
  });

  const themeToggle = h('div', {
    class: `switch ${state.settings.theme === 'dark' ? 'on' : ''}`,
    role: 'switch',
    tabindex: '0',
    title: 'Toggle dark theme',
  });
  const toggleTheme = async () => {
    const next = state.settings.theme === 'dark' ? 'light' : 'dark';
    state.settings = await api.settings.update({ theme: next });
    applyTheme();
    renderInternal(activeTab());
  };
  themeToggle.addEventListener('click', toggleTheme);
  themeToggle.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      toggleTheme();
    }
  });

  function openChromeToggle() {
    const toggle = h('div', {
      class: `switch ${state.settings.openInChrome ? 'on' : ''}`,
      role: 'switch',
      tabindex: '0',
      title: 'Toggle opening Google sign-in in Google Chrome',
    });
    const toggleOpenChrome = async () => {
      state.settings = await api.settings.update({ openInChrome: !state.settings.openInChrome });
      toggle.className = `switch ${state.settings.openInChrome ? 'on' : ''}`;
      const tab = activeTab();
      if (tab) updateSignInBar(tab);
    };
    toggle.addEventListener('click', toggleOpenChrome);
    toggle.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggleOpenChrome();
      }
    });
    return toggle;
  }

  function linkNewTabToggle() {
    const toggle = h('div', {
      class: `switch ${state.settings.linkClickOpensNewTab ? 'on' : ''}`,
      role: 'switch',
      tabindex: '0',
      title: 'Toggle opening links in a new tab',
    });
    const toggleLinkMode = async () => {
      const next = !state.settings.linkClickOpensNewTab;
      state.settings = await api.settings.update({ linkClickOpensNewTab: next });
      toggle.className = `switch ${next ? 'on' : ''}`;
      api.settings.linkMode(next);
      toast(next ? 'Links will open in a new tab' : 'Links will open in the current tab');
    };
    toggle.addEventListener('click', toggleLinkMode);
    toggle.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggleLinkMode();
      }
    });
    return toggle;
  }

  function popupToggle() {
    const toggle = h('div', {
      class: `switch ${state.settings.allowPopups !== false ? 'on' : ''}`,
      role: 'switch',
      tabindex: '0',
      title: 'Toggle allowing popups',
    });
    const togglePopups = async () => {
      const next = !(state.settings.allowPopups !== false);
      state.settings = await api.settings.update({ allowPopups: next });
      toggle.className = `switch ${next ? 'on' : ''}`;
      toast(next ? 'Popups allowed' : 'Popups blocked');
    };
    toggle.addEventListener('click', togglePopups);
    toggle.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        togglePopups();
      }
    });
    return toggle;
  }

  const clearData = async () => {
    if (!window.confirm('Clear browsing history?')) return;
    await api.history.clear();
    state.history = [];
    toast('Browsing data cleared');
    renderInternal(activeTab());
  };

  page.append(
    pageHeader('Settings', `ReChrome ${state.versions.app || ''} · Chromium ${state.versions.chrome || ''}`),
    h('div', { class: 'section-label', text: 'General' }),
    h(
      'div',
      { class: 'card' },
      h(
        'div',
        { class: 'setting' },
        h('div', {}, h('div', { class: 'setting-label', text: 'Homepage' }), h('div', { class: 'setting-hint', text: 'Opened by the Home button, by new tabs, and on startup. Default is www.google.com.' })),
        h(
          'div',
          { class: 'setting-control' },
          homepageInput,
          h('button', { class: 'btn outlined', onclick: saveHomepage }, 'Save'),
          h(
            'button',
            {
              class: 'btn plain',
              onclick: () => {
                homepageInput.value = DEFAULT_HOMEPAGE;
                saveHomepage();
              },
            },
            'Reset'
          )
        )
      ),
      h(
        'div',
        { class: 'setting' },
        h('div', {}, h('div', { class: 'setting-label', text: 'Search engine' }), h('div', { class: 'setting-hint', text: 'Used when the text in the address bar is not a URL.' })),
        h('div', { class: 'setting-control' }, engineSelect)
      ),
      h(
        'div',
        { class: 'setting' },
        h('div', {}, h('div', { class: 'setting-label', text: 'Dark theme' }), h('div', { class: 'setting-hint', text: 'Light theme is the default.' })),
        h('div', { class: 'setting-control' }, themeToggle)
      ),
      h(
        'div',
        { class: 'setting' },
        h(
          'div',
          {},
          h('div', { class: 'setting-label', text: 'Open links in a new tab' }),
          h(
            'div',
            { class: 'setting-hint' },
            'Clicking a link normally replaces the current tab. Turn this on to open links in a new tab, like a traditional browser. Ctrl+click always opens a new tab.'
          )
        ),
        h('div', { class: 'setting-control' }, linkNewTabToggle())
      ),
      h(
        'div',
        { class: 'setting' },
        h(
          'div',
          {},
          h('div', { class: 'setting-label', text: 'Allow popups' }),
          h(
            'div',
            { class: 'setting-hint' },
            'Lets sites open popup windows — needed by popup-based sign-in such as "Sign in with Google". A popup opens in its own window and can still hand its result back to the page that opened it. Turn this off to block them; links that would open a new tab still do.'
          )
        ),
        h('div', { class: 'setting-control' }, popupToggle())
      ),
      h(
        'div',
        { class: 'setting' },
        h(
          'div',
          {},
          h('div', { class: 'setting-label', text: 'Google sign-in through Chrome' }),
          h(
            'div',
            { class: 'setting-hint' },
            'Google blocks account sign-in from ReChrome, including "Sign in with Google" on other websites. When on, ReChrome opens the sign-in in a Chrome window and copies the session back, so both Google logins and third-party Google sign-ins work.'
          )
        ),
        h('div', { class: 'setting-control' }, openChromeToggle())
      )
    ),
    h('div', { class: 'section-label', text: 'On startup' }),
    h(
      'div',
      { class: 'card' },
      h(
        'div',
        { class: 'setting' },
        h('div', {}, h('div', { class: 'setting-label', text: 'Open the homepage' }), h('div', { class: 'setting-hint', text: 'ReChrome always starts a session with your homepage in a single tab.' })),
        h('button', { class: 'btn outlined', onclick: () => navigateFromOmnibox(homepageUrl()) }, 'Open now')
      )
    ),
    h('div', { class: 'section-label', text: 'Privacy and security' }),
    h(
      'div',
      { class: 'card' },
      h(
        'div',
        { class: 'setting' },
        h('div', {}, h('div', { class: 'setting-label', text: 'Clear browsing data' }), h('div', { class: 'setting-hint', text: `Removes all ${state.history.length} history entries. Saved passwords are kept and can be managed on the Passwords page.` })),
        h('button', { class: 'btn destructive outlined', onclick: clearData }, 'Clear data')
      ),
      h(
        'div',
        { class: 'setting' },
        h('div', {}, h('div', { class: 'setting-label', text: 'Saved passwords' }), h('div', { class: 'setting-hint', text: `${state.credentials.length} password${state.credentials.length === 1 ? '' : 's'} saved on this device.` })),
        h('button', { class: 'btn outlined', onclick: () => goActive({ internal: 'passwords' }) }, 'Manage')
      )
    ),
    h(
      'div',
      { class: 'section-label', text: 'About' },
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'setting' }, h('div', {}, h('div', { class: 'setting-label', text: 'Version' }), h('div', { class: 'setting-hint', text: `Electron ${state.versions.electron || '?'} · Chromium ${state.versions.chrome || '?'} · Node ${state.versions.node || '?'}` })))
      )
    )
  );

  return page;
}

function applyTheme() {
  document.body.dataset.theme = state.settings.theme === 'dark' ? 'dark' : 'light';
}

/* --------------------------------------------------------- password bubble */

async function handlePageMessage(tab, payload) {
  if (!payload || typeof payload !== 'object') return;

  if (payload.type === 'form') {
    if (payload.origin) await maybeAutofill(tab, payload.origin);
    return;
  }

  if (payload.type === 'credential') {
    const { origin, username, password } = payload;
    if (!origin || !password) return;
    if (!/^https?:/.test(origin)) return;
    if (state.settings.savePasswords === false) return;

    const known = state.credentials.find((c) => c.origin === origin && (c.username || '') === (username || ''));
    if (known) return;
    if (await api.creds.isNever(origin)) return;

    showSaveBubble({ origin, username, password });
    return;
  }

  if (payload.type === 'google-signin') {
    // A page renders a "Sign in with Google" button: remember it so the infobar
    // and the ⋮ menu can offer the Chrome sign-in helper for it.
    const { origin, url } = payload;
    if (!origin || !/^https?:/i.test(url || '')) return;
    if (state.googleSigninSites.has(origin)) return;
    const site = { origin, url, title: tab.title || hostOf(origin) };
    state.googleSigninSites.set(origin, site);
    state.lastGoogleSignin = site;
    refreshGoogleSigninMenu();
    // The current tab may already be on this site — refresh its bar too.
    const current = activeTab();
    if (current && current.id === tab.id) updateSignInBar(current);
  }
}

async function maybeAutofill(tab, origin) {
  if (!/^https?:/.test(origin)) return;
  if (tab.autofilledFor === origin) return;
  if (!state.credentials.some((c) => c.origin === origin)) return;
  if (!tab.webview) return;

  const credentials = await api.creds.forOrigin(origin);
  if (!credentials.length || !tab.webview) return;
  tab.autofilledFor = origin;
  try {
    tab.webview.send('rechrome:fill', credentials);
  } catch (err) {
    console.error('autofill failed', err);
  }
}

function showSaveBubble(candidate) {
  state.saveCandidate = candidate;
  dom.bubbleTitle.textContent = 'Save password?';
  dom.bubbleText.replaceChildren(
    'ReChrome can save the password for ',
    h('strong', { text: candidate.username || '(no username)' }),
    ' on ',
    h('strong', { text: hostOf(candidate.origin) }),
    '.'
  );
  dom.bubble.hidden = false;
}

function hideSaveBubble() {
  dom.bubble.hidden = true;
  state.saveCandidate = null;
}

async function confirmSave() {
  const candidate = state.saveCandidate;
  if (!candidate) return;
  const result = await api.creds.save(candidate);
  state.credentials = await api.creds.list();
  hideSaveBubble();
  toast(result && result.updated ? 'Password updated' : 'Password saved');
}

async function neverSave() {
  const candidate = state.saveCandidate;
  if (!candidate) return;
  await api.creds.neverSave(candidate.origin);
  hideSaveBubble();
  toast(`ReChrome will not save passwords for ${hostOf(candidate.origin)}`);
}

/* ---------------------------------------------------------- find in page */

function showFindBar() {
  const tab = activeTab();
  if (!tab || tab.kind !== 'web' || !tab.webview) return;
  dom.findBar.hidden = false;
  dom.findInput.value = '';
  dom.findCount.textContent = '0/0';
  dom.findInput.focus();
  dom.findInput.select();
}

function hideFindBar() {
  if (dom.findBar.hidden) return;
  dom.findBar.hidden = true;
  const tab = activeTab();
  if (tab && tab.webview) {
    try {
      tab.webview.stopFindInPage('clearSelection');
    } catch (_) {
      /* ignore */
    }
  }
}

function runFind(forward = true, findNext = false) {
  const tab = activeTab();
  if (!tab || !tab.webview) return;
  const query = dom.findInput.value;
  if (!query) {
    try {
      tab.webview.stopFindInPage('clearSelection');
    } catch (_) {
      /* ignore */
    }
    dom.findCount.textContent = '0/0';
    return;
  }
  tab.webview.findInPage(query, { forward, findNext });
}

/* -------------------------------------------------------------------- menu */

function toggleMenu(force) {
  const open = force !== undefined ? force : dom.menu.hidden;
  dom.menu.hidden = !open;
}

function handleCommand({ command }) {
  const tab = activeTab();
  switch (command) {
    case 'new-tab':
      createTab(homepageUrl());
      break;
    case 'close-tab':
      if (state.activeId) closeTab(state.activeId);
      break;
    case 'focus-omnibox':
      dom.input.focus();
      dom.input.select();
      renderSuggestions();
      break;
    case 'reload':
      if (tab && tab.webview) {
        if (tab.loading) tab.webview.stop();
        else tab.webview.reload();
      } else if (tab) renderInternal(tab);
      break;
    case 'back':
      if (tab && tab.webview && tab.webview.canGoBack()) tab.webview.goBack();
      break;
    case 'forward':
      if (tab && tab.webview && tab.webview.canGoForward()) tab.webview.goForward();
      break;
    case 'history':
      goActive({ internal: 'history' });
      break;
    case 'passwords':
      goActive({ internal: 'passwords' });
      break;
    case 'settings':
      goActive({ internal: 'settings' });
      break;
    case 'bookmarks':
      goActive({ internal: 'bookmarks' });
      break;
    case 'home':
      goActive({ url: homepageUrl() });
      break;
    case 'open-in-chrome': {
      if (!state.settings.openInChrome) break;
      const webTab = activeTab();
      if (webTab && webTab.kind === 'web') openInChrome(webTab.url);
      break;
    }
    case 'find':
      showFindBar();
      break;
    case 'clear-data': {
      const proceed = window.confirm('Clear browsing history?');
      if (proceed) {
        api.history.clear().then(() => {
          state.history = [];
          toast('Browsing data cleared');
          const active = activeTab();
          if (active && active.kind === 'internal') renderInternal(active);
        });
      }
      break;
    }
    case 'quit':
      api.quit();
      break;
    default:
      break;
  }
}

/* ------------------------------------------------------------------ events */

function bindEvents() {
  dom.newTab.addEventListener('click', () => createTab(homepageUrl()));

  dom.back.addEventListener('click', () => {
    const tab = activeTab();
    if (tab && tab.webview && tab.webview.canGoBack()) tab.webview.goBack();
  });
  dom.forward.addEventListener('click', () => {
    const tab = activeTab();
    if (tab && tab.webview && tab.webview.canGoForward()) tab.webview.goForward();
  });
  dom.reload.addEventListener('click', () => {
    const tab = activeTab();
    if (!tab) return;
    if (tab.webview) {
      if (tab.loading) tab.webview.stop();
      else tab.webview.reload();
    } else renderInternal(tab);
  });
  dom.home.addEventListener('click', () => goActive({ url: homepageUrl() }));

  dom.star.addEventListener('click', () => {
    const tab = activeTab();
    if (!tab || tab.kind !== 'web') return;
    toggleBookmark(tab.url, tab.title, tab.favicon);
  });

  /* omnibox */
  dom.input.addEventListener('focus', () => {
    dom.omnibox.classList.add('focused');
    dom.input.select();
    renderSuggestions();
  });
  dom.input.addEventListener('blur', () => {
    dom.omnibox.classList.remove('focused');
    setTimeout(() => {
      if (document.activeElement !== dom.input) {
        closeSuggestions();
        dom.input.value = displayUrlFor(activeTab());
      }
    }, 120);
  });
  dom.input.addEventListener('input', () => {
    renderSuggestions();
    updateGhost();
  });
  dom.input.addEventListener('keydown', onOmniboxKey);
  dom.input.addEventListener('scroll', () => updateGhost());

  /* window controls */
  dom.wcMin.addEventListener('click', () => api.window.minimize());
  dom.wcMax.addEventListener('click', () => api.window.maximize());
  dom.wcClose.addEventListener('click', () => api.window.close());
  api.window.onState((windowState) => {
    document.body.classList.toggle('fullscreen', !!windowState.fullScreen);
    dom.wcMax.replaceChildren(icon(windowState.maximized ? 'win-restore' : 'win-max'));
  });

  /* menu */
  dom.menuBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleMenu();
  });
  dom.menu.querySelectorAll('.menu-item').forEach((item) => {
    item.addEventListener('click', () => {
      toggleMenu(false);
      handleCommand({ command: item.dataset.command });
    });
  });

  /* password bubble */
  dom.bubbleSave.addEventListener('click', confirmSave);
  dom.bubbleNever.addEventListener('click', neverSave);
  dom.bubbleClose.addEventListener('click', hideSaveBubble);

  /* Google sign-in hand-off bar */
  dom.infobarSync.addEventListener('click', signInHere);
  dom.infobarOpen.addEventListener('click', () => {
    const tab = activeTab();
    if (!tab) return;
    openInChrome(tab.url);
    dismissSignInBar();
  });
  dom.infobarClose.addEventListener('click', dismissSignInBar);

  /* find bar */
  dom.findInput.addEventListener('input', () => runFind(true, false));
  dom.findInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      runFind(!event.shiftKey, true);
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      hideFindBar();
    }
  });
  dom.findPrev.addEventListener('click', () => runFind(false, true));
  dom.findNext.addEventListener('click', () => runFind(true, true));
  dom.findClose.addEventListener('click', hideFindBar);

  /* global clicks / keys */
  document.addEventListener('mousedown', (event) => {
    if (!dom.menu.hidden && !event.target.closest('#app-menu') && !event.target.closest('#btn-menu')) toggleMenu(false);
    if (!dom.suggestions.hidden && !event.target.closest('#omnibox-wrap')) closeSuggestions();
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (!dom.findBar.hidden) hideFindBar();
      if (!dom.suggestions.hidden) closeSuggestions();
      if (!dom.menu.hidden) toggleMenu(false);
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'd') {
      event.preventDefault();
      toggleBookmark(activeTab()?.url, activeTab()?.title, activeTab()?.favicon);
    }
  });

  api.onCommand(handleCommand);
  api.onOpenTab((url) => openLaunchTarget(url));

  window.addEventListener('beforeunload', () => {
    /* nothing to persist here */
  });
}

/* -------------------------------------------------------------------- init */

async function init() {
  let boot;
  try {
    boot = await api.bootstrap();
  } catch (err) {
    console.error('bootstrap failed', err);
    boot = null;
  }

  state.settings = { ...state.settings, ...((boot && boot.settings) || {}) };
  if (state.settings.openInChrome === undefined) state.settings.openInChrome = true;
  if (state.settings.linkClickOpensNewTab === undefined) state.settings.linkClickOpensNewTab = false;
  if (state.settings.googleSignInViaChrome === undefined) state.settings.googleSignInViaChrome = true;
  if (state.settings.allowPopups === undefined) state.settings.allowPopups = true;
  state.history = (boot && boot.history) || [];
  state.credentials = (boot && boot.credentials) || [];
  state.bookmarks = (boot && boot.bookmarks) || [];
  state.preloadUrl = (boot && boot.webviewPreload) || '';
  state.encryptionAvailable = !!(boot && boot.encryptionAvailable);
  state.versions = { ...((boot && boot.versions) || {}), app: boot && boot.appVersion };
  state.platform = (boot && boot.platform) || '';

  if (!state.settings.homepage) state.settings.homepage = DEFAULT_HOMEPAGE;
  if (!SEARCH_ENGINES[state.settings.searchEngine]) state.settings.searchEngine = 'google';

  applyTheme();
  if (state.platform === 'darwin') document.body.classList.add('platform-mac');
  bindEvents();
  updateToolbar();

  // Files and links the OS handed us at launch (double-click, "Open with") win
  // over the homepage; the homepage is only the fallback for a bare launch.
  const launchTargets = await api.launchTargets().catch(() => []);
  if (launchTargets.length) {
    launchTargets.forEach((target, index) => openLaunchTarget(target, { activate: index === 0 }));
  } else {
    createTab(homepageUrl());
  }

  // Keep version info accurate even if bootstrap missed it.
  api.version().then((version) => {
    state.versions.app = version;
  });
}

init();
