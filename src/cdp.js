'use strict';

/**
 * Minimal Chrome DevTools Protocol client for ReChrome.
 *
 * Electron ships no WebSocket (and the app has no ws/undici dependency), so
 * this implements just enough of the protocol over a raw TCP socket:
 *   - HTTP upgrade handshake with a masked frame writer
 *   - text-frame parsing (0x1), close (0x8); permessage-deflate is never
 *     requested, so the server never compresses frames
 *   - id/matching request-response RPC with timeouts
 *
 * Usage:
 *   const cdp = new ChromeCdp();
 *   const status = await cdp.ensureStarted();        // launch Chrome w/ debug port
 *   const cookies = await cdp.getCookies('https://accounts.google.com');
 *   await cdp.setCookies([{ name: 'x', value: 'y', domain: 'accounts.google.com', path: '/' }]);
 *   await cdp.stop();
 */

const http = require('http');
const net = require('net');
const crypto = require('crypto');

const DEFAULT_PORT = 9222;
const RPC_TIMEOUT_MS = 8000;
const LAUNCH_WAIT_MS = 10000;

/* CDP and Electron disagree on both the spelling and casing of SameSite:
 *   CDP      : Lax | Strict | None
 *   Electron : lax | strict | no_restriction | unspecified
 * Sending "Lax" to Electron fails with "Failed to convert 'Lax' to an
 * appropriate cookie same site value". */
const COOKIE_SAMESITE_TO_ELECTRON = {
  lax: 'lax',
  strict: 'strict',
  none: 'no_restriction',
  no_restriction: 'no_restriction',
  unspecified: 'unspecified',
};

const COOKIE_SAMESITE_TO_CDP = {
  lax: 'Lax',
  strict: 'Strict',
  no_restriction: 'None',
};

/* ------------------------------------------------------- cookie helpers */

/**
 * RFC 6265 domain-match: does `domain` (`.google.com`) apply to any of `urls`
 * (`https://www.google.com/`)? A leading dot is optional and a cookie applies
 * to its own host plus every subdomain of it.
 */
function domainMatchesUrls(domain, urls) {
  const bare = String(domain || '').replace(/^\./, '');
  if (!bare || !urls || !urls.length) return false;
  return urls.some((u) => {
    try {
      const host = new URL(u).hostname;
      return host === bare || host.endsWith('.' + bare);
    } catch (_) {
      return false;
    }
  });
}

/**
 * Delete every cookie in `session` that belongs to `urls`.
 *
 * Overwriting cookies one by one leaves a mixed session behind: an old SID
 * paired with a fresh HSID, or a stale `__Secure-*` copy on a sibling domain.
 * Google's sign-in page refuses to render against that state, so the sync
 * clears the old set first and then installs a coherent one.
 *
 * Only cookies matching `urls` are touched — the rest of the session is left
 * alone.
 */
async function clearCookiesFor(session, urls) {
  if (!session || !session.cookies || !urls || !urls.length) return 0;
  let cleared = 0;
  // One pass is not enough: the same name can sit at several scopes (host-only
  // plus a domain cookie, or two paths), and removing by URL hits only the one
  // that URL resolves to. Repeat until nothing matching is left, so a jar that
  // already holds duplicates is repaired rather than added to.
  for (let pass = 0; pass < 4; pass++) {
    const existing = await session.cookies.get({});
    const stale = existing.filter((cookie) => domainMatchesUrls(cookie.domain, urls));
    if (!stale.length) break;
    for (const cookie of stale) {
      const host = String(cookie.domain).replace(/^\./, '');
      const url = `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path || '/'}`;
      try {
        await session.cookies.remove(url, cookie.name);
        cleared++;
      } catch (_) {
        /* a cookie we cannot address individually is not fatal */
      }
    }
  }
  return cleared;
}

/* ------------------------------------------------------------- HTTP helper */

function httpJson(port, host, path) {
  return new Promise((resolve, reject) => {
    http
      .get({ host, port, path, headers: { Host: `${host}:${port}` } }, (res) => {
        let buf = '';
        res.on('data', (d) => (buf += d));
        res.on('end', () => {
          try {
            resolve(JSON.parse(buf));
          } catch (err) {
            reject(new Error(`CDP HTTP ${path} returned non-JSON: ${buf.slice(0, 120)}`));
          }
        });
      })
      .on('error', reject);
  });
}

/* ---------------------------------------------------------- raw WebSocket */

class CdpSocket {
  constructor(host, port, wsPath) {
    this.host = host;
    this.port = port;
    this.wsPath = wsPath;
    this.buf = Buffer.alloc(0);
    this.pending = new Map();
    this.nextId = 0;
    this.closed = false;
    this.onEvent = null; // (method, params) => void
    this.sock = net.connect(port, host, () => {
      const key = crypto.randomBytes(16).toString('base64');
      this.sock.write(
        `GET ${wsPath} HTTP/1.1\r\n` +
          `Host: ${host}:${port}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    this.sock.setNoDelay(true);
    this.sock.on('data', (d) => this._onData(d));
    this.sock.on('error', (err) => this._fail(err));
    this.sock.on('close', () => this._fail(new Error('CDP socket closed')));
  }

  _fail(err) {
    if (this.closed) return;
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  _onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    // Skip the HTTP upgrade response headers before parsing frames.
    if (!this._headersDone) {
      const sep = this.buf.indexOf('\r\n\r\n');
      if (sep === -1) return;
      const headers = this.buf.slice(0, sep).toString();
      this.buf = this.buf.slice(sep + 4);
      if (!headers.includes('101')) {
        this._fail(new Error(`CDP upgrade failed: ${headers.slice(0, 200)}`));
        return;
      }
      this._headersDone = true;
    }
    this._processFrames();
  }

  _processFrames() {
    while (this.buf.length >= 2) {
      const opcode = this.buf[0] & 0x0f;
      let len = this.buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        len = Number(this.buf.readBigUInt64BE(2));
        offset = 10;
      }
      if (this.buf.length < offset + len) return;
      const payload = this.buf.slice(offset, offset + len);
      this.buf = this.buf.slice(offset + len);

      if (opcode === 0x1) {
        let msg;
        try {
          msg = JSON.parse(payload.toString('utf8'));
        } catch (_) {
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        } else if (this.onEvent) {
          this.onEvent(msg.method, msg.params);
        }
      } else if (opcode === 0x8) {
        this.sock.destroy();
        this._fail(new Error('CDP server closed the connection'));
        return;
      }
      // opcode 0x2 (binary) is ignored - Chrome never sends it for CDP.
    }
  }

  rpc(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, RPC_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._sendText(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  _sendText(text) {
    const payload = Buffer.from(text, 'utf8');
    const mask = crypto.randomBytes(4);
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x81, 0x80 | payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
    this.sock.write(Buffer.concat([header, mask, masked]));
  }

  close() {
    if (!this.closed) {
      this.closed = true;
      try {
        this.sock.destroy();
      } catch (_) {
        /* ignore */
      }
    }
  }
}

/* ------------------------------------------------------------ high-level API */

class ChromeCdp {
  /**
   * @param {object} [opts]
   * @param {number} [opts.port]          debug port (default 9222)
   * @param {string} [opts.chromePath]    explicit chrome.exe path
   * @param {string} [opts.userDataDir]   profile dir; a dedicated temp profile
   *                                       keeps the app's instance separate
   * @param {boolean} [opts.manageLaunch] spawn/kill Chrome ourselves
   */
  constructor(opts = {}) {
    this.port = opts.port || DEFAULT_PORT;
    this.chromePath = opts.chromePath || null;
    this.userDataDir = opts.userDataDir || null;
    this.manageLaunch = opts.manageLaunch !== false;
    this.child = null;
    this.socket = null;
  }

  static findChrome() {
    const path = require('path');
    const fs = require('fs');
    const candidates =
      process.platform === 'win32'
        ? [
            path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          ]
        : process.platform === 'darwin'
          ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
          : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'];
    for (const c of candidates) {
      try {
        if (c && fs.existsSync(c)) return c;
      } catch (_) {
        /* ignore */
      }
    }
    return null;
  }

  /** True if something is already serving CDP on our port. */
  async probe() {
    try {
      await httpJson(this.port, '127.0.0.1', '/json/version');
      return true;
    } catch (_) {
      return false;
    }
  }

  /**
   * Make sure a CDP-enabled Chrome is running. Reuses an existing instance on
   * the port (e.g. one the user launched with --remote-debugging-port) and
   * otherwise spawns one with a dedicated profile.
   */
  async ensureStarted() {
    if (await this.probe()) return { launched: false, port: this.port };

    if (!this.manageLaunch) throw new Error('No CDP server on port ' + this.port + ' and auto-launch disabled');

    const chromePath = this.chromePath || ChromeCdp.findChrome();
    if (!chromePath) throw new Error('Google Chrome not found');

    const args = [
      `--remote-debugging-port=${this.port}`,
      '--remote-allow-origins=*',
      '--no-first-run',
      '--no-default-browser-check',
    ];
    if (this.userDataDir) args.push(`--user-data-dir=${this.userDataDir}`);

    const { spawn } = require('child_process');
    this.child = spawn(chromePath, args, { detached: true, stdio: 'ignore' });
    this.child.unref();

    const deadline = Date.now() + LAUNCH_WAIT_MS;
    while (Date.now() < deadline) {
      if (await this.probe()) return { launched: true, port: this.port, chromePath };
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`Chrome did not open CDP on port ${this.port} within ${LAUNCH_WAIT_MS}ms`);
  }

  /**
   * Open `url` as a Chrome app window in this instance's profile.
   *
   * The profile dir is always passed when one is configured: the window must
   * belong to the same Chrome whose cookies `getCookies()` will read, otherwise
   * the user signs in in a browser we cannot see.
   */
  async openApp(url) {
    const status = await this.ensureStarted();
    const chromePath = this.chromePath || ChromeCdp.findChrome();
    if (!chromePath) throw new Error('Google Chrome not found');

    const args = [`--app=${url}`];
    if (this.userDataDir) args.push(`--user-data-dir=${this.userDataDir}`);

    const { spawn } = require('child_process');
    const child = spawn(chromePath, args, { detached: true, stdio: 'ignore' });
    child.on('error', (err) => {
      console.error('[cdp] could not open app window:', err.message);
    });
    child.unref();
    return { opened: true, reused: !status.launched };
  }

  async connect() {
    if (this.socket && !this.socket.closed) return this.socket;
    const targets = await httpJson(this.port, '127.0.0.1', '/json/list');
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('No page target available on the CDP endpoint');
    this.socket = new CdpSocket('127.0.0.1', this.port, `/devtools/page/${page.id}`);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP upgrade timeout')), RPC_TIMEOUT_MS);
      const sock = this.socket;
      const check = () => {
        if (sock.closed) {
          clearTimeout(timer);
          reject(new Error('CDP socket closed before upgrade'));
        } else if (sock._headersDone) {
          clearTimeout(timer);
          resolve();
        } else {
          setTimeout(check, 50);
        }
      };
      check();
    });
    return this.socket;
  }

  disconnect() {
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
  }

  stop() {
    this.disconnect();
    if (this.child && !this.child.killed) {
      try {
        this.child.kill();
      } catch (_) {
        /* ignore */
      }
      this.child = null;
    }
  }

  /* ---------------------------------------------------------- cookie ops */

  async getCookies(urls) {
    const sock = await this.connect();
    const res = await sock.rpc('Network.getCookies', { urls: Array.isArray(urls) ? urls : [urls] });
    return res.cookies || [];
  }

  async setCookies(cookies) {
    const sock = await this.connect();
    await sock.rpc('Network.setCookies', { cookies });
  }

  async deleteCookie({ name, domain, path }) {
    const sock = await this.connect();
    await sock.rpc('Network.deleteCookies', { name, domain, path });
  }

  /**
   * Copy cookies for `urls` from the CDP Chrome into an Electron session.
   * SameSite/HttpOnly/Secure attributes are preserved; values are passed
   * through as-is (they arrive as plaintext strings from CDP).
   *
   * Electron's session.cookies.set() contract (verified on 33.4.11) differs
   * from CDP in three ways:
   *   - each cookie needs a `url` ("Missing required option 'url'")
   *   - sameSite must be lowercase lax | strict | no_restriction | unspecified
   *     (CDP sends Lax | Strict | None; "Lax" is rejected outright)
   *   - it takes one cookie per call, never an array
   */
  toElectronCookies(cookies) {
    return cookies
      .filter((c) => c && c.name && c.domain && c.path)
      .map((c) => {
        const out = {
          name: c.name,
          value: c.value || '',
          url: `${c.secure ? 'https' : 'http'}://${String(c.domain).replace(/^\./, '')}${c.path}`,
          path: c.path,
          secure: !!c.secure,
          httpOnly: !!c.httpOnly,
          sameSite: COOKIE_SAMESITE_TO_ELECTRON[c.sameSite] || 'unspecified',
          // Only a number is accepted; CDP may send null/BigInt for no expiry.
          expirationDate: typeof c.expires === 'number' && c.expires > 0 ? c.expires : undefined,
        };
        // CDP marks a domain cookie with a leading dot and a host-only cookie
        // without one. That distinction must survive the copy: writing `domain`
        // turns a host-only cookie into a domain cookie, so the jar ends up
        // holding both scopes under the same name. Google's sign-in reads that
        // as "a problem with your cookie settings" (accounts.google.com/
        // CookieMismatch) and refuses to sign in.
        const hostOnly = !String(c.domain).startsWith('.');
        if (!hostOnly) out.domain = c.domain;
        // __Host- cookies must not carry a Domain attribute.
        if (c.name.startsWith('__Host-')) {
          delete out.domain;
          out.path = '/';
          out.secure = true;
        }
        return out;
      });
  }

  fromElectronCookies(cookies, defaultDomain) {
    return cookies
      .filter((c) => c && c.name && c.value !== undefined)
      .map((c) => {
        const out = {
          name: c.name,
          value: String(c.value ?? ''),
          domain: c.domain || defaultDomain,
          path: c.path || '/',
          secure: !!c.secure,
          httpOnly: !!c.httpOnly,
        };
        const sameSite = COOKIE_SAMESITE_TO_CDP[c.sameSite];
        if (sameSite) out.sameSite = sameSite;
        // Network.setCookies expects `expires` (seconds); Electron calls it
        // `expirationDate` and omits it for session cookies.
        if (typeof c.expirationDate === 'number' && c.expirationDate > 0) {
          out.expires = c.expirationDate;
        }
        return out;
      });
  }
}

module.exports = { ChromeCdp, DEFAULT_PORT, clearCookiesFor, domainMatchesUrls };