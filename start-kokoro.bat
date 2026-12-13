@echo off
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js ^>= 24 is required to run the Kokoro launcher.
  echo Please install Node.js 24+ and retry.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "Start-Process -FilePath 'node' -ArgumentList 'scripts/launcher.mjs','--open','--auto-start' -WorkingDirectory '%CD%' -WindowStyle Hidden"
exit /b 0
