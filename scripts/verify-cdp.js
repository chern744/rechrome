'use strict';

/**
 * Round-trip verification for the CDP cookie sync used by the app:
 *   set a test cookie in Chrome via CDP -> read it back -> delete it.
 * Reuses an already-running Chrome on DEFAULT_PORT (manageLaunch: false).
 *
 *   node scripts/verify-cdp.js
 */

const { ChromeCdp } = require('../src/cdp');

const cdp = new ChromeCdp({ manageLaunch: false });
const TEST = {
  name: 'rechrome-verify',
  value: 'round-trip-ok',
  domain: '.accounts.google.com',
  path: '/',
  secure: true,
  httpOnly: false,
  sameSite: 'Lax',
};

(async () => {
  const started = await cdp.ensureStarted();
  console.log('CDP ready on port', cdp.port, started.launched ? '(launched)' : '(reused)');

  // Electron -> CDP mapping path
  const mapped = cdp.fromElectronCookies([TEST], 'localhost');
  await cdp.setCookies(mapped);
  console.log('set cookie: OK');

  const cookies = await cdp.getCookies(['https://accounts.google.com/']);
  const found = cookies.find((c) => c.name === TEST.name);
  if (!found) throw new Error('cookie not readable after set');
  console.log('get cookie:', JSON.stringify(found));

  if (found.value !== TEST.value) throw new Error('value mismatch: ' + found.value);
  console.log('ROUND TRIP OK');

  await cdp.deleteCookie({ name: TEST.name, domain: TEST.domain, path: TEST.path });
  const after = await cdp.getCookies(['https://accounts.google.com/']);
  if (after.some((c) => c.name === TEST.name)) throw new Error('cookie not deleted');
  console.log('cleanup: OK');
  process.exit(0);
})().catch((err) => {
  console.error('VERIFY FAILED:', err.message);
  process.exit(1);
});