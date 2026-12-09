'use strict';
/**
 * Verifies ChromeCdp can launch its own debug-enabled Chrome even when the
 * user already has Chrome open with the default profile (the case that used to
 * fail with "Chrome did not open CDP ... within 10000ms").
 *
 *   node scripts/verify-launch.js
 */
const os = require('os');
const path = require('path');
const { ChromeCdp } = require('../src/cdp');

const cdp = new ChromeCdp({
  port: 9333,
  userDataDir: path.join(os.tmpdir(), 'rechrome-launch-check'),
  manageLaunch: true,
});

(async () => {
  console.log('port 9333 already serving CDP?', await cdp.probe());
  const status = await cdp.ensureStarted();
  console.log('ensureStarted:', JSON.stringify(status));
  if (!status.launched) throw new Error('expected a fresh launch, reused something instead');

  await cdp.openApp('https://accounts.google.com/');
  console.log('openApp: OK (sign-in window opened in the managed profile)');

  const cookies = await cdp.getCookies(['https://accounts.google.com/']);
  console.log('CDP reachable, cookie count:', cookies.length);

  cdp.stop();
  console.log('LAUNCH VERIFY OK');
})().catch((err) => {
  console.error('LAUNCH VERIFY FAILED:', err.message);
  try { cdp.stop(); } catch (_) {}
  process.exit(1);
});