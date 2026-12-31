@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || goto failed
call :find_app
if defined app (
  echo Opening the saved app. After a source change, use Update GameLobby.cmd.
  goto play
)

echo Building the desktop app for the first time. This can take a few minutes.
call npm run setup:desktop -- --play
if errorlevel 1 goto failed
call :find_app
if not defined app goto failed

:play
start "" "%app%"
if not errorlevel 1 exit /b 0

:failed
echo Could not open GameLobby. See Build from source in README.md.
pause
exit /b 1

:find_app
set "app="
set "platform=%PROCESSOR_ARCHITECTURE%"
if defined PROCESSOR_ARCHITEW6432 set "platform=%PROCESSOR_ARCHITEW6432%"
set "targets=ia32"
if /i "%platform%"=="AMD64" set "targets=x64 ia32"
if /i "%platform%"=="ARM64" set "targets=arm64 x64 ia32"
for %%A in (%targets%) do (
  if exist "desktop\out\GameLobby-win32-%%A\resources\app.asar" if exist "desktop\out\GameLobby-win32-%%A\GameLobby.exe" (
    set "app=desktop\out\GameLobby-win32-%%A\GameLobby.exe"
    exit /b 0
  )
)
exit /b 0
