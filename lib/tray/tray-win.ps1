# The Windows tray (notification area) helper, started by lib/tray/index.js as
# `powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File tray-win.ps1 <dataDir> <watcherPid> <version>`.
# Windows PowerShell 5.1 and .NET Framework WinForms only: no compiled code, no other tools.
# Keep this file ASCII: PowerShell 5.1 reads a script without a BOM in the ANSI code page.
#
# stdout lines (UTF-8, flushed after each): `ready` once the icon is up, `action:open-setup`,
# `action:update`, `action:stop` (then it exits), `error:<text>`. It reads only `watch.pid.json` in the
# data folder, never notify.json or keys; its `update` field (the watcher's self-update,
# lib/watcher/self-update.js) is shown on and under the Update item.
#
# It exits 0 by itself once the watcher is gone: it holds a handle to the watcher process from the
# start (so a reused pid can't fool it) and checks it every second, also while the menu is open;
# it also exits when the pid file is gone or names another watcher.
#
# -SelfTest: build the icon and menu, print `ready`, exit 0.

param(
  [Parameter(Position = 0)][string]$DataDir = '',
  [Parameter(Position = 1)][string]$WatcherPid = '',
  [Parameter(Position = 2)][string]$Version = '',
  [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$TickMs = 1000
$PidFileEveryTicks = 2
$ErrorMax = 300
$StatusErrorMax = 60
$TipMax = 63 # NotifyIcon.Text limit on .NET Framework
$Ellipsis = [string][char]0x2026
$Dot = [string][char]0x00B7
# After a click, how long the Update item says Updating... before the watcher's own state shows.
$UpdatePendingMs = 10000
# Update states during which the item is greyed out: the watcher is updating, or about to restart.
$UpdateBusy = @('running', 'restarting')
# The icons (assets/logo/tray.ico and tray-error.ico; see assets/logo/src/tray.mjs).
$IconDir = Join-Path (Join-Path (Join-Path $PSScriptRoot '..') '..') (Join-Path 'assets' 'logo')

$script:stdout = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), (New-Object System.Text.UTF8Encoding $false))
$script:stdout.NewLine = "`n"
$script:stdout.AutoFlush = $true
$script:icon = $null
$script:timer = $null
$script:header = $null
$script:loopRunning = $false
$script:exitCode = 0
$script:quitting = $false
$script:updateItem = $null
$script:updateLine = $null
$script:updateClickedAt = [DateTime]::MinValue

function Out-Line([string]$line) {
  try {
    $script:stdout.WriteLine($line)
    $script:stdout.Flush()
  } catch {
    Stop-Tray 0 # nobody reads us any more
  }
}

function Cut([string]$text, [int]$max) {
  if ($text.Length -le $max) { return $text }
  $n = $max - 1
  if ($n -gt 0 -and [char]::IsHighSurrogate($text[$n - 1])) { $n-- }
  return $text.Substring(0, $n) + $Ellipsis
}

function One-Line($text, [int]$max) {
  return Cut (([string]$text -replace '\s+', ' ').Trim()) $max
}

$script:lastErrorLine = $null
function Report-Error($e) {
  $msg = if ($e -is [System.Management.Automation.ErrorRecord]) { $e.Exception.Message } elseif ($e -is [Exception]) { $e.Message } else { [string]$e }
  $line = 'error:' + (One-Line $msg $ErrorMax)
  if ($line -eq $script:lastErrorLine) { return }
  $script:lastErrorLine = $line
  Out-Line $line
}

# Removes the icon, so no ghost icon is left in the notification area.
function Remove-Icon {
  if ($script:icon) {
    try { $script:icon.Visible = $false; $script:icon.Dispose() } catch {}
    $script:icon = $null
  }
}

# Removes the icon and ends the message loop.
function Stop-Tray([int]$code) {
  if ($script:quitting) { return }
  $script:quitting = $true
  $script:exitCode = $code
  if ($script:timer) { try { $script:timer.Stop() } catch {} }
  Remove-Icon
  if ($script:loopRunning) { [System.Windows.Forms.Application]::ExitThread() } else { exit $code }
}

# watch.pid.json as an object; $null when missing, 'unreadable' when caught mid-write or not JSON.
# Opened with Delete sharing, so the watcher can still rename its next write over it.
function Read-PidFile {
  if (-not $DataDir) { return $null }
  $file = Join-Path $DataDir 'watch.pid.json'
  if (-not [System.IO.File]::Exists($file)) { return $null }
  try {
    $fs = New-Object System.IO.FileStream($file, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read,
      ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
  } catch {
    return 'unreadable' # e.g. removed just now: the next read sees it gone
  }
  try {
    $text = (New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)).ReadToEnd()
  } finally {
    $fs.Dispose()
  }
  try {
    $value = $text | ConvertFrom-Json
  } catch {
    return 'unreadable'
  }
  if ($value -isnot [System.Management.Automation.PSCustomObject]) { return 'unreadable' }
  return $value
}

function Get-Field($info, [string]$name) {
  $p = $info.PSObject.Properties[$name]
  if ($p) { return $p.Value } else { return $null }
}

function Is-Int($v) { return ($v -is [int] -or $v -is [long]) }

# The repo's tray icon at the small-icon size (the logo's orb, links and nodes, with a rim that shows
# on dark and light taskbars); the application icon when the checkout has none.
function Get-TrayIcon([string]$name) {
  $file = [System.IO.Path]::GetFullPath((Join-Path $IconDir $name))
  if ([System.IO.File]::Exists($file)) {
    try {
      return New-Object System.Drawing.Icon($file, [System.Windows.Forms.SystemInformation]::SmallIconSize)
    } catch {
      Report-Error "could not load $($name): $($_.Exception.Message)"
    }
  }
  return [System.Drawing.SystemIcons]::Application
}

function Get-Status($info) {
  $name = if ($Version) { "grokbot-dispatcher $Version" } else { 'grokbot-dispatcher' }
  if (-not $info) { return @{ Line = 'Watcher running'; Tip = (Cut $name $TipMax); Error = $false } }
  $tracked = Get-Field $info 'trackedThreads'
  $n = if (Is-Int $tracked) { [long]$tracked } else { 0 }
  $threads = if ($n -eq 1) { '1 thread' } else { "$n threads" }
  $tip = "$name $Dot $threads"
  $lastError = Get-Field $info 'lastError'
  if ($lastError) {
    return @{ Line = 'Last error: ' + (One-Line $lastError $StatusErrorMax); Tip = (Cut "$tip $Dot error: $(One-Line $lastError $ErrorMax)" $TipMax); Error = $true }
  }
  return @{ Line = "Watching $threads"; Tip = (Cut $tip $TipMax); Error = $false }
}

function Show-Status($info) {
  $st = Get-Status $info
  $script:header.Text = $st.Line.Replace('&', '&&')
  $script:icon.Text = $st.Tip
  $want = if ($st.Error) { $script:errorIcon } else { $script:okIcon }
  if (-not [object]::ReferenceEquals($script:icon.Icon, $want)) { $script:icon.Icon = $want }
  Show-Update $(if ($info) { Get-Field $info 'update' } else { $null })
}

# The Update item and the line under it, from the pid record's `update`. Greyed out as Updating...
# from a click until the watcher's newer state shows (or $UpdatePendingMs passes).
function Show-Update($update) {
  $state = $null
  $message = ''
  $at = [DateTime]::MinValue
  if ($update -is [System.Management.Automation.PSCustomObject]) {
    $state = [string](Get-Field $update 'state')
    $m = Get-Field $update 'message'
    if ($m -is [string]) { $message = One-Line $m $StatusErrorMax }
    $parsed = [DateTime]::MinValue
    if ([DateTime]::TryParse([string](Get-Field $update 'at'), [System.Globalization.CultureInfo]::InvariantCulture,
        [System.Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$parsed)) { $at = $parsed }
  }
  $pending = $false
  if ($script:updateClickedAt -gt [DateTime]::MinValue) {
    $sinceClick = ([DateTime]::UtcNow - $script:updateClickedAt).TotalMilliseconds
    $pending = $sinceClick -lt $UpdatePendingMs -and $at -lt $script:updateClickedAt.AddSeconds(-1)
  }
  $busy = $pending -or ($UpdateBusy -contains $state)
  $script:updateItem.Enabled = -not $busy
  if (-not $busy) { $script:updateItem.Text = 'Update' }
  elseif ($pending -or -not $message) { $script:updateItem.Text = "Updating$Ellipsis" }
  else { $script:updateItem.Text = $message.Replace('&', '&&') }
  $script:updateLine.Text = $message.Replace('&', '&&')
  $script:updateLine.Available = (-not $busy) -and [bool]$message
}

try {
  $watcher = $null
  $pidValue = 0
  if (-not $SelfTest) {
    if (-not ($WatcherPid -match '^\d+$') -or -not [int]::TryParse($WatcherPid, [ref]$pidValue) -or $pidValue -le 0) {
      throw "bad watcher pid: $(One-Line $WatcherPid 40)"
    }
    try {
      $watcher = [System.Diagnostics.Process]::GetProcessById($pidValue)
    } catch {
      exit 0 # already gone
    }
    # Hold the process handle from here on: HasExited on it stays true for this watcher even
    # if its pid is reused later.
    try { $null = $watcher.Handle } catch { Report-Error "could not hold the watcher's process handle: $($_.Exception.Message)" }
    if ($watcher.HasExited) { exit 0 }
    # The watcher started this helper, so it is older; a younger process holds a reused pid.
    try {
      if ($watcher.StartTime -gt [System.Diagnostics.Process]::GetCurrentProcess().StartTime) { exit 0 }
    } catch {}
  }

  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  [System.Windows.Forms.Application]::SetUnhandledExceptionMode([System.Windows.Forms.UnhandledExceptionMode]::CatchException)
  [System.Windows.Forms.Application]::add_ThreadException({ param($s, $e) Report-Error $e.Exception })
  [System.Windows.Forms.Application]::EnableVisualStyles()

  $script:okIcon = Get-TrayIcon 'tray.ico'
  $script:errorIcon = Get-TrayIcon 'tray-error.ico'

  $menu = New-Object System.Windows.Forms.ContextMenuStrip
  $script:header = New-Object System.Windows.Forms.ToolStripMenuItem('Watcher running')
  $script:header.Enabled = $false
  $open = New-Object System.Windows.Forms.ToolStripMenuItem("Open status / setup$Ellipsis")
  $open.add_Click({ try { Out-Line 'action:open-setup' } catch { Report-Error $_ } })
  $script:updateItem = New-Object System.Windows.Forms.ToolStripMenuItem('Update')
  $script:updateItem.add_Click({
    try {
      $script:updateClickedAt = [DateTime]::UtcNow
      Show-Update $null
      Out-Line 'action:update'
    } catch { Report-Error $_ }
  })
  $script:updateLine = New-Object System.Windows.Forms.ToolStripMenuItem('')
  $script:updateLine.Enabled = $false
  $script:updateLine.Available = $false
  $stop = New-Object System.Windows.Forms.ToolStripMenuItem('Stop watcher')
  $stop.add_Click({
    # The supervisor kills this process as soon as it reads the line (TerminateProcess, no cleanup),
    # so the icon goes first.
    if ($script:timer) { $script:timer.Stop() }
    Remove-Icon
    Out-Line 'action:stop'
    Stop-Tray 0
  })
  [void]$menu.Items.Add($script:header)
  [void]$menu.Items.Add($open)
  [void]$menu.Items.Add($script:updateItem)
  [void]$menu.Items.Add($script:updateLine)
  [void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
  [void]$menu.Items.Add($stop)

  $script:icon = New-Object System.Windows.Forms.NotifyIcon
  $script:icon.Icon = $script:okIcon
  $script:icon.Text = 'grokbot-dispatcher'
  $script:icon.ContextMenuStrip = $menu
  $script:icon.Visible = $true

  if ($SelfTest) {
    $info = Read-PidFile
    Show-Status $(if ($info -eq 'unreadable') { $null } else { $info })
    Out-Line 'ready'
    Stop-Tray 0
  }

  $script:ticks = 0
  function Update-Tray {
    if ($watcher.HasExited) { Stop-Tray 0; return }
    if (($script:ticks++ % $PidFileEveryTicks) -ne 0) { return }
    if (-not $DataDir) { return }
    $info = Read-PidFile
    if ($null -eq $info) { Stop-Tray 0; return } # stopped: the watcher removed its pid file
    if ($info -eq 'unreadable') { return } # keep the last status
    $p = Get-Field $info 'pid'
    if ((Is-Int $p) -and $p -ne $pidValue) { Stop-Tray 0; return } # replaced
    Show-Status $info
  }

  # A WinForms timer ticks on this thread's message loop. The tray menu (a ContextMenuStrip) runs in
  # that same loop and Win32 menu loops still dispatch WM_TIMER, so the checks go on while it is open.
  $script:timer = New-Object System.Windows.Forms.Timer
  $script:timer.Interval = $TickMs
  $script:timer.add_Tick({ try { Update-Tray } catch { Report-Error $_ } })

  Update-Tray
  if ($script:quitting) { exit $script:exitCode }
  $script:timer.Start()
  Out-Line 'ready'
  $script:loopRunning = $true
  try {
    [System.Windows.Forms.Application]::Run()
  } finally {
    $script:loopRunning = $false
    Remove-Icon
  }
  exit $script:exitCode
} catch {
  Report-Error $_
  Remove-Icon
  exit 1
}
