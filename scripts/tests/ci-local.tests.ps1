$ErrorActionPreference = 'Stop'
$runner = Join-Path (Split-Path -Parent $PSScriptRoot) 'ci-local.ps1'
. $runner

$passed = 0
function Assert-Throws([scriptblock]$Action, [string]$Case) {
  try {
    & $Action
  } catch {
    $script:passed++
    Write-Host "PASS: $Case"
    return
  }
  throw "Expected failure: $Case"
}

function Assert-Succeeds([scriptblock]$Action, [string]$Case) {
  & $Action
  $script:passed++
  Write-Host "PASS: $Case"
}

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$nodeImage = 'node:26.15.0-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818'
$pgAdminImage = 'dpage/pgadmin4:9.20.0@sha256:be5b963a2c81bef2aef121e88d0258842b9594f096d83eb95ab6b11f071e1077'
if (-not (Get-Command Assert-CiPinnedDependencyReferences -ErrorAction SilentlyContinue)) {
  throw 'The local CI runner does not validate the grouped Docker and Go pins.'
}

Assert-Succeeds { Assert-CiPinnedDependencyReferences $repoRoot } 'grouped Docker and Go pins accepted'

$fixtureRoot = [System.IO.Path]::GetFullPath((Join-Path ([System.IO.Path]::GetTempPath()) "demanage-ci-pins-$([guid]::NewGuid().ToString('N'))"))
$tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar)
if (-not $fixtureRoot.StartsWith($tempRoot + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw 'Pin regression fixtures must remain under the system temp directory.'
}
$fixtureFiles = @('backend/Dockerfile', 'frontend/Dockerfile', 'docker-compose.yml', '.github/workflows/go.yml')
try {
  foreach ($relativePath in $fixtureFiles) {
    $source = Join-Path $repoRoot $relativePath
    $destination = Join-Path $fixtureRoot $relativePath
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
    Copy-Item -LiteralPath $source -Destination $destination
  }

  $backendDockerfile = Join-Path $fixtureRoot 'backend/Dockerfile'
  $backendText = Get-Content -LiteralPath $backendDockerfile -Raw
  $olderNodeImage = 'node:26.13.1-trixie-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc'
  $mutatedBackend = $backendText.Replace($nodeImage, $olderNodeImage)
  if ($mutatedBackend -ceq $backendText) { throw 'Node pin regression fixture was not changed.' }
  [System.IO.File]::WriteAllText($backendDockerfile, $mutatedBackend)
  Assert-Throws { Assert-CiPinnedDependencyReferences $fixtureRoot } 'older backend Node image rejected'
  [System.IO.File]::WriteAllText($backendDockerfile, $backendText)

  $frontendDockerfile = Join-Path $fixtureRoot 'frontend/Dockerfile'
  $frontendText = Get-Content -LiteralPath $frontendDockerfile -Raw
  $mutatedFrontend = $frontendText.Replace($nodeImage, $olderNodeImage)
  if ($mutatedFrontend -ceq $frontendText) { throw 'Frontend Node pin regression fixture was not changed.' }
  [System.IO.File]::WriteAllText($frontendDockerfile, $mutatedFrontend)
  Assert-Throws { Assert-CiPinnedDependencyReferences $fixtureRoot } 'older frontend Node image rejected'
  [System.IO.File]::WriteAllText($frontendDockerfile, $frontendText)

  $composeFile = Join-Path $fixtureRoot 'docker-compose.yml'
  $composeText = Get-Content -LiteralPath $composeFile -Raw
  $olderPgAdminImage = 'dpage/pgadmin4:9.19.0@sha256:3591b3d02910dcd817dec6fcaa681c278ba6966945283dd0ea0042731c330c83'
  $mutatedCompose = $composeText.Replace($pgAdminImage, $olderPgAdminImage)
  if ($mutatedCompose -ceq $composeText) { throw 'pgAdmin pin regression fixture was not changed.' }
  [System.IO.File]::WriteAllText($composeFile, $mutatedCompose)
  Assert-Throws { Assert-CiPinnedDependencyReferences $fixtureRoot } 'older pgAdmin image rejected'
  [System.IO.File]::WriteAllText($composeFile, $composeText)

  $goWorkflow = Join-Path $fixtureRoot '.github/workflows/go.yml'
  $goText = Get-Content -LiteralPath $goWorkflow -Raw
  $mutatedGo = $goText.Replace('actions/setup-go@v7', 'actions/setup-go@v6')
  if ($mutatedGo -ceq $goText) { throw 'setup-go pin regression fixture was not changed.' }
  [System.IO.File]::WriteAllText($goWorkflow, $mutatedGo)
  Assert-Throws { Assert-CiPinnedDependencyReferences $fixtureRoot } 'old setup-go action rejected'
} finally {
  if (Test-Path -LiteralPath $fixtureRoot) { Remove-Item -LiteralPath $fixtureRoot -Recurse -Force }
}

$suffix = '0123456789abcdef0123456789abcdef'
$password = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
$db = "postgresql://ci_runner:$password@127.0.0.1:54327/demanage_ci_$($suffix)?schema=public"
$shadow = "postgresql://ci_runner:$password@127.0.0.1:54327/demanage_ci_shadow_$($suffix)?schema=public"

Assert-Succeeds { Assert-CiDisposableEndpoints $db $shadow $suffix 54327 } 'generated disposable DBs accepted'
Assert-Throws { Assert-CiDisposableEndpoints $db '' $suffix 54327 } 'missing shadow refused'
Assert-Throws { Assert-CiDisposableEndpoints $db $db $suffix 54327 } 'same DB for main/shadow refused'
Assert-Throws { Assert-CiDisposableEndpoints 'postgresql://user:pw@prod.example.com:5432/demanage' $shadow $suffix 54327 } 'production host refused'
Assert-Throws { Assert-CiDisposableEndpoints 'postgresql://user:pw@127.0.0.1:54327/demanage?schema=public' $shadow $suffix 54327 } 'non-disposable DB refused'
Assert-Throws { Assert-CiDisposableEndpoints $db ($shadow.Replace($suffix, 'ffffffffffffffffffffffffffffffff')) $suffix 54327 } 'another session shadow refused'

$originalDb = [Environment]::GetEnvironmentVariable('DATABASE_URL', 'Process')
$originalShadow = [Environment]::GetEnvironmentVariable('SHADOW_DATABASE_URL', 'Process')
try {
  [Environment]::SetEnvironmentVariable('DATABASE_URL', 'postgresql://user:pw@prod.example.com/prod', 'Process')
  [Environment]::SetEnvironmentVariable('SHADOW_DATABASE_URL', $null, 'Process')
  Assert-Throws { Assert-NoInheritedDatabaseUrls } 'inherited production URL refused'
  [Environment]::SetEnvironmentVariable('DATABASE_URL', $null, 'Process')
  [Environment]::SetEnvironmentVariable('SHADOW_DATABASE_URL', $shadow, 'Process')
  Assert-Throws { Assert-NoInheritedDatabaseUrls } 'inherited shadow URL refused'
  [Environment]::SetEnvironmentVariable('SHADOW_DATABASE_URL', $null, 'Process')
  Assert-Succeeds { Assert-NoInheritedDatabaseUrls } 'clean environment accepted'

  # Test the real runner process fail-closed exit status with zero Docker interaction.
  [Environment]::SetEnvironmentVariable('DATABASE_URL', 'postgresql://user:pw@prod.example.com/prod', 'Process')
  $ErrorActionPreference = 'Continue'
  & powershell -NoProfile -ExecutionPolicy Bypass -File $runner -GuardOnly *> $null
  $ErrorActionPreference = 'Stop'
  if ($LASTEXITCODE -eq 0) { throw 'Runner unexpectedly accepted inherited DATABASE_URL' }
  $passed++
  Write-Host 'PASS: runner process exits nonzero on unsafe environment'
} finally {
  [Environment]::SetEnvironmentVariable('DATABASE_URL', $originalDb, 'Process')
  [Environment]::SetEnvironmentVariable('SHADOW_DATABASE_URL', $originalShadow, 'Process')
}

$logs = Join-Path ([System.IO.Path]::GetTempPath()) "demanage-ci-guard-tests-$([guid]::NewGuid().ToString('N'))"
try {
  New-Item -ItemType Directory -Path $logs -Force | Out-Null
  $fixture = Join-Path $logs 'intentionally-failing-unit.cjs'
  [System.IO.File]::WriteAllText($fixture, "const test = require('node:test'); test('intentional red fixture', () => { throw new Error('expected failure'); });")
  Assert-Throws {
    Invoke-CiStep -Name 'expected-failing-unit' -Executable 'node' -Arguments @('--test', $fixture) -WorkingDirectory $PSScriptRoot -LogDirectory $logs
  } 'failing Node unit test propagates nonzero exit'
  $resultLog = Join-Path $logs 'expected-failing-unit.log'
  if (-not (Test-Path $resultLog)) { throw 'Failing command did not retain its log' }
  $logText = Get-Content -LiteralPath $resultLog -Raw
  if ($logText -notmatch 'intentional red fixture' -or $logText -notmatch 'Exit code: 1') {
    throw 'The expected failing Node unit test was not logged with exit code 1.'
  }
  $passed++
  Write-Host 'PASS: failing unit test writes a nonzero log'
} finally {
  if (Test-Path $logs) { Remove-Item -LiteralPath $logs -Recurse -Force }
}

Write-Host "All $passed local CI guard tests passed."
