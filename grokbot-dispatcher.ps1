# grokbot-dispatcher CLI wrapper for PowerShell 5.1+
$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$NodeScript = Join-Path $ScriptDir "bin\grokbot-dispatcher.mjs"
if (-not (Test-Path $NodeScript)) {
  Write-Error "Missing $NodeScript"
}
& node $NodeScript @args
exit $LASTEXITCODE
