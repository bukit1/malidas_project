@echo off
rem MALIDAS SCADA - pemeriksaan sistem (jalankan saat MALIDAS sedang berjalan; tidak perlu Administrator)
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0check-malidas.ps1" %*
echo.
pause
