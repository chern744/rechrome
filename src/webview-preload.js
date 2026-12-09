'use strict';

/**
 * Injected into every web page (isolated world, sandboxed).
 *
 * Responsibilities:
 *   1. Detect login forms and tell the browser UI about them.
 *   2. Fill saved credentials when the UI hands them over.
 *   3. Capture what the user typed when a login form is submitted, so the UI
 *      can offer to save it.
 *
 * It never reads cookies, never keys on other inputs, and never talks to the
 * page's own JavaScript world.
 */

const { ipcRenderer, webFrame } = require('electron');

const CHANNEL = 'rechrome:ipc';
const isHttp = /^https?:$/.test(location.protocol);
const filledElements = new WeakSet();
let lastReport = 0;
let lastSignature = '';

/* --------------------------------------------------------- Chrome identity */

/**
 * Electron's navigator.userAgentData only advertises the "Chromium" brand, while
 * request headers say Chrome. Google's sign-in compares the two (and wants a
 * "Google Chrome" brand) before allowing a sign-in, so mirror the same identity
 * in the page's own world. Runs from the preload, i.e. before page scripts.
 */
function patchUserAgentData() {
  const fullVersion =
    (/Chrome\/([\d.]+)/.exec(navigator.userAgent) || [])[1] ||
    (process.versions && process.versions.chrome) ||
    '130.0.0.0';
  const major = fullVersion.split('.')[0];
  const platform = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  const platformVersion = platform === 'Windows' ? '15.0.0' : platform === 'macOS' ? '14.0.0' : '6.5.0';

  const brands = [
    { brand: 'Not=A?Brand', version: '99' },
    { brand: 'Chromium', version: major },
    { brand: 'Google Chrome', version: major },
  ];
  const fullVersionList = [
    { brand: 'Not=A?Brand', version: '99.0.0.0' },
    { brand: 'Chromium', version: fullVersion },
    { brand: 'Google Chrome', version: fullVersion },
  ];

  const script = `(() => {
    try {
      if (!navigator.userAgentData) return;
      const brands = ${JSON.stringify(brands)};
      const fullVersionList = ${JSON.stringify(fullVersionList)};
      const platform = ${JSON.stringify(platform)};
      const platformVersion = ${JSON.stringify(platformVersion)};
      const data = {
        brands,
        mobile: false,
        platform,
        getHighEntropyValues(hints) {
          const result = { brands, mobile: false, platform };
          for (const hint of hints || []) {
            if (hint === 'fullVersionList') result.fullVersionList = fullVersionList;
            else if (hint === 'platformVersion') result.platformVersion = platformVersion;
            else if (hint === 'architecture') result.architecture = 'x86';
            else if (hint === 'bitness') result.bitness = '64';
            else if (hint === 'model') result.model = '';
            else if (hint === 'wow64') result.wow64 = false;
            else if (hint === 'uaFullVersion') result.uaFullVersion = ${JSON.stringify(fullVersion)};
          }
          return Promise.resolve(result);
        },
        toJSON() { return { brands, mobile: false, platform }; },
      };
      Object.defineProperty(Navigator.prototype, 'userAgentData', {
        configurable: true,
        get() { return data; },
      });
    } catch (err) {
      /* ignore */
    }
  })();`;

  try {
    webFrame.executeJavaScript(script);
  } catch (err) {
    /* main world unavailable */
  }
}

if (isHttp) patchUserAgentData();


const send = (payload) => {
  try {
    ipcRenderer.sendToHost(CHANNEL, payload);
  } catch (_) {
    /* closed frame */
  }
};

/* ------------------------------------------------------------ DOM helpers */

function isVisible(el) {
  if (!el || el.disabled || el.readOnly) return false;
  const style = getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 4 && rect.height > 4;
}

function passwordFields() {
  return Array.from(document.querySelectorAll('input[type="password"]')).filter(isVisible);
}

function looksLikeUsername(el) {
  if (!el || el.type === 'password' || el.disabled || el.readOnly) return false;
  if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'file'].includes(el.type)) return false;
  const hint = `${el.autocomplete || ''} ${el.name || ''} ${el.id || ''}`.toLowerCase();
  if (/username|user|email|login|account|identifier/.test(hint)) return true;
  return el.type === 'email' || el.type === 'text' || el.type === 'tel';
}

/** Username-ish input that pairs with `pwd` inside the same form. */
function usernameFieldFor(pwd) {
  const form = pwd.form;
  const scope = form || document;
  const candidates = Array.from(
    scope.querySelectorAll('input[type="text"], input[type="email"], input[type="tel"], input:not([type])')
  ).filter((el) => isVisible(el) && el.compareDocumentPosition(pwd) & Node.DOCUMENT_POSITION_FOLLOWING);

  const hinted = candidates.filter((el) => looksLikeUsername(el));
  if (hinted.length) {
    // Prefer an explicit username/email field, closest to the password box.
    return hinted[hinted.length - 1];
  }
  return candidates.length ? candidates[candidates.length - 1] : null;
}

function nativeSet(el, value) {
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
  if (descriptor && descriptor.set) descriptor.set.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

/* -------------------------------------------------------------- detection */

function reportForm(kind = 'detected', extra = {}) {
  if (!isHttp) return;
  const pwd = passwordFields()[0];
  if (!pwd) return;
  const now = Date.now();
  if (kind === 'detected' && now - lastReport < 750) return;
  lastReport = now;

  const userEl = usernameFieldFor(pwd);
  send({
    type: 'form',
    kind,
    origin: location.origin,
    username: userEl ? userEl.value.trim() : '',
    password: '',
    ...extra,
  });
}

/* ---------------------------------------------------------------- autofill */

ipcRenderer.on('rechrome:fill', (_event, credentials) => {
  if (!Array.isArray(credentials) || !credentials.length) return;
  const pwd = passwordFields().find((el) => !filledElements.has(el));
  if (!pwd) return;

  const userEl = usernameFieldFor(pwd);
  const currentUser = userEl ? userEl.value.trim() : '';
  const credential =
    credentials.find((c) => c.username && c.username === currentUser) ||
    credentials.find((c) => c.username) ||
    credentials[0];
  if (!credential) return;

  if (userEl && !userEl.value.trim() && credential.username) {
    nativeSet(userEl, credential.username);
  }
  if (!pwd.value) {
    nativeSet(pwd, credential.password);
    filledElements.add(pwd);
    send({ type: 'autofilled', origin: location.origin + '', username: credential.username });
  }
});

/* ----------------------------------------------------------------- capture */

function captureCredential(fromFormEvent) {
  if (!isHttp) return;
  const pwd = passwordFields()[0];
  if (!pwd || !pwd.value) return;
  const userEl = usernameFieldFor(pwd);
  const username = userEl ? userEl.value.trim() : '';
  const signature = `${location.origin}|${username}|${pwd.value.length}`;
  if (signature === lastSignature) return;
  lastSignature = signature;

  send({
    type: 'credential',
    origin: location.origin,
    username,
    password: pwd.value,
    via: fromFormEvent ? 'submit' : 'click',
  });
}

document.addEventListener(
  'submit',
  (event) => {
    const form = event.target;
    if (form && form.querySelector && form.querySelector('input[type="password"]')) {
      captureCredential(true);
    }
  },
  true
);

document.addEventListener(
  'click',
  (event) => {
    const target = event.target.closest('button, input[type="submit"], [role="button"]');
    if (!target) return;
    if (!passwordFields().length) return;
    setTimeout(() => captureCredential(false), 120);
  },
  true
);

/* ------------------------------------------------------------------- scan */

function scheduleScan() {
  if (scheduleScan.timer) clearTimeout(scheduleScan.timer);
  scheduleScan.timer = setTimeout(() => reportForm('detected'), 350);
}

document.addEventListener('DOMContentLoaded', () => reportForm('ready'), { once: true });
window.addEventListener('load', () => reportForm('ready'), { once: true });
document.addEventListener('focusin', (event) => {
  if (event.target && event.target.type === 'password') reportForm('focus');
}, true);
reportForm('ready');

try {
  const observer = new MutationObserver(scheduleScan);
  const start = () => {
    if (document.documentElement) {
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
  };
  if (document.documentElement) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
} catch (_) {
  /* ignore */
}
