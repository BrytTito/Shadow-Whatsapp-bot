@echo off
title Shadow WhatsApp Bot
cd /d "%~dp0"
echo.
echo  ===== Shadow WhatsApp Bot =====
echo.
where node >nul 2>nul || (echo Node.js is not installed. Run: winget install OpenJS.NodeJS.LTS & pause & exit /b)
if exist session\creds.json (
  findstr /c:"\"registered\":true" session\creds.json >nul || rmdir /s /q session
) else (
  if exist session rmdir /s /q session
)
echo Installing / checking packages...
call npm.cmd install --no-audit --no-fund
echo.
echo Starting Shadow. Keep this window open - closing it stops the bot.
echo.
:run
node index.js
rem exit code 3 = .reboot or .update now asked for a restart
if %errorlevel%==3 (
  echo.
  echo Restarting Shadow...
  echo.
  goto run
)
echo.
echo Shadow stopped.
pause
