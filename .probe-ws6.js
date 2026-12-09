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

  const s = net.connect(u.port, u.hostname, () => {
    s.write(
      'GET ' + u.pathname + ' HTTP/1.1\r\n' +
      'Host: ' + u.host + '\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Key: ' + key + '\r\n' +
      'Sec-WebSocket-Version: 13\r\n' +
      'Sec-WebSocket-Protocol: devtools\r\n\r\n'
    );
  });

  let buf = Buffer.alloc(0);
  let hdrDone = false;
  s.on('data', (ch) => {
    buf = Buffer.concat([buf, ch]);
    if (!hdrDone) {
      const i = buf.indexOf('\r\n\r\n');
      if (i === -1) return;
      hdrDone = true;
      console.log('--- headers ---');
      console.log(buf.slice(0, i).toString());
      buf = buf.slice(i + 4);
    }
    console.log('DATA', buf.length, 'hex:', buf.slice(0, 32).toString('hex'));
  });
  s.on('error', (e) => console.log('ERR:', e.message));
  s.on('close', (hadErr) => console.log('CLOSED hadError=' + hadErr));

  setTimeout(() => { console.log('done, total after headers:', buf.length); process.exit(0); }, 3000);
}
main();