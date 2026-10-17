@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
node "%SCRIPT_DIR%bin\t3bot.mjs" %*
exit /b %ERRORLEVEL%
