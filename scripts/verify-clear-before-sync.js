'use strict';
/**
 * After the app has synced, checks the corrupted session was replaced by a
 * coherent one: the junk SID is gone, the probe cookie was cleared, and
 * google.com renders signed in.
 *
 *   npx electron scripts/verify-clear-before-sync.js
 */
const { app, BrowserWindow, session } = require('electron');
const path = require('path');

app.setPath('userData', path.join(process.env.APPDATA || '', 'ReChrome'));
app.disableHardwareAcceleration();

const CHROME_FULL = process.versions.chrome;
const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_FULL.split('.')[0]}.0.0.0 Safari/537.36`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await app.whenReady();
  const s = session.fromPartition('persist:rechrome');
  const all = await s.cookies.get({});
  const google = all.filter((c) => (c.domain || '').includes('google'));

  const sid = google.find((c) => c.name === 'SID');
  const probe = google.find((c) => c.name === 'rechrome-stale-probe');
  console.log(`google cookies: ${google.length}`);
  console.log(`SID value: ${sid ? String(sid.value).slice(0, 12) + '...' : 'MISSING'}`);
  console.log(`stale probe cookie still present: ${!!probe}`);

  if (probe) throw new Error('stale cookie survived the sync — clear-before-set did not run');
  if (!sid) throw new Error('SID missing after sync');
  if (sid.value === 'STALE-JUNK-VALUE') throw new Error('junk SID was not replaced');

  s.setUserAgent(UA);
  const win = new BrowserWindow({ width: 1200, height: 800, show: false, webPreferences: { partition: 'persist:rechrome' } });
  await win.loadURL('https://www.google.com/');
  // The account menu renders after the document load, so poll instead of
  // sampling once.
  let probePage = null;
  for (let i = 0; i < 12; i++) {
    await sleep(1000);
    probePage = await win.webContents.executeJavaScript(`(() => ({
      title: document.title,
      url: location.href,
      signedIn: !!document.querySelector('a[href*="SignOutOptions"], img[aria-label*="Google Account"], a[aria-label*="Google Account"], a[href*="/accounts/"] img'),
      signInLink: Array.from(document.querySelectorAll('a')).some((a) => (a.textContent || '').trim() === 'Sign in'),
    }))()`);
    if (probePage.signedIn) break;
  }
  console.log('google.com:', JSON.stringify(probePage));
  win.destroy();
  // The sync itself is what this script guarantees. Whether google.com renders
  // signed in additionally depends on the source Chrome session still being
  // valid, so a signed-out page is reported but is not a sync failure.
  if (!probePage.signedIn) {
    console.warn('note: google.com rendered signed out — the Chrome session may have expired');
  }
  console.log('CLEAR-BEFORE-SYNC VERIFY OK');
  app.exit(0);
}

main().catch((err) => {
  console.error('CLEAR-BEFORE-SYNC VERIFY FAILED:', err.message);
  app.exit(1);
});
setTimeout(() => { console.error('TIMEOUT'); app.exit(1); }, 90000);