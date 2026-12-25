@echo off
rem MALIDAS SCADA - peluncur installer (klik dua kali). Meminta hak Administrator otomatis.
setlocal
cd /d "%~dp0"
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Meminta hak Administrator ...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
title MALIDAS - Installer
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-malidas.ps1" %*
echo.
pause
