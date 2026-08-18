@echo off
setlocal
cd /d "%~dp0"
if not exist "agent.config.json" (
  echo Create agent.config.json from agent.config.example.json first.
  echo Set the server address, pairing code, device name, and folder paths.
  pause
  exit /b 1
)
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 or newer is required.
  pause
  exit /b 1
)
node agent.js --config agent.config.json
if errorlevel 1 pause
