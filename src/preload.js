'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const on = (channel, cb) => {
  const handler = (_event, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('rechrome', {
  bootstrap: () => ipcRenderer.invoke('rechrome:bootstrap'),

  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    update: (patch) => ipcRenderer.invoke('settings:update', patch),
    linkMode: (openInNewTab) => ipcRenderer.send('settings:link-mode', !!openInNewTab),
  },

  history: {
    list: () => ipcRenderer.invoke('history:list'),
    add: (entry) => ipcRenderer.invoke('history:add', entry),
    setTitle: (url, title) => ipcRenderer.invoke('history:title', url, title),
    remove: (id) => ipcRenderer.invoke('history:remove', id),
    clear: () => ipcRenderer.invoke('history:clear'),
  },

  creds: {
    list: () => ipcRenderer.invoke('creds:list'),
    forOrigin: (origin) => ipcRenderer.invoke('creds:for-origin', origin),
    save: (cred) => ipcRenderer.invoke('creds:save', cred),
    remove: (id) => ipcRenderer.invoke('creds:remove', id),
    reveal: (id) => ipcRenderer.invoke('creds:reveal', id),
    neverSave: (origin) => ipcRenderer.invoke('creds:never-save', origin),
    isNever: (origin) => ipcRenderer.invoke('creds:is-never', origin),
  },

  bookmarks: {
    list: () => ipcRenderer.invoke('bookmarks:list'),
    add: (entry) => ipcRenderer.invoke('bookmarks:add', entry),
    remove: (url) => ipcRenderer.invoke('bookmarks:remove', url),
  },

  window: {
    minimize: () => ipcRenderer.send('win:minimize'),
    maximize: () => ipcRenderer.send('win:maximize'),
    close: () => ipcRenderer.send('win:close'),
    isMaximized: () => ipcRenderer.invoke('win:is-maximized'),
    onState: (cb) => on('rechrome:window-state', cb),
  },

  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  openInChrome: (url) => ipcRenderer.invoke('app:open-in-chrome', url),

  /**
   * Cookie hand-off between ReChrome's sessions and real Chrome (via CDP).
   * `urls` is a list of page URLs; `where` is 'default' or 'rechrome'.
   * Returns { synced: <count> } or { synced: null } when Chrome/CDP is down.
   */
  cdp: {
    status: () => ipcRenderer.invoke('cdp:status'),
    syncFromChrome: (urls, where) => ipcRenderer.invoke('cdp:sync-from-chrome', urls, where),
    syncToChrome: (urls, where) => ipcRenderer.invoke('cdp:sync-to-chrome', urls, where),
  },

  /**
   * Google sign-in helper, user-initiated in two steps:
   *   signinOpen(url) → shows the sign-in page in a helper Chrome that stays open
   *   signinSync()    → copies its Google cookies into ReChrome, closes it
   * Returns { ok, synced, reason?, windowOpen? }.
   *
   * `signinGoogleOrigins()` lists the origins of open pages that render a
   * "Sign in with Google" button, so the helper can be offered on third-party
   * sites too; after a successful sync the originating page is reopened.
   */
  signinStatus: () => ipcRenderer.invoke('signin:status'),
  signinOpen: (url) => ipcRenderer.invoke('signin:open', url),
  signinSync: () => ipcRenderer.invoke('signin:sync'),
  signinGoogleOrigins: () => ipcRenderer.invoke('signin:google-origins'),

  quit: () => ipcRenderer.send('app:quit'),
  version: () => ipcRenderer.invoke('app:version'),

  /**
   * Files and links the OS asked ReChrome to open on startup (double-click,
   * "Open with", `ReChrome.exe page.html`). Later ones arrive via onOpenTab.
   */
  launchTargets: () => ipcRenderer.invoke('rechrome:launch-targets'),

  onCommand: (cb) => on('rechrome:command', cb),
  onOpenTab: (cb) => on('rechrome:open-tab', cb),
});
