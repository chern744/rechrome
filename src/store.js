'use strict';

/**
 * Persistent data store for ReChrome.
 *
 * Everything lives in one JSON file inside Electron's userData directory:
 *   {
 *     settings:    { homepage, searchEngine, theme, restoreSession },
 *     history:     [ { id, url, title, favicon, time, visits } ],
 *     credentials: [ { id, origin, username, secret, method, createdAt, updatedAt } ],
 *     neverSave:   [ origin, ... ]
 *   }
 *
 * Password values ("secret") are encrypted with Electron's safeStorage, which
 * uses the OS keychain (DPAPI on Windows, Keychain on macOS, libsecret on
 * Linux). If the OS has no usable encryption backend we fall back to storing
 * the value base64 encoded and flag it with method = "plain", so the UI can warn.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, safeStorage } = require('electron');

const HISTORY_LIMIT = 5000;

const DEFAULTS = {
  settings: {
    homepage: 'https://www.google.com/',
    searchEngine: 'google',
    theme: 'light',
    savePasswords: true,
    openInChrome: true,
    linkClickOpensNewTab: false,
    googleSignInViaChrome: true,
    allowPopups: true,
  },
  history: [],
  credentials: [],
  neverSave: [],
  bookmarks: [],
};

class Store {
  constructor() {
    this.file = path.join(app.getPath('userData'), 'rechrome-data.json');
    this.data = JSON.parse(JSON.stringify(DEFAULTS));
    this._writeTimer = null;
    this._load();
  }

  /* ------------------------------------------------------------------ io */

  _load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = {
        settings: { ...DEFAULTS.settings, ...(parsed.settings || {}) },
        history: Array.isArray(parsed.history) ? parsed.history : [],
        credentials: Array.isArray(parsed.credentials) ? parsed.credentials : [],
        neverSave: Array.isArray(parsed.neverSave) ? parsed.neverSave : [],
        bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
      };
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error('[store] could not read data file, starting fresh:', err.message);
      }
    }
  }

  /** Debounced, atomic write. */
  save(immediate = false) {
    if (this._writeTimer) {
      clearTimeout(this._writeTimer);
      this._writeTimer = null;
    }
    if (immediate) {
      this._write();
      return;
    }
    this._writeTimer = setTimeout(() => {
      this._writeTimer = null;
      this._write();
    }, 250);
  }

  _write() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error('[store] write failed:', err.message);
    }
  }

  flush() {
    if (this._writeTimer) this.save(true);
  }

  /* ---------------------------------------------------------- encryption */

  _encrypt(value) {
    if (!value) return { secret: '', method: 'none' };
    try {
      if (safeStorage.isEncryptionAvailable()) {
        return {
          secret: safeStorage.encryptString(value).toString('base64'),
          method: 'os',
        };
      }
    } catch (err) {
      console.error('[store] encryption failed:', err.message);
    }
    return { secret: Buffer.from(value, 'utf8').toString('base64'), method: 'plain' };
  }

  _decrypt(entry) {
    if (!entry || !entry.secret) return '';
    try {
      if (entry.method === 'os') {
        return safeStorage.decryptString(Buffer.from(entry.secret, 'base64'));
      }
      return Buffer.from(entry.secret, 'base64').toString('utf8');
    } catch (err) {
      console.error('[store] could not decrypt credential:', err.message);
      return '';
    }
  }

  /* ------------------------------------------------------------- settings */

  getSettings() {
    return { ...this.data.settings };
  }

  updateSettings(patch) {
    this.data.settings = { ...this.data.settings, ...patch };
    this.save(true);
    return this.getSettings();
  }

  /* -------------------------------------------------------------- history */

  getHistory() {
    return this.data.history.slice();
  }

  addHistory(entry) {
    if (!entry || !/^https?:/i.test(entry.url || '')) return this.getHistory();
    const now = Date.now();
    const list = this.data.history;
    const top = list[0];

    // Collapse rapid repeat visits to the same page into one row.
    if (top && top.url === entry.url && now - top.time < 60 * 1000) {
      top.time = now;
      top.title = entry.title || top.title;
      top.favicon = entry.favicon || top.favicon;
      top.visits = (top.visits || 1) + 1;
    } else {
      list.unshift({
        id: entry.id || crypto.randomUUID(),
        url: entry.url,
        title: entry.title || entry.url,
        favicon: entry.favicon || '',
        time: now,
        visits: 1,
      });
      if (list.length > HISTORY_LIMIT) list.length = HISTORY_LIMIT;
    }
    this.save();
    return list[0];
  }

  updateHistoryTitle(url, title) {
    const row = this.data.history.find((h) => h.url === url);
    if (row && title) {
      row.title = title;
      this.save();
    }
  }

  removeHistory(id) {
    this.data.history = this.data.history.filter((h) => h.id !== id);
    this.save();
  }

  clearHistory() {
    this.data.history = [];
    this.save(true);
  }

  /* -------------------------------------------------------------- passwords */

  /** Metadata only - never hands out secrets. */
  listCredentials() {
    return this.data.credentials.map((c) => ({
      id: c.id,
      origin: c.origin,
      username: c.username,
      method: c.method,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    }));
  }

  /** Plaintext credentials for one origin (used for autofill). */
  credentialsForOrigin(origin) {
    if (!origin) return [];
    return this.data.credentials
      .filter((c) => c.origin === origin)
      .map((c) => ({ username: c.username, password: this._decrypt(c) }))
      .filter((c) => c.password);
  }

  revealCredential(id) {
    const entry = this.data.credentials.find((c) => c.id === id);
    return entry ? this._decrypt(entry) : '';
  }

  isKnownCredential(origin, username) {
    return this.data.credentials.some(
      (c) => c.origin === origin && c.username === (username || '')
    );
  }

  saveCredential({ origin, username, password }) {
    if (!origin || !password) return null;
    const now = Date.now();
    const existing = this.data.credentials.find(
      (c) => c.origin === origin && c.username === (username || '')
    );
    const enc = this._encrypt(password);

    if (existing) {
      existing.secret = enc.secret;
      existing.method = enc.method;
      existing.updatedAt = now;
      this.save(true);
      return { id: existing.id, updated: true };
    }

    const entry = {
      id: crypto.randomUUID(),
      origin,
      username: username || '',
      secret: enc.secret,
      method: enc.method,
      createdAt: now,
      updatedAt: now,
    };
    this.data.credentials.push(entry);
    this.data.neverSave = this.data.neverSave.filter((o) => o !== origin);
    this.save(true);
    return { id: entry.id, updated: false };
  }

  removeCredential(id) {
    this.data.credentials = this.data.credentials.filter((c) => c.id !== id);
    this.save(true);
  }

  neverSaveOrigin(origin) {
    if (origin && !this.data.neverSave.includes(origin)) {
      this.data.neverSave.push(origin);
      this.save(true);
    }
  }

  isNeverSaveOrigin(origin) {
    return this.data.neverSave.includes(origin);
  }

  /* -------------------------------------------------------------- bookmarks */

  listBookmarks() {
    return this.data.bookmarks.slice();
  }

  addBookmark({ url, title, favicon }) {
    if (!url || this.data.bookmarks.some((b) => b.url === url)) return this.listBookmarks();
    this.data.bookmarks.unshift({ url, title: title || url, favicon: favicon || '', time: Date.now() });
    this.save(true);
    return this.listBookmarks();
  }

  removeBookmark(url) {
    this.data.bookmarks = this.data.bookmarks.filter((b) => b.url !== url);
    this.save(true);
    return this.listBookmarks();
  }

  /* ------------------------------------------------------------ everything */

  clearBrowsingData() {
    this.data.history = [];
    this.save(true);
  }
}

module.exports = { Store, DEFAULTS };
