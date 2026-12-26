#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # Ignore if platform already enforces TLS 1.2+.
}

function Write-AtomicFile {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$Content
  )
  $parent = Split-Path -Parent $Path
  if (-not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
  $tmp = "$Path.tmp.$PID.$([Guid]::NewGuid().ToString('N'))"
  try {
    [System.IO.File]::WriteAllText($tmp, $Content, [System.Text.UTF8Encoding]::new($false))
    if (Test-Path -LiteralPath $Path) {
      Remove-Item -LiteralPath $Path -Force
    }
    Move-Item -LiteralPath $tmp -Destination $Path -Force
  } catch {
    if (Test-Path -LiteralPath $tmp) {
      Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
    throw
  }
}

$repo = if ($env:ZIMO_GITHUB_REPO) { $env:ZIMO_GITHUB_REPO.Trim() } else { "zimondeng/zimo" }
$installDir = if ($env:ZIMO_INSTALL_DIR) { [System.IO.Path]::GetFullPath($env:ZIMO_INSTALL_DIR.Trim()) } else { Join-Path $env:USERPROFILE ".zimo" }
$reqVersion = if ($env:ZIMO_VERSION) { $env:ZIMO_VERSION.Trim().TrimStart("v", "V") } else { "" }
$token = if ($env:ZIMO_GITHUB_TOKEN) { $env:ZIMO_GITHUB_TOKEN.Trim() } elseif ($env:GITHUB_TOKEN) { $env:GITHUB_TOKEN.Trim() } else { "" }
$noModifyPath = ($env:ZIMO_NO_MODIFY_PATH -eq "1")

if (-not [Environment]::Is64BitOperatingSystem) {
  throw "Unsupported Windows architecture: 32-bit Windows is not supported."
}
$target = "win32-x64"

$headers = @{ "User-Agent" = "zimo-installer" }
$apiAssetUrls = @{}
$usePrivateApi = $false

if ($env:ZIMO_UPDATE_MANIFEST_URL) {
  $manifestUrl = $env:ZIMO_UPDATE_MANIFEST_URL.Trim()
  $manifest = Invoke-RestMethod -Uri $manifestUrl -Headers $headers -UseBasicParsing
} elseif ($env:ZIMO_RELEASE_BASE_URL) {
  $base = $env:ZIMO_RELEASE_BASE_URL.Trim().TrimEnd("/")
  if ($reqVersion) {
    $manifestUrl = "$base/download/v$reqVersion/latest.json"
  } else {
    $manifestUrl = "$base/latest/download/latest.json"
  }
  $manifest = Invoke-RestMethod -Uri $manifestUrl -Headers $headers -UseBasicParsing
} elseif ($token) {
  $usePrivateApi = $true
  $apiHeaders = @{
    "User-Agent"    = "zimo-installer"
    "Accept"        = "application/vnd.github+json"
    "Authorization" = "Bearer $token"
  }
  if ($reqVersion) {
    $apiUrl = "https://api.github.com/repos/$repo/releases/tags/v$reqVersion"
  } else {
    $apiUrl = "https://api.github.com/repos/$repo/releases/latest"
  }
  $releaseObj = Invoke-RestMethod -Uri $apiUrl -Headers $apiHeaders -UseBasicParsing
  foreach ($a in $releaseObj.assets) {
    if ($a.name -and $a.url) {
      $apiAssetUrls[$a.name] = $a.url
    }
  }
  if (-not $apiAssetUrls.ContainsKey("latest.json")) {
    throw "Could not find latest.json asset in GitHub release."
  }
  $binHeaders = @{
    "User-Agent"    = "zimo-installer"
    "Accept"        = "application/octet-stream"
    "Authorization" = "Bearer $token"
  }
  $manifest = Invoke-RestMethod -Uri $apiAssetUrls["latest.json"] -Headers $binHeaders -UseBasicParsing
} else {
  if ($reqVersion) {
    $manifestUrl = "https://github.com/$repo/releases/download/v$reqVersion/latest.json"
  } else {
    $manifestUrl = "https://github.com/$repo/releases/latest/download/latest.json"
  }
  $manifest = Invoke-RestMethod -Uri $manifestUrl -Headers $headers -UseBasicParsing
}

$version = [string]$manifest.version
if (-not $version) {
  throw "Manifest is missing version field."
}
$channel = if ($manifest.channel) { [string]$manifest.channel } else { "stable" }
$assetProp = $manifest.assets.PSObject.Properties[$target]
if (-not $assetProp) {
  throw "Release v$version does not include an asset for $target."
}
$asset = $assetProp.Value
$fileName = [string]$asset.fileName
$expectedSha = ([string]$asset.sha256).ToLowerInvariant()
$downloadUrl = if ($usePrivateApi -and $apiAssetUrls.ContainsKey($fileName)) { $apiAssetUrls[$fileName] } else { [string]$asset.url }

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("zimo-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

try {
  $archivePath = Join-Path $tmpDir $fileName
  Write-Host "Downloading zimo v$version ($target)..."
  $dlHeaders = @{ "User-Agent" = "zimo-installer" }
  if ($usePrivateApi) {
    $dlHeaders["Accept"] = "application/octet-stream"
    $dlHeaders["Authorization"] = "Bearer $token"
  }
  $prevProgress = $ProgressPreference
  $ProgressPreference = "SilentlyContinue"
  try {
    Invoke-WebRequest -Uri $downloadUrl -OutFile $archivePath -Headers $dlHeaders -UseBasicParsing
  } finally {
    $ProgressPreference = $prevProgress
  }

  $actualSha = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualSha -ne $expectedSha) {
    throw "SHA-256 mismatch for $fileName (expected $expectedSha, got $actualSha)"
  }

  $extractDir = Join-Path $tmpDir "extract"
  New-Item -ItemType Directory -Path $extractDir -Force | Out-Null
  Write-Host "Extracting zimo v$version..."

  $extracted = $false
  $tarExe = Get-Command "tar.exe" -ErrorAction SilentlyContinue
  if ($tarExe) {
    & $tarExe.Source -xf $archivePath -C $extractDir
    if ($LASTEXITCODE -eq 0) {
      $extracted = $true
    }
  }
  if (-not $extracted) {
    Expand-Archive -LiteralPath $archivePath -DestinationPath $extractDir -Force
  }

  $stagedRoot = $extractDir
  if (-not ((Test-Path -LiteralPath (Join-Path $stagedRoot "runtime")) -and (Test-Path -LiteralPath (Join-Path $stagedRoot "app")))) {
    $dirs = Get-ChildItem -LiteralPath $extractDir -Directory
    if ($dirs.Count -eq 1 -and (Test-Path -LiteralPath (Join-Path $dirs[0].FullName "runtime")) -and (Test-Path -LiteralPath (Join-Path $dirs[0].FullName "app"))) {
      $stagedRoot = $dirs[0].FullName
    } else {
      throw "Extracted archive is missing required runtime/ and app/ directories."
    }
  }

  $versionsDir = Join-Path $installDir "versions"
  $binDir = Join-Path $installDir "bin"
  $targetDir = Join-Path $versionsDir $version
  New-Item -ItemType Directory -Path $versionsDir -Force | Out-Null
  New-Item -ItemType Directory -Path $binDir -Force | Out-Null

  $backupDir = $null
  if (Test-Path -LiteralPath $targetDir) {
    $backupDir = "$targetDir.bak.$PID"
    if (Test-Path -LiteralPath $backupDir) {
      Remove-Item -LiteralPath $backupDir -Recurse -Force
    }
    Move-Item -LiteralPath $targetDir -Destination $backupDir -Force
  }

  try {
    Move-Item -LiteralPath $stagedRoot -Destination $targetDir -Force
  } catch {
    if ($backupDir -and (Test-Path -LiteralPath $backupDir)) {
      Move-Item -LiteralPath $backupDir -Destination $targetDir -Force
    }
    throw
  }

  $nodeBin = Join-Path $targetDir "runtime\node.exe"
  $entryJs = Join-Path $targetDir "app\dist\bin\zimo.js"
  $prevNoCheck = $env:ZIMO_NO_UPDATE_CHECK
  $prevDisableAuto = $env:ZIMO_DISABLE_AUTO_UPDATE
  $env:ZIMO_NO_UPDATE_CHECK = "1"
  $env:ZIMO_DISABLE_AUTO_UPDATE = "1"
  try {
    $smokeOut = (& $nodeBin --no-warnings=ExperimentalWarning $entryJs --version 2>&1 | Out-String).Trim()
    $smokeExit = $LASTEXITCODE
  } finally {
    $env:ZIMO_NO_UPDATE_CHECK = $prevNoCheck
    $env:ZIMO_DISABLE_AUTO_UPDATE = $prevDisableAuto
  }

  if ($smokeExit -ne 0 -or ($smokeOut -notlike "*$version*")) {
    Remove-Item -LiteralPath $targetDir -Recurse -Force -ErrorAction SilentlyContinue
    if ($backupDir -and (Test-Path -LiteralPath $backupDir)) {
      Move-Item -LiteralPath $backupDir -Destination $targetDir -Force
    }
    throw "Smoke test failed for v$version (exit=$smokeExit, output=$smokeOut)"
  }

  if ($backupDir -and (Test-Path -LiteralPath $backupDir)) {
    Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
  }

  $prevVersion = $null
  $curVerFile = Join-Path $installDir "current-version"
  if (Test-Path -LiteralPath $curVerFile) {
    $candidate = (Get-Content -LiteralPath $curVerFile -Raw).Trim()
    if ($candidate -and $candidate -ne $version) {
      $prevVersion = $candidate
    }
  }

  $cmdContent = @(
    "@ECHO off",
    "SETLOCAL",
    'for %%I in ("%~dp0..") do set "ZIMO_ROOT=%%~fI"',
    'set "ZIMO_CUR_FILE=%ZIMO_ROOT%\current-version"',
    'if not exist "%ZIMO_CUR_FILE%" (',
    '  echo zimo installation is incomplete: missing "%ZIMO_CUR_FILE%" 1>&2',
    "  exit /b 1",
    ")",
    'set "ZIMO_ACTIVE_VER="',
    'set /p ZIMO_ACTIVE_VER=<"%ZIMO_CUR_FILE%"',
    'if not defined ZIMO_ACTIVE_VER (',
    '  echo zimo installation is incomplete: empty "%ZIMO_CUR_FILE%" 1>&2',
    "  exit /b 1",
    ")",
    'set "ZIMO_ACTIVE_VER=%ZIMO_ACTIVE_VER: =%"',
    'set "ZIMO_NODE=%ZIMO_ROOT%\versions\%ZIMO_ACTIVE_VER%\runtime\node.exe"',
    'set "ZIMO_ENTRY=%ZIMO_ROOT%\versions\%ZIMO_ACTIVE_VER%\app\dist\bin\zimo.js"',
    'if not exist "%ZIMO_NODE%" (',
    '  echo zimo runtime not found: "%ZIMO_NODE%" 1>&2',
    "  exit /b 1",
    ")",
    'if not exist "%ZIMO_ENTRY%" (',
    '  echo zimo entrypoint not found: "%ZIMO_ENTRY%" 1>&2',
    "  exit /b 1",
    ")",
    'set "ZIMO_INSTALL_DIR=%ZIMO_ROOT%"',
    'set "ZIMO_MANAGED_VERSION=%ZIMO_ACTIVE_VER%"',
    'if not defined NODE_USE_ENV_PROXY set "NODE_USE_ENV_PROXY=1"',
    '"%ZIMO_NODE%" --no-warnings=ExperimentalWarning "%ZIMO_ENTRY%" %*',
    "exit /b %ERRORLEVEL%",
    ""
  ) -join "`r`n"

  $ps1Content = @(
    "#!/usr/bin/env pwsh",
    '$zimoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)',
    '$curFile = Join-Path $zimoRoot "current-version"',
    'if (-not (Test-Path -LiteralPath $curFile)) {',
    '  [Console]::Error.WriteLine("zimo installation is incomplete: missing $curFile")',
    "  exit 1",
    "}",
    '$activeVer = (Get-Content -LiteralPath $curFile -Raw).Trim()',
    'if ([string]::IsNullOrWhiteSpace($activeVer)) {',
    '  [Console]::Error.WriteLine("zimo installation is incomplete: empty $curFile")',
    "  exit 1",
    "}",
    '$nodeBin = Join-Path $zimoRoot "versions\$activeVer\runtime\node.exe"',
    'if (-not (Test-Path -LiteralPath $nodeBin)) {',
    '  $nodeBin = Join-Path $zimoRoot "versions/$activeVer/runtime/node"',
    "}",
    '$entryJs = Join-Path $zimoRoot "versions\$activeVer\app\dist\bin\zimo.js"',
    'if (-not (Test-Path -LiteralPath $nodeBin)) {',
    '  [Console]::Error.WriteLine("zimo runtime not found: $nodeBin")',
    "  exit 1",
    "}",
    'if (-not (Test-Path -LiteralPath $entryJs)) {',
    '  [Console]::Error.WriteLine("zimo entrypoint not found: $entryJs")',
    "  exit 1",
    "}",
    '$env:ZIMO_INSTALL_DIR = $zimoRoot',
    '$env:ZIMO_MANAGED_VERSION = $activeVer',
    'if (-not $env:NODE_USE_ENV_PROXY) { $env:NODE_USE_ENV_PROXY = "1" }',
    '& $nodeBin --no-warnings=ExperimentalWarning $entryJs @args',
    "exit $LASTEXITCODE",
    ""
  ) -join "`n"

  $shContent = @(
    "#!/bin/sh",
    "set -eu",
    'SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    'ZIMO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"',
    'CUR_FILE="$ZIMO_ROOT/current-version"',
    'if [ ! -f "$CUR_FILE" ]; then',
    '  printf ''zimo installation is incomplete: missing %s\n'' "$CUR_FILE" >&2',
    "  exit 1",
    "fi",
    'ACTIVE_VER="$(tr -d ''\r\n '' < "$CUR_FILE")"',
    'if [ -z "$ACTIVE_VER" ]; then',
    '  printf ''zimo installation is incomplete: empty %s\n'' "$CUR_FILE" >&2',
    "  exit 1",
    "fi",
    'NODE_BIN="$ZIMO_ROOT/versions/$ACTIVE_VER/runtime/node"',
    'if [ ! -f "$NODE_BIN" ] && [ -f "$ZIMO_ROOT/versions/$ACTIVE_VER/runtime/node.exe" ]; then',
    '  NODE_BIN="$ZIMO_ROOT/versions/$ACTIVE_VER/runtime/node.exe"',
    "fi",
    'ENTRY_JS="$ZIMO_ROOT/versions/$ACTIVE_VER/app/dist/bin/zimo.js"',
    'if [ ! -f "$NODE_BIN" ]; then',
    '  printf ''zimo runtime not found: %s\n'' "$NODE_BIN" >&2',
    "  exit 1",
    "fi",
    'if [ ! -f "$ENTRY_JS" ]; then',
    '  printf ''zimo entrypoint not found: %s\n'' "$ENTRY_JS" >&2',
    "  exit 1",
    "fi",
    'export ZIMO_INSTALL_DIR="$ZIMO_ROOT"',
    'export ZIMO_MANAGED_VERSION="$ACTIVE_VER"',
    'export NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}"',
    'exec "$NODE_BIN" --no-warnings=ExperimentalWarning "$ENTRY_JS" "$@"',
    ""
  ) -join "`n"

  Write-AtomicFile -Path (Join-Path $binDir "zimo.cmd") -Content $cmdContent
  Write-AtomicFile -Path (Join-Path $binDir "zimo.ps1") -Content $ps1Content
  Write-AtomicFile -Path (Join-Path $binDir "zimo") -Content $shContent

  $pointer = [ordered]@{
    schemaVersion = 1
    version       = $version
    channel       = $channel
    repo          = $repo
    updatedAt     = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  }
  if ($prevVersion) {
    $pointer["previousVersion"] = $prevVersion
  }
  $pointerJson = ($pointer | ConvertTo-Json -Depth 4) + "`n"
  Write-AtomicFile -Path (Join-Path $installDir "current.json") -Content $pointerJson
  Write-AtomicFile -Path $curVerFile -Content "$version`n"

  if (-not $noModifyPath) {
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $segments = @()
    if ($userPath) {
      $segments = $userPath.Split(";") | Where-Object { $_ -ne "" }
    }
    $normalizedTarget = $binDir.TrimEnd("\").ToLowerInvariant()
    $alreadyPresent = $false
    foreach ($seg in $segments) {
      if ($seg.TrimEnd("\").ToLowerInvariant() -eq $normalizedTarget) {
        $alreadyPresent = $true
        break
      }
    }
    if (-not $alreadyPresent) {
      $newUserPath = if ($userPath) { "$userPath;$binDir" } else { $binDir }
      [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
      Write-Host "Added $binDir to your User PATH."
    }
    if ($env:Path -notlike "*$binDir*") {
      $env:Path = "$env:Path;$binDir"
    }
  }

  Write-Host "Installed zimo v$version into $installDir"
  Write-Host "Run 'zimo --version' (or open a new terminal if PATH was updated)."
} finally {
  if (Test-Path -LiteralPath $tmpDir) {
    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
