param(
  [string]$Elecmini = "",
  [string]$App = "",
  [string]$WebDist = "",
  [string]$NodeExe = "",
  [string]$Out = "",
  [string]$Version = "2.8.0",
  [switch]$NoRun,
  [switch]$SkipHostBuild
)

# One-click build (and run) of OpenChamber Desktop on ElecMini, Windows x64.
# ElecMini source + OpenChamber shell are vendored under vendor/.
# External prerequisites: Node.js 22+, Rust MSVC toolchain, WebView2 runtime.

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not $Elecmini) { $Elecmini = Join-Path $root "vendor\elecmini" }
if (-not $App) { $App = Join-Path $root "vendor\openchamber\packages\elecmini-desktop" }
if (-not $Out) { $Out = Join-Path $root "dist" }
if (-not $NodeExe) {
  $cmd = Get-Command node -ErrorAction Stop
  $NodeExe = $cmd.Source
}

$elecminiRoot = (Resolve-Path $Elecmini).Path
$appDir = (Resolve-Path $App).Path
$packer = Join-Path $appDir "scripts\package-windows.mjs"

foreach ($required in @(
  (Join-Path $elecminiRoot "pack\build.js"),
  (Join-Path $elecminiRoot "host\Cargo.toml"),
  $packer,
  (Join-Path $appDir "main.cjs")
)) {
  if (-not (Test-Path $required)) { throw "missing required file: $required" }
}

Write-Host "==> [1/3] prerequisites"
Write-Host "    node: $NodeExe"
Write-Host "    app: $appDir"
Write-Host "    elecmini: $elecminiRoot"

if (-not $SkipHostBuild) {
  Write-Host "==> [2/3] cargo build --release (ElecMini host)"
  Push-Location (Join-Path $elecminiRoot "host")
  try {
    cargo build --release
    if ($LASTEXITCODE -ne 0) { throw "cargo build failed (need Rust MSVC toolchain)" }
  } finally {
    Pop-Location
  }

  $hostExe = Join-Path $elecminiRoot "target\release\elecmini-host.exe"
  if (-not (Test-Path $hostExe)) {
    $localHost = Join-Path $elecminiRoot "host\target\release\elecmini-host.exe"
    if (Test-Path $localHost) {
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $hostExe) | Out-Null
      Copy-Item $localHost $hostExe -Force
    }
  }
  if (-not (Test-Path $hostExe)) { throw "elecmini-host.exe not found after build" }
  Write-Host "    host: $hostExe"
} else {
  Write-Host "==> [2/3] skipped host build (-SkipHostBuild)"
}

Write-Host "==> [3/3] package slim-win32-x64"
$pkgArgs = @(
  $packer,
  "--elecmini", $elecminiRoot,
  "--node", $NodeExe,
  "--version", $Version,
  "--out", $Out
)
if ($WebDist) {
  if (-not (Test-Path $WebDist)) { throw "web dist not found: $WebDist" }
  $pkgArgs += @("--web-dist", (Resolve-Path $WebDist).Path)
}
& $NodeExe @pkgArgs
if ($LASTEXITCODE -ne 0) { throw "package-windows.mjs failed" }

$sku = Join-Path $Out "slim-win32-x64"
$launcher = Join-Path $sku "launcher.js"
$runNode = Join-Path $sku "bin\node.exe"
if (-not (Test-Path $launcher)) { throw "bundle launcher missing: $launcher" }

Write-Host ""
Write-Host "Build done:"
Write-Host "  `"$runNode`" `"$launcher`""
Write-Host ""
Write-Host "To try the built-in updater UI, start a local feed first:"
Write-Host "  node scripts\test-native-update.mjs --port 18765 --version 2.8.104"
Write-Host "  `$env:ELECMINI_UPDATE_URL = 'http://127.0.0.1:18765/update.json'"
Write-Host ""

if (-not $NoRun) {
  Write-Host "Launching OpenChamber on ElecMini..."
  & $runNode $launcher
}
