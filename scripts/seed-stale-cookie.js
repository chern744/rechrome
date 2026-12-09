'use strict';
/**
 * Plants a corrupted Google session in ReChrome's real profile, so the next
 * app start has to clear-then-set instead of merging.
 *
 *   npx electron scripts/seed-stale-cookie.js
 */
const { app, session } = require('electron');
const path = require('path');

app.setPath('userData', path.join(process.env.APPDATA || '', 'ReChrome'));
app.disableHardwareAcceleration();

(async () => {
  await app.whenReady();
  const s = session.fromPartition('persist:rechrome');
  // A junk SID is exactly the state that breaks accounts.google.com: the name
  // is real, the value is from an older flow.
  await s.cookies.set({ name: 'SID', value: 'STALE-JUNK-VALUE', url: 'https://google.com/', domain: '.google.com', path: '/', secure: true, httpOnly: false });
  await s.cookies.set({ name: 'rechrome-stale-probe', value: 'should-be-gone', url: 'https://accounts.google.com/', domain: '.accounts.google.com', path: '/', secure: true });
  const after = await s.cookies.get({ domain: 'google.com' });
  const sid = after.find((c) => c.name === 'SID');
  console.log(`seeded. SID=${sid && sid.value}, probe=${after.some((c) => c.name === 'rechrome-stale-probe')}`);
  app.exit(0);
})();