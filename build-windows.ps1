param(
  [Parameter(Mandatory = $true)][string]$Elecmini,
  [string]$OpenChamber = "",
  [string]$WebDist = "",
  [string]$NodeExe = "",
  [string]$Out = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not $Out) { $Out = Join-Path $root "dist" }
if (-not $NodeExe) { $NodeExe = (Get-Command node -ErrorAction Stop).Source }

$app = if ($OpenChamber) {
  Join-Path $OpenChamber "packages\elecmini-desktop"
} else {
  Join-Path $root "openchamber\packages\elecmini-desktop"
}
if (-not (Test-Path $app)) {
  throw "elecmini-desktop package not found: $app (see TESTING-WINDOWS.md step 3)"
}

if (-not $WebDist -and $OpenChamber) {
  $candidate = Join-Path $OpenChamber "packages\web\dist"
  if (Test-Path $candidate) { $WebDist = $candidate }
}
if ($WebDist -and -not (Test-Path $WebDist)) {
  throw "web dist not found: $WebDist"
}

Write-Host "[1/2] cargo build --release (ElecMini host)"
Push-Location (Join-Path $Elecmini "host")
try {
  cargo build --release
  if ($LASTEXITCODE -ne 0) { throw "cargo build failed" }
} finally {
  Pop-Location
}

$hostExe = Join-Path $Elecmini "target\release\elecmini-host.exe"
if (-not (Test-Path $hostExe)) {
  $hostExe = Join-Path $Elecmini "host\target\release\elecmini-host.exe"
}
if (-not (Test-Path $hostExe)) {
  throw "elecmini-host.exe not found after build"
}
Write-Host "      host: $hostExe"

Write-Host "[2/2] packaging slim-win32-x64"
$pkgArgs = @(
  (Join-Path $app "scripts\package-windows.mjs"),
  "--elecmini", $Elecmini,
  "--node", $NodeExe,
  "--out", $Out
)
if ($WebDist) { $pkgArgs += @("--web-dist", $WebDist) }
& $NodeExe @pkgArgs
if ($LASTEXITCODE -ne 0) { throw "package-windows.mjs failed" }

$sku = Join-Path $Out "slim-win32-x64"
$launcher = Join-Path $sku "launcher.js"
$runNode = Join-Path $sku "bin\node.exe"
Write-Host ""
Write-Host "Done. Launch with:"
Write-Host "  `"$runNode`" `"$launcher`""
