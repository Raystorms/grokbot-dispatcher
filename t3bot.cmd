@echo off
rem Legacy alias: t3bot is the name from before the rename to grokbot-dispatcher. Runs the same CLI;
rem may be dropped before the public release.
setlocal
set "SCRIPT_DIR=%~dp0"
node "%SCRIPT_DIR%bin\t3bot.mjs" %*
exit /b %ERRORLEVEL%
