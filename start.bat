@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js 22 or newer is required: https://nodejs.org
  pause
  exit /b 1
)
echo.
echo   Starting Image Workbench: http://127.0.0.1:17860
echo   Data folder: %cd%\data   (close this window to stop the server)
echo.
start "" /min cmd /c "timeout /t 2 /nobreak >nul & start "" http://127.0.0.1:17860"
node server.js
if errorlevel 1 pause
