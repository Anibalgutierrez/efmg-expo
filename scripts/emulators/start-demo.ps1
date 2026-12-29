param(
  [string]$ImportPath
)

$ErrorActionPreference = 'Stop'
$projectId = 'demo-efmg-treasury'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$dataRoot = Join-Path $repoRoot 'emulator-data'

if ($projectId -ne 'demo-efmg-treasury') {
  throw 'Refusing to run emulators for a project other than demo-efmg-treasury.'
}

if (-not (Test-Path -LiteralPath $dataRoot -PathType Container)) {
  New-Item -ItemType Directory -Path $dataRoot | Out-Null
}
$resolvedDataRoot = (Resolve-Path -LiteralPath $dataRoot).Path.TrimEnd('\') + '\'

$existingSnapshots = @(Get-ChildItem -LiteralPath $dataRoot -Directory -Filter 'snapshot-*')
if ([string]::IsNullOrWhiteSpace($ImportPath)) {
  if ($existingSnapshots.Count -gt 0) {
    throw 'Snapshots already exist. Supply -ImportPath with the snapshot to resume; none was imported or changed.'
  }
  $resolvedImportPath = $null
} else {
  if (-not (Test-Path -LiteralPath $ImportPath -PathType Container)) {
    throw 'ImportPath must name an existing emulator snapshot directory.'
  }
  $resolvedImportPath = (Resolve-Path -LiteralPath $ImportPath).Path
  if (-not $resolvedImportPath.StartsWith($resolvedDataRoot, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'ImportPath must be inside the dedicated emulator-data directory.'
  }
  if (-not (Test-Path -LiteralPath (Join-Path $resolvedImportPath 'firebase-export-metadata.json') -PathType Leaf)) {
    throw 'ImportPath is missing firebase-export-metadata.json; no emulators were started.'
  }
}

$snapshotName = 'snapshot-{0}-{1}' -f (Get-Date -Format 'yyyyMMdd-HHmmss'), ([Guid]::NewGuid().ToString('N').Substring(0, 8))
$exportPath = Join-Path $dataRoot $snapshotName
if (Test-Path -LiteralPath $exportPath) {
  throw 'The new export path already exists. Refusing to overwrite it.'
}

$env:GCLOUD_PROJECT = $projectId
$firebaseArgs = @(
  'emulators:start',
  '--only', 'auth,firestore,functions',
  '--project', $projectId,
  "--export-on-exit=$exportPath"
)
if ($resolvedImportPath) {
  $firebaseArgs += "--import=$resolvedImportPath"
}

Write-Host "Project: $projectId"
Write-Host "Export destination (new path): $exportPath"
if ($resolvedImportPath) {
  Write-Host "Import source (read-only): $resolvedImportPath"
} else {
  Write-Host 'Starting a new empty local emulator state; no prior snapshot exists.'
}

Push-Location $repoRoot
try {
  & npx firebase @firebaseArgs
  $firebaseExitCode = $LASTEXITCODE
} finally {
  Pop-Location
}

if ($firebaseExitCode -ne 0) {
  exit $firebaseExitCode
}
