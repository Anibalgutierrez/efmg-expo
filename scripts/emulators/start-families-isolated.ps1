param(
  [ValidateSet('admin', 'user')]
  [string]$Account = 'admin'
)

$ErrorActionPreference = 'Stop'

$projectId = 'demo-efmg-families-isolated'
$runId = [Guid]::NewGuid().ToString('N')
$emulatorPorts = @(
  @{ Name = 'Auth'; Port = 19099 },
  @{ Name = 'Firestore'; Port = 18080 },
  @{ Name = 'Functions'; Port = 5001 },
  @{ Name = 'Emulator Hub'; Port = 14400 }
)
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$firebaseConfigPath = Join-Path $repoRoot 'firebase.json'
$dataRoot = Join-Path $repoRoot 'emulator-data'
$projectDataRoot = Join-Path $dataRoot $projectId
$exportName = 'snapshot-{0}-{1}' -f `
  (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss'), `
  $runId.Substring(0, 8)
$exportPath = Join-Path $projectDataRoot $exportName
$stagingRoot = Join-Path $env:TEMP "efmg-families-isolated-$runId"
$stagingExportPath = Join-Path $stagingRoot $exportName
$runtimeFunctionsPath = Join-Path $stagingRoot 'functions'
$isolatedAppDataPath = Join-Path $stagingRoot 'appdata'
$temporaryConfigPath = Join-Path $repoRoot (
  '.firebase-emulators-families-{0}.json' -f $runId
)
$emulatorProcess = $null
$exportCopied = $false
$environmentNames = @(
  'GCLOUD_PROJECT',
  'GOOGLE_CLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'FIREBASE_PROJECT_ID',
  'FIRESTORE_EMULATOR_HOST',
  'FIREBASE_AUTH_EMULATOR_HOST',
  'FUNCTIONS_EMULATOR_HOST',
  'FIREBASE_DATABASE_EMULATOR_HOST',
  'FIREBASE_STORAGE_EMULATOR_HOST',
  'FIREBASE_FUNCTIONS_EMULATOR_HOST',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_APPLICATION_CREDENTIALS_JSON',
  'FIREBASE_CONFIG',
  'APPDATA'
)
$previousEnvironment = @{}

function Test-LocalPort([int]$Port) {
  $client = [System.Net.Sockets.TcpClient]::new()
  try {
    $connection = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
    if (-not $connection.AsyncWaitHandle.WaitOne(300)) {
      return $false
    }

    $client.EndConnect($connection)
    return $true
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

function Get-FunctionsProbeStatus {
  $uri = 'http://127.0.0.1:5001/demo-efmg-families-isolated/us-central1/resolveMyAccess'
  try {
    $response = Invoke-WebRequest `
      -Uri $uri `
      -Method Post `
      -ContentType 'application/json' `
      -Body '{"data":{}}' `
      -TimeoutSec 3 `
      -SkipHttpErrorCheck
    return [int]$response.StatusCode
  } catch {
    if ($_.Exception.Response) {
      return [int]$_.Exception.Response.StatusCode
    }

    return 0
  }
}

function ConvertTo-QuotedArgument([string]$Value) {
  return '"' + $Value.Replace('"', '\"') + '"'
}

function Complete-PersistentExport {
  if ($script:exportCopied) {
    return
  }

  $stagingMetadataPath = Join-Path $stagingExportPath 'firebase-export-metadata.json'
  if (-not (Test-Path -LiteralPath $stagingMetadataPath -PathType Leaf)) {
    throw "Firebase CLI did not complete its staged export at $stagingExportPath"
  }

  $metadata = Get-Content -LiteralPath $stagingMetadataPath -Raw | ConvertFrom-Json
  if (
    [string]::IsNullOrWhiteSpace([string]$metadata.auth.path) -or
    [string]::IsNullOrWhiteSpace([string]$metadata.firestore.path)
  ) {
    throw 'The staged export is missing Auth or Firestore metadata.'
  }

  $authPath = Join-Path $stagingExportPath $metadata.auth.path
  $firestorePath = Join-Path $stagingExportPath $metadata.firestore.path
  $accountsPath = Join-Path $authPath 'accounts.json'
  $firestoreMetadataPath = Join-Path $stagingExportPath $metadata.firestore.metadata_file
  if (
    -not (Test-Path -LiteralPath $accountsPath -PathType Leaf) -or
    -not (Test-Path -LiteralPath $firestoreMetadataPath -PathType Leaf)
  ) {
    throw 'The staged Auth or Firestore export is incomplete.'
  }

  if (Test-Path -LiteralPath $exportPath) {
    throw "Refusing to overwrite an existing persistent snapshot: $exportPath"
  }

  $sourceFiles = @(Get-ChildItem -LiteralPath $stagingExportPath -Recurse -File)
  if ($sourceFiles.Count -eq 0) {
    throw 'The staged export contains no files.'
  }

  New-Item -ItemType Directory -Path $exportPath | Out-Null
  Get-ChildItem -LiteralPath $stagingExportPath -Force |
    Copy-Item -Destination $exportPath -Recurse

  $destinationFiles = @(Get-ChildItem -LiteralPath $exportPath -Recurse -File)
  if ($sourceFiles.Count -ne $destinationFiles.Count) {
    throw 'Persistent snapshot copy has a file-count mismatch.'
  }

  $sourceHashes = @(
    $sourceFiles |
      ForEach-Object { (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash } |
      Sort-Object
  )
  $destinationHashes = @(
    $destinationFiles |
      ForEach-Object { (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash } |
      Sort-Object
  )
  if (@(Compare-Object -ReferenceObject $sourceHashes -DifferenceObject $destinationHashes).Count -gt 0) {
    throw 'Persistent snapshot SHA-256 checksums do not match the staged export.'
  }

  $accounts = Get-Content -LiteralPath (Join-Path $exportPath ($metadata.auth.path + '\accounts.json')) -Raw |
    ConvertFrom-Json
  $firestoreFiles = @(Get-ChildItem -LiteralPath (Join-Path $exportPath $metadata.firestore.path) -Recurse -File)
  if ($firestoreFiles.Count -eq 0) {
    throw 'Persistent Firestore export contains no data or metadata files.'
  }

  $script:exportCopied = $true
  Write-Host "Persistent snapshot created and verified: $exportPath"
  Write-Host "Preserved Auth accounts: $(@($accounts.users).Count); Firestore files: $($firestoreFiles.Count)."
}

try {
  foreach ($port in $emulatorPorts) {
    if (Test-LocalPort $port.Port) {
      throw "$($port.Name) target port 127.0.0.1:$($port.Port) is already in use. No process was modified or stopped."
    }
  }

  if (-not (Test-Path -LiteralPath $firebaseConfigPath -PathType Leaf)) {
    throw 'firebase.json was not found at the repository root.'
  }

  if (-not (Test-Path -LiteralPath $projectDataRoot -PathType Container)) {
    New-Item -ItemType Directory -Path $projectDataRoot | Out-Null
  }

  $unexpectedData = @(
    Get-ChildItem -LiteralPath $projectDataRoot -Force |
      Where-Object { $_.Name -notlike 'snapshot-*' }
  )
  if ($unexpectedData.Count -gt 0) {
    throw "Unexpected files exist in $projectDataRoot. Review them before starting; nothing was changed."
  }

  $snapshots = @(
    Get-ChildItem -LiteralPath $projectDataRoot -Directory -Filter 'snapshot-*' |
      Sort-Object Name -Descending
  )
  foreach ($snapshot in $snapshots) {
    $metadataPath = Join-Path $snapshot.FullName 'firebase-export-metadata.json'
    if (-not (Test-Path -LiteralPath $metadataPath -PathType Leaf)) {
      throw "Snapshot '$($snapshot.Name)' has no export metadata. Refusing to skip or overwrite it."
    }

    try {
      $metadata = Get-Content -LiteralPath $metadataPath -Raw | ConvertFrom-Json
    } catch {
      throw "Snapshot '$($snapshot.Name)' has invalid export metadata. No snapshot was changed."
    }

    if (
      [string]::IsNullOrWhiteSpace([string]$metadata.auth.path) -or
      [string]::IsNullOrWhiteSpace([string]$metadata.firestore.path)
    ) {
      throw "Snapshot '$($snapshot.Name)' has incomplete export metadata."
    }

    $authExportPath = Join-Path $snapshot.FullName $metadata.auth.path
    $firestoreExportPath = Join-Path $snapshot.FullName $metadata.firestore.path
    if (
      -not (Test-Path -LiteralPath $authExportPath -PathType Container) -or
      -not (Test-Path -LiteralPath $firestoreExportPath -PathType Container)
    ) {
      throw "Snapshot '$($snapshot.Name)' is incomplete. Refusing to import or overwrite it."
    }
  }

  if (Test-Path -LiteralPath $exportPath) {
    throw "Export destination already exists: $exportPath"
  }

  $importPath = $null
  if ($snapshots.Count -gt 0) {
    $importPath = $snapshots[0].FullName
  }

  $firebaseConfig = Get-Content -LiteralPath $firebaseConfigPath -Raw | ConvertFrom-Json
  if (-not $firebaseConfig.emulators) {
    throw 'firebase.json has no emulator configuration to derive from.'
  }
  if (-not $firebaseConfig.functions -or -not $firebaseConfig.firestore) {
    throw 'firebase.json must define the Functions and Firestore sources.'
  }

  $firebaseConfig.functions.source = [System.IO.Path]::GetRelativePath($repoRoot, $runtimeFunctionsPath)
  $firebaseConfig.firestore.rules = Join-Path $repoRoot $firebaseConfig.firestore.rules
  if ($firebaseConfig.firestore.indexes) {
    $firebaseConfig.firestore.indexes = Join-Path $repoRoot $firebaseConfig.firestore.indexes
  }
  $firebaseConfig.emulators.auth | Add-Member `
    -NotePropertyName host `
    -NotePropertyValue '127.0.0.1' `
    -Force
  $firebaseConfig.emulators.auth.port = 19099
  $firebaseConfig.emulators.firestore | Add-Member `
    -NotePropertyName host `
    -NotePropertyValue '127.0.0.1' `
    -Force
  $firebaseConfig.emulators.firestore.port = 18080
  $firebaseConfig.emulators | Add-Member `
    -NotePropertyName functions `
    -NotePropertyValue ([pscustomobject]@{ host = '127.0.0.1'; port = 5001 }) `
    -Force
  $firebaseConfig.emulators | Add-Member `
    -NotePropertyName hub `
    -NotePropertyValue ([pscustomobject]@{ host = '127.0.0.1'; port = 14400 }) `
    -Force
  $firebaseConfig.emulators.ui.enabled = $false
  $firebaseConfig | ConvertTo-Json -Depth 100 |
    Set-Content -LiteralPath $temporaryConfigPath -Encoding UTF8

  Push-Location $repoRoot
  try {
    & npm.cmd --prefix functions run build
    if ($LASTEXITCODE -ne 0) {
      throw "Functions build failed with exit code $LASTEXITCODE."
    }
  } finally {
    Pop-Location
  }

  if (Test-Path -LiteralPath $stagingRoot) {
    throw "Temporary run directory already exists: $stagingRoot"
  }
  if (-not (Test-Path -LiteralPath (Join-Path $repoRoot 'functions\lib\index.js') -PathType Leaf)) {
    throw 'The Functions build did not produce functions/lib/index.js.'
  }
  $functionsNodeModules = Join-Path $repoRoot 'functions\node_modules'
  if (-not (Test-Path -LiteralPath $functionsNodeModules -PathType Container)) {
    throw 'Functions dependencies are not installed; refusing to run an implicit install.'
  }

  New-Item -ItemType Directory -Path $stagingRoot | Out-Null
  New-Item -ItemType Directory -Path $runtimeFunctionsPath | Out-Null
  Copy-Item -LiteralPath (Join-Path $repoRoot 'functions\package.json') -Destination $runtimeFunctionsPath
  Copy-Item -LiteralPath (Join-Path $repoRoot 'functions\lib') -Destination $runtimeFunctionsPath -Recurse
  $packageLockPath = Join-Path $repoRoot 'functions\package-lock.json'
  if (Test-Path -LiteralPath $packageLockPath -PathType Leaf) {
    Copy-Item -LiteralPath $packageLockPath -Destination $runtimeFunctionsPath
  }
  New-Item -ItemType Junction `
    -Path (Join-Path $runtimeFunctionsPath 'node_modules') `
    -Target $functionsNodeModules | Out-Null
  New-Item -ItemType Directory -Path $isolatedAppDataPath | Out-Null

  foreach ($name in $environmentNames) {
    $item = Get-Item -Path "Env:$name" -ErrorAction SilentlyContinue
    if ($item) {
      $previousEnvironment[$name] = @{ Exists = $true; Value = $item.Value }
    } else {
      $previousEnvironment[$name] = @{ Exists = $false; Value = $null }
    }
  }

  $env:GCLOUD_PROJECT = $projectId
  $env:GOOGLE_CLOUD_PROJECT = $projectId
  $env:CLOUDSDK_CORE_PROJECT = $projectId
  $env:FIREBASE_PROJECT_ID = $projectId
  $env:FIRESTORE_EMULATOR_HOST = '127.0.0.1:18080'
  $env:FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:19099'
  $env:FUNCTIONS_EMULATOR_HOST = '127.0.0.1:5001'
  Remove-Item Env:FIREBASE_DATABASE_EMULATOR_HOST -ErrorAction SilentlyContinue
  Remove-Item Env:FIREBASE_STORAGE_EMULATOR_HOST -ErrorAction SilentlyContinue
  Remove-Item Env:FIREBASE_FUNCTIONS_EMULATOR_HOST -ErrorAction SilentlyContinue
  Remove-Item Env:GOOGLE_APPLICATION_CREDENTIALS -ErrorAction SilentlyContinue
  Remove-Item Env:GOOGLE_APPLICATION_CREDENTIALS_JSON -ErrorAction SilentlyContinue
  Remove-Item Env:FIREBASE_CONFIG -ErrorAction SilentlyContinue
  $env:APPDATA = $isolatedAppDataPath

  $nodePath = (Get-Command node.exe -ErrorAction Stop).Source
  $firebaseCliPath = Join-Path $repoRoot 'node_modules\firebase-tools\lib\bin\firebase.js'
  if (-not (Test-Path -LiteralPath $firebaseCliPath -PathType Leaf)) {
    throw 'The repository-local Firebase CLI entry point was not found.'
  }

  $arguments = @(
    $firebaseCliPath,
    'emulators:start',
    '--only',
    'auth,firestore,functions',
    '--project',
    $projectId,
    '--config',
    $temporaryConfigPath,
    "--export-on-exit=$stagingExportPath"
  )
  if ($importPath) {
    $arguments += "--import=$importPath"
  }

  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $nodePath
  $startInfo.Arguments = (($arguments | ForEach-Object {
    ConvertTo-QuotedArgument ([string]$_)
  }) -join ' ')
  $startInfo.WorkingDirectory = $env:TEMP
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $false
  $emulatorProcess = [System.Diagnostics.Process]::Start($startInfo)
  if (-not $emulatorProcess) {
    throw 'Firebase Emulator CLI process could not be started.'
  }

  Write-Host "Project: $projectId"
  Write-Host 'Only Auth, Firestore, and Functions are enabled.'
  Write-Host 'Auth:      http://127.0.0.1:19099'
  Write-Host 'Firestore: http://127.0.0.1:18080'
  Write-Host 'Functions: http://127.0.0.1:5001'
  Write-Host "New export destination: $exportPath"
  if ($importPath) {
    Write-Host "Importing latest isolated snapshot: $importPath"
  } else {
    Write-Host 'No isolated snapshot exists yet; starting a fresh local state.'
  }

  $deadline = (Get-Date).AddSeconds(120)
  $available = @{}
  while ((Get-Date) -lt $deadline -and -not $emulatorProcess.HasExited) {
    foreach ($port in $emulatorPorts | Where-Object { $_.Name -ne 'Emulator Hub' }) {
      if (-not $available.ContainsKey($port.Name) -and (Test-LocalPort $port.Port)) {
        $available[$port.Name] = $true
        Write-Host "$($port.Name) emulator is accepting connections on 127.0.0.1:$($port.Port)."
      }
    }

    if ($available.Count -eq 3) {
      break
    }
    Start-Sleep -Seconds 1
  }

  $missing = @(
    $emulatorPorts |
      Where-Object { $_.Name -ne 'Emulator Hub' -and -not $available.ContainsKey($_.Name) } |
      ForEach-Object { "$($_.Name) (127.0.0.1:$($_.Port))" }
  )
  if ($missing.Count -gt 0) {
    throw "Emulator startup check failed: unavailable services: $($missing -join ', ')."
  }

  $functionsReady = $false
  $functionsProbeStatus = 0
  $functionsDeadline = (Get-Date).AddSeconds(120)
  while ((Get-Date) -lt $functionsDeadline -and -not $emulatorProcess.HasExited) {
    $functionsProbeStatus = Get-FunctionsProbeStatus
    if ($functionsProbeStatus -eq 401 -or ($functionsProbeStatus -ge 200 -and $functionsProbeStatus -lt 300)) {
      $functionsReady = $true
      break
    }
    Start-Sleep -Seconds 1
  }

  if (-not $functionsReady) {
    throw "Functions startup check failed: resolveMyAccess was not available (HTTP $functionsProbeStatus)."
  }
  Write-Host 'Functions emulator loaded resolveMyAccess and passed its unauthenticated health check.'

  $bootstrapPath = Join-Path $repoRoot 'functions\scripts\bootstrap-families-isolated-admin.cjs'
  & $nodePath $bootstrapPath
  if ($LASTEXITCODE -ne 0) {
    throw "Test administrator initialization failed with exit code $LASTEXITCODE."
  }

  $familySeederPath = Join-Path $repoRoot 'functions\scripts\seed-family-emulator-fixture.cjs'
  & $nodePath $familySeederPath
  if ($LASTEXITCODE -ne 0) {
    throw "Test family account initialization failed with exit code $LASTEXITCODE."
  }

  $selectedEmail = if ($Account -eq 'admin') {
    'families.manager@efmg.test'
  } else {
    'families.user@efmg.test'
  }

  Write-Host ''
  Write-Host "Selected app identity: $Account ($selectedEmail)"
  Write-Host 'Both identities are initialized on every start; the selected identity is not a production-auth bypass.'
  Write-Host 'The app shows two local test-account buttons only for this demo project. Sign out from Perfil to switch accounts; no real Google credentials are needed.'
  Write-Host 'Local isolated emulators are running. Press Ctrl+C here to shut them down and export a new snapshot.'
  while (-not $emulatorProcess.HasExited) {
    Start-Sleep -Seconds 1
  }
  $emulatorProcess.WaitForExit()
} finally {
  if ($emulatorProcess -and -not $emulatorProcess.HasExited) {
    Write-Host 'Waiting for Firebase CLI to finish its shutdown and export before cleanup.'
    $emulatorProcess.WaitForExit()
  }

  $exportFailure = $null
  if ($emulatorProcess) {
    try {
      Complete-PersistentExport
    } catch {
      $exportFailure = $_.Exception.Message
      Write-Host "Persistent export failed: $exportFailure" -ForegroundColor Red
    }
  }

  foreach ($name in $environmentNames) {
    $saved = $previousEnvironment[$name]
    if ($saved -and $saved.Exists) {
      Set-Item -Path "Env:$name" -Value $saved.Value
    } elseif ($saved) {
      Remove-Item -Path "Env:$name" -ErrorAction SilentlyContinue
    }
  }

  if (Test-Path -LiteralPath $temporaryConfigPath -PathType Leaf) {
    Remove-Item -LiteralPath $temporaryConfigPath -Force
  }

  if ($exportCopied -or -not $emulatorProcess) {
    if (Test-Path -LiteralPath $stagingRoot -PathType Container) {
      Remove-Item -LiteralPath $stagingRoot -Recurse -Force
    }
  } elseif (Test-Path -LiteralPath $stagingRoot -PathType Container) {
    Write-Warning "Staged export retained for recovery at $stagingRoot"
  }

  if ($exportFailure) {
    throw $exportFailure
  }
}
