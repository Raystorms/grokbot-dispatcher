# grokbot-dispatcher CLI wrapper for PowerShell 5.1+. Passes its arguments straight to node (a multi-line --prompt
# arrives whole, where cmd.exe cuts it at its first line break), and what is piped into it as UTF-8 (--prompt -).
$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$NodeScript = Join-Path $ScriptDir "bin\grokbot-dispatcher.mjs"
if (-not (Test-Path -LiteralPath $NodeScript)) {
  Write-Error "Missing $NodeScript"
}
# Tells the CLI its arguments came straight from PowerShell; restored after, as $env: is the whole session's.
$PrevShim = $env:GROKBOT_DISPATCHER_SHIM
$PrevCmdline = $env:GROKBOT_DISPATCHER_CMDLINE
$env:GROKBOT_DISPATCHER_SHIM = "ps1"
$env:GROKBOT_DISPATCHER_CMDLINE = $null
try {
  if ($MyInvocation.ExpectingInput) {
    # Windows PowerShell 5.1 pipes text to a program as ASCII unless told otherwise (this script's scope only).
    $OutputEncoding = New-Object System.Text.UTF8Encoding $false
    $input | & node $NodeScript @args
  } else {
    & node $NodeScript @args
  }
  $Code = $LASTEXITCODE
} finally {
  $env:GROKBOT_DISPATCHER_SHIM = $PrevShim
  $env:GROKBOT_DISPATCHER_CMDLINE = $PrevCmdline
}
exit $Code
