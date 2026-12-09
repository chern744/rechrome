'use strict';
/**
 * A second launch must forward its file to the running window instead of
 * starting a rival instance (and fighting over the cookie DB).
 *
 *   npx electron scripts/verify-second-instance.js
 */
const { app, BrowserWindow } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PROFILE = path.join(__dirname, '..', '.shots', 'second-instance-profile');
fs.rmSync(PROFILE, { recursive: true, force: true });
fs.mkdirSync(PROFILE, { recursive: true });
app.setPath('userData', PROFILE);

const DOC = path.join(PROFILE, 'forwarded.html');
fs.writeFileSync(DOC, '<!doctype html><meta charset="utf-8"><title>Forwarded File</title><h1>hi</h1>');

require('../src/main.js');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const expected = new URL(`file:///${DOC.replace(/\\/g, '/')}`).href;

async function main() {
  await app.whenReady();
  let win = null;
  for (let i = 0; i < 40 && !win; i++) {
    await wait(250);
    win = BrowserWindow.getAllWindows()[0];
  }
  if (!win) throw new Error('no window was created');

  // Wait until the UI is up and has pulled its (empty) launch targets, i.e. its
  // open-tab listener is bound.
  for (let i = 0; i < 40; i++) {
    await wait(250);
    const tabs = await win.webContents.executeJavaScript('state.tabs.length');
    if (tabs > 0) break;
  }

  // Same profile as this process, so the new one joins us as a second instance.
  const child = spawn(process.execPath, ['.', DOC, `--user-data-dir=${PROFILE}`], {
    cwd: path.join(__dirname, '..'),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childOut = '';
  child.stdout.on('data', (d) => { childOut += d; });
  child.stderr.on('data', (d) => { childOut += d; });

  const exited = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 30000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  let tabs = [];
  for (let i = 0; i < 30; i++) {
    tabs = await win.webContents.executeJavaScript('state.tabs.map((t) => t.url)');
    if (tabs.includes(expected)) break;
    await wait(500);
  }

  let titles = [];
  for (let i = 0; i < 20; i++) {
    titles = await win.webContents.executeJavaScript('state.tabs.map((t) => t.title)');
    if (titles.includes('Forwarded File')) break;
    await wait(500);
  }

  console.log('second instance exit code:', exited);
  console.log('tabs:', JSON.stringify(tabs));
  console.log('titles:', JSON.stringify(titles));

  if (exited !== 0) throw new Error(`second instance should exit cleanly, got ${exited}`);
  if (!tabs.includes(expected)) throw new Error('the running window did not receive the file');
  if (!titles.includes('Forwarded File')) throw new Error('the forwarded file never loaded');

  console.log('SECOND-INSTANCE VERIFY OK');
  app.exit(0);
}

main().catch((err) => {
  console.error('SECOND-INSTANCE VERIFY FAILED:', err.message);
  app.exit(1);
});
