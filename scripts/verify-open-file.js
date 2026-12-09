'use strict';
/**
 * Checks that a file and a link handed to ReChrome on the command line become
 * tabs instead of being ignored in favour of the homepage.
 *
 *   npx electron scripts/verify-open-file.js
 */
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const PROFILE = path.join(__dirname, '..', '.shots', 'open-file-profile');
app.setPath('userData', PROFILE);

fs.rmSync(PROFILE, { recursive: true, force: true });
fs.mkdirSync(PROFILE, { recursive: true });

const DOC = path.join(PROFILE, 'hello.html');
fs.writeFileSync(DOC, '<!doctype html><meta charset="utf-8"><title>Hello File</title><h1>local</h1>');

const LINK = 'https://example.com/';

// Simulate "Open with ReChrome": a dev launch passes the app path first, then
// the documents. (A packaged app passes only the documents.)
process.argv = [process.execPath, '.', DOC, LINK];

require('../src/main.js');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  await app.whenReady();
  await wait(500);

  let win = BrowserWindow.getAllWindows()[0];
  for (let i = 0; i < 40 && !win; i++) {
    await wait(250);
    win = BrowserWindow.getAllWindows()[0];
  }
  if (!win) throw new Error('no window was created');

  if (win.webContents.isLoading()) {
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
  }

  // Tabs are created asynchronously once the UI pulls its launch targets and
  // the file/webview title arrives, so poll for a settled state.
  let tabs = [];
  let titles = [];
  for (let i = 0; i < 40; i++) {
    await wait(500);
    tabs = await win.webContents.executeJavaScript('state.tabs.map((t) => t.url)');
    titles = await win.webContents.executeJavaScript('state.tabs.map((t) => t.title)');
    if (tabs.length >= 2 && titles.some((t) => t === 'Hello File')) break;
  }

  const expectedFile = new URL(`file:///${DOC.replace(/\\/g, '/')}`).href;
  console.log('tabs:', JSON.stringify(tabs));
  console.log('titles:', JSON.stringify(titles));

  if (tabs.length !== 2) throw new Error(`expected 2 tabs, got ${tabs.length}`);
  if (tabs[0] !== expectedFile) throw new Error(`file tab is ${tabs[0]}, expected ${expectedFile}`);
  if (tabs[1] !== LINK) throw new Error(`link tab is ${tabs[1]}, expected ${LINK}`);
  if (!titles.includes('Hello File')) throw new Error('the local file never loaded');
  if (tabs.some((url) => url.includes('google.com'))) throw new Error('homepage tab should not be opened');

  console.log('OPEN-FILE VERIFY OK');
  app.exit(0);
}

main().catch((err) => {
  console.error('OPEN-FILE VERIFY FAILED:', err.message);
  app.exit(1);
});
