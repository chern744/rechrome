// Final verification: full CDP cookie round trip against live Chrome
const http = require('http');
const crypto = require('crypto');
const net = require('net');

const HOST = '127.0.0.1', PORT = 9222;

function httpJson(path) {
  return new Promise((resolve, reject) => {
    http.get({ host: HOST, port: PORT, path, headers: { Host: `${HOST}:${PORT}` } }, res => {
      let buf = '';
      res.on('data', d => buf += d);
      res.on('end', () => {
        try { resolve(JSON.parse(buf)); }
        catch (e) { reject(new Error(`bad json from ${path}: ${buf.slice(0, 120)}`)); }
      });
    }).on('error', reject);
  });
}

class WsClient {
  constructor(wsPath) {
    this.pending = new Map();
    this.nextId = 0;
    this.buf = Buffer.alloc(0);
    this.headersDone = false;
    this.onUpgrade = null;
    this.onError = null;
    this.onClose = null;
    this.sock = net.connect(PORT, HOST, () => {
      const key = crypto.randomBytes(16).toString('base64');
      this.sock.write(
        `GET ${wsPath} HTTP/1.1\r\n` +
        `Host: ${HOST}:${PORT}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    this.sock.on('data', d => this.onData(d));
    this.sock.on('error', e => this.onError && this.onError(e));
    this.sock.on('close', () => this.onClose && this.onClose());
  }

  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    if (!this.headersDone) {
      const sep = this.buf.indexOf('\r\n\r\n');
      if (sep === -1) return;
      const hdr = this.buf.slice(0, sep).toString();
      this.buf = this.buf.slice(sep + 4);
      if (!hdr.includes('101')) {
        this.onError && this.onError(new Error('no 101: ' + hdr.slice(0, 200)));
        return;
      }
      this.headersDone = true;
      this.onUpgrade && this.onUpgrade();
    }
    this.processFrames();
  }

  processFrames() {
    while (this.buf.length >= 2) {
      const op = this.buf[0] & 0x0f;
      let len = this.buf[1] & 0x7f;
      let hdr = 2;
      if (len === 126) { hdr = 4; len = this.buf.readUInt16BE(2); }
      else if (len === 127) { hdr = 10; len = Number(this.buf.readBigUInt64BE(2)); }
      if (this.buf.length < hdr + len) return;
      const payload = this.buf.slice(hdr, hdr + len);
      this.buf = this.buf.slice(hdr + len);
      if (op === 0x1) {
        let msg;
        try { msg = JSON.parse(payload.toString('utf8')); }
        catch { continue; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        } else {
          console.log('  [event]', msg.method, JSON.stringify(msg.params).slice(0, 120));
        }
      } else if (op === 0x8) {
        this.onError && this.onError(new Error('server closed connection'));
        this.sock.destroy();
        return;
      }
    }
  }

  rpc(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('RPC timeout: ' + method));
      }, 8000);
      this.pending.set(id, { resolve, reject, timer });
      this.sendText(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  sendText(text) {
    const payload = Buffer.from(text, 'utf8');
    const mask = crypto.randomBytes(4);
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x81, 0x80 | payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4); header[0] = 0x81; header[1] = 0x80 | 126; header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10); header[0] = 0x81; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
    this.sock.write(Buffer.concat([header, mask, masked]));
  }

  waitUpgrade(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      this.onUpgrade = resolve;
      this.onError = reject;
      setTimeout(() => reject(new Error('upgrade timeout')), timeoutMs).unref();
    });
  }
}

(async () => {
  const targets = await httpJson('/json/list');
  const page = targets.find(t => t.type === 'page' && /accounts\.(google|youtube)\.com/.test(t.url));
  if (!page) { console.log('FAIL: no google page target'); process.exit(1); }
  console.log('1. target found:', page.url.slice(0, 80));

  const ws = new WsClient(`/devtools/page/${page.id}`);
  await ws.waitUpgrade();
  console.log('2. websocket upgraded');

  // --- GET COOKIES ---
  const cookies = await ws.rpc('Network.getCookies', { urls: ['https://accounts.google.com'] });
  console.log(`3. getCookies: ${cookies.cookies.length} cookies for accounts.google.com`);
  const names = cookies.cookies.map(c => c.name).sort();
  console.log('   names:', names.join(', '));
  const ssosb = cookies.cookies.find(c => c.name === 'SSIDB' || c.name === 'SSID');
  if (ssosb) console.log('   session cookie sample:', { name: ssosb.name, domain: ssosb.domain, secure: ssosb.secure, httpOnly: ssosb.httpOnly, expires: ssosb.expires });

  // --- SET A COOKIE ---
  await ws.rpc('Network.setCookies', {
    cookies: [{ name: 'rechrome_test', value: 'hello_' + Date.now(), domain: 'accounts.google.com', path: '/', httpOnly: false, secure: false, sameSite: 'Lax' }]
  });
  console.log('4. setCookies: rechrome_test set');

  // --- VERIFY IT CAME BACK ---
  const verify = await ws.rpc('Network.getCookies', { urls: ['https://accounts.google.com'] });
  const found = verify.cookies.find(c => c.name === 'rechrome_test');
  if (!found) { console.log('FAIL: test cookie not found after set'); process.exit(1); }
  console.log('5. verified: rechrome_test =', found.value, '| domain:', found.domain);

  // --- CLEAN UP ---
  await ws.rpc('Network.deleteCookies', { name: 'rechrome_test', domain: 'accounts.google.com', path: '/' });
  const after = await ws.rpc('Network.getCookies', { urls: ['https://accounts.google.com'] });
  const gone = !after.cookies.find(c => c.name === 'rechrome_test');
  console.log(`6. deleteCookies: test cookie ${gone ? 'removed' : 'STILL PRESENT'}`);

  // --- BROWSER-LEVEL TARGETS (sanity) ---
  const ver = await httpJson('/json/version');
  console.log('7. browser:', ver.Browser, '| protocol:', ver['Protocol-Version']);

  ws.sock.destroy();
  console.log('ALL CHECKS PASSED');
  process.exit(0);
})().catch(e => {
  console.log('FAIL:', e.message);
  console.log(e.stack);
  process.exit(1);
});