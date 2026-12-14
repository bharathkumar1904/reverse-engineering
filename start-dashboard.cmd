@echo off
cd /d "%~dp0"
for /f "tokens=5" %%a in ('netstat -ano ^| findstr :4173 ^| findstr LISTENING') do (
  echo Backend already running on 4173 (PID %%a^)
  start http://127.0.0.1:4173/bharath-rea-dashboard.html
  exit /b 0
)
start "REA Dashboard" cmd /k "node serve-dashboard.mjs"
timeout /t 2 >nul
start http://127.0.0.1:4173/bharath-rea-dashboard.html
