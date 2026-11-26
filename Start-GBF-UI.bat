@echo off
title GBF Control Panel App
cd /d "%~dp0"
set "PATH=%USERPROFILE%\.bun\bin;%PATH%"

set "APP_URL=http://localhost:3030"
set "APP_BROWSER="
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "APP_BROWSER=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined APP_BROWSER if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "APP_BROWSER=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined APP_BROWSER if exist "%LocalAppData%\Google\Chrome\Application\chrome.exe" set "APP_BROWSER=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not defined APP_BROWSER if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "APP_BROWSER=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined APP_BROWSER if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "APP_BROWSER=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

echo ========================================================================
echo   Memulai Granblue Fantasy Control Panel (App Mode)...
echo   URL: %APP_URL%
echo ========================================================================
echo.

if defined APP_BROWSER (
  start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for($i=0;$i -lt 30;$i++){try{$c=New-Object Net.Sockets.TcpClient('127.0.0.1',3030);$c.Close();break}catch{Start-Sleep -Milliseconds 300}}; Start-Process -FilePath $env:APP_BROWSER -ArgumentList '--app=http://localhost:3030','--window-size=1380,900'"
) else (
  start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for($i=0;$i -lt 30;$i++){try{$c=New-Object Net.Sockets.TcpClient('127.0.0.1',3030);$c.Close();break}catch{Start-Sleep -Milliseconds 300}}; Start-Process 'http://localhost:3030'"
)

bun src/dashboard/server.ts
if errorlevel 1 pause
