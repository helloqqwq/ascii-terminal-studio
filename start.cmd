@echo off
setlocal
title ASCII Terminal Studio
cd /d "%~dp0"
node server\index.mjs
if errorlevel 1 (
  echo.
  echo Failed to start. Make sure Node.js 20+ and ffmpeg are installed.
  pause
)
