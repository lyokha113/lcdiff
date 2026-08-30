param(
  [string] $Path = "target\release\lcdiff-desktop.exe",
  [int] $TimeoutSeconds = 15,
  # A cold JVM on a shared runner is slower than this gate's original budget, and
  # giving up early reads as "the sidecar never started".
  [int] $WarmupSeconds = 60
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if (-not $IsWindows) { throw "Windows is required." }
if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
  throw "LCDiff executable not found: $Path"
}

function Get-DescendantProcesses([int[]] $RootPids) {
  $seen = [System.Collections.Generic.HashSet[int]]::new()
  $queue = [System.Collections.Generic.Queue[int]]::new()
  $descendants = [System.Collections.Generic.List[object]]::new()
  foreach ($rootPid in $RootPids) { $queue.Enqueue($rootPid) }
  while ($queue.Count -gt 0) {
    $parentPid = $queue.Dequeue()
    $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $parentPid" -ErrorAction SilentlyContinue)
    foreach ($child in $children) {
      $childPid = [int] $child.ProcessId
      if ($seen.Add($childPid)) {
        $descendants.Add($child)
        $queue.Enqueue($childPid)
      }
    }
  }
  return $descendants.ToArray()
}

function Get-LcdiffSidecars([object[]] $Processes) {
  # No pipeline here: with StrictMode, piping a function that returned nothing sends
  # a single $null, and $_.Name on it is the "property 'Name' cannot be found" that
  # killed this gate on every release since it was added.
  $sidecars = [System.Collections.Generic.List[object]]::new()
  foreach ($process in @($Processes)) {
    if ($null -eq $process) { continue }
    if ($process.Name -ieq "java.exe" -and "$($process.CommandLine)" -match "(?i)lcdiff-sidecar(-[0-9A-Za-z.]+)?\.jar") {
      [void] $sidecars.Add($process)
    }
  }
  return $sidecars.ToArray()
}

$app = $null
$sidecarPids = [System.Collections.Generic.HashSet[int]]::new()
$app = Start-Process -FilePath (Resolve-Path $Path) -PassThru
if ($null -eq $app) { throw "could not start $Path" }
$startupDeadline = [DateTime]::UtcNow.AddSeconds($WarmupSeconds)
try {
  while ([DateTime]::UtcNow -lt $startupDeadline -and $sidecarPids.Count -eq 0) {
    Start-Sleep -Milliseconds 100
    foreach ($java in (Get-LcdiffSidecars @(Get-DescendantProcesses @($app.Id)))) {
      [void] $sidecarPids.Add([int] $java.ProcessId)
    }
  }
  if ($sidecarPids.Count -eq 0) {
    throw "warmed LCDiff Java sidecar was not observed within $WarmupSeconds seconds"
  }

  $app.Refresh()
  if (-not $app.CloseMainWindow()) { throw "LCDiff main window did not accept close" }
  if (-not $app.WaitForExit($TimeoutSeconds * 1000)) { throw "LCDiff did not exit" }

  $exitDeadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  while ([DateTime]::UtcNow -lt $exitDeadline) {
    foreach ($java in (Get-LcdiffSidecars @(Get-DescendantProcesses @($app.Id)))) {
      [void] $sidecarPids.Add([int] $java.ProcessId)
    }
    $survivors = @(Get-Process -Id @($sidecarPids | ForEach-Object { $_ }) -ErrorAction SilentlyContinue)
    if ($survivors.Count -eq 0) { break }
    Start-Sleep -Milliseconds 100
  }
  $survivors = @(Get-Process -Id @($sidecarPids | ForEach-Object { $_ }) -ErrorAction SilentlyContinue)
  if ($survivors.Count -gt 0) {
    throw "LCDiff Java sidecar(s) survived LCDiff exit: $(@($survivors | ForEach-Object Id) -join ', ')"
  }
} finally {
  if ($null -ne $app) {
    $cleanupPids = @($app.Id) + @(Get-DescendantProcesses @($app.Id) | ForEach-Object { $_.ProcessId }) + @($sidecarPids | ForEach-Object { $_ })
    Get-Process -Id ($cleanupPids | Sort-Object -Unique) -ErrorAction SilentlyContinue | Stop-Process -Force
  }
}
