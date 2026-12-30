@echo off
setlocal
cd /d "%~dp0"
if not exist "dist\server.mjs" (
  call npm run setup
  if errorlevel 1 goto failed
)
echo Use the address on your private network to invite friends. Press Ctrl+C to stop.
call npm start -- --lan
if not errorlevel 1 exit /b 0
:failed
echo GameLobby could not start. If port 4200 is in use, GameLobby may already be open.
echo See README.md for setup.
pause
exit /b 1
