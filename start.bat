@echo off
rem Starts the Social Media Scheduler and opens it in your browser.
cd /d "%~dp0"
if not exist node_modules (
  echo Installing dependencies...
  call npm install --omit=dev
)
start "" http://localhost:3123
node --disable-warning=ExperimentalWarning server.js
