'use strict';
/* Minimal raw-WebSocket CDP test: connect, Target.getTargets, Network.getCookies via page target. */
const http = require('http');
const net = require('net');
const crypto = require('crypto');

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
  constructor(url, origin) {
    const u = new URL(url);
    this.key = crypto.randomBytes(16).toString('base64');
    this.id = 0;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    this.closed = false;
    this.sock = net.connect(Number(u.port) || 80, u.hostname, () => {
      const headers =
        `GET ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\n` +
        `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${this.key}\r\nSec-WebSocket-Version: 13\r\n` +
        (origin ? `Origin: ${origin}\r\n` : '') + `\r\n\r\n`;
      this.sock.write(headers);
    });
    this.sock.on('data', (d) => this.onData(d));
    this.sock.on('error', (e) => this.fail(e));
    this.onMessage = () => {};
    this.onClose = () => {};
  }
  fail(e) { console.error('ws error', e.message); this.onClose(); }
  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    this.parseFrames();
  }
  parseFrames() {
    while (true) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const fin = b0 & 0x80, opcode = b0 & 0x0f;
      let len = this.buf[1] & 0x7f, off = 2;
      if (len === 126) { len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      if (this.buf.length < off + len) return;
      const payload = this.buf.slice(off, off + len);
      this.buf = this.buf.slice(off + len);
      if (opcode === 0x1 || opcode === 0x2) {
        let msg;
        try { msg = JSON.parse(payload.toString('utf8')); } catch { continue; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        } else {
          this.onMessage(msg);
        }
      } else if (opcode === 0x8) {
        this.closed = true;
        this.onClose();
      }
      // ignore ping/pong/continuation for test purposes
    }
  }
  send(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.writeFrame(Buffer.from(JSON.stringify({ id, method, params: params || {} })));
    });
  }
  writeFrame(payload) {
    const len = payload.length;
    const head = [0x81]; // FIN + text
    if (len < 125) head.push(len);
    else if (len < 65536) head.push(126, len >> 8 & 0xff, len & 0xff);
    else head.push(127, 0, 0, 0, 0, (len >> 56) & 0xff, (len >> 48) & 0xff, (len >> 40) & 0xff, (len >> 32) & 0xff, (len >> 24) & 0xff, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff);
    // No masking on client->server is NOT allowed... actually clients MUST mask.
    const mask = crypto.randomBytes(4);
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
    this.sock.write(Buffer.concat([Buffer.from(head), mask, masked]));
  }
  close() { try { this.writeFrame(Buffer.from([0x88, 0x00])); } catch {} try { this.sock.end(); } catch {} }
}

async function main() {
  const port = 9222;
  const ver = await httpJson(`http://127.0.0.1:${port}/json/version`);
  console.log('browser:', ver['Browser']);
  const targets = await httpJson(`http://127.0.0.1:${port}/json/list`);
  console.log('targets:', targets.map((t) => `${t.type} ${t.url}`).join('\n'));

  // Attach to a page target
  const page = targets.find((t) => t.type === 'page' && /accounts\.(google|youtube)/i.test(t.url));
  if (!page) { console.log('no google page target'); process.exit(0); }
  const wsPage = new Ws(page.webSocketDebuggerUrl, null);
  const version = await wsPage.send('Target.getVersion', {});
  console.log('page protocol:', version && version.product);
  const cookies = await wsPage.send('Network.getCookies', { urls: ['https://accounts.google.com'] });
  console.log('google cookies via CDP:', cookies.cookies ? cookies.cookies.length : 'n/a');
  if (cookies.cookies && cookies.cookies[0]) console.log('first cookie:', JSON.stringify(cookies.cookies[0]).slice(0, 200));
  wsPage.close();
  process.exit(0);
}

main().catch((e) => { console.error('FAIL', e); process.exit(1); });