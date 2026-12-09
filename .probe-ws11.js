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
  const u = new URL(t.webSocketDebuggerUrl);
  const key = crypto.randomBytes(16).toString('base64');

  const s = net.connect(u.port, u.hostname);
  s.setNoDelay(true);

  s.on('connect', () => {
    console.log('TCP connected');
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
  let hdrDone = false;
  s.on('data', (ch) => {
    console.log('data event:', ch.length, 'bytes');
    buf = Buffer.concat([buf, ch]);
    if (!hdrDone) {
      const i = buf.indexOf('\r\n\r\n');
      if (i === -1) return;
      hdrDone = true;
      console.log('headers complete, rest:', buf.length - (i + 4));
      buf = buf.slice(i + 4);
    }
    if (buf.length > 0) console.log('FRAME DATA:', buf.length, buf.slice(0, 32).toString('hex'));
  });
  s.on('error', (e) => console.log('SOCK ERR:', e.message, e.code));
  s.on('close', (hadErr) => console.log('SOCK CLOSED hadError=' + hadErr));
  s.on('end', () => console.log('SOCK END'));
  s.on('drain', () => console.log('DRAIN'));

  setTimeout(() => {
    console.log('sending command now, buf len:', buf.length);
    const payload = Buffer.from(JSON.stringify({ id: 1, method: 'Target.getVersion', params: {} }));
    const head = [0x81, payload.length];
    const mask = crypto.randomBytes(4);
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
    const frame = Buffer.concat([Buffer.from(head), mask, masked]);
    console.log('frame hex:', frame.toString('hex'));
    s.write(frame);
  }, 1000);

  setTimeout(() => { console.log('final buf:', buf.length, buf.toString('hex')); process.exit(0); }, 4000);
}
main();