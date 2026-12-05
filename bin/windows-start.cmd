@echo off
rem One click on Windows: start the vocorum hub and bridge inside WSL, then
rem open the Vocorum Windows app.
rem
rem Copy this file to Windows (for example the Desktop), set DISTRO to your WSL
rem distro name (wsl.exe -l -q) and REPO to this repository's path inside WSL,
rem then pin it to the taskbar. Nothing here is added to Windows startup.
setlocal

set DISTRO=CHANGE-ME
set REPO=$HOME/firstmate/projects/vocorum-bridge

rem Start WSL if needed; windows-start.sh waits for systemd and starts both units.
wsl.exe -d %DISTRO% -- bash -lc "%REPO%/bin/windows-start.sh --no-open"

rem The per-user installer puts the app here (Tauri NSIS default).
set APP=%LOCALAPPDATA%\Vocorum\vocorum-app.exe
if not exist "%APP%" set APP=%LOCALAPPDATA%\Programs\Vocorum\vocorum-app.exe
if not exist "%APP%" (
  echo Could not find vocorum-app.exe; start Vocorum from the Start Menu.
  pause
  exit /b 1
)
start "" "%APP%"
