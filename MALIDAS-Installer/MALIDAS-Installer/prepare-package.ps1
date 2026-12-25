<#
  MALIDAS SCADA - menyiapkan paket installer dari komputer yang SUDAH berjalan baik.

  Mengisi folder app\ (file proyek terbaru) dan, bila diminta, installers\ (InfluxDB dan Grafana
  yang sama persis dengan yang sedang dipakai), supaya komputer baru mendapat versi yang identik
  dan bisa dipasang tanpa internet.

  Contoh:
    powershell -ExecutionPolicy Bypass -File .\prepare-package.ps1 `
       -Project C:\Project\Surabaya\Scada_Final `
       -InfluxDir C:\InfluxDB -GrafanaDir C:\InfluxDB\grafana-13.3.2 -IncludeNodeModules

  Yang TIDAK disalin: .env, settings.json, audit.log, logs\, data InfluxDB, database Grafana.
#>
param(
  [Parameter(Mandatory = $true)][string]$Project,
  [string]$InfluxDir,
  [string]$GrafanaDir,
  [switch]$IncludeNodeModules
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if (-not (Test-Path (Join-Path $Project 'malidas-server.js'))) { throw ('malidas-server.js tidak ada di ' + $Project) }
$app = Join-Path $PSScriptRoot 'app'
$ins = Join-Path $PSScriptRoot 'installers'
New-Item -ItemType Directory -Force -Path $app, $ins | Out-Null

Write-Host 'Menyalin file proyek ke app\ ...'
$xd = @('.git', 'logs')
if (-not $IncludeNodeModules) { $xd += 'node_modules' }
& robocopy $Project $app /E /XD $xd /XF '.env' 'settings.json' 'audit.log' '*.log' /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw ('robocopy gagal, kode ' + $LASTEXITCODE) }
foreach ($f in @('malidas-server.js', 'malidas-manager.js', 'index.html', 'malidas_simulator.py')) {
  if (Test-Path (Join-Path $app $f)) { Write-Host ('  ada     : ' + $f) -ForegroundColor Green }
  else { Write-Host ('  TIDAK ADA: ' + $f) -ForegroundColor Yellow }
}

if ($InfluxDir) {
  $exe = Join-Path $InfluxDir 'influxd.exe'
  if (-not (Test-Path $exe)) { throw ('influxd.exe tidak ada di ' + $InfluxDir) }
  Write-Host 'Mengemas InfluxDB (tanpa data) ...'
  $t = Join-Path $env:TEMP 'malidas-pack-influx'
  Remove-Item $t -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $t | Out-Null
  Get-ChildItem -Path $InfluxDir -File | Where-Object { $_.Extension -in '.exe', '.dll' } | Copy-Item -Destination $t
  $zip = Join-Path $ins 'influxdb2-local-windows.zip'
  Remove-Item $zip -Force -ErrorAction SilentlyContinue
  Compress-Archive -Path (Join-Path $t '*') -DestinationPath $zip
  Write-Host ('  -> ' + $zip) -ForegroundColor Green
}

if ($GrafanaDir) {
  if (-not (Test-Path (Join-Path $GrafanaDir 'bin\grafana.exe'))) { throw ('bin\grafana.exe tidak ada di ' + $GrafanaDir) }
  Write-Host 'Mengemas Grafana (tanpa data dan log) ...'
  $t = Join-Path $env:TEMP 'malidas-pack-grafana'
  Remove-Item $t -Recurse -Force -ErrorAction SilentlyContinue
  & robocopy $GrafanaDir $t /E /XD 'data' 'log' 'dashboards' /XF 'custom.ini' /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw ('robocopy gagal, kode ' + $LASTEXITCODE) }
  $zip = Join-Path $ins 'grafana-local-windows.zip'
  Remove-Item $zip -Force -ErrorAction SilentlyContinue
  Compress-Archive -Path (Join-Path $t '*') -DestinationPath $zip
  Write-Host ('  -> ' + $zip) -ForegroundColor Green
}

Write-Host ''
Write-Host 'Selesai. Salin SELURUH folder paket ini ke komputer baru (flashdisk) lalu klik INSTALL.bat.' -ForegroundColor Cyan
Write-Host 'Untuk komputer tanpa internet, letakkan juga installer Node.js (.msi) dan Python (.exe) di folder installers\.'
