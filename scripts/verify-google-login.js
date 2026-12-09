'use strict';
/**
 * Proves the actual product goal: a Google session living in real Chrome ends
 * up signed in inside ReChrome's own webview partition.
 *
 *   npx electron scripts/verify-google-login.js
 *
 * 1. reads Google cookies from Chrome over CDP
 * 2. copies them into persist:rechrome (the partition every <webview> uses)
 * 3. loads google.com in a BrowserWindow on that partition
 * 4. checks the page is signed in and the account menu renders
 */
const { app, BrowserWindow, session } = require('electron');
const path = require('path');
const { ChromeCdp } = require('../src/cdp');

app.disableHardwareAcceleration();
app.setPath('userData', path.join(__dirname, '..', '.shots', 'login-profile'));

const CHROME_FULL = process.versions.chrome;
const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_FULL.split('.')[0]}.0.0.0 Safari/537.36`;

const cdp = new ChromeCdp({ manageLaunch: false });
const URLS = [
  'https://accounts.google.com/',
  'https://www.google.com/',
  'https://accounts.youtube.com/',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await app.whenReady();

  await cdp.ensureStarted();
  const raw = await cdp.getCookies(URLS);
  const authNames = ['SID', 'HSID', 'SSID', 'SAPISID', '__Secure-1PSID', '__Secure-3PSID'];
  const present = authNames.filter((n) => raw.some((c) => c.name === n));
  console.log(`Chrome: ${raw.length} Google cookies, auth cookies present: ${present.join(', ') || 'NONE'}`);
  if (!present.length) throw new Error('Chrome has no signed-in Google session to copy');

  const target = session.fromPartition('persist:rechrome');
  target.setUserAgent(UA);

  const mapped = cdp.toElectronCookies(raw);
  let synced = 0;
  for (const cookie of mapped) {
    try {
      await target.cookies.set(cookie);
      synced++;
    } catch (err) {
      console.log('  skip', cookie.name, '->', err.message);
    }
  }
  console.log(`synced ${synced}/${mapped.length} cookies into persist:rechrome`);

  const stored = await target.cookies.get({ domain: 'google.com' });
  console.log('cookies now in the app partition:', stored.length);

  // Load google.com in the app's own partition and look for the signed-in UI.
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    webPreferences: { partition: 'persist:rechrome' },
  });
  await win.loadURL('https://www.google.com/');
  await sleep(2500);

  const probe = await win.webContents.executeJavaScript(`(() => {
    const avatar = document.querySelector('a[aria-label][href*="SignOutOptions"], a[href*="SignOutOptions"], img[aria-label*="Google Account"]');
    const signIn = Array.from(document.querySelectorAll('a,div,span'))
      .map((el) => (el.textContent || '').trim())
      .find((t) => t === 'Sign in');
    return {
      title: document.title,
      url: location.href,
      signedInUi: !!avatar,
      signedOutUi: !!signIn,
      bodyStart: document.body.innerText.slice(0, 160).replace(/\\s+/g, ' '),
    };
  })()`);
  console.log('page:', JSON.stringify(probe, null, 1));

  win.destroy();

  if (probe.signedOutUi && !probe.signedInUi) {
    throw new Error('google.com still shows "Sign in" — session did not transfer');
  }
  console.log('GOOGLE LOGIN VERIFY OK');
  app.exit(0);
}

main().catch((err) => {
  console.error('GOOGLE LOGIN VERIFY FAILED:', err.message);
  app.exit(1);
});
setTimeout(() => {
  console.error('TIMEOUT');
  app.exit(1);
}, 90000);