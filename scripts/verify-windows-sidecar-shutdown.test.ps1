Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$text = Get-Content -Raw scripts/verify-windows-sidecar-shutdown.ps1
$fixed = [regex]::Match($text, '(?s)function Get-LcdiffSidecars.*?\r?\n}\r?\n').Value
if (-not $fixed) { throw "could not extract Get-LcdiffSidecars from the script" }
Invoke-Expression $fixed

# The old body, for contrast: it is what threw on every Windows release since it landed.
$old = {
  param([object[]] $Processes)
  return @($Processes | Where-Object {
      $_.Name -ieq "java.exe" -and "$($_.CommandLine)" -match "(?i)lcdiff-sidecar\.jar"
    })
}

# A function that found no children returns nothing at all, so the argument binds as
# $null and piping it hands Where-Object one $null.
function Get-Nothing {
  $list = [System.Collections.Generic.List[object]]::new()
  return $list.ToArray()
}

$failures = [System.Collections.Generic.List[string]]::new()

$oldThrew = $false
try { & $old -Processes (Get-Nothing) } catch { $oldThrew = $true; Write-Host "old body threw: $($_.Exception.Message)" }
if (-not $oldThrew) { $failures.Add("expected the old body to fail on an empty descendant list, it did not") }

foreach ($candidate in @(@(), $null, (Get-Nothing))) {
  try {
    $found = Get-LcdiffSidecars -Processes $candidate
    if (@($found).Count -ne 0) { $failures.Add("expected no sidecars for an empty input") }
  } catch {
    $failures.Add("fixed body threw on empty input: $($_.Exception.Message)")
  }
}

# Both names the app actually launches: the bundled jar and the dev fallback.
$sidecar = [pscustomobject]@{ Name = "java.exe"; CommandLine = "java -jar C:\Program Files\LCDiff\resources\sidecar\lcdiff-sidecar.jar" }
$versioned = [pscustomobject]@{ Name = "java.exe"; CommandLine = "java -jar ..\sidecar\target\lcdiff-sidecar-9.9.9.jar" }
$unrelated = [pscustomobject]@{ Name = "java.exe"; CommandLine = "java -jar something-else.jar" }
$other = [pscustomobject]@{ Name = "notepad.exe"; CommandLine = "" }
$found = @(Get-LcdiffSidecars -Processes @($sidecar, $versioned, $unrelated, $other, $null))
if ($found.Count -ne 2) { $failures.Add("expected both lcdiff sidecars, got $($found.Count)") }
$empty = @(Get-LcdiffSidecars -Processes (Get-Nothing))
if ($empty.Count -ne 0) { $failures.Add("expected none") }

if ($failures.Count -gt 0) { $failures | ForEach-Object { Write-Host "FAIL $_" }; exit 1 }
Write-Host "ok: empty input is clean, matching sidecar is found, others are ignored"
