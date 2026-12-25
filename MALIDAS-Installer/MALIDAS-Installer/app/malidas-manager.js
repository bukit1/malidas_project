#!/usr/bin/env node
/**
 * MALIDAS SCADA - Manager (satu jendela)
 *
 * Menjalankan tiga layanan sebagai proses tersembunyi (tanpa jendela sendiri) dan menampilkan
 * statusnya dalam SATU jendela ini:
 *     1. InfluxDB   2. Grafana   3. Simulator Modbus   4. Server MALIDAS
 * Urutan menyalakan 1 -> 2 -> 3 -> 4 (menunggu port siap). Urutan mematikan TERBALIK 4 -> 3 -> 2 -> 1,
 * satu per satu: tiap layanan dipastikan berhenti dan portnya tertutup sebelum lanjut.
 *
 * Tombol:  1/2/3/4 pilih layanan   L tampil/sembunyi log   R restart layanan terpilih
 *          B buka browser        Q atau Ctrl+C matikan semua (berurutan, dengan konfirmasi)
 *
 * Pengaturan (di file .env atau variabel lingkungan; nilai bawaan di kanan):
 *   INFLUX_DIR=D:\influxdb   folder berisi influxd.exe      INFLUX_DATA=<INFLUX_DIR>\data
 *   PYTHON=python            perintah Python (atau: py)     SIM_SPEED=10
 *   START_INFLUX=...         1/0, bawaan: 1 jika INFLUX_ENABLED=true
 *   START_SIM=...            1/0, bawaan: 1 jika MODBUS_HOST adalah komputer ini
 *   GRAFANA_DIR=C:\InfluxDB\grafana-13.3.2   folder Grafana (berisi bin\grafana.exe)
 *   START_GRAFANA=...        1/0, bawaan: 1 jika grafana.exe ditemukan
 *   GRAFANA_PORT=3000
 *   OPEN_BROWSER=1           buka browser setelah semua siap
 *   Port diambil dari HTTP_PORT (server), MODBUS_PORT (simulator), dan INFLUX_URL (InfluxDB).
 * Log tiap layanan: folder logs\ (influxdb.log, simulator.log, server.log, manager.log).
 *
 * Catatan: di Windows layanan dihentikan dengan taskkill /F (tidak ada Ctrl+C untuk proses tersembunyi).
 * InfluxDB aman terhadap hal ini (data ditulis lewat WAL), tetapi pada penyalaan berikutnya
 * InfluxDB dapat butuh beberapa detik ekstra untuk memulihkan WAL.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const net = require("net");
const readline = require("readline");
const { spawn, spawnSync } = require("child_process");

const IS_WIN = process.platform === "win32";
const DIR = __dirname;

/* ------------------------------------------------------------------ konfigurasi (.env) */
try {
  fs.readFileSync(path.join(DIR, ".env"), "utf8")
    .split(/\r?\n/)
    .forEach((line) => {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && !line.trim().startsWith("#") && process.env[m[1]] === undefined)
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    });
} catch {
  /* tidak ada .env */
}
const env = (k, d) =>
  process.env[k] !== undefined && process.env[k] !== "" ? process.env[k] : d;
const isLocalHost = (h) =>
  ["127.0.0.1", "localhost", "::1", "0.0.0.0", ""].includes(
    String(h).toLowerCase(),
  );
const influxPort = (() => {
  try {
    return (
      Number(new URL(env("INFLUX_URL", "http://127.0.0.1:8086")).port) || 8086
    );
  } catch {
    return 8086;
  }
})();
const influxDir = env("INFLUX_DIR", "C:\\influxDB");
const grafanaDir = env("GRAFANA_DIR", "C:\\InfluxDB\\grafana-13.3.2");
const grafanaBin = path.join(
  grafanaDir,
  "bin",
  IS_WIN ? "grafana.exe" : "grafana",
);
const CFG = {
  influxDir,
  grafanaDir,
  grafanaBin,
  grafanaPort: Number(env("GRAFANA_PORT", 3000)),
  startGrafana:
    env("START_GRAFANA", fs.existsSync(grafanaBin) ? "1" : "0") === "1",
  influxData: env("INFLUX_DATA", path.join(influxDir, "data")),
  python: env("PYTHON", "python"),
  simSpeed: env("SIM_SPEED", "10"),
  startInflux:
    env(
      "START_INFLUX",
      env("INFLUX_ENABLED", "false") === "true" ? "1" : "0",
    ) === "1",
  startSim:
    env(
      "START_SIM",
      isLocalHost(env("MODBUS_HOST", "127.0.0.1")) ? "1" : "0",
    ) === "1",
  openBrowser: env("OPEN_BROWSER", "1") === "1",
  serverPort: Number(env("HTTP_PORT", 8080)),
  simPort: Number(env("MODBUS_PORT", 1502)),
  influxPort,
  logDir: path.join(DIR, "logs"),
};
fs.mkdirSync(CFG.logDir, { recursive: true });

/* ------------------------------------------------------------------ utilitas */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TTY = !!process.stdout.isTTY && !process.env.NO_COLOR;
const C = {
  g: "\x1b[32m",
  r: "\x1b[31m",
  y: "\x1b[33m",
  c: "\x1b[36m",
  d: "\x1b[90m",
  b: "\x1b[1m",
  x: "\x1b[0m",
};
const col = (c, s) => (TTY ? C[c] + s + C.x : s);
const pad = (s, n) => String(s).padEnd(n).slice(0, n);
const hms = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60]
    .map((v) => String(v).padStart(2, "0"))
    .join(":");
};
const stamp = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
const mlog = (msg) => {
  try {
    fs.appendFileSync(
      path.join(CFG.logDir, "manager.log"),
      stamp() + " " + msg + "\n",
    );
  } catch {
    /* abaikan */
  }
};
function portOpen(port, host = "127.0.0.1", timeout = 400) {
  return new Promise((res) => {
    const s = net.connect({ port, host });
    const done = (v) => {
      s.destroy();
      res(v);
    };
    s.setTimeout(timeout, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}
function tailFile(file, n) {
  try {
    const st = fs.statSync(file),
      len = Math.min(st.size, 8192),
      fd = fs.openSync(file, "r"),
      buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    return buf
      .toString("utf8")
      .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-n);
  } catch {
    return [];
  }
}
function killTree(pid, force) {
  if (IS_WIN)
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
  else {
    try {
      process.kill(pid, force ? "SIGKILL" : "SIGTERM");
    } catch {
      /* sudah berhenti */
    }
  }
}
function openBrowser(url) {
  try {
    if (IS_WIN)
      spawn("cmd", ["/c", "start", '""', url], {
        windowsHide: true,
        detached: true,
        stdio: "ignore",
      }).unref();
    else
      spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], {
        detached: true,
        stdio: "ignore",
      }).unref();
  } catch {
    /* abaikan */
  }
}

/* ------------------------------------------------------------------ definisi layanan (urutan menyalakan) */
const services = [
  {
    key: "influx",
    name: "InfluxDB",
    port: CFG.influxPort,
    enabled: CFG.startInflux,
    log: "influxdb.log",
    startTimeout: 60000,
    cmd: path.join(CFG.influxDir, IS_WIN ? "influxd.exe" : "influxd"),
    cwd: CFG.influxDir,
    args: [
      "--bolt-path",
      path.join(CFG.influxData, "influxd.bolt"),
      "--engine-path",
      path.join(CFG.influxData, "engine"),
    ],
    check: () =>
      fs.existsSync(
        path.join(CFG.influxDir, IS_WIN ? "influxd.exe" : "influxd"),
      )
        ? null
        : "influxd tidak ditemukan di " + CFG.influxDir + " (atur INFLUX_DIR)",
  },
  {
    key: "grafana",
    name: "Grafana",
    port: CFG.grafanaPort,
    enabled: CFG.startGrafana,
    log: "grafana.log",
    startTimeout: 300000,
    cmd: CFG.grafanaBin,
    cwd: path.join(CFG.grafanaDir, "bin"),
    args: ["server", "--homepath", CFG.grafanaDir],
    check: () =>
      fs.existsSync(CFG.grafanaBin)
        ? null
        : "grafana tidak ditemukan di " + CFG.grafanaBin + " (atur GRAFANA_DIR)",
  },
  {
    key: "sim",
    name: "Simulator",
    port: CFG.simPort,
    enabled: CFG.startSim,
    log: "simulator.log",
    startTimeout: 30000,
    cmd: CFG.python,
    cwd: DIR,
    args: [
      "-u",
      "malidas_simulator.py",
      "--port",
      String(CFG.simPort),
      "--speed",
      String(CFG.simSpeed),
    ],
    check: () => {
      if (!fs.existsSync(path.join(DIR, "malidas_simulator.py")))
        return "malidas_simulator.py tidak ada";
      const r = spawnSync(CFG.python, ["--version"], {
        windowsHide: true,
        stdio: "ignore",
      });
      return r.error || r.status !== 0
        ? 'perintah "' +
            CFG.python +
            '" tidak berfungsi (atur PYTHON, mis. py; atau nonaktifkan alias Python di Windows)'
        : null;
    },
  },
  {
    key: "server",
    name: "Server MALIDAS",
    port: CFG.serverPort,
    enabled: true,
    log: "server.log",
    startTimeout: 30000,
    cmd: process.execPath,
    cwd: DIR,
    args: ["malidas-server.js"],
    check: () =>
      fs.existsSync(path.join(DIR, "malidas-server.js"))
        ? fs.existsSync(path.join(DIR, "node_modules", "ws"))
          ? null
          : "dependensi belum terpasang: npm install ws modbus-serial"
        : "malidas-server.js tidak ada",
  },
];
services.forEach((s) => {
  Object.assign(s, {
    state: s.enabled ? "waiting" : "disabled",
    proc: null,
    pid: null,
    t0: 0,
    note: "",
    fd: null,
  });
});

/* ------------------------------------------------------------------ siklus hidup layanan */
function startService(s) {
  const why = s.check();
  if (why) {
    s.state = "failed";
    s.note = why;
    mlog(s.name + " gagal dimulai: " + why);
    return false;
  }
  const logFile = path.join(CFG.logDir, s.log);
  try {
    if (fs.statSync(logFile).size > 5e6) fs.renameSync(logFile, logFile + ".1");
  } catch {
    /* belum ada */
  }
  s.fd = fs.openSync(logFile, "a");
  fs.writeSync(
    s.fd,
    `\n===== ${stamp()} mulai: ${s.cmd} ${s.args.join(" ")} =====\n`,
  );
  s.note = "";
  s.state = "starting";
  s.t0 = Date.now();
  try {
    s.proc = spawn(s.cmd, s.args, {
      cwd: s.cwd,
      windowsHide: true,
      stdio: ["ignore", s.fd, s.fd],
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });
  } catch (e) {
    s.state = "failed";
    s.note = String(e.message || e);
    return false;
  }
  s.pid = s.proc.pid;
  s.proc.once("error", (e) => {
    s.state = "failed";
    s.note = String(e.message || e);
    mlog(s.name + " error: " + s.note);
  });
  s.proc.once("exit", (code, sig) => {
    s.exitCode = code;
    s.exitSig = sig;
    if (s.state !== "stopping") {
      s.state = "failed";
      s.note = "berhenti tak terduga (kode " + (code ?? sig) + "), lihat log";
      mlog(s.name + " " + s.note);
    }
  });
  mlog(`${s.name} dimulai (PID ${s.pid}, port ${s.port})`);
  return true;
}
async function waitReady(s) {
  const t0 = Date.now();
  while (Date.now() - t0 < s.startTimeout) {
    if (s.state === "failed") return false;
    if (await portOpen(s.port)) {
      s.state = "running";
      mlog(`${s.name} siap`);
      draw();
      return true;
    }
    await sleep(400);
  }
  if (s.state === "starting") {
    s.state = "failed";
    s.note =
      "tidak merespons di port " +
      s.port +
      " dalam " +
      Math.round(s.startTimeout / 1000) +
      " dtk, lihat log";
    mlog(s.name + " " + s.note);
  }
  return false;
}
async function stopService(s) {
  if (!s.proc) return;
  const p = s.proc,
    gone = () => p.exitCode !== null || p.signalCode !== null;
  s.state = "stopping";
  s.note = "";
  draw();
  mlog(`${s.name} dihentikan (PID ${s.pid})`);
  if (!gone()) {
    const exited = new Promise((r) => p.once("exit", () => r(true)));
    killTree(p.pid, IS_WIN); // Windows: paksa; lainnya: SIGTERM dulu
    let ok = await Promise.race([exited, sleep(8000).then(() => false)]);
    if (!ok) {
      killTree(p.pid, true);
      ok = await Promise.race([exited, sleep(5000).then(() => false)]);
    }
  }
  const t0 = Date.now(); // pastikan portnya benar-benar tertutup
  while ((await portOpen(s.port)) && Date.now() - t0 < 8000) await sleep(300);
  try {
    if (s.fd !== null) fs.closeSync(s.fd);
  } catch {
    /* abaikan */
  }
  s.fd = null;
  s.proc = null;
  s.pid = null;
  s.state = "stopped";
  draw();
}

/* ------------------------------------------------------------------ tampilan */
let selected = services.length - 1,
  showLog = true,
  confirmQuit = false,
  shuttingDown = false,
  footerMsg = "";
const STATE = {
  waiting: ["MENUNGGU", "d"],
  starting: ["MEMULAI...", "y"],
  running: ["BERJALAN", "g"],
  stopping: ["MENGHENTIKAN...", "y"],
  stopped: ["BERHENTI", "d"],
  failed: ["GAGAL", "r"],
  external: ["EKSTERNAL", "c"],
  disabled: ["DILEWATI", "d"],
};
let drawing = false;
function draw() {
  if (!TTY || drawing) return;
  drawing = true;
  try {
    const W = Math.max(60, Math.min(process.stdout.columns || 100, 110)),
      H = process.stdout.rows || 30,
      line = "-".repeat(W - 1),
      dline = "=".repeat(W - 1);
    const L = [];
    L.push(col("b", dline));
    L.push(
      col("b", "  MALIDAS SCADA - Manager") +
        " ".repeat(Math.max(1, W - 36)) +
        new Date()
          .toLocaleTimeString("id-ID", { hour12: false })
          .replace(/\./g, ":"),
    );
    L.push(col("b", dline));
    L.push(
      col("d", "   No  Layanan          Status           PID     Port   Aktif"),
    );
    services.forEach((s, i) => {
      const [label, c] = STATE[s.state];
      const up =
        (s.state === "running" || s.state === "starting") && s.t0
          ? hms(Date.now() - s.t0)
          : "";
      L.push(
        `${i === selected ? col("c", ">") : " "}  ${i + 1}   ${pad(s.name, 16)} ${col(c, pad(label, 16))} ${pad(s.pid || "-", 7)} ${pad(s.port, 6)} ${up}`,
      );
      if (s.note)
        L.push(
          "        " +
            col(s.state === "failed" ? "r" : "d", s.note.slice(0, W - 10)),
        );
    });
    L.push(col("d", line));
    L.push(
      "  Aplikasi : " +
        col("c", `http://127.0.0.1:${CFG.serverPort}/`) +
        col("d", "     Log: " + CFG.logDir),
    );
    L.push(col("d", line));
    if (shuttingDown)
      L.push(
        "  " +
          col(
            "y",
            "Mematikan layanan berurutan: Server -> Simulator -> Grafana -> InfluxDB ...",
          ),
      );
    else if (confirmQuit)
      L.push(
        "  " +
          col(
            "y",
            "Matikan SEMUA layanan (berurutan)? Tekan Y untuk ya, N untuk batal.",
          ),
      );
    else
      L.push(
        "  [1-4] pilih   [L] log   [R] restart terpilih   [B] browser   [Q] / Ctrl+C matikan semua",
      );
    if (footerMsg) L.push("  " + col("d", footerMsg));
    if (showLog) {
      const s = services[selected],
        room = Math.max(3, H - L.length - 3);
      L.push(col("d", line));
      L.push(col("d", `  Log ${s.name} (${s.log}):`));
      const tl = tailFile(path.join(CFG.logDir, s.log), room);
      tl.forEach((t) => L.push("  " + t.slice(0, W - 4)));
    }
    process.stdout.write(
      "\x1b[?25l\x1b[H" +
        L.slice(0, H - 1)
          .map((l) => l + "\x1b[K")
          .join("\n") +
        "\n\x1b[J",
    );
  } finally {
    drawing = false;
  }
}
const plain = (msg) => {
  if (!TTY) console.log(stamp() + " " + msg);
};

/* ------------------------------------------------------------------ urutan menyalakan dan mematikan */
async function startAll() {
  for (const s of services) {
    if (!s.enabled) {
      plain(s.name + " dilewati");
      continue;
    }
    if (await portOpen(s.port)) {
      s.state = "external";
      s.note = "sudah berjalan di luar manager (tidak akan dihentikan manager)";
      mlog(s.name + " sudah berjalan (eksternal)");
      plain(s.name + " eksternal");
      draw();
      continue;
    }
    plain("menjalankan " + s.name + " ...");
    startService(s);
    draw();
    if (s.state !== "failed") await waitReady(s);
    plain(s.name + ": " + STATE[s.state][0] + (s.note ? " - " + s.note : ""));
    draw();
  }
  const srv = services.find((x) => x.key === "server");
  if (CFG.openBrowser && srv.state === "running")
    openBrowser(`http://127.0.0.1:${CFG.serverPort}/`);
}
async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  confirmQuit = false;
  mlog("shutdown dimulai: " + reason);
  plain("mematikan semua layanan (" + reason + ")");
  draw();
  for (const s of [...services].reverse()) {
    // 4 -> 3 -> 2 -> 1
    if (s.state === "external") {
      s.note = "eksternal: tidak dihentikan manager";
      continue;
    }
    if (s.proc) {
      await stopService(s);
      plain(s.name + " berhenti");
    } else if (s.state === "waiting") s.state = "stopped";
  }
  mlog("shutdown selesai");
  draw();
  try {
    fs.unlinkSync(path.join(CFG.logDir, "manager.lock"));
  } catch {
    /* abaikan */
  }
  if (TTY) {
    process.stdout.write(
      "\x1b[?25h\n  " + col("g", "Semua layanan sudah berhenti.") + "\n",
    );
    try {
      process.stdin.setRawMode(false);
    } catch {
      /* abaikan */
    }
  } else console.log("selesai");
  await sleep(1200);
  process.exit(0);
}
async function restartSelected() {
  const s = services[selected];
  if (s.state === "external") {
    footerMsg = s.name + " berjalan di luar manager: restart tidak tersedia.";
    return;
  }
  if (!s.enabled) {
    footerMsg = s.name + " dinonaktifkan di pengaturan.";
    return;
  }
  footerMsg = "restart " + s.name + " ...";
  draw();
  if (s.proc) await stopService(s);
  startService(s);
  draw();
  if (s.state !== "failed") await waitReady(s);
  footerMsg = s.name + ": " + STATE[s.state][0];
  draw();
}

/* ------------------------------------------------------------------ main */
async function main() {
  const lock = path.join(CFG.logDir, "manager.lock");
  try {
    const old = Number(fs.readFileSync(lock, "utf8"));
    if (old && old !== process.pid) {
      try {
        process.kill(old, 0);
        console.log(
          `Manager sudah berjalan (PID ${old}). Tutup yang lama dulu, atau hapus ${lock} jika sudah tidak ada.`,
        );
        process.exit(2);
      } catch {
        /* proses lama sudah tidak ada */
      }
    }
  } catch {
    /* tidak ada lock */
  }
  fs.writeFileSync(lock, String(process.pid));
  mlog("manager dimulai (PID " + process.pid + ")");

  ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"].forEach((sg) => {
    try {
      process.on(sg, () => shutdown(sg));
    } catch {
      /* sinyal tidak tersedia */
    }
  });
  process.on("uncaughtException", (e) => {
    mlog("galat tak tertangani: " + ((e && e.stack) || e));
    shutdown("galat");
  });
  if (process.stdin.isTTY) {
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("keypress", (str, key = {}) => {
      if (shuttingDown) return;
      if (key.ctrl && key.name === "c") {
        confirmQuit = true;
        draw();
        return;
      }
      if (confirmQuit) {
        if (key.name === "y") shutdown("tombol");
        else if (key.name === "n" || key.name === "escape") {
          confirmQuit = false;
          draw();
        }
        return;
      }
      footerMsg = "";
      if (["1", "2", "3", "4"].includes(str)) selected = Number(str) - 1;
      else if (key.name === "l") showLog = !showLog;
      else if (key.name === "r") {
        restartSelected();
        return;
      } else if (key.name === "b")
        openBrowser(`http://127.0.0.1:${CFG.serverPort}/`);
      else if (key.name === "q") confirmQuit = true;
      draw();
    });
  }
  if (TTY) process.stdout.write("\x1b[2J\x1b[H");
  setInterval(async () => {
    // penyegaran status tiap detik
    if (shuttingDown) return;
    for (const s of services) {
      if (s.state === "external" && !(await portOpen(s.port))) {
        s.state = "stopped";
        s.note = "layanan eksternal berhenti";
      }
    }
    draw();
  }, 1000);
  draw();
  await startAll();
  if (!TTY)
    console.log("siap; tekan Ctrl+C untuk mematikan semua layanan berurutan");
}
main();
