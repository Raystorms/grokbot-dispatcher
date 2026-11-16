@echo off
setlocal DisableDelayedExpansion
set "SCRIPT_DIR=%~dp0"
rem cmd.exe passes a multi-line argument on as its first line only, and drops the arguments after it. The CLI is
rem given the command line cmd.exe was started with (read with delayed expansion, which keeps its line breaks), and
rem refuses to run on cut arguments. A multi-line prompt goes in on stdin (--prompt -) or in a file (--prompt-file).
set "GROKBOT_DISPATCHER_SHIM=cmd"
setlocal EnableDelayedExpansion
set "GROKBOT_DISPATCHER_CMDLINE=!CMDCMDLINE!"
setlocal DisableDelayedExpansion
node "%SCRIPT_DIR%bin\grokbot-dispatcher.mjs" %*
exit /b %ERRORLEVEL%
