<#
  MALIDAS SCADA - pemeriksaan sistem
  Menguji port, InfluxDB, Grafana, dashboard, server web, dan apakah data sedang terekam.
  Jalankan saat MALIDAS Manager sedang berjalan. Tidak perlu Administrator.
#>
param([string]$Root = 'C:\MALIDAS')

$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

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
function Get-Http([string]$url, $headers) {
  try {
    if ($headers) { return Invoke-WebRequest -Uri $url -Headers $headers -UseBasicParsing -TimeoutSec 6 }
    return Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 6
  } catch { return $null }
}

# baca .env milik aplikasi
$cfg = @{}
$envFile = Join-Path $Root 'app\.env'
if (Test-Path $envFile) {
  Get-Content $envFile | ForEach-Object {
    if ($_ -match '^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$' -and -not $_.Trim().StartsWith('#')) { $cfg[$Matches[1]] = $Matches[2] }
  }
}
function Cfg([string]$k, [string]$d) { if ($cfg.ContainsKey($k) -and $cfg[$k] -ne '') { return $cfg[$k] } else { return $d } }

$webPort = [int](Cfg 'HTTP_PORT' '8080')
$mbPort = [int](Cfg 'MODBUS_PORT' '1502')
$influxUrl = Cfg 'INFLUX_URL' 'http://127.0.0.1:8086'
$org = Cfg 'INFLUX_ORG' 'malidas'
$bucket = Cfg 'INFLUX_BUCKET' 'process_data'
$meas = Cfg 'INFLUX_MEASUREMENT' 'process'
$token = Cfg 'INFLUX_TOKEN' ''

$fail = 0
function Show([string]$name, [bool]$ok, [string]$detail) {
  if ($ok) { Write-Host ('[ OK  ] ' + $name + '  ' + $detail) -ForegroundColor Green }
  else { $script:fail++; Write-Host ('[GAGAL] ' + $name + '  ' + $detail) -ForegroundColor Red }
}

Write-Host ''
Write-Host '=== MALIDAS SCADA - pemeriksaan sistem ===' -ForegroundColor Cyan
Write-Host ('Folder: ' + $Root)
Write-Host ''

Show 'File .env ada' (Test-Path $envFile) $envFile
Show 'Port InfluxDB 8086' (Test-Port 8086) ''
Show 'Port Grafana 3000' (Test-Port 3000) ''
Show ('Port server MALIDAS ' + $webPort) (Test-Port $webPort) ''
$simOn = (Cfg 'START_SIM' '1') -eq '1'
if ($simOn) { Show ('Port simulator Modbus ' + $mbPort) (Test-Port $mbPort) '(abaikan jika memakai PLC asli)' }

$h = Get-Http ($influxUrl.TrimEnd('/') + '/health') $null
Show 'InfluxDB /health' ($h -and $h.Content -match '"pass"') ''

$g = Get-Http 'http://127.0.0.1:3000/api/health' $null
Show 'Grafana /api/health' ($g -and $g.StatusCode -eq 200) ''

$d = Get-Http 'http://127.0.0.1:3000/api/dashboards/uid/malidas-trend' $null
Show 'Dashboard "MALIDAS Trend" ada' ($d -and $d.StatusCode -eq 200) '(butuh anonymous Viewer aktif di Grafana)'

$w = Get-Http ('http://127.0.0.1:' + $webPort + '/') $null
Show 'Halaman web MALIDAS' ($w -and $w.StatusCode -eq 200) ''

# data terekam 10 menit terakhir
if ($token -ne '') {
  $flux = 'from(bucket: "' + $bucket + '") |> range(start: -10m) |> filter(fn: (r) => r._measurement == "' + $meas + '") |> filter(fn: (r) => r._field == "temperature") |> count()'
  $count = 0
  try {
    $r = Invoke-WebRequest -Uri ($influxUrl.TrimEnd('/') + '/api/v2/query?org=' + $org) -Method Post `
      -Headers @{ Authorization = ('Token ' + $token); Accept = 'application/csv' } `
      -ContentType 'application/vnd.flux' -Body $flux -UseBasicParsing -TimeoutSec 10
    $lines = @($r.Content -split "`r?`n" | Where-Object { $_ -and -not $_.StartsWith('#') })
    if ($lines.Count -ge 2) { $count = [int](($lines[1].Trim() -split ',')[-1]) }
  } catch { $count = -1 }
  if ($count -gt 0) { Show 'Data terekam (10 menit terakhir)' $true ($count.ToString() + ' titik data') }
  elseif ($count -eq 0) { Show 'Data terekam (10 menit terakhir)' $false '0 titik. Pastikan chip REC menyala (halaman Historical Data > mulai rekam)' }
  else { Show 'Data terekam (10 menit terakhir)' $false 'query ke InfluxDB gagal (cek INFLUX_TOKEN di .env)' }
} else {
  Show 'INFLUX_TOKEN di .env' $false 'kosong'
}

Write-Host ''
if ($fail -eq 0) { Write-Host 'Semua pemeriksaan lulus.' -ForegroundColor Green }
else { Write-Host ($fail.ToString() + ' pemeriksaan gagal. Lihat bab Pemecahan Masalah di panduan PDF.') -ForegroundColor Yellow }
