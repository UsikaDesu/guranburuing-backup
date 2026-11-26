@echo off
title GBF Control Panel UI
cd /d "%~dp0"
set "PATH=%USERPROFILE%\.bun\bin;%PATH%"

echo ========================================================================
echo   Memulai Granblue Fantasy Local Control Dashboard...
echo   URL: http://localhost:3030
echo ========================================================================
echo.

start "" cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:3030"
bun src/dashboard/server.ts
pause
