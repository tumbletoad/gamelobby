@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || goto failed
echo This rebuilds saved copies from your local GameLobby and Arena sources.
echo Get both projects up to date first. Close the app and stop the LAN host.
choice /C YN /M "Rebuild now"
if not "%errorlevel%"=="1" exit /b 0
call npm run update:play
if errorlevel 1 goto failed
echo Update complete. Open your usual play shortcut.
pause
exit /b 0

:failed
echo Update failed. See the message above and Build from source in README.md.
pause
exit /b 1
