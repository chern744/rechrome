'use strict';
/* Full CDP flow test on a temp-profile Chrome:
 * connect -> navigate -> Network.getCookies -> Network.setCookies -> verify round trip. */
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');

const LOG = 'D:/ReChrome/.cdp2-log.txt';
function log(...args) {
  const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  try { fs.appendFileSync(LOG, line + '\n'); } catch {}
  console.log(line);
}
try { fs.writeFileSync(LOG, ''); } catch {}

function httpJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

class Ws {
  constructor(url) {
    const u = new URL(url);
    this.key = crypto.randomBytes(16).toString('base64');
    this.id = 0;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    this.handshaked = false;
    this.onMessage = () => {};
    this.sock = net.connect(Number(u.port) || 80, u.hostname, () => {
      this.sock.write(
        `GET ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${this.key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    this.sock.on('data', (d) => this.onData(d));
    this.sock.on('error', (e) => log('ws error', e.message));
  }

  onData(d) {
    log('RAW', d.length, 'bytes hex:', d.toString('hex').slice(0, 96));
    this.buf = Buffer.concat([this.buf, d]);
    this.parse();
  }

  parse() {
    if (!this.handshaked) {
      const idx = this.buf.indexOf('\r\n\r\n');
      if (idx === -1) return; // headers not complete yet
      this.buf = this.buf.slice(idx + 4);
      this.handshaked = true;
    }
    this.parseFrames();
  }

  parseFrames() {
    while (true) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const opcode = b0 & 0x0f;
      const fin = (b0 & 0x80) !== 0;
      let len = this.buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      if (this.buf.length < off + len) return;
      const payload = this.buf.slice(off, off + len);
      this.buf = this.buf.slice(off + len);
      if (fin && (opcode === 0x1 || opcode === 0x2)) {
        let msg;
        try { msg = JSON.parse(payload.toString('utf8')); } catch { continue; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        } else this.onMessage(msg);
      } else if (opcode === 0x8) { try { this.sock.end(); } catch {} }
      // continuation/ping/pong frames ignored
    }
  }

  send(method, params, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.writeFrame(Buffer.from(JSON.stringify({ id, method, params: params || {} })));
    });
  }

  writeFrame(payload) {
    const len = payload.length;
    const head = [0x81]; // FIN + text opcode
    if (len < 125) head.push(len);
    else if (len < 65536) head.push(126, (len >> 8) & 0xff, len & 0xff);
    else {
      head.push(127, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
      // big-endian 64-bit length; safe up to 2^53 which we won't hit
      const big = Buffer.alloc(8);
      big.writeUInt32BE(0, 0);
      big.writeUInt32BE(len, 4);
      head.push(0, 0, 0, 0, 0, 0, 0, 0);
      head.push(...big.slice(0, 0)); // no-op; length already written
    }
    // Simpler: always use the correct 127 path below
    if (len >= 65536) {
      const b = Buffer.alloc(10);
      b[0] = 0x81; b[1] = 127;
      b.writeUInt32BE(0, 2);
      b.writeUInt32BE(len, 6);
      const mask = crypto.randomBytes(4);
      const masked = Buffer.from(payload);
      for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
      this.sock.write(Buffer.concat([b, mask, masked]));
      return;
    }
    const mask = crypto.randomBytes(4);
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
    this.sock.write(Buffer.concat([Buffer.from(head), mask, masked]));
  }

  close() { try { this.sock.end(); } catch {} }
}

async function main() {
  log('start');
  const ver = await httpJson('http://127.0.0.1:9222/json/version');
  log('browser:', ver['Browser']);
  const targets = await httpJson('http://127.0.0.1:9222/json/list');
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target');
  log('page:', page.url);

  const ws = new Ws(page.webSocketDebuggerUrl);
  log('ws connected');
  await new Promise((r) => setTimeout(r, 500));
  log('post-handshake buf len:', ws.buf.length);
  if (ws.buf.length) log('buf hex:', ws.buf.slice(0, 64).toString('hex'));
  await ws.send('Page.enable');
  log('Page.enable ok');
  await ws.send('Network.enable');
  log('Network.enable ok');
  await ws.send('Page.navigate', { url: 'https://www.google.com' });
  log('navigated');
  await new Promise((r) => setTimeout(r, 3000));

  const cookies = await ws.send('Network.getCookies', { urls: ['https://www.google.com'] });
  const list = cookies.cookies || [];
  log('cookies from google.com:', list.length);
  if (list[0]) {
    const c = list[0];
    log('sample:', c.name, '| domain=' + c.domain, '| path=' + c.path,
        '| secure=' + c.secure, '| httpOnly=' + c.httpOnly, '| expires=' + c.expires,
        '| sameSite=' + c.sameSite, '| valueLen=' + (c.value ? c.value.length : 'N/A'));
  }

  const test = { name: 'cdp-test-cookie', value: 'hello123', domain: 'www.google.com', path: '/', secure: false, httpOnly: false, sameSite: 'Lax' };
  await ws.send('Network.setCookies', { cookies: [test] });
  log('setCookies ok');
  const back = await ws.send('Network.getCookies', { urls: ['https://www.google.com'] });
  const found = (back.cookies || []).find((x) => x.name === 'cdp-test-cookie');
  log('round-trip set/get:', found ? 'OK value=' + found.value : 'FAILED');
  ws.close();
  log('done');
  process.exit(0);
}

process.on('uncaughtException', (e) => { log('UNCAUGHT', String(e)); process.exit(1); });
process.on('unhandledRejection', (e) => { log('UNHANDLED', String(e)); process.exit(1); });

main();