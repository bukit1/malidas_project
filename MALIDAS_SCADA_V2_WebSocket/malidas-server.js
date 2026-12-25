#!/usr/bin/env node
/**
 * MALIDAS SCADA: server backend mandiri (tanpa Node-RED)
 *
 *   Modbus TCP (simulator / PLC)  <->  server ini  <->  WebSocket  <->  index.html di browser
 *
 * Fungsi (setara dengan flow Node-RED malidas_flow.json):
 *   - membaca register Modbus tiap detik, mengubahnya menjadi JSON `telemetry`, dan menyiarkannya
 *   - menerima `command`, memvalidasi, menulis command word (register 100), membalas `command_ack`
 *   - menerima `history_request`, mengambil data dari InfluxDB 2.x (opsional), membalas `history_response`
 *   - menyajikan index.html (dan ws-test.html) lewat HTTP
 *
 * Menjalankan:   npm install      (sekali)
 *                node malidas-server.js
 * Konfigurasi lewat variabel lingkungan (nilai bawaan di sebelah kanan):
 *   HTTP_HOST=127.0.0.1  HTTP_PORT=8080   alamat/port server web + WebSocket
 *   MODBUS_HOST=127.0.0.1 MODBUS_PORT=1502 MODBUS_UNIT=1 MODBUS_REGS=20 POLL_MS=1000
 *   MALIDAS_TARGET=simulator              harus sama dengan `target` pada pesan command
 *   ALLOWED_ORIGINS=                      daftar origin tambahan (pisahkan koma), mis. http://192.168.0.20:8080
 *   INFLUX_ENABLED=false INFLUX_URL=http://127.0.0.1:8086 INFLUX_ORG=malidas INFLUX_BUCKET=process_data
 *   INFLUX_MEASUREMENT=process INFLUX_TOKEN= INFLUX_INTERVAL_S=5
 *
 * Peta register (Holding Register, alamat 0): lihat malidas_simulator.py.
 *
 * KEAMANAN: server ini dapat mengirim perintah ke mesin. Bawaannya hanya menerima koneksi dari
 * komputer ini (127.0.0.1) dan menolak WebSocket dari origin lain. Jika dibuka untuk jaringan,
 * pasang autentikasi/reverse proxy dan interlock keselamatan tetap di PLC.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const ModbusRTU = require('modbus-serial');

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const cfg = {
  httpHost: env('HTTP_HOST', '127.0.0.1'),
  httpPort: Number(env('HTTP_PORT', 8080)),
  mbHost: env('MODBUS_HOST', '127.0.0.1'),
  mbPort: Number(env('MODBUS_PORT', 1502)),
  unit: Number(env('MODBUS_UNIT', 1)),
  regCount: Number(env('MODBUS_REGS', 20)),
  pollMs: Number(env('POLL_MS', 1000)),
  target: env('MALIDAS_TARGET', 'simulator'),
  staticDir: env('STATIC_DIR', __dirname),
  origins: env('ALLOWED_ORIGINS', '').split(',').map(s => s.trim()).filter(Boolean),
  influx: {
    enabled: env('INFLUX_ENABLED', 'false') === 'true',
    url: env('INFLUX_URL', 'http://127.0.0.1:8086'),
    org: env('INFLUX_ORG', 'malidas'),
    bucket: env('INFLUX_BUCKET', 'process_data'),
    measurement: env('INFLUX_MEASUREMENT', 'process'),
    token: env('INFLUX_TOKEN', ''),
    everyMs: Number(env('INFLUX_INTERVAL_S', 5)) * 1000,
  },
};
const CMD_REG = 100;
const log = (...a) => console.log(new Date().toISOString().replace(/\.\d+Z$/, 'Z'), ...a);

/* ------------------------------------------------------------------ parsing register -> telemetry */
const STATE_NAMES = ['IDLE', 'CONDITIONING', 'HOLDING', 'EXHAUST', 'DRYING', 'AIR_BREAK', 'COMPLETE', 'STOPPED', 'ALARM'];
const VALVES = ['BV1', 'BV2', 'BV3', 'BV4', 'BV5', 'BV6', 'BV7', 'BV8', 'BV10', 'BV12', 'VP1'];
const iso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

function parseRegisters(r) {
  if (!Array.isArray(r) || r.length < 12) return null;
  const s16 = v => (v >= 0x8000 ? v - 0x10000 : v);
  const u32 = (hi, lo) => hi * 65536 + lo;
  const round = (v, d) => Number(v.toFixed(d));
  const state = r[5], flags = r[10], vbits = r[11];
  const valves = {};
  VALVES.forEach((name, i) => { valves[name] = ((vbits >> i) & 1) === 1; });
  const data = {
    temperature: round(s16(r[0]) / 10, 1),
    setpoint: round(s16(r[1]) / 10, 1),
    pressure: round(r[2] / 100, 2),
    jacket_temperature: round(s16(r[3]) / 10, 1),
    pid_output: round(r[4] / 10, 1),
    cycle_state: state,
    state_name: STATE_NAMES[state] || 'UNKNOWN',
    cycle_elapsed: u32(r[6], r[7]),
    phase_elapsed: u32(r[8], r[9]),
    heater: (flags & 1) === 1,
    alarm: (flags & 2) === 2,
    valves,
  };
  if (r.length >= 20) {                       // register opsional 12-19
    data.thermocouples = [12, 13, 14, 15, 16, 17].map(i => round(s16(r[i]) / 10, 1));
    data.jacket_pressure = round(r[18] / 100, 2);
    data.air_seal_pressure = round(r[19] / 100, 2);
    data.door_open = (flags & 4) === 4;
  }
  let quality = 'GOOD';
  if (state >= STATE_NAMES.length) quality = 'UNCERTAIN';
  if (data.temperature < -50 || data.temperature > 300 || data.pressure < 0 || data.pressure > 20) quality = 'UNCERTAIN';
  return { type: 'telemetry', timestamp: iso(), quality, data };
}

/* ------------------------------------------------------------------ WebSocket + HTTP */
const MIME = { '.html': 'text/html; charset=utf-8' };
const PUBLIC_FILES = new Set(['/', '/index.html', '/ws-test.html']);   // hanya file ini yang disajikan
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (req.method !== 'GET' || !PUBLIC_FILES.has(url)) { res.writeHead(404); res.end('Not found'); return; }
  const file = path.join(cfg.staticDir, url === '/' ? 'index.html' : url.slice(1));
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(buf);
  });
});

const wss = new WebSocket.Server({ noServer: true, maxPayload: 64 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const p = (req.url || '').split('?')[0];
  const origin = req.headers.origin;
  const sameOrigin = origin && (() => { try { return new URL(origin).host === req.headers.host; } catch { return false; } })();
  const allowed = sameOrigin || (origin && cfg.origins.includes(origin)) || !origin;   // !origin: klien non-browser
  if (!p.endsWith('/malidas/ws') || !allowed) {
    log('WS ditolak', p, 'origin=' + origin);
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});
const broadcast = obj => {
  const text = JSON.stringify(obj);
  wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) c.send(text); });
};
const reply = (ws, obj) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); };

/* ------------------------------------------------------------------ Modbus */
const mb = new ModbusRTU();
let chain = Promise.resolve();                      // semua akses Modbus diserialkan
const locked = fn => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
async function ensureConnected() {
  if (mb.isOpen) return;
  await mb.connectTCP(cfg.mbHost, { port: cfg.mbPort });
  mb.setID(cfg.unit); mb.setTimeout(1500);
  log('Modbus terhubung ke', cfg.mbHost + ':' + cfg.mbPort);
}
const dropConnection = () => { try { mb.close(() => {}); } catch { /* abaikan */ } };

let last = null, lastRx = 0, lastTx = 0, polling = false, lastInfluxWrite = 0, lastErrLog = 0;
function publish(msg) { last = msg; lastTx = Date.now(); broadcast(msg); }
function markBad(err) {
  publish({ type: 'telemetry', timestamp: iso(), quality: 'BAD', data: last ? last.data : null });
  if (Date.now() - lastErrLog > 30000) { lastErrLog = Date.now(); log('Modbus gagal:', err && err.message ? err.message : err); }
}
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const regs = await locked(async () => { await ensureConnected(); return (await mb.readHoldingRegisters(0, cfg.regCount)).data; });
    const msg = parseRegisters(regs);
    if (!msg) throw new Error('respons register tidak valid');
    lastRx = Date.now(); publish(msg); influxWrite(msg);
  } catch (e) { dropConnection(); markBad(e); }
  finally { polling = false; }
}
setInterval(poll, cfg.pollMs);
setInterval(() => {                                 // watchdog: pastikan klien tahu kalau data diam
  const now = Date.now();
  if (now - lastTx > 1500 && now - lastRx > 3500) markBad(new Error('tidak ada data'));
}, 1000);

/* ------------------------------------------------------------------ command */
const ACTIONS = { START: 1, STOP: 2, RESET: 3, ACK: 4 };
const STARTABLE = [0, 6, 7], RUNNING = [1, 2, 3, 4, 5], RESETTABLE = [0, 6, 7, 8];
const seenIds = []; let cmdBusy = false;

async function handleCommand(ws, p) {
  const id = p.requestId;
  const nack = m => reply(ws, { type: 'command_ack', requestId: typeof id === 'string' ? id : null, success: false, message: m });
  if (typeof id !== 'string' || !id || id.length > 64) return nack('requestId is required (string, max 64 chars)');
  const action = String(p.action || '').toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(ACTIONS, action)) return nack('Unknown action: ' + action.slice(0, 20));
  if (p.target !== cfg.target) return nack("Target mismatch: this backend controls '" + cfg.target + "'");
  if (!last || last.quality !== 'GOOD') return nack('No valid process data; command rejected');
  const st = last.data.cycle_state, name = last.data.state_name;
  if (action === 'START' && !STARTABLE.includes(st)) return nack('START rejected in state ' + name);
  if (action === 'STOP' && !RUNNING.includes(st)) return nack('STOP rejected in state ' + name);
  if (action === 'RESET' && !RESETTABLE.includes(st)) return nack('RESET rejected in state ' + name + '; stop the cycle first');
  if (seenIds.includes(id)) return nack('Duplicate requestId');
  if (cmdBusy) return nack('Another command is in progress');
  seenIds.push(id); if (seenIds.length > 200) seenIds.shift();
  cmdBusy = true;
  try {
    await locked(async () => { await ensureConnected(); await mb.writeRegister(CMD_REG, ACTIONS[action]); });
    const subject = cfg.target === 'simulator' ? 'Simulation' : 'Cycle';
    const label = { START: 'start', STOP: 'stop', RESET: 'reset', ACK: 'alarm acknowledge' }[action];
    log('command', action, id, 'diterima');
    setTimeout(poll, 200);                          // segarkan state segera setelah perintah
    reply(ws, { type: 'command_ack', requestId: id, success: true,
      message: (action === 'ACK' ? 'Alarm acknowledge' : subject + ' ' + label) + ' accepted' });
  } catch (e) {
    dropConnection();
    reply(ws, { type: 'command_ack', requestId: id, success: false, message: 'Command not delivered: ' + String(e.message || e).slice(0, 120) });
  } finally { cmdBusy = false; }
}

/* ------------------------------------------------------------------ InfluxDB (opsional) */
const FETCH_TIMEOUT = 10000;
async function influxFetch(url, opts) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), FETCH_TIMEOUT);
  try { return await fetch(url, { ...opts, signal: ctl.signal }); } finally { clearTimeout(t); }
}
async function influxWrite(msg) {
  const ix = cfg.influx;
  if (!ix.enabled || msg.quality !== 'GOOD' || !msg.data) return;
  const now = Date.now(); if (now - lastInfluxWrite < ix.everyMs) return; lastInfluxWrite = now;
  const d = msg.data;
  const line = ix.measurement + ' ' + [
    'temperature=' + Number(d.temperature), 'setpoint=' + Number(d.setpoint), 'pressure=' + Number(d.pressure),
    'jacket_temperature=' + Number(d.jacket_temperature), 'pid_output=' + Number(d.pid_output),
    'cycle_state=' + Math.trunc(d.cycle_state) + 'i', 'cycle_elapsed=' + Math.trunc(d.cycle_elapsed) + 'i',
    'phase_elapsed=' + Math.trunc(d.phase_elapsed) + 'i', 'heater=' + (d.heater ? 'true' : 'false'),
    'alarm=' + (d.alarm ? 'true' : 'false'), 'state_name="' + String(d.state_name).replace(/(["\\])/g, '\\$1') + '"',
  ].join(',') + ' ' + now;
  try {
    const r = await influxFetch(`${ix.url}/api/v2/write?org=${encodeURIComponent(ix.org)}&bucket=${encodeURIComponent(ix.bucket)}&precision=ms`,
      { method: 'POST', headers: { Authorization: 'Token ' + ix.token, 'Content-Type': 'text/plain; charset=utf-8' }, body: line });
    if (r.status !== 204) log('InfluxDB write gagal: HTTP', r.status);
  } catch (e) { log('InfluxDB write gagal:', e.message); }
}

function parseCsv(text) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur.replace(/\r$/, '')); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur.replace(/\r$/, '')); rows.push(row); }
  return rows.filter(r => r.length > 1 && !(r[0] || '').startsWith('#'));
}

async function handleHistory(ws, p) {
  const id = p.requestId, ix = cfg.influx;
  const fail = m => reply(ws, { type: 'history_response', requestId: typeof id === 'string' ? id : null, success: false, message: m, records: [] });
  if (typeof id !== 'string' || !id || id.length > 64) return fail('requestId is required (string, max 64 chars)');
  const hours = Number(p.hours);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 720) return fail('hours must be > 0 and <= 720');
  let limit = Math.floor(Number(p.limit));
  limit = Number.isFinite(limit) && limit > 0 ? Math.min(limit, 10000) : 5000;
  if (!ix.enabled) return fail('Historian is not enabled');
  const safe = /^[A-Za-z0-9_.-]+$/;
  if (!safe.test(ix.bucket) || !safe.test(ix.measurement)) return fail('Invalid bucket/measurement name in configuration');
  const flux = `from(bucket: "${ix.bucket}")\n  |> range(start: -${Math.max(1, Math.round(hours * 60))}m)\n`
    + `  |> filter(fn: (r) => r._measurement == "${ix.measurement}")\n`
    + `  |> pivot(rowKey: ["_time"], columnKey: ["_field"], valueColumn: "_value")\n  |> group()\n`
    + `  |> sort(columns: ["_time"], desc: true)\n  |> limit(n: ${limit + 1})`;
  try {
    const r = await influxFetch(`${ix.url}/api/v2/query?org=${encodeURIComponent(ix.org)}`, {
      method: 'POST',
      headers: { Authorization: 'Token ' + ix.token, 'Content-Type': 'application/json', Accept: 'application/csv' },
      body: JSON.stringify({ query: flux, type: 'flux', dialect: { header: true, annotations: [], delimiter: ',' } }),
    });
    if (r.status !== 200) return reply(ws, { type: 'history_response', requestId: id, success: false, message: 'Historian error HTTP ' + r.status, records: [] });
    const rows = parseCsv(await r.text());
    const num = v => (v === '' || v === undefined ? null : Number(v));
    const FIELDS = { temperature: num, setpoint: num, pressure: num, jacket_temperature: num, pid_output: num, cycle_state: num,
      state_name: v => v, cycle_elapsed: num, phase_elapsed: num, heater: v => v === 'true', alarm: v => v === 'true' };
    let recs = [];
    if (rows.length) {
      const idx = {}; rows[0].forEach((n, i) => { idx[n] = i; });
      for (let i = 1; i < rows.length; i++) {
        const row = rows[i]; if (idx._time === undefined || !row[idx._time]) continue;
        const o = { timestamp: row[idx._time] };
        for (const k in FIELDS) o[k] = idx[k] === undefined ? null : FIELDS[k](row[idx[k]]);
        recs.push(o);
      }
    }
    const truncated = recs.length > limit; if (truncated) recs = recs.slice(0, limit);
    recs.reverse();                                 // kronologis naik
    reply(ws, { type: 'history_response', requestId: id, success: true, hours, count: recs.length, truncated, records: recs });
  } catch (e) {
    reply(ws, { type: 'history_response', requestId: id, success: false, message: 'Historian unreachable: ' + String(e.message || e).slice(0, 120), records: [] });
  }
}

/* ------------------------------------------------------------------ router pesan */
wss.on('connection', (ws, req) => {
  log('klien WebSocket terhubung', req.socket.remoteAddress);
  ws.on('message', raw => {
    let p; try { p = JSON.parse(raw.toString()); } catch { p = null; }
    if (!p || typeof p !== 'object' || typeof p.type !== 'string') return reply(ws, { type: 'error', success: false, message: 'Invalid message' });
    if (p.type === 'command') handleCommand(ws, p);
    else if (p.type === 'history_request') handleHistory(ws, p);
    else reply(ws, { type: 'error', success: false, message: 'Unknown message type: ' + p.type.slice(0, 40) });
  });
  ws.on('error', () => {});
  if (last) reply(ws, last);                        // klien baru langsung dapat data terakhir
});

server.listen(cfg.httpPort, cfg.httpHost, () => {
  log(`MALIDAS server: http://${cfg.httpHost}:${cfg.httpPort}/  (WebSocket: /malidas/ws)`);
  log(`Modbus: ${cfg.mbHost}:${cfg.mbPort} unit ${cfg.unit}, ${cfg.regCount} register, target '${cfg.target}', historian ${cfg.influx.enabled ? 'AKTIF' : 'mati'}`);
});
const shutdown = () => { log('berhenti'); dropConnection(); server.close(); wss.close(); setTimeout(() => process.exit(0), 300); };
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
