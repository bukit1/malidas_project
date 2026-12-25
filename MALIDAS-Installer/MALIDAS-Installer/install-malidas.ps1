<#
  MALIDAS SCADA - Installer otomatis (Windows 10/11, PowerShell 5.1)

  Yang dilakukan:
    1. Memasang Node.js dan Python (jika belum ada)
    2. Menyalin aplikasi ke C:\MALIDAS\app dan menjalankan npm install
    3. Memasang InfluxDB 2.x, membuat organisasi/bucket/token otomatis (tanpa buka UI)
    4. Memasang Grafana, mengaktifkan embedding, mendaftarkan data source dan dashboard otomatis
    5. Menulis .env, membuat shortcut desktop, (opsional) auto-start saat login dan aturan firewall

  Cara pakai: klik dua kali INSTALL.bat.  Parameter (opsional): lihat blok param di bawah.
  Sumber file: folder "installers\" (offline) lebih dulu, lalu unduh dari internet.
#>
[CmdletBinding()]
param(
  [string]$Root = 'C:\MALIDAS',
  [string]$InfluxUrl = 'https://dl.influxdata.com/influxdb/releases/influxdb2-2.7.11-windows.zip',
  [string]$GrafanaUrl = 'https://dl.grafana.com/grafana/release/13.3.2/grafana_13.3.2_44555861735_windows_amd64.tar.gz',
  [string]$NodeUrl = 'https://nodejs.org/dist/v22.12.0/node-v22.12.0-x64.msi',
  [string]$PythonUrl = 'https://www.python.org/ftp/python/3.12.8/python-3.12.8-amd64.exe',
  [switch]$NoPython,   # lewati Python (jika memakai PLC asli, tanpa simulator)
  [switch]$Lan,        # buka akses dari komputer lain di jaringan (HATI-HATI: lihat panduan, bab Keamanan)
  [switch]$AutoStart,  # buat auto-start saat Windows login tanpa bertanya
  [switch]$Yes         # jawab semua pertanyaan dengan nilai bawaan (tanpa interaksi)
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }

# ----------------------------------------------------------------------------- konstanta
$Org = 'malidas'
$Bucket = 'process_data'
$Meas = 'process'
$DsUid = 'malidas-influx'
$App = Join-Path $Root 'app'
$InfluxDir = Join-Path $Root 'influxdb'
$InfluxData = Join-Path $InfluxDir 'data'
$GrafanaDir = Join-Path $Root 'grafana'
$LogDir = Join-Path $Root 'install-logs'
$Tmp = Join-Path $env:TEMP 'malidas-install'
$Pkg = $PSScriptRoot

New-Item -ItemType Directory -Force -Path $Root, $LogDir, $Tmp | Out-Null
$script:LogFile = Join-Path $LogDir ('install-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')

# ----------------------------------------------------------------------------- fungsi bantu
function Log([string]$msg, [string]$lvl = 'INFO') {
  $line = '{0} [{1}] {2}' -f (Get-Date -Format 'HH:mm:ss'), $lvl, $msg
  $color = 'Gray'
  if ($lvl -eq 'OK') { $color = 'Green' }
  elseif ($lvl -eq 'WARN') { $color = 'Yellow' }
  elseif ($lvl -eq 'ERR') { $color = 'Red' }
  elseif ($lvl -eq 'STEP') { $color = 'Cyan' }
  Write-Host $line -ForegroundColor $color
  try { Add-Content -Path $script:LogFile -Value $line } catch { }
}
function Ask([string]$q, [bool]$def) {
  if ($Yes) { return $def }
  $hint = '[y/N]'
  if ($def) { $hint = '[Y/n]' }
  $a = Read-Host ($q + ' ' + $hint)
  if ([string]::IsNullOrWhiteSpace($a)) { return $def }
  return ($a.Trim().ToLower().StartsWith('y'))
}
function Write-Utf8([string]$path, [string]$text) {
  [IO.File]::WriteAllText($path, $text, (New-Object Text.UTF8Encoding($false)))
}
function Update-SessionPath {
  $m = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $u = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = $m + ';' + $u
}
function Test-Port([int]$port) {
  try {
    $c = New-Object Net.Sockets.TcpClient
    $iar = $c.BeginConnect('127.0.0.1', $port, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(500)
    $res = ($ok -and $c.Connected)
    $c.Close()
    return $res
  } catch { return $false }
}
function Wait-Port([int]$port, [int]$timeoutSec, [bool]$wantOpen = $true) {
  $t0 = Get-Date
  while (((Get-Date) - $t0).TotalSeconds -lt $timeoutSec) {
    if ((Test-Port $port) -eq $wantOpen) { return $true }
    Start-Sleep -Milliseconds 700
  }
  return $false
}
function Get-File([string]$url, [string]$dest) {
  Log ('Mengunduh ' + $url)
  try {
    Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing
  } catch {
    throw ('Gagal mengunduh ' + $url + ' (' + $_.Exception.Message + '). Letakkan file-nya manual di folder installers\ lalu jalankan lagi.')
  }
}
function Find-Local([string]$pattern) {
  $d = Join-Path $Pkg 'installers'
  if (Test-Path $d) {
    return (Get-ChildItem -Path $d -Filter $pattern -File -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1)
  }
  return $null
}
function Expand-Any([string]$file, [string]$dest) {
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  try { Unblock-File -LiteralPath $file } catch { }
  if ($file -match '\.zip$') {
    Expand-Archive -LiteralPath $file -DestinationPath $dest -Force
  } elseif ($file -match '\.(tar\.gz|tgz)$') {
    & tar.exe -xzf $file -C $dest
    if ($LASTEXITCODE -ne 0) { throw ('tar.exe gagal mengekstrak ' + $file) }
  } else {
    throw ('Format arsip tidak dikenal: ' + $file)
  }
}
function Get-NodeMajor {
  $ErrorActionPreference = 'SilentlyContinue'
  try {
    $v = & node --version 2>&1
    if ($LASTEXITCODE -eq 0 -and ("$v" -match '^v(\d+)')) { return [int]$Matches[1] }
  } catch { }
  return 0
}
function Get-PythonCmd {
  $ErrorActionPreference = 'SilentlyContinue'
  foreach ($c in @('python', 'py')) {
    try {
      $o = & $c --version 2>&1
      if ($LASTEXITCODE -eq 0 -and ("$o" -match 'Python 3')) { return $c }
    } catch { }
  }
  return $null
}
function Install-Msi([string]$path) {
  $p = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', ('"' + $path + '"'), '/qn', '/norestart') -Wait -PassThru
  if (($p.ExitCode -ne 0) -and ($p.ExitCode -ne 3010)) { throw ('msiexec gagal, kode ' + $p.ExitCode) }
}
function New-RandomPassword([int]$len = 16) {
  $chars = (48..57) + (65..90) + (97..122)
  return (-join ($chars | Get-Random -Count $len | ForEach-Object { [char]$_ }))
}
function New-Shortcut([string]$path, [string]$target, [string]$workDir, [string]$desc) {
  $ws = New-Object -ComObject WScript.Shell
  $s = $ws.CreateShortcut($path)
  $s.TargetPath = $target
  $s.WorkingDirectory = $workDir
  $s.Description = $desc
  $s.Save()
}
function Get-EnvValue([string]$file, [string]$key) {
  if (-not (Test-Path $file)) { return '' }
  foreach ($line in (Get-Content $file)) {
    if ($line -match ('^\s*' + $key + '\s*=\s*(.*?)\s*$')) { return $Matches[1].Trim('"', "'") }
  }
  return ''
}

# ----------------------------------------------------------------------------- mulai
try {
  Write-Host ''
  Write-Host '=============================================' -ForegroundColor Cyan
  Write-Host '  MALIDAS SCADA - Installer otomatis' -ForegroundColor Cyan
  Write-Host '=============================================' -ForegroundColor Cyan
  Log ('Folder instalasi: ' + $Root)
  Log ('Log: ' + $script:LogFile)

  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $isAdmin) { throw 'Harus dijalankan sebagai Administrator. Gunakan INSTALL.bat.' }
  if ([Environment]::OSVersion.Version.Major -lt 10) { throw 'Butuh Windows 10 atau lebih baru.' }
  if (-not [Environment]::Is64BitOperatingSystem) { throw 'Butuh Windows 64-bit.' }

  # ---------------------------------------------------------------- 0. pemeriksaan awal
  Log '[0/8] Pemeriksaan awal' 'STEP'
  $appSrc = Join-Path $Pkg 'app'
  if (-not (Test-Path (Join-Path $appSrc 'malidas-server.js'))) { throw 'Folder app\ di paket installer tidak berisi malidas-server.js.' }
  foreach ($p in @(8080, 3000, 1502)) {
    if (Test-Port $p) { Log ('Port ' + $p + ' sedang dipakai program lain. Tutup MALIDAS/Grafana lama bila ada.') 'WARN' }
  }
  $svc = Get-Service -Name 'Grafana' -ErrorAction SilentlyContinue
  if ($svc) {
    Log 'Ditemukan Windows service "Grafana" lama; ini akan menahan port 3000.' 'WARN'
    if (Ask 'Hentikan dan nonaktifkan service Grafana lama?' $true) {
      try { Stop-Service -Name 'Grafana' -Force; Set-Service -Name 'Grafana' -StartupType Disabled; Log 'Service Grafana lama dinonaktifkan.' 'OK' }
      catch { Log ('Tidak bisa menonaktifkan service: ' + $_.Exception.Message) 'WARN' }
    }
  }

  # ---------------------------------------------------------------- 1. Node.js
  Log '[1/8] Node.js' 'STEP'
  if ((Get-NodeMajor) -ge 18) {
    Log ('Node.js sudah ada (v' + (Get-NodeMajor) + ')') 'OK'
  } else {
    $local = Find-Local 'node*.msi'
    if ($local) {
      Log ('Memasang Node.js dari ' + $local.Name)
      Install-Msi $local.FullName
    } elseif (Get-Command winget -ErrorAction SilentlyContinue) {
      Log 'Memasang Node.js LTS lewat winget'
      try { & winget install -e --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements } catch { Log ('winget gagal: ' + $_.Exception.Message) 'WARN' }
    }
    Update-SessionPath
    if ((Get-NodeMajor) -lt 18) {
      $msi = Join-Path $Tmp 'node.msi'
      Get-File $NodeUrl $msi
      Install-Msi $msi
      Update-SessionPath
    }
    if ((Get-NodeMajor) -lt 18) { throw 'Node.js gagal dipasang. Pasang manual dari nodejs.org (versi LTS) lalu jalankan lagi.' }
    Log ('Node.js terpasang (v' + (Get-NodeMajor) + ')') 'OK'
  }

  # ---------------------------------------------------------------- 2. Python
  Log '[2/8] Python (untuk simulator Modbus)' 'STEP'
  $pyCmd = Get-PythonCmd
  if ($NoPython) {
    Log 'Python dilewati (-NoPython). START_SIM akan dimatikan di .env.' 'WARN'
  } elseif ($pyCmd) {
    Log ('Python sudah ada (perintah: ' + $pyCmd + ')') 'OK'
  } else {
    $local = Find-Local 'python-*.exe'
    $exe = $null
    if ($local) { $exe = $local.FullName }
    else { $exe = Join-Path $Tmp 'python-setup.exe'; Get-File $PythonUrl $exe }
    Log 'Memasang Python (senyap, semua pengguna, masuk PATH)'
    $p = Start-Process -FilePath $exe -ArgumentList @('/quiet', 'InstallAllUsers=1', 'PrependPath=1', 'Include_test=0') -Wait -PassThru
    if ($p.ExitCode -ne 0) { throw ('Installer Python gagal, kode ' + $p.ExitCode) }
    Update-SessionPath
    $pyCmd = Get-PythonCmd
    if (-not $pyCmd) { throw 'Python terpasang tetapi perintahnya tidak ditemukan. Buka ulang jendela dan jalankan lagi.' }
    Log ('Python terpasang (perintah: ' + $pyCmd + ')') 'OK'
  }

  # ---------------------------------------------------------------- 3. aplikasi
  Log '[3/8] Menyalin aplikasi MALIDAS' 'STEP'
  New-Item -ItemType Directory -Force -Path $App | Out-Null
  & robocopy $appSrc $App /E /XD '.git' 'logs' /XF '.env' 'settings.json' 'audit.log' '*.log' /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw ('robocopy gagal, kode ' + $LASTEXITCODE) }
  $simFile = Join-Path $App 'malidas_simulator.py'
  if (-not (Test-Path $simFile)) {
    Log 'malidas_simulator.py TIDAK ADA di folder app\. Simulator tidak bisa jalan (tidak masalah bila memakai PLC asli).' 'WARN'
  }
  $pkgJson = Join-Path $App 'package.json'
  if (-not (Test-Path $pkgJson)) {
    Write-Utf8 $pkgJson ('{' + "`r`n" + '  "name": "malidas-scada",' + "`r`n" + '  "version": "1.0.0",' + "`r`n" + '  "private": true,' + "`r`n" + '  "dependencies": {' + "`r`n" + '    "ws": "^8.18.0",' + "`r`n" + '    "modbus-serial": "^8.0.17"' + "`r`n" + '  }' + "`r`n" + '}' + "`r`n")
    Log 'package.json dibuat otomatis (ws, modbus-serial).'
  }
  if ((Test-Path (Join-Path $App 'node_modules\ws')) -and (Test-Path (Join-Path $App 'node_modules\modbus-serial'))) {
    Log 'node_modules sudah lengkap; npm install dilewati.' 'OK'
  } else {
    Log 'Menjalankan npm install (butuh internet) ...'
    Push-Location $App
    try {
      & npm.cmd install --omit=dev --no-audit --no-fund
      if ($LASTEXITCODE -ne 0) { throw 'npm install gagal. Periksa koneksi internet, atau salin folder node_modules dari komputer lama ke paket (lihat panduan).' }
    } finally { Pop-Location }
    Log 'Dependensi Node terpasang.' 'OK'
  }
  if ((-not $NoPython) -and (Test-Path $simFile)) {
    $req = Join-Path $App 'requirements.txt'
    $simText = Get-Content -Raw $simFile
    if (Test-Path $req) {
      Log 'pip install -r requirements.txt ...'
      & $pyCmd -m pip install -r $req
      if ($LASTEXITCODE -ne 0) { Log 'pip install gagal (butuh internet). Simulator mungkin tidak jalan.' 'WARN' }
    } elseif ($simText -match 'pymodbus') {
      Log 'Simulator memakai pymodbus: pip install pymodbus ...'
      & $pyCmd -m pip install pymodbus
      if ($LASTEXITCODE -ne 0) { Log 'pip install pymodbus gagal (butuh internet).' 'WARN' }
    } else {
      Log 'Simulator tidak butuh paket tambahan.' 'OK'
    }
  }

  # ---------------------------------------------------------------- 4. InfluxDB (berkas)
  Log '[4/8] InfluxDB' 'STEP'
  if (Test-Path (Join-Path $InfluxDir 'influxd.exe')) {
    Log 'influxd.exe sudah ada.' 'OK'
  } else {
    $local = Find-Local 'influxdb2-*.zip'
    $arc = $null
    if ($local) { $arc = $local.FullName; Log ('Memakai ' + $local.Name) }
    else { $arc = Join-Path $Tmp 'influxdb.zip'; Get-File $InfluxUrl $arc }
    $x = Join-Path $Tmp 'influx_x'
    Remove-Item $x -Recurse -Force -ErrorAction SilentlyContinue
    Expand-Any $arc $x
    $exe = Get-ChildItem -Path $x -Recurse -Filter 'influxd.exe' -File | Select-Object -First 1
    if (-not $exe) { throw 'influxd.exe tidak ditemukan di dalam arsip InfluxDB.' }
    New-Item -ItemType Directory -Force -Path $InfluxDir | Out-Null
    Copy-Item -Path (Join-Path $exe.Directory.FullName '*') -Destination $InfluxDir -Recurse -Force
    Log 'InfluxDB terpasang.' 'OK'
  }
  New-Item -ItemType Directory -Force -Path $InfluxData | Out-Null

  # ---------------------------------------------------------------- 5. InfluxDB (onboarding otomatis)
  Log '[5/8] Menyiapkan organisasi, bucket, dan token InfluxDB' 'STEP'
  $envFile = Join-Path $App '.env'
  $token = ''
  $influxPass = ''
  $infProc = $null
  if (-not (Test-Port 8086)) {
    $bolt = Join-Path $InfluxData 'influxd.bolt'
    $eng = Join-Path $InfluxData 'engine'
    $infProc = Start-Process -FilePath (Join-Path $InfluxDir 'influxd.exe') `
      -ArgumentList @('--bolt-path', ('"' + $bolt + '"'), '--engine-path', ('"' + $eng + '"')) `
      -WorkingDirectory $InfluxDir -WindowStyle Hidden -PassThru `
      -RedirectStandardOutput (Join-Path $LogDir 'influx-setup.out.log') `
      -RedirectStandardError (Join-Path $LogDir 'influx-setup.err.log')
    if (-not (Wait-Port 8086 120)) { throw 'InfluxDB tidak merespons di port 8086 (lihat install-logs\influx-setup.err.log).' }
  }
  $st = Invoke-RestMethod -Uri 'http://127.0.0.1:8086/api/v2/setup' -Method Get
  if ($st.allowed) {
    $influxPass = New-RandomPassword 16
    $body = @{ username = 'admin'; password = $influxPass; org = $Org; bucket = $Bucket; retentionPeriodSeconds = 0 } | ConvertTo-Json
    $r = Invoke-RestMethod -Uri 'http://127.0.0.1:8086/api/v2/setup' -Method Post -Body $body -ContentType 'application/json'
    $token = $r.auth.token
    if (-not $token) { throw 'Onboarding InfluxDB berhasil tetapi token tidak diterima.' }
    Log ('Organisasi "' + $Org + '" dan bucket "' + $Bucket + '" dibuat. Token tersimpan.') 'OK'
  } else {
    $token = Get-EnvValue $envFile 'INFLUX_TOKEN'
    if ($token) { Log 'InfluxDB sudah pernah disiapkan; token lama dari .env dipakai.' 'WARN' }
    else { Log 'InfluxDB sudah pernah disiapkan tetapi token tidak ditemukan. Buat token manual (InfluxDB UI > API Tokens) lalu isi INFLUX_TOKEN di .env dan data source Grafana.' 'WARN' }
  }
  if ($infProc) {
    Stop-Process -Id $infProc.Id -Force -ErrorAction SilentlyContinue
    if (-not (Wait-Port 8086 30 $false)) { Log 'Port 8086 belum tertutup setelah InfluxDB dihentikan.' 'WARN' }
  }

  # ---------------------------------------------------------------- 6. Grafana
  Log '[6/8] Grafana' 'STEP'
  if (Test-Path (Join-Path $GrafanaDir 'bin\grafana.exe')) {
    Log 'Grafana sudah ada.' 'OK'
  } else {
    $local = Find-Local 'grafana*.zip'
    if (-not $local) { $local = Find-Local 'grafana*.tar.gz' }
    $arc = $null
    if ($local) { $arc = $local.FullName; Log ('Memakai ' + $local.Name) }
    else { $arc = Join-Path $Tmp 'grafana.tar.gz'; Get-File $GrafanaUrl $arc }
    $x = Join-Path $Tmp 'grafana_x'
    Remove-Item $x -Recurse -Force -ErrorAction SilentlyContinue
    Expand-Any $arc $x
    $exe = Get-ChildItem -Path $x -Recurse -File -Include 'grafana.exe', 'grafana-server.exe' | Where-Object { $_.Directory.Name -eq 'bin' } | Select-Object -First 1
    if (-not $exe) { throw 'bin\grafana.exe tidak ditemukan di dalam arsip Grafana.' }
    $gHome = $exe.Directory.Parent.FullName
    New-Item -ItemType Directory -Force -Path $GrafanaDir | Out-Null
    Copy-Item -Path (Join-Path $gHome '*') -Destination $GrafanaDir -Recurse -Force
    if (-not (Test-Path (Join-Path $GrafanaDir 'bin\grafana.exe'))) { Log 'Versi Grafana ini tidak punya bin\grafana.exe (hanya grafana-server.exe); manager membutuhkan grafana.exe (Grafana 10+).' 'WARN' }
    Log 'Grafana terpasang.' 'OK'
  }

  $wantLan = [bool]$Lan
  if ((-not $wantLan) -and (-not $Yes)) {
    $wantLan = Ask 'Izinkan komputer lain di jaringan membuka MALIDAS dan Grafana? (TIDAK disarankan kecuali sudah paham risikonya)' $false
  }
  $grafanaAdminPass = New-RandomPassword 16
  $httpAddr = '127.0.0.1'
  if ($wantLan) { $httpAddr = '0.0.0.0' }

  $conf = Join-Path $GrafanaDir 'conf'
  $provDs = Join-Path $conf 'provisioning\datasources'
  $provDb = Join-Path $conf 'provisioning\dashboards'
  $dashDir = Join-Path $GrafanaDir 'dashboards'
  New-Item -ItemType Directory -Force -Path $provDs, $provDb, $dashDir | Out-Null

  $ini = @'
; Dibuat oleh installer MALIDAS
[server]
http_addr = %%ADDR%%
http_port = 3000

[security]
allow_embedding = true
admin_user = admin
admin_password = %%ADMINPASS%%

[auth.anonymous]
enabled = true
org_name = Main Org.
org_role = Viewer

[analytics]
reporting_enabled = false
check_for_updates = false

[news]
news_feed_enabled = false

[plugins]
; jangan mengunduh plugin bawaan dari internet saat start (mempercepat start dan aman untuk komputer offline)
preinstall_disabled = true
'@
  $ini = $ini.Replace('%%ADDR%%', $httpAddr).Replace('%%ADMINPASS%%', $grafanaAdminPass)
  Write-Utf8 (Join-Path $conf 'custom.ini') $ini

  $ds = @'
apiVersion: 1
datasources:
  - name: InfluxDB-MALIDAS
    uid: %%UID%%
    type: influxdb
    access: proxy
    url: http://127.0.0.1:8086
    isDefault: true
    editable: true
    jsonData:
      version: Flux
      organization: %%ORG%%
      defaultBucket: %%BUCKET%%
      tlsSkipVerify: true
    secureJsonData:
      token: '%%TOKEN%%'
'@
  $ds = $ds.Replace('%%UID%%', $DsUid).Replace('%%ORG%%', $Org).Replace('%%BUCKET%%', $Bucket).Replace('%%TOKEN%%', $token)
  Write-Utf8 (Join-Path $provDs 'malidas-influx.yaml') $ds

  $dashPathFwd = $dashDir.Replace('\', '/')
  $prov = @'
apiVersion: 1
providers:
  - name: MALIDAS
    orgId: 1
    folder: ''
    type: file
    disableDeletion: false
    allowUiUpdates: true
    updateIntervalSeconds: 30
    options:
      path: %%PATH%%
'@
  $prov = $prov.Replace('%%PATH%%', $dashPathFwd)
  Write-Utf8 (Join-Path $provDb 'malidas-dashboards.yaml') $prov

  $tpl = Join-Path $Pkg 'templates\malidas-trend-dashboard.json'
  if (-not (Test-Path $tpl)) { throw 'templates\malidas-trend-dashboard.json tidak ada di paket.' }
  $json = [IO.File]::ReadAllText($tpl).Replace('${DS_INFLUX}', $DsUid)
  Write-Utf8 (Join-Path $dashDir 'malidas-trend-dashboard.json') $json
  Log 'Grafana dikonfigurasi: embedding, anonymous Viewer, data source InfluxDB, dashboard MALIDAS Trend.' 'OK'

  # ---------------------------------------------------------------- 7. .env, skrip, shortcut
  Log '[7/8] Konfigurasi MALIDAS, shortcut, dan auto-start' 'STEP'
  if (Test-Path $envFile) {
    $bak = $envFile + '.bak-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
    Copy-Item $envFile $bak -Force
    Log ('.env lama dicadangkan ke ' + $bak) 'WARN'
  }
  $startSim = '1'
  if ($NoPython -or (-not (Test-Path $simFile))) { $startSim = '0' }
  $pyName = 'python'
  if ($pyCmd) { $pyName = $pyCmd }
  $httpHost = '127.0.0.1'
  $origins = ''
  if ($wantLan) {
    $httpHost = '0.0.0.0'
    $ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' } | ForEach-Object { 'http://' + $_.IPAddress + ':8080' })
    $origins = ($ips -join ',')
  }
  $envText = @'
# Dibuat oleh installer MALIDAS. Edit lalu restart manager.
HTTP_HOST=%%HOST%%
HTTP_PORT=8080
ALLOWED_ORIGINS=%%ORIGINS%%

# Modbus: simulator lokal (bawaan) atau PLC asli (isi MODBUS_HOST dengan IP PLC)
MODBUS_HOST=127.0.0.1
MODBUS_PORT=1502
MODBUS_UNIT=1
MALIDAS_TARGET=simulator

# InfluxDB
INFLUX_ENABLED=true
INFLUX_URL=http://127.0.0.1:8086
INFLUX_ORG=%%ORG%%
INFLUX_BUCKET=%%BUCKET%%
INFLUX_MEASUREMENT=%%MEAS%%
INFLUX_TOKEN=%%TOKEN%%
INFLUX_INTERVAL_S=5

# Manager (satu jendela)
INFLUX_DIR=%%IDIR%%
INFLUX_DATA=%%IDATA%%
GRAFANA_DIR=%%GDIR%%
START_GRAFANA=1
START_SIM=%%SIM%%
PYTHON=%%PY%%
SIM_SPEED=10
OPEN_BROWSER=1
'@
  $envText = $envText.Replace('%%HOST%%', $httpHost).Replace('%%ORIGINS%%', $origins).Replace('%%ORG%%', $Org).Replace('%%BUCKET%%', $Bucket).Replace('%%MEAS%%', $Meas).Replace('%%TOKEN%%', $token).Replace('%%IDIR%%', $InfluxDir).Replace('%%IDATA%%', $InfluxData).Replace('%%GDIR%%', $GrafanaDir).Replace('%%SIM%%', $startSim).Replace('%%PY%%', $pyName)
  Write-Utf8 $envFile $envText

  $startBat = Join-Path $App 'start-malidas.bat'
  $bat = "@echo off`r`ntitle MALIDAS - Manager`r`ncd /d `"%~dp0`"`r`nnode malidas-manager.js`r`nif errorlevel 1 pause`r`n"
  [IO.File]::WriteAllText($startBat, $bat, [Text.Encoding]::ASCII)

  foreach ($f in @('check-malidas.ps1', 'CHECK.bat')) {
    $src = Join-Path $Pkg $f
    if (Test-Path $src) { Copy-Item $src (Join-Path $Root $f) -Force }
  }

  $cred = @(
    'MALIDAS - kredensial (RAHASIA, jangan dibagikan)',
    ('Dibuat: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm')),
    '',
    'InfluxDB UI  : http://127.0.0.1:8086',
    '  user       : admin',
    ('  password   : ' + $influxPass),
    ('  org/bucket : ' + $Org + ' / ' + $Bucket),
    ('  token      : ' + $token),
    '',
    'Grafana      : http://127.0.0.1:3000   (tanpa login = Viewer; untuk mengubah, login admin)',
    '  user       : admin',
    ('  password   : ' + $grafanaAdminPass + '   (hanya berlaku pada pemasangan baru; bila database Grafana sudah ada, password lama tetap)')
  )
  $credFile = Join-Path $Root 'CREDENTIALS.txt'
  Write-Utf8 $credFile ($cred -join "`r`n")
  try { & icacls.exe $credFile /inheritance:r /grant:r '*S-1-5-32-544:F' | Out-Null } catch { }
  Log ('Kredensial disimpan di ' + $credFile + ' (hanya Administrator yang bisa membuka).') 'OK'

  try {
    $desk = [Environment]::GetFolderPath('CommonDesktopDirectory')
    New-Shortcut (Join-Path $desk 'MALIDAS SCADA.lnk') $startBat $App 'Jalankan MALIDAS Manager'
    Log 'Shortcut "MALIDAS SCADA" dibuat di Desktop.' 'OK'
  } catch { Log ('Gagal membuat shortcut desktop: ' + $_.Exception.Message) 'WARN' }

  $doAuto = [bool]$AutoStart
  if ((-not $doAuto) -and (-not $Yes)) { $doAuto = Ask 'Jalankan MALIDAS otomatis setiap Windows login?' $true }
  if ($doAuto) {
    try {
      $startup = [Environment]::GetFolderPath('CommonStartup')
      New-Shortcut (Join-Path $startup 'MALIDAS SCADA.lnk') $startBat $App 'Auto-start MALIDAS Manager'
      Log 'Auto-start saat login diaktifkan.' 'OK'
    } catch { Log ('Gagal membuat auto-start: ' + $_.Exception.Message) 'WARN' }
  }

  # ---------------------------------------------------------------- 8. firewall (opsional)
  Log '[8/8] Firewall' 'STEP'
  if ($wantLan) {
    foreach ($pr in @(@('MALIDAS Web 8080', 8080), @('MALIDAS Grafana 3000', 3000))) {
      Remove-NetFirewallRule -DisplayName $pr[0] -ErrorAction SilentlyContinue
      New-NetFirewallRule -DisplayName $pr[0] -Direction Inbound -Action Allow -Protocol TCP -LocalPort $pr[1] -Profile Domain, Private | Out-Null
    }
    Log 'Aturan firewall dibuat (jaringan Domain/Private) untuk port 8080 dan 3000.' 'OK'
  } else {
    Log 'Akses jaringan tidak dibuka (hanya komputer ini). Tidak ada aturan firewall dibuat.' 'OK'
  }

  # ---------------------------------------------------------------- selesai
  Write-Host ''
  Write-Host '=============================================' -ForegroundColor Green
  Write-Host '  INSTALASI SELESAI' -ForegroundColor Green
  Write-Host '=============================================' -ForegroundColor Green
  Write-Host ('  Folder        : ' + $Root)
  Write-Host ('  Kredensial    : ' + $credFile)
  Write-Host '  Menjalankan   : klik shortcut "MALIDAS SCADA" di Desktop'
  Write-Host '  Aplikasi      : http://127.0.0.1:8080/'
  Write-Host '  Memeriksa     : jalankan CHECK.bat di folder C:\MALIDAS setelah MALIDAS berjalan'
  Write-Host '  Langkah akhir : buka halaman Historical Data, aktifkan perekaman (chip REC)'
  Write-Host ''
  Write-Host '  Grafana butuh sampai 1-3 menit pada start pertama; tunggu status BERJALAN di manager.' -ForegroundColor Yellow
  Write-Host ''
  if (Ask 'Buka MALIDAS sekarang (jendela biasa, bukan Administrator)?' $true) {
    # explorer.exe menjalankan file dengan hak pengguna biasa (bukan Administrator),
    # supaya Grafana/InfluxDB tidak berjalan sebagai Admin dan tidak mengunci port di kemudian hari.
    try { Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + $startBat + '"') }
    catch { Log 'Gagal membuka otomatis. Klik shortcut "MALIDAS SCADA" di Desktop.' 'WARN' }
  }
  Log 'Selesai.' 'OK'
}
catch {
  Log ('GAGAL: ' + $_.Exception.Message) 'ERR'
  Log ('Rincian ada di ' + $script:LogFile) 'ERR'
  exit 1
}
