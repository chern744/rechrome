'use strict';
const { app } = require('electron');
app.whenReady().then(() => {
  const probes = {};
  for (const id of ['ws', 'undici', 'net', 'http2']) {
    try { probes[id] = !!require(id); } catch (e) { probes[id] = e.code || e.message.slice(0, 40); }
  }
  // Is there a WS client hidden in undici?
  try { probes['undici.WebSocket'] = typeof require('undici').WebSocket; } catch (e) { probes['undici.WebSocket'] = e.code; }
  try { probes['undici.WebSocket.connect'] = typeof require('undici').WebSocket?.connect; } catch (e) { probes['undici.WebSocket.connect'] = e.code; }
  console.log('PROBE2 ' + JSON.stringify(probes, null, 2));
  app.exit(0);
});