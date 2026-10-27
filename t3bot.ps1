# Legacy alias: t3bot is the name from before the rename to grokbot-dispatcher. Runs the same CLI
# (use grokbot-dispatcher.ps1); may be dropped before the public release.
$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$NodeScript = Join-Path $ScriptDir "bin\t3bot.mjs"
if (-not (Test-Path $NodeScript)) {
  Write-Error "Missing $NodeScript"
}
& node $NodeScript @args
exit $LASTEXITCODE
