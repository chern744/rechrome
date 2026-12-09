'use strict';
/**
 * End-to-end cookie sync verification (both directions), using the same
 * mapping functions the app uses.
 *
 *   npx electron scripts/verify-sync.js
 *
 * Requires a Chrome with a debug port (it will launch one if needed).
 */
const { app, session } = require('electron');
const path = require('path');
const { ChromeCdp } = require('../src/cdp');

app.disableHardwareAcceleration();
app.setPath('userData', path.join(__dirname, '..', '.shots', 'verify-profile'));

const cdp = new ChromeCdp({ manageLaunch: true });

async function main() {
  await app.whenReady();
  const status = await cdp.ensureStarted();
  console.log('CDP ready on port', cdp.port, status.launched ? '(launched)' : '(reused)');

  const host = 'accounts.google.com';
  const url = `https://${host}/`;
  const s = session.fromPartition('persist:rechrome');

  // --- Direction 1: Chrome -> Electron --------------------------------
  const raw = await cdp.getCookies([url]);
  console.log('cookies in Chrome:', raw.length);
  if (!raw.length) {
    console.log('SKIP: no cookies in Chrome for', host);
  } else {
    const mapped = cdp.toElectronCookies(raw);
    let synced = 0;
    for (const cookie of mapped) {
      try {
        await s.cookies.set(cookie);
        synced++;
      } catch (err) {
        console.log('  skip', cookie.name, '->', err.message);
      }
    }
    console.log(`Chrome -> Electron: ${synced}/${mapped.length} cookies set`);
    if (!synced) throw new Error('no cookies synced from Chrome');

    // Spot-check one against the origin copy.
    const probe = mapped.find((c) => !c.name.startsWith('__Host-')) || mapped[0];
    const stored = await s.cookies.get({ name: probe.name });
    if (!stored.length) throw new Error(`cookie ${probe.name} not present after sync`);
    if (stored[0].value !== probe.value) throw new Error(`value mismatch for ${probe.name}`);
    console.log(`verified ${probe.name} (domain=${stored[0].domain}, sameSite=${stored[0].sameSite})`);
  }

  // --- Direction 2: Electron -> Chrome --------------------------------
  const testName = 'rechrome-sync-test';
  await s.cookies.set({
    name: testName,
    value: 'to-chrome-ok',
    url,
    domain: `.${host}`,
    path: '/',
    secure: true,
    httpOnly: false,
    sameSite: 'lax',
    expirationDate: Math.floor(Date.now() / 1000) + 3600,
  });
  const fromElectron = await s.cookies.get({ name: testName });
  if (!fromElectron.length) throw new Error('test cookie not stored in Electron session');

  const toCdp = cdp.fromElectronCookies(fromElectron, host);
  console.log('mapped for CDP:', JSON.stringify(toCdp[0]));
  await cdp.setCookies(toCdp);
  const back = await cdp.getCookies([url]);
  const found = back.find((c) => c.name === testName);
  if (!found) throw new Error('test cookie not visible in Chrome after sync');
  if (found.value !== 'to-chrome-ok') throw new Error('value mismatch in Chrome: ' + found.value);
  console.log(`Electron -> Chrome: verified ${testName} (expires=${found.expires})`);

  await cdp.deleteCookie({ name: testName, domain: `.${host}`, path: '/' });
  await s.cookies.remove(url, testName);
  console.log('cleanup: OK');
  console.log('SYNC VERIFY OK');
  app.exit(0);
}

main().catch((err) => {
  console.error('SYNC VERIFY FAILED:', err.message);
  app.exit(1);
});
setTimeout(() => { console.error('TIMEOUT'); app.exit(1); }, 60000);