@echo off
rem One click on Windows: start the vocorum hub and bridge inside WSL, then
rem open the Vocorum Windows app.
rem
rem Copy this file to Windows (for example the Desktop), check DISTRO against
rem your WSL distro name (wsl.exe -l -q) and set REPO to this repository's path
rem inside WSL, then pin it to the taskbar. Nothing here is added to Windows startup.
setlocal

set DISTRO=Ubuntu
set REPO=$HOME/firstmate/projects/vocorum-bridge

rem Start WSL if needed; windows-start.sh waits for systemd and starts both units.
wsl.exe -d %DISTRO% -- bash -lc "%REPO%/bin/windows-start.sh --no-open"
if errorlevel 1 (
  echo The hub or the bridge did not start. See the lines above.
  pause
  exit /b 1
)

rem The per-user installer puts the app here (Tauri NSIS default).
set APP=%LOCALAPPDATA%\Vocorum\vocorum-app.exe
if not exist "%APP%" set APP=%LOCALAPPDATA%\Programs\Vocorum\vocorum-app.exe
if not exist "%APP%" (
  echo The hub and bridge are running, but the Vocorum app is not installed.
  echo Install it once with the Vocorum x64-setup.exe installer, then click again.
  pause
  exit /b 1
)
start "" "%APP%"
