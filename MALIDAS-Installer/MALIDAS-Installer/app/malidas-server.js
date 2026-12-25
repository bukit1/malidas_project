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
 * Variabel juga dapat ditulis di file `.env` di folder ini (lihat .env.example); variabel lingkungan menang.
 *   AUDIT_FILE=audit.log                  catatan perubahan resep/PID/perekaman dan perintah (satu baris JSON per kejadian)
 *   SETTINGS_FILE=settings.json           status perekaman (mulai/berhenti) dan interval yang dipilih operator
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

// Muat file .env (KEY=VALUE per baris) tanpa dependensi; variabel lingkungan yang sudah ada tidak ditimpa
try {
  fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/).forEach(line => {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  });
} catch { /* tidak ada .env */ }
const VERSION = '1.2.0';
const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const cfg = {
  httpHost: env('HTTP_HOST', '127.0.0.1'),
  httpPort: Number(env('HTTP_PORT', 8080)),
  mbHost: env('MODBUS_HOST', '127.0.0.1'),
  mbPort: Number(env('MODBUS_PORT', 1502)),
  unit: Number(env('MODBUS_UNIT', 1)),
  regCount: Number(env('MODBUS_REGS', 23)),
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
const AUDIT_FILE = env('AUDIT_FILE', path.join(__dirname, 'audit.log'));
const audit = entry => fs.appendFile(AUDIT_FILE, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', () => {});
const who = ws => (ws && ws._socket && ws._socket.remoteAddress) || 'unknown';
const stats = { ok: 0, fail: 0, lastOk: 0, lastErr: '', readMs: null, connected: false };
const ixs = { ok: 0, fail: 0, lastWrite: 0, lastFail: 0, lastErr: '' };
// ---- perekaman: dapat dimulai/dihentikan dan interval diatur operator; tersimpan agar bertahan setelah restart
const SETTINGS_FILE = env('SETTINGS_FILE', path.join(__dirname, 'settings.json'));
const REC_INTERVALS = [1, 5, 10, 30, 60];
const rec = { active: true, intervalS: 5 };
{
  const init = Number(env('INFLUX_INTERVAL_S', 5));
  if (REC_INTERVALS.includes(init)) rec.intervalS = init;
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (typeof s.recording === 'boolean') rec.active = s.recording;
    if (REC_INTERVALS.includes(s.interval_s)) rec.intervalS = s.interval_s;
  } catch { /* belum ada pengaturan tersimpan */ }
}
function saveSettings() {
  const tmp = SETTINGS_FILE + '.tmp';
  fs.writeFile(tmp, JSON.stringify({ recording: rec.active, interval_s: rec.intervalS }, null, 2), err => { if (!err) fs.rename(tmp, SETTINGS_FILE, () => {}); });
}

/* ------------------------------------------------------------------ parsing register -> telemetry */
const STATE_NAMES = ['IDLE', 'CONDITIONING', 'HOLDING', 'EXHAUST', 'DRYING', 'AIR_BREAK', 'COMPLETE', 'STOPPED', 'ALARM'];
const SUBSTEP_NAMES = ['NONE', 'VACUUM', 'STEAM', 'HEATING', 'HOLDING', 'EXHAUST', 'DRYING', 'AIR_BREAK'];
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
  if (r.length >= 23) {                       // register opsional 20-22: langkah proses dan pulsa
    data.substep = r[20];
    data.substep_name = SUBSTEP_NAMES[r[20]] || 'UNKNOWN';
    data.repetition = r[21];
    data.repetition_max = r[22];
  }
  let quality = 'GOOD';
  if (state >= STATE_NAMES.length) quality = 'UNCERTAIN';
  if (data.temperature < -50 || data.temperature > 300 || data.pressure < 0 || data.pressure > 20) quality = 'UNCERTAIN';
  return { type: 'telemetry', timestamp: iso(), quality, data };
}

/* ------------------------------------------------------------------ WebSocket + HTTP */
const MIME = { '.html': 'text/html; charset=utf-8' };
const PUBLIC_FILES = new Set(['/', '/index.html', '/index_overview_lama.html', '/ws-test.html']);   // hanya file ini yang disajikan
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
    if (origin === 'null') log('  -> Halaman dibuka dari file. Buka lewat server: http://' + (req.headers.host || 'host:port') + '/ (index.html) atau /ws-test.html');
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
    const t0 = Date.now();
    const regs = await locked(async () => { await ensureConnected(); return (await mb.readHoldingRegisters(0, cfg.regCount)).data; });
    const msg = parseRegisters(regs);
    if (!msg) throw new Error('respons register tidak valid');
    stats.readMs = Date.now() - t0; stats.ok++; stats.lastOk = Date.now(); stats.connected = true;
    lastRx = Date.now(); publish(msg); influxWrite(msg);
  } catch (e) { stats.fail++; stats.connected = false; stats.lastErr = String((e && e.message) || e).slice(0, 200); dropConnection(); markBad(e); }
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
    audit({ event: 'command', action, requestId: id, client: who(ws), state: name });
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
  if (!ix.enabled || !rec.active || msg.quality !== 'GOOD' || !msg.data) return;
  const now = Date.now(); if (now - lastInfluxWrite < rec.intervalS * 1000) return; lastInfluxWrite = now;
  const d = msg.data;
  const fields = [
    'temperature=' + Number(d.temperature), 'setpoint=' + Number(d.setpoint), 'pressure=' + Number(d.pressure),
    'jacket_temperature=' + Number(d.jacket_temperature), 'pid_output=' + Number(d.pid_output),
    'cycle_state=' + Math.trunc(d.cycle_state) + 'i', 'cycle_elapsed=' + Math.trunc(d.cycle_elapsed) + 'i',
    'phase_elapsed=' + Math.trunc(d.phase_elapsed) + 'i', 'heater=' + (d.heater ? 'true' : 'false'),
    'alarm=' + (d.alarm ? 'true' : 'false'), 'state_name="' + String(d.state_name).replace(/(["\\])/g, '\\$1') + '"',
  ];
  if (Array.isArray(d.thermocouples)) d.thermocouples.forEach((v, i) => fields.push('tc' + (i + 1) + '=' + Number(v)));
  if (d.jacket_pressure != null) fields.push('jacket_pressure=' + Number(d.jacket_pressure));
  if (d.air_seal_pressure != null) fields.push('air_seal_pressure=' + Number(d.air_seal_pressure));
  if (typeof d.door_open === 'boolean') fields.push('door_open=' + d.door_open);
  if (d.substep != null) fields.push('substep=' + Math.trunc(d.substep) + 'i');
  if (d.repetition != null) fields.push('repetition=' + Math.trunc(d.repetition) + 'i');
  const line = ix.measurement + ' ' + fields.join(',') + ' ' + now;
  try {
    const r = await influxFetch(`${ix.url}/api/v2/write?org=${encodeURIComponent(ix.org)}&bucket=${encodeURIComponent(ix.bucket)}&precision=ms`,
      { method: 'POST', headers: { Authorization: 'Token ' + ix.token, 'Content-Type': 'text/plain; charset=utf-8' }, body: line });
    if (r.status === 204) { ixs.ok++; ixs.lastWrite = Date.now(); }
    else { ixs.fail++; ixs.lastFail = Date.now(); ixs.lastErr = 'HTTP ' + r.status; log('InfluxDB write gagal: HTTP', r.status); }
  } catch (e) { ixs.fail++; ixs.lastFail = Date.now(); ixs.lastErr = String(e.message || e).slice(0, 200); log('InfluxDB write gagal:', e.message); }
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

const HIST_NUM = ['temperature', 'setpoint', 'pressure', 'jacket_temperature', 'pid_output', 'tc1', 'tc2', 'tc3', 'tc4', 'tc5', 'tc6', 'jacket_pressure', 'air_seal_pressure'];
const HIST_LAST = ['cycle_state', 'cycle_elapsed', 'phase_elapsed', 'heater', 'alarm', 'state_name', 'door_open', 'substep', 'repetition'];
const MAX_SPAN_H = 744;                              // rentang maksimum 31 hari

async function handleHistory(ws, p) {
  const id = p.requestId, ix = cfg.influx;
  const fail = m => reply(ws, { type: 'history_response', requestId: typeof id === 'string' ? id : null, success: false, message: m, records: [] });
  if (typeof id !== 'string' || !id || id.length > 64) return fail('requestId is required (string, max 64 chars)');
  let from, to;
  if (p.from !== undefined || p.to !== undefined) {              // rentang waktu mutlak
    from = Date.parse(p.from); to = Date.parse(p.to);
    if (!Number.isFinite(from) || !Number.isFinite(to)) return fail('Invalid time range');
    if (from >= to) return fail('Invalid time range: start must be before end');
    if (to - from > MAX_SPAN_H * 3600e3) return fail('hours must be > 0 and <= ' + MAX_SPAN_H);
  } else {                                                       // N jam terakhir
    const hours = Number(p.hours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_SPAN_H) return fail('hours must be > 0 and <= ' + MAX_SPAN_H);
    to = Date.now(); from = to - hours * 3600e3;
  }
  let limit = Math.floor(Number(p.limit));
  limit = Number.isFinite(limit) && limit > 0 ? Math.min(limit, 10000) : 5000;
  let maxPoints = Math.floor(Number(p.max_points));
  maxPoints = Number.isFinite(maxPoints) && maxPoints > 0 ? Math.min(Math.max(maxPoints, 50), limit) : limit;
  if (!ix.enabled) return fail('Historian is not enabled');
  const safe = /^[A-Za-z0-9_.-]+$/;
  if (!safe.test(ix.bucket) || !safe.test(ix.measurement)) return fail('Invalid bucket/measurement name in configuration');

  // Resolusi otomatis: jika jumlah titik melebihi max_points, data dirata-ratakan per jendela waktu
  const spanS = (to - from) / 1000;
  const windowS = Math.max(1, Math.ceil(spanS / maxPoints)), aggregate = windowS > 1;
  const iso1 = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const head = `from(bucket: "${ix.bucket}")\n  |> range(start: ${iso1(Math.floor(from / 1000) * 1000)}, stop: ${iso1(Math.ceil(to / 1000) * 1000)})\n  |> filter(fn: (r) => r._measurement == "${ix.measurement}")`;
  const pivot = '  |> pivot(rowKey: ["_time"], columnKey: ["_field"], valueColumn: "_value")';
  const tail = `  |> group()\n  |> sort(columns: ["_time"], desc: true)\n  |> limit(n: ${limit + 1})`;      // +1 untuk mendeteksi truncated
  const filt = names => names.map(n => `r._field == "${n}"`).join(' or ');
  const plain = `${head}\n${pivot}\n${tail}`;
  const agg = `base = ${head}\n\nnums = base\n  |> filter(fn: (r) => ${filt(HIST_NUM)})\n  |> aggregateWindow(every: ${windowS}s, fn: mean, createEmpty: false)\n\n`
    + `lasts = base\n  |> filter(fn: (r) => ${filt(HIST_LAST)})\n  |> aggregateWindow(every: ${windowS}s, fn: last, createEmpty: false)\n\n`
    + `union(tables: [nums, lasts])\n${pivot}\n${tail}`;
  const run = flux => influxFetch(`${ix.url}/api/v2/query?org=${encodeURIComponent(ix.org)}`, {
    method: 'POST',
    headers: { Authorization: 'Token ' + ix.token, 'Content-Type': 'application/json', Accept: 'application/csv' },
    body: JSON.stringify({ query: flux, type: 'flux', dialect: { header: true, annotations: [], delimiter: ',' } }) });
  try {
    let usedWindow = aggregate ? windowS : null;
    let r = await run(aggregate ? agg : plain);
    if (r.status === 400 && aggregate) {                          // cadangan: kueri biasa jika kueri agregasi ditolak
      log('Kueri agregasi ditolak InfluxDB (HTTP 400); memakai kueri biasa'); usedWindow = null; r = await run(plain);
    }
    if (r.status !== 200) return reply(ws, { type: 'history_response', requestId: id, success: false, message: 'Historian error HTTP ' + r.status, records: [] });
    const rows = parseCsv(await r.text());
    const num = v => (v === '' || v === undefined ? null : Number(v));
    const FIELDS = { temperature: num, setpoint: num, pressure: num, jacket_temperature: num, pid_output: num, cycle_state: num,
      state_name: v => v, cycle_elapsed: num, phase_elapsed: num, heater: v => v === 'true', alarm: v => v === 'true', substep: num, repetition: num };
    let recs = [];
    if (rows.length) {
      const idx = {}; rows[0].forEach((n, i) => { idx[n] = i; });
      for (let i = 1; i < rows.length; i++) {
        const row = rows[i]; if (idx._time === undefined || !row[idx._time]) continue;
        const o = { timestamp: row[idx._time] };
        for (const k in FIELDS) o[k] = idx[k] === undefined ? null : FIELDS[k](row[idx[k]]);
        if (idx.tc1 !== undefined) o.thermocouples = [1, 2, 3, 4, 5, 6].map(n => num(row[idx['tc' + n]]));
        if (idx.jacket_pressure !== undefined) o.jacket_pressure = num(row[idx.jacket_pressure]);
        if (idx.air_seal_pressure !== undefined) o.air_seal_pressure = num(row[idx.air_seal_pressure]);
        recs.push(o);
      }
    }
    const truncated = recs.length > limit; if (truncated) recs = recs.slice(0, limit);
    recs.reverse();                                 // kronologis naik
    reply(ws, { type: 'history_response', requestId: id, success: true, from: new Date(from).toISOString(), to: new Date(to).toISOString(),
      hours: Math.round(spanS / 36) / 100, window_s: usedWindow, count: recs.length, truncated, records: recs });
  } catch (e) {
    reply(ws, { type: 'history_response', requestId: id, success: false, message: 'Historian unreachable: ' + String(e.message || e).slice(0, 120), records: [] });
  }
}

/* ------------------------------------------------------------------ kontrol perekaman */
async function handleRecording(ws, p) {
  const id = p.requestId;
  const respond = (success, message) => reply(ws, { type: 'recording_response', requestId: typeof id === 'string' ? id : null, success, message,
    data: { active: rec.active, interval_s: rec.intervalS } });
  if (typeof id !== 'string' || !id || id.length > 64) return respond(false, 'requestId is required (string, max 64 chars)');
  if (!cfg.influx.enabled) return respond(false, 'Historian is not enabled');
  if (p.active === undefined && p.interval_s === undefined) return respond(false, 'Missing field: active or interval_s');
  if (p.active !== undefined && typeof p.active !== 'boolean') return respond(false, 'Invalid value for active: not a boolean');
  let interval = rec.intervalS;
  if (p.interval_s !== undefined) {
    interval = Number(p.interval_s);
    if (!REC_INTERVALS.includes(interval)) return respond(false, 'Invalid value for interval_s: must be one of ' + REC_INTERVALS.join(', '));
  }
  const before = { active: rec.active, interval_s: rec.intervalS };
  if (p.active !== undefined) rec.active = p.active;
  rec.intervalS = interval;
  const after = { active: rec.active, interval_s: rec.intervalS };
  saveSettings();
  audit({ event: 'recording', client: who(ws), before, after });
  log('perekaman', rec.active ? 'AKTIF' : 'BERHENTI', 'interval', rec.intervalS + ' dtk', 'oleh', who(ws));
  respond(true, before.active !== after.active ? (after.active ? 'Recording started' : 'Recording stopped') : 'Recording interval set to ' + interval + ' s');
  broadcast(diagnostics());
}

/* ------------------------------------------------------------------ resep & PID (register baca/tulis) */
const BLOCKS = {
  recipe: { addr: 200, saved: 'Recipe saved', notSaved: 'Recipe not saved', fields: [
    { k: 'setpoint', scale: 10, min: 60, max: 140 }, { k: 'holding_min', scale: 1, min: 1, max: 240 },
    { k: 'vacuum_s', scale: 1, min: 5, max: 600 }, { k: 'steam_s', scale: 1, min: 5, max: 600 },
    { k: 'drying_min', scale: 1, min: 1, max: 240 }, { k: 'air_break_s', scale: 1, min: 5, max: 600 } ] },
  pid: { addr: 210, saved: 'PID parameters saved', notSaved: 'PID parameters not saved', fields: [
    { k: 'kp', scale: 100, min: 0, max: 100 }, { k: 'ki', scale: 1000, min: 0, max: 10 }, { k: 'kd', scale: 100, min: 0, max: 100 } ] },
};
let cfgBusy = false;
async function readBlock(b) {
  const regs = await locked(async () => { await ensureConnected(); return (await mb.readHoldingRegisters(b.addr, b.fields.length)).data; });
  const obj = {};
  b.fields.forEach((f, i) => { obj[f.k] = Number((regs[i] / f.scale).toFixed(Math.round(Math.log10(f.scale)))); });
  return { regs, obj };
}
async function handleCfg(ws, p, kind, write) {
  const b = BLOCKS[kind], id = p.requestId;
  const respond = (success, message, data) => reply(ws, { type: kind + '_response', requestId: typeof id === 'string' ? id : null, success, message, ...(data ? { data } : {}) });
  if (typeof id !== 'string' || !id || id.length > 64) return respond(false, 'requestId is required (string, max 64 chars)');
  if (!write) {
    try { return respond(true, '', (await readBlock(b)).obj); }
    catch (e) { dropConnection(); return respond(false, 'Read failed: ' + String(e.message || e).slice(0, 120)); }
  }
  if (!last || last.quality !== 'GOOD') return respond(false, 'No valid process data; request rejected');
  if (!RESETTABLE.includes(last.data.cycle_state)) return respond(false, b.notSaved + ': cycle is running (state ' + last.data.state_name + ')');
  const d = p.data;
  if (!d || typeof d !== 'object') return respond(false, 'Missing field: data');
  const regs = [];
  for (const f of b.fields) {
    const raw = d[f.k];
    if (raw === undefined) return respond(false, 'Missing field: ' + f.k);
    const v = Number(raw);
    if (typeof raw === 'boolean' || raw === null || raw === '' || !Number.isFinite(v)) return respond(false, 'Invalid value for ' + f.k + ': not a number');
    if (v < f.min || v > f.max) return respond(false, 'Invalid value for ' + f.k + ': must be between ' + f.min + ' and ' + f.max);
    if (f.scale === 1 && !Number.isInteger(v)) return respond(false, 'Invalid value for ' + f.k + ': must be a whole number');
    regs.push(Math.round(v * f.scale));
  }
  if (cfgBusy) return respond(false, 'Another command is in progress');
  cfgBusy = true;
  try {
    const before = (await readBlock(b)).obj;
    await locked(async () => { await ensureConnected(); await mb.writeRegisters(b.addr, regs); });
    const after = await readBlock(b);
    if (after.regs.some((v, i) => v !== regs[i])) {
      audit({ event: kind + '_save_failed', client: who(ws), before, requested: d });
      return respond(false, 'Write verification failed: device returned different values');
    }
    audit({ event: kind + '_save', client: who(ws), before, after: after.obj });
    log(kind, 'disimpan oleh', who(ws), JSON.stringify(after.obj));
    respond(true, b.saved, after.obj);
    setTimeout(poll, 200);
  } catch (e) {
    dropConnection(); respond(false, 'Write failed: ' + String(e.message || e).slice(0, 120));
  } finally { cfgBusy = false; }
}

/* ------------------------------------------------------------------ cek InfluxDB */
async function handleInfluxCheck(ws, p) {
  const ix = cfg.influx, id = p.requestId;
  const respond = (success, message) => reply(ws, { type: 'influx_check_response', requestId: typeof id === 'string' ? id : null, success, message });
  if (typeof id !== 'string' || !id || id.length > 64) return respond(false, 'requestId is required (string, max 64 chars)');
  if (!ix.enabled) return respond(false, 'Historian is not enabled');
  try {
    const h = await influxFetch(ix.url + '/health', {});
    if (h.status !== 200) return respond(false, 'InfluxDB health check failed (HTTP ' + h.status + ')');
    const q = `from(bucket: "${String(ix.bucket).replace(/"/g, '')}") |> range(start: -1m) |> limit(n: 1)`;
    const r = await influxFetch(`${ix.url}/api/v2/query?org=${encodeURIComponent(ix.org)}`, {
      method: 'POST', headers: { Authorization: 'Token ' + ix.token, 'Content-Type': 'application/json', Accept: 'application/csv' },
      body: JSON.stringify({ query: q, type: 'flux' }) });
    if (r.status === 200) return respond(true, 'InfluxDB OK: bucket is readable');
    if (r.status === 401 || r.status === 403) return respond(false, 'InfluxDB token rejected (HTTP ' + r.status + ')');
    if (r.status === 404 || r.status === 400) return respond(false, 'InfluxDB bucket or organization not found (HTTP ' + r.status + ')');
    return respond(false, 'InfluxDB query failed (HTTP ' + r.status + ')');
  } catch (e) { respond(false, 'InfluxDB unreachable: ' + String(e.message || e).slice(0, 120)); }
}

/* ------------------------------------------------------------------ diagnostik */
function diagnostics() {
  const now = Date.now(), ago = ms => (ms ? Math.round((now - ms) / 100) / 10 : null), ix = cfg.influx;
  const ixStatus = !ix.enabled ? 'disabled' : (ixs.lastFail > ixs.lastWrite ? 'error' : (!rec.active ? 'paused' : (ixs.ok > 0 ? 'ok' : 'unknown')));
  return { type: 'diagnostics', timestamp: iso(), data: {
    version: VERSION, node: process.version, uptime_s: Math.round(process.uptime()), clients: wss.clients.size, target: cfg.target,
    modbus: { connected: stats.connected, host: cfg.mbHost, port: cfg.mbPort, unit: cfg.unit, regs: cfg.regCount, poll_ms: cfg.pollMs,
      last_ok_ago_s: ago(stats.lastOk), read_ms: stats.readMs, errors: stats.fail, last_error: stats.lastErr || null },
    influx: { enabled: ix.enabled, status: ixStatus, bucket: ix.bucket, writes_ok: ixs.ok, writes_failed: ixs.fail,
      last_write_ago_s: ago(ixs.lastWrite), last_error: ixs.lastErr || null, interval_s: rec.intervalS, recording: rec.active, intervals: REC_INTERVALS } } };
}
setInterval(() => { if (wss.clients.size) broadcast(diagnostics()); }, 2000);

/* ------------------------------------------------------------------ router pesan */
wss.on('connection', (ws, req) => {
  log('klien WebSocket terhubung', req.socket.remoteAddress);
  ws.on('message', raw => {
    let p; try { p = JSON.parse(raw.toString()); } catch { p = null; }
    if (!p || typeof p !== 'object' || typeof p.type !== 'string') return reply(ws, { type: 'error', success: false, message: 'Invalid message' });
    if (p.type === 'command') handleCommand(ws, p);
    else if (p.type === 'history_request') handleHistory(ws, p);
    else if (p.type === 'recipe_get') handleCfg(ws, p, 'recipe', false);
    else if (p.type === 'recipe_save') handleCfg(ws, p, 'recipe', true);
    else if (p.type === 'pid_get') handleCfg(ws, p, 'pid', false);
    else if (p.type === 'pid_save') handleCfg(ws, p, 'pid', true);
    else if (p.type === 'influx_check') handleInfluxCheck(ws, p);
    else if (p.type === 'recording_set') handleRecording(ws, p);
    else reply(ws, { type: 'error', success: false, message: 'Unknown message type: ' + p.type.slice(0, 40) });
  });
  ws.on('error', () => {});
  if (last) reply(ws, last);                        // klien baru langsung dapat data terakhir
  reply(ws, diagnostics());
});

server.listen(cfg.httpPort, cfg.httpHost, () => {
  log(`MALIDAS server: http://${cfg.httpHost}:${cfg.httpPort}/  (WebSocket: /malidas/ws)`);
  log(`Modbus: ${cfg.mbHost}:${cfg.mbPort} unit ${cfg.unit}, ${cfg.regCount} register, target '${cfg.target}', historian ${cfg.influx.enabled ? 'AKTIF' : 'mati'}`);
});
const shutdown = () => { log('berhenti'); dropConnection(); server.close(); wss.close(); setTimeout(() => process.exit(0), 300); };
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
