@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
node "%SCRIPT_DIR%bin\grokbot-dispatcher.mjs" %*
exit /b %ERRORLEVEL%
