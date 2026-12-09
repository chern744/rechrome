'use strict';
/**
 * Checks that ReChrome's real profile (the one the packaged app uses) is
 * signed in to Google — no CDP involved, just the stored session.
 *
 *   npx electron scripts/verify-app-login.js
 */
const { app, BrowserWindow, session } = require('electron');
const path = require('path');

// ReChrome's packaged profile: %APPDATA%\ReChrome
app.setPath('userData', path.join(process.env.APPDATA || '', 'ReChrome'));
app.disableHardwareAcceleration();

const CHROME_FULL = process.versions.chrome;
const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_FULL.split('.')[0]}.0.0.0 Safari/537.36`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await app.whenReady();
  console.log('profile:', app.getPath('userData'));

  const s = session.fromPartition('persist:rechrome');
  const all = await s.cookies.get({});
  const google = all.filter((c) => (c.domain || '').includes('google'));
  const authNames = ['SID', 'HSID', 'SSID', 'SAPISID', '__Secure-1PSID', '__Secure-3PSID'];
  const present = authNames.filter((n) => google.some((c) => c.name === n));
  console.log(`stored cookies: ${all.length} total, ${google.length} google`);
  console.log('auth cookies:', present.join(', ') || 'NONE');
  if (!present.length) throw new Error('no Google auth cookies in the app profile');

  s.setUserAgent(UA);
  const win = new BrowserWindow({ width: 1200, height: 800, show: false, webPreferences: { partition: 'persist:rechrome' } });
  await win.loadURL('https://www.google.com/');
  await sleep(2500);
  const probe = await win.webContents.executeJavaScript(`(() => {
    const signedIn = !!document.querySelector('a[href*="SignOutOptions"], img[aria-label*="Google Account"], a[aria-label*="Google Account"]');
    const signIn = Array.from(document.querySelectorAll('a,span,div')).some((el) => (el.textContent || '').trim() === 'Sign in');
    return { title: document.title, url: location.href, signedIn, signInLink: signIn };
  })()`);
  console.log('google.com:', JSON.stringify(probe));
  win.destroy();
  if (!probe.signedIn) throw new Error('google.com did not render a signed-in account menu');
  console.log('APP LOGIN VERIFY OK');
  app.exit(0);
}

main().catch((err) => {
  console.error('APP LOGIN VERIFY FAILED:', err.message);
  app.exit(1);
});
setTimeout(() => { console.error('TIMEOUT'); app.exit(1); }, 90000);