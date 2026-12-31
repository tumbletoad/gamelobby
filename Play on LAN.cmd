@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || goto failed
for %%F in (server.mjs catalog.json routes.json worker.mjs) do if not exist "dist\%%F" goto build
echo Starting the saved host. After a source change, use Update GameLobby.cmd.
goto serve

:build
echo Checking the LAN host. A first build can take a few minutes.
call npm run setup -- --play
if errorlevel 1 goto failed

:serve
echo Use a trusted network. Press Ctrl+C to stop sharing.
call npm start -- --lan
if not errorlevel 1 exit /b 0
:failed
echo GameLobby could not start. If port 4200 is in use, GameLobby may already be open.
echo See README.md for setup.
pause
exit /b 1
