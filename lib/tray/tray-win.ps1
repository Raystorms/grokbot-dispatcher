# The Windows tray (notification area) helper, started by lib/tray/index.js as
# `powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File tray-win.ps1 <dataDir> <watcherPid> <version>`.
# Windows PowerShell 5.1 and .NET Framework WinForms only: no compiled code, no other tools.
# Keep this file ASCII: PowerShell 5.1 reads a script without a BOM in the ANSI code page.
#
# stdout lines (UTF-8, flushed after each): `ready` once the icon is up, `action:open-setup`,
# `action:stop` (then it exits), `error:<text>`. It reads only `watch.pid.json` in the data folder,
# never notify.json or keys.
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

$script:stdout = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), (New-Object System.Text.UTF8Encoding $false))
$script:stdout.NewLine = "`n"
$script:stdout.AutoFlush = $true
$script:icon = $null
$script:timer = $null
$script:header = $null
$script:loopRunning = $false
$script:exitCode = 0
$script:quitting = $false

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

# A filled navy circle with a thin light outline (seen on dark and light taskbars) and a status
# dot: blue while watching, amber after an error. Built as a 32-bit BMP .ico in memory.
function New-StatusIcon([System.Drawing.Color]$dotColor) {
  $sizes = @(16, 20, 24, 32, 48)
  $images = @()
  foreach ($s in $sizes) {
    $bmp = New-Object System.Drawing.Bitmap($s, $s, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
      $g.Clear([System.Drawing.Color]::Transparent)
      $w = [Math]::Max(1.0, $s / 16.0)
      $m = $w / 2 + 0.5
      $navy = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 27, 42, 74))
      $light = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 226, 232, 240), $w)
      $g.FillEllipse($navy, $m, $m, $s - 2 * $m, $s - 2 * $m)
      $g.DrawEllipse($light, $m, $m, $s - 2 * $m, $s - 2 * $m)
      $d = $s * 0.42
      $x = $s - $d - $m + 0.5
      $dot = New-Object System.Drawing.SolidBrush($dotColor)
      $ring = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 27, 42, 74), $w)
      $g.FillEllipse($dot, $x, $x, $d, $d)
      $g.DrawEllipse($ring, $x, $x, $d, $d)
      $navy.Dispose(); $light.Dispose(); $dot.Dispose(); $ring.Dispose()
    } finally {
      $g.Dispose()
    }
    # BITMAPINFOHEADER + bottom-up BGRA rows + an all-zero AND mask (alpha does the masking).
    $ms = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter($ms)
    $maskRow = [int]([Math]::Ceiling($s / 32.0) * 4)
    $bw.Write([int]40); $bw.Write([int]$s); $bw.Write([int]($s * 2)); $bw.Write([int16]1); $bw.Write([int16]32)
    $bw.Write([int]0); $bw.Write([int]($s * $s * 4 + $maskRow * $s)); $bw.Write([int]0); $bw.Write([int]0); $bw.Write([int]0); $bw.Write([int]0)
    for ($y = $s - 1; $y -ge 0; $y--) {
      for ($x2 = 0; $x2 -lt $s; $x2++) {
        $c = $bmp.GetPixel($x2, $y)
        $bw.Write([byte]$c.B); $bw.Write([byte]$c.G); $bw.Write([byte]$c.R); $bw.Write([byte]$c.A)
      }
    }
    $bw.Write((New-Object byte[] ($maskRow * $s)))
    $bw.Flush()
    $images += , $ms.ToArray()
    $bw.Dispose(); $bmp.Dispose()
  }
  $ico = New-Object System.IO.MemoryStream
  $iw = New-Object System.IO.BinaryWriter($ico)
  $iw.Write([int16]0); $iw.Write([int16]1); $iw.Write([int16]$sizes.Count)
  $offset = 6 + 16 * $sizes.Count
  for ($i = 0; $i -lt $sizes.Count; $i++) {
    $s = $sizes[$i]
    $iw.Write([byte]($s % 256)); $iw.Write([byte]($s % 256)); $iw.Write([byte]0); $iw.Write([byte]0)
    $iw.Write([int16]1); $iw.Write([int16]32); $iw.Write([int]$images[$i].Length); $iw.Write([int]$offset)
    $offset += $images[$i].Length
  }
  foreach ($img in $images) { $iw.Write($img) }
  $iw.Flush()
  $ico.Position = 0
  $result = New-Object System.Drawing.Icon($ico, [System.Windows.Forms.SystemInformation]::SmallIconSize)
  $iw.Dispose()
  return $result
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

  $script:okIcon = New-StatusIcon ([System.Drawing.Color]::FromArgb(255, 59, 158, 255))
  $script:errorIcon = New-StatusIcon ([System.Drawing.Color]::FromArgb(255, 245, 166, 35))

  $menu = New-Object System.Windows.Forms.ContextMenuStrip
  $script:header = New-Object System.Windows.Forms.ToolStripMenuItem('Watcher running')
  $script:header.Enabled = $false
  $open = New-Object System.Windows.Forms.ToolStripMenuItem("Open status / setup$Ellipsis")
  $open.add_Click({ try { Out-Line 'action:open-setup' } catch { Report-Error $_ } })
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
