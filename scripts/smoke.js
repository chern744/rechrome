'use strict';

/**
 * Headless-ish smoke test. Boots the real app against a throwaway profile and
 * asserts the browser's core behaviours (URL parsing, tabs, homepage, history,
 * bookmark toggling, password round-trip).
 *
 *   npx electron scripts/smoke.js
 *
 * Exits non-zero if any check fails.
 */

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');

const PROFILE = path.join(__dirname, '..', '.shots', 'smoke-profile');
fs.rmSync(PROFILE, { recursive: true, force: true });
fs.mkdirSync(PROFILE, { recursive: true });
app.setPath('userData', PROFILE);

require('../src/main.js');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SCRIPT = `
(async () => {
  const results = [];
  const check = (name, condition, detail) => results.push({ name, pass: !!condition, detail: detail === undefined ? '' : String(detail) });

  /* --- URL resolution ------------------------------------------------- */
  check('searches free text', resolveInput('hello world').url.startsWith('https://www.google.com/search?q=hello'));
  check('adds https to bare domain', resolveInput('example.com').url === 'https://example.com', resolveInput('example.com').url);
  check('keeps http scheme', resolveInput('http://example.com/a').url === 'http://example.com/a');
  check('localhost gets http', resolveInput('localhost:3000').url === 'http://localhost:3000');
  check('ip gets http', resolveInput('127.0.0.1:8899/x').url === 'http://127.0.0.1:8899/x');
  check('rechrome:// is internal', resolveInput('rechrome://history').internal === 'history');
  check('chrome:// alias', resolveInput('chrome://settings').internal === 'settings');
  check('pretty url strips scheme', prettyUrl('https://www.google.com/') === 'www.google.com', prettyUrl('https://www.google.com/'));

  /* --- tabs / omnibox -------------------------------------------------- */
  const first = activeTab();
  check('starts on the homepage', !!first && first.url.startsWith('https://www.google.com'), first && first.url);
  // Google sometimes reloads its homepage as www.google.com/?zx=<ts>, so assert
  // on the host rather than the exact URL.
  check('omnibox shows the page url', /^www\.google\.com(?=[/?#]|$)/.test(dom.input.value), dom.input.value);

  const second = createTab('https://example.com');
  check('new tab is created and active', state.tabs.length === 2 && activeTab().id === second.id);
  check('tab count in strip', document.querySelectorAll('.tab').length === 2);

  /* --- inline autocomplete suggestion data ---------------------------- */
  await window.rechrome.history.add({ url: 'https://gitlab.com/explore', title: 'GitLab' });
  state.history = await window.rechrome.history.list();
  dom.input.focus();
  dom.input.value = 'git';
  dom.input.dispatchEvent(new Event('input'));
  check('url autofill finds a completion', state.ghostValue === 'gitlab.com/explore', state.ghostValue);
  check('suggestions are rendered', !dom.suggestions.hidden && state.suggestItems.length > 0);
  check('search row is last', state.suggestItems[state.suggestItems.length - 1].type === 'search');
  dom.input.blur();
  closeSuggestions();

  /* --- homepage setting ----------------------------------------------- */
  state.settings = await window.rechrome.settings.update({ homepage: 'example.org' === '' ? '' : 'https://example.org' });
  const custom = createTab(homepageUrl());
  check('homepage is used for new tabs', custom.url === 'https://example.org', custom.url);
  state.settings = await window.rechrome.settings.update({ homepage: 'https://www.google.com/' });
  closeTab(custom.id);

  /* --- history -------------------------------------------------------- */
  const before = (await window.rechrome.history.list()).length;
  await window.rechrome.history.add({ url: 'https://history-test.example/one', title: 'History Test One' });
  let list = await window.rechrome.history.list();
  check('history records visits', list.length === before + 1, list.length);
  const recorded = list.find((entry) => entry.url === 'https://history-test.example/one');
  check('history keeps the title', recorded && recorded.title === 'History Test One');
  await window.rechrome.history.remove(recorded.id);
  list = await window.rechrome.history.list();
  check('history entry can be deleted', !list.some((entry) => entry.url === 'https://history-test.example/one'));
  await window.rechrome.history.clear();
  check('history can be cleared', (await window.rechrome.history.list()).length === 0);

  /* --- passwords ------------------------------------------------------ */
  await window.rechrome.creds.save({ origin: 'https://secret.example', username: 'user@example.com', password: 'p@ssw0rd!' });
  state.credentials = await window.rechrome.creds.list();
  check('password is stored', state.credentials.some((c) => c.origin === 'https://secret.example'));
  check('password metadata hides the secret', !JSON.stringify(state.credentials).includes('p@ssw0rd!'));
  const filled = await window.rechrome.creds.forOrigin('https://secret.example');
  check('password decrypts for autofill', filled.length === 1 && filled[0].password === 'p@ssw0rd!', JSON.stringify(filled));
  check('passwords are os-encrypted', state.credentials.every((c) => c.method === 'os'), state.credentials.map((c) => c.method).join(','));
  const removed = await window.rechrome.creds.remove(state.credentials[0].id);
  check('password can be deleted', removed.length === 0);

  /* --- bookmarks / star ----------------------------------------------- */
  activateTab(second.id);
  dom.star.click();
  await new Promise((r) => setTimeout(r, 350));
  const bookmarks = await window.rechrome.bookmarks.list();
  check('star adds a bookmark', bookmarks.some((b) => b.url === 'https://example.com'), JSON.stringify(bookmarks));
  check('star shows the marked state', dom.star.classList.contains('marked'));
  dom.star.click();
  await new Promise((r) => setTimeout(r, 350));
  check('star removes the bookmark', (await window.rechrome.bookmarks.list()).length === 0);

  /* --- window controls ------------------------------------------------ */
  dom.wcMax.click();
  await new Promise((r) => setTimeout(r, 700));
  check('maximize button maximizes', await window.rechrome.window.isMaximized());
  dom.wcMax.click();
  await new Promise((r) => setTimeout(r, 700));
  check('maximize button restores', !(await window.rechrome.window.isMaximized()));

  /* --- CDP cookie hand-off -------------------------------------------- */
  check('cdp api is exposed', !!window.rechrome.cdp && typeof window.rechrome.cdp.status === 'function' && typeof window.rechrome.cdp.syncFromChrome === 'function' && typeof window.rechrome.cdp.syncToChrome === 'function');
  const status = await window.rechrome.cdp.status();
  check('cdp status reports availability', status && typeof status.available === 'boolean', JSON.stringify(status));
  if (status.available) {
    const from = await window.rechrome.cdp.syncFromChrome(['https://accounts.google.com/'], 'rechrome');
    check('sync-from-chrome reports a count, not a failure', from && typeof from.synced === 'number', JSON.stringify(from));
    const to = await window.rechrome.cdp.syncToChrome(['https://accounts.google.com/'], 'rechrome');
    check('sync-to-chrome reports a count, not a failure', to && typeof to.synced === 'number', JSON.stringify(to));
  }

  /* --- Google sign-in helper ------------------------------------------- */
  check(
    'signin api is exposed',
    typeof window.rechrome.signinStatus === 'function' &&
      typeof window.rechrome.signinOpen === 'function' &&
      typeof window.rechrome.signinSync === 'function'
  );
  const signinStatus = await window.rechrome.signinStatus();
  check(
    'no helper Chrome runs at startup',
    signinStatus && signinStatus.windowOpen === false,
    JSON.stringify(signinStatus)
  );

  /* --- sign-in hand-off is user-initiated only ------------------------- */
  check('openInChrome is defined', typeof openInChrome === 'function');
  check('automatic cookie hand-off is gone', typeof handoffSessionToChrome === 'undefined');
  check('cdp status never reports a launch', status && status.launched === false, JSON.stringify(status));

  /* --- link click setting ------------------------------------------------ */
  check('linkClickOpensNewTab setting exists', 'linkClickOpensNewTab' in state.settings, JSON.stringify(state.settings.linkClickOpensNewTab));
  const updated = await window.rechrome.settings.update({ linkClickOpensNewTab: true });
  check('linkClickOpensNewTab can be saved', updated && updated.linkClickOpensNewTab === true, JSON.stringify(updated.linkClickOpensNewTab));
  await window.rechrome.settings.update({ linkClickOpensNewTab: false });
  check('googleSignInViaChrome setting exists', 'googleSignInViaChrome' in state.settings, JSON.stringify(state.settings.googleSignInViaChrome));

  /* --- popups ------------------------------------------------------------ */
  check('allowPopups setting exists', 'allowPopups' in state.settings, JSON.stringify(state.settings.allowPopups));
  const popupOff = await window.rechrome.settings.update({ allowPopups: false });
  check('allowPopups can be saved', popupOff && popupOff.allowPopups === false, JSON.stringify(popupOff.allowPopups));
  await window.rechrome.settings.update({ allowPopups: true });
  const guest = document.querySelector('webview');
  check('webview lets pages call window.open', !!guest && guest.hasAttribute('allowpopups'));

  return results;
})();
`;

app.whenReady().then(async () => {
  await wait(5000);
  const [win] = BrowserWindow.getAllWindows();
  if (!win) {
    console.error('no window created');
    app.exit(1);
    return;
  }

  // wait for the renderer to finish booting
  for (let i = 0; i < 40; i++) {
    const ready = await win.webContents
      .executeJavaScript(`typeof state !== 'undefined' && state.tabs && state.tabs.length > 0`)
      .catch(() => false);
    if (ready) break;
    await wait(250);
  }

  let results = [];
  try {
    results = await win.webContents.executeJavaScript(SCRIPT, true);
  } catch (err) {
    console.error('test script threw:', err);
    app.exit(1);
    return;
  }

  /* --- Google cookie sync keeps Chrome's scopes intact ------------------- */
  // Google's sign-in rejects a jar that holds the same name at two scopes
  // (a host-only copy next to a domain copy) by sending every sign-in attempt,
  // Drive's included, to accounts.google.com/CookieMismatch. These checks pin
  // the two behaviours that prevent it: the copy preserves host-only cookies,
  // and the clear that runs before a sync removes every scope of a name.
  const { ChromeCdp, clearCookiesFor } = require('../src/cdp');
  const mapped = new ChromeCdp({ manageLaunch: false }).toElectronCookies([
    { name: 'SID', value: 'a', domain: '.google.com', path: '/', secure: true, httpOnly: true, expires: -1 },
    { name: 'ACCOUNT_CHOOSER', value: 'b', domain: 'accounts.google.com', path: '/', secure: true, httpOnly: true, expires: -1 },
    { name: '__Host-GAPS', value: 'c', domain: 'accounts.google.com', path: '/', secure: true, httpOnly: true, expires: -1 },
  ]);
  const domainCookie = mapped.find((c) => c.name === 'SID') || {};
  const hostCookie = mapped.find((c) => c.name === 'ACCOUNT_CHOOSER') || {};
  const hostPrefixed = mapped.find((c) => c.name === '__Host-GAPS') || {};
  results.push({
    name: 'domain cookies keep their domain',
    pass: domainCookie.domain === '.google.com',
    detail: String(domainCookie.domain),
  });
  results.push({
    name: 'host-only cookies stay host-only',
    pass: !('domain' in hostCookie),
    detail: 'domain' in hostCookie ? String(hostCookie.domain) : '(none)',
  });
  results.push({
    name: '__Host- cookies carry no domain',
    pass: !('domain' in hostPrefixed),
    detail: 'domain' in hostPrefixed ? String(hostPrefixed.domain) : '(none)',
  });

  const scratch = require('electron').session.fromPartition('tmp-smoke-cookie-clear');
  await scratch.cookies.set({
    name: 'DUPE', value: '1', url: 'https://accounts.google.com/', domain: '.accounts.google.com',
    path: '/', secure: true,
  });
  // Same name, host-only scope: the pair Chromium reports as "DUPE=1; DUPE=2".
  await scratch.cookies.set({
    name: 'DUPE', value: '2', url: 'https://accounts.google.com/', path: '/', secure: true,
  });
  const beforeClear = (await scratch.cookies.get({})).filter((c) => c.name === 'DUPE').length;
  const clearedCount = await clearCookiesFor(scratch, ['https://accounts.google.com']);
  const afterClear = (await scratch.cookies.get({})).filter((c) => c.name === 'DUPE').length;
  results.push({
    name: 'cookie clear removes every scope of a name',
    pass: beforeClear === 2 && afterClear === 0,
    detail: `before=${beforeClear} cleared=${clearedCount} left=${afterClear}`,
  });

  // The app must never start Chrome by itself (it used to, for a cookie sync).
  // A background launch would show up as a listener on the Chrome debug port.
  const net = require('net');
  const probeDebugPort = () =>
    new Promise((resolve) => {
      const sock = net.connect(9222, '127.0.0.1');
      const done = (value) => {
        try {
          sock.destroy();
        } catch (_) {
          /* ignore */
        }
        resolve(value);
      };
      sock.setTimeout(600);
      sock.on('connect', () => done(true));
      sock.on('error', () => done(false));
      sock.on('timeout', () => done(false));
    });

  const portBefore = await probeDebugPort();
  await wait(3000);
  const portAfter = await probeDebugPort();
  results.push({
    name: 'app does not launch Chrome in the background',
    pass: !(portBefore === false && portAfter === true),
    detail: `debug-port before=${portBefore} after=${portAfter}`,
  });

  let failed = 0;
  for (const result of results) {
    if (!result.pass) failed++;
    const mark = result.pass ? 'PASS' : 'FAIL';
    console.log(`${mark}  ${result.name}${result.detail ? `  (${result.detail})` : ''}`);
  }
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  app.exit(failed ? 1 : 0);
});
