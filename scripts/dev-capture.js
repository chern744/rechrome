'use strict';

/**
 * Dev-only harness: boots the real app against a throwaway profile, optionally
 * drives a scenario (history, settings, passwords, omnibox, login, autofill,
 * tabs), then saves a PNG screenshot and exits.
 *
 *   npx electron scripts/dev-capture.js
 *   set SCENARIO=history && npx electron scripts/dev-capture.js
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const { app, BrowserWindow } = require('electron');

const OUT_DIR = path.join(__dirname, '..', '.shots');
const PROFILE = path.join(OUT_DIR, 'profile');

if (!process.env.KEEP_PROFILE) fs.rmSync(PROFILE, { recursive: true, force: true });
fs.mkdirSync(PROFILE, { recursive: true });
app.setPath('userData', PROFILE);

require('../src/main.js');

app.on('web-contents-created', (_event, contents) => {
  contents.on('console-message', (...args) => {
    // Electron 33+: (event, level, message, line, sourceId); newer: (details)
    const details = args[0] && typeof args[0] === 'object' && 'message' in args[0] ? args[0] : null;
    const level = details ? details.level : args[1];
    const message = details ? details.message : args[2];
    const isError = level === 3 || level === 'error' || (typeof level === 'number' && level >= 3);
    if (isError) console.log(`[renderer-error:${contents.getType()}]`, message);
  });
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startTestServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url.startsWith('/login')) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<!doctype html><html><head><title>Sign in · Example</title>
          <style>
            body{font-family:'Segoe UI',Arial,sans-serif;background:#f8f9fa;display:grid;place-items:center;height:100vh;margin:0;color:#202124}
            .card{background:#fff;padding:36px 40px;border-radius:12px;box-shadow:0 1px 3px rgba(60,64,67,.3),0 4px 12px rgba(60,64,67,.15);width:340px}
            h1{font-size:20px;font-weight:500;margin:0 0 4px} p{color:#5f6368;font-size:13px;margin:0 0 22px}
            label{display:block;font-size:12px;color:#5f6368;margin-bottom:14px}
            input{display:block;width:100%;height:36px;margin-top:6px;padding:0 10px;border:1px solid #dadce0;border-radius:6px;font-size:14px;box-sizing:border-box}
            button{margin-top:8px;width:100%;height:36px;border:0;border-radius:6px;background:#1a73e8;color:#fff;font-size:14px;font-weight:500;cursor:pointer}
          </style></head><body>
          <form class="card" id="f" action="/home" method="get">
            <h1>Sign in</h1><p>to continue to Example Account</p>
            <label>Email<input id="u" name="email" type="email" autocomplete="username"></label>
            <label>Password<input id="p" name="password" type="password" autocomplete="current-password"></label>
            <button id="login" type="submit">Sign in</button>
          </form></body></html>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>Signed in</title><h1 style="font-family:Segoe UI,Arial;padding:40px">You are signed in.</h1>');
    });
    server.listen(8899, '127.0.0.1', () => resolve(server));
  });
}

const scenarios = {
  async default() {},

  async history(win) {
    await win.webContents.executeJavaScript(`
      (async () => {
        const samples = [
          ['https://github.com/electron/electron', 'Electron: Build cross-platform desktop apps'],
          ['https://developer.mozilla.org/en-US/docs/Web/HTML', 'HTML: HyperText Markup Language | MDN'],
          ['https://www.google.com/search?q=chromium+webview', 'chromium webview - Google Search'],
          ['https://news.ycombinator.com/', 'Hacker News'],
          ['https://www.wikipedia.org/', 'Wikipedia'],
          ['https://www.google.com/', 'Google'],
          ['https://stackoverflow.com/questions/tagged/electron', 'Newest electron questions - Stack Overflow'],
          ['https://www.npmjs.com/package/electron', 'electron - npm'],
        ];
        for (let i = 0; i < samples.length; i++) {
          await window.rechrome.history.add({ url: samples[i][0], title: samples[i][1], favicon: '' });
        }
        state.history = await window.rechrome.history.list();
        goActive({ internal: 'history' });
      })();
    `);
  },

  async settings(win) {
    await win.webContents.executeJavaScript(`goActive({ internal: 'settings' });`);
  },

  async passwords(win) {
    await win.webContents.executeJavaScript(`
      (async () => {
        await window.rechrome.creds.save({ origin: 'https://accounts.google.com', username: 'bryce@example.com', password: 'correct-horse-battery' });
        await window.rechrome.creds.save({ origin: 'https://github.com', username: 'bryce', password: 'hunter2hunter2' });
        state.credentials = await window.rechrome.creds.list();
        goActive({ internal: 'passwords' });
      })();
    `);
  },

  async omnibox(win) {
    await win.webContents.executeJavaScript(`
      (async () => {
        await window.rechrome.history.add({ url: 'https://github.com/electron/electron', title: 'Electron', favicon: '' });
        await window.rechrome.history.add({ url: 'https://www.google.com/search?q=electron+autofill', title: 'electron autofill - Google Search', favicon: '' });
        await window.rechrome.history.add({ url: 'https://www.npmjs.com/package/electron', title: 'electron - npm', favicon: '' });
        state.history = await window.rechrome.history.list();
        dom.input.focus();
        dom.input.value = 'electron';
        dom.input.dispatchEvent(new Event('input'));
      })();
    `);
  },

  async login(win) {
    await startTestServer();
    await win.webContents.executeJavaScript(`
      (async () => {
        const tab = createTab('http://127.0.0.1:8899/login');
        await new Promise((resolve) => {
          tab.webview.addEventListener('did-stop-loading', resolve, { once: true });
        });
        await new Promise((r) => setTimeout(r, 1200));
        await tab.webview.executeJavaScript(\`
          document.querySelector('#u').value = 'bryce@example.com';
          document.querySelector('#p').value = 'hunter2-very-secret';
          document.querySelector('#p').dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#login').click();
        \`);
      })();
    `);
    await wait(2500);
  },

  async autofill(win) {
    await startTestServer();
    await win.webContents.executeJavaScript(`
      (async () => {
        await window.rechrome.creds.save({ origin: 'http://127.0.0.1:8899', username: 'bryce@example.com', password: 'hunter2-very-secret' });
        state.credentials = await window.rechrome.creds.list();
        createTab('http://127.0.0.1:8899/login');
      })();
    `);
    await wait(3500);
    const result = await win.webContents.executeJavaScript(`
      (async () => {
        const tab = activeTab();
        return tab.webview.executeJavaScript(\`
          JSON.stringify({ user: document.querySelector('#u').value, pass: document.querySelector('#p').value })
        \`);
      })();
    `);
    console.log('autofill result', result);
  },

  async ghost(win) {
    await win.webContents.executeJavaScript(`
      (async () => {
        await window.rechrome.history.add({ url: 'https://github.com/electron/electron', title: 'Electron', favicon: '' });
        await window.rechrome.history.add({ url: 'https://www.google.com/search?q=git+commands', title: 'git commands - Google Search', favicon: '' });
        await window.rechrome.history.add({ url: 'https://gitlab.com/explore', title: 'GitLab', favicon: '' });
        state.history = await window.rechrome.history.list();
        dom.input.focus();
        dom.input.value = 'git';
        dom.input.dispatchEvent(new Event('input'));
      })();
    `);
  },

  async bookmarks(win) {
    await win.webContents.executeJavaScript(`
      (async () => {
        await window.rechrome.bookmarks.add({ url: 'https://github.com/electron/electron', title: 'Electron', favicon: '' });
        await window.rechrome.bookmarks.add({ url: 'https://developer.mozilla.org/en-US/docs/Web/HTML', title: 'HTML: HyperText Markup Language | MDN', favicon: '' });
        await window.rechrome.bookmarks.add({ url: 'https://news.ycombinator.com/', title: 'Hacker News', favicon: '' });
        state.bookmarks = await window.rechrome.bookmarks.list();
        goActive({ internal: 'bookmarks' });
      })();
    `);
  },

  async google(win) {
    const source = fs.readFileSync(path.join(__dirname, 'probe-google-signin.js'), 'utf8');
    const result = await win.webContents.executeJavaScript(source);
    console.log(result);
  },

  async menu(win) {
    await win.webContents.executeJavaScript(`toggleMenu(true);`);
  },

  async error(win) {
    await win.webContents.executeJavaScript(`createTab('http://127.0.0.1:9/does-not-exist');`);
    await wait(2500);
  },

  async dark(win) {
    await win.webContents.executeJavaScript(`
      (async () => {
        state.settings = await window.rechrome.settings.update({ theme: 'dark' });
        applyTheme();
        goActive({ internal: 'history' });
      })();
    `);
  },

  async tabstrip(win) {
    await win.webContents.executeJavaScript(`
      createTab('https://www.wikipedia.org/');
      createTab('https://news.ycombinator.com/');
      activateTab(state.tabs[1].id);
    `);
  },

  async tabs(win) {
    await win.webContents.executeJavaScript(`
      createTab('https://www.wikipedia.org/');
      createTab('https://news.ycombinator.com/');
      createTab('https://developer.mozilla.org/');
      activateTab(state.tabs[1].id);
    `);
  },
};

app.whenReady().then(async () => {
  const scenario = process.env.SCENARIO || 'default';
  const delay = Number(process.env.CAPTURE_DELAY || 7000);

  await wait(delay);
  const [win] = BrowserWindow.getAllWindows();
  if (!win) {
    console.error('no window');
    app.exit(1);
    return;
  }

  try {
    if (scenarios[scenario]) await scenarios[scenario](win);
  } catch (err) {
    console.error('scenario failed:', err);
  }
  await wait(Number(process.env.SCENARIO_DELAY || 1600));

  try {
    const image = await win.webContents.capturePage();
    fs.writeFileSync(path.join(OUT_DIR, `${scenario}.png`), image.toPNG());
    const info = await win.webContents.executeJavaScript(`
      JSON.stringify({
        tabs: state.tabs.map(t => ({ kind: t.kind, url: t.kind === 'internal' ? t.internal : t.url, title: t.title })),
        active: state.activeId,
        creds: state.credentials.length,
        history: state.history.length
      })
    `);
    console.log('captured', path.join(OUT_DIR, `${scenario}.png`));
    console.log('state', info);
  } catch (err) {
    console.error('capture failed:', err);
  }
  app.exit(0);
});
