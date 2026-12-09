'use strict';
const http = require('http');
const net = require('net');
const crypto = require('crypto');

function httpJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

async function main() {
  const targets = await httpJson('http://127.0.0.1:9222/json/list');
  const t = targets.find((x) => x.type === 'page');
  console.log('page:', t.url);
  const u = new URL(t.webSocketDebuggerUrl);
  const key = crypto.randomBytes(16).toString('base64');
  const s = net.connect(u.port, u.hostname, () => {
    s.write(
      'GET ' + u.pathname + ' HTTP/1.1\r\n' +
      'Host: ' + u.host + '\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Key: ' + key + '\r\n' +
      'Sec-WebSocket-Version: 13\r\n\r\n'
    );
  });
  let buf = Buffer.alloc(0);
  let hdr = false;
  let got = false;
  s.on('data', (ch) => {
    buf = Buffer.concat([buf, ch]);
    if (!hdr) {
      const i = buf.indexOf('\r\n\r\n');
      if (i === -1) return;
      hdr = true;
      console.log('status:', buf.slice(0, i).toString().split('\r\n')[0]);
      buf = buf.slice(i + 4);
    }
    if (!got && buf.length >= 2) {
      got = true;
      console.log('first frame bytes:', buf.length, 'hex:', buf.slice(0, 16).toString('hex'));
    }
  });
  s.on('close', (hadError) => console.log('CLOSED hadError=' + hadError));
  s.on('error', (e) => console.log('ERR:', e.message, e.code));
  s.on('end', () => console.log('END'));

  // send a command after handshake completes
  setTimeout(() => {
    const payload = Buffer.from(JSON.stringify({ id: 1, method: 'Target.getVersion', params: {} }));
    const len = payload.length;
    const head = [0x81, len];
    const mask = crypto.randomBytes(4);
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
    console.log('sending command, bytes written:', s.write(Buffer.concat([Buffer.from(head), mask, masked])));
  }, 1000);

  setTimeout(() => { console.log('final total:', buf.length); process.exit(0); }, 5000);
}
main();