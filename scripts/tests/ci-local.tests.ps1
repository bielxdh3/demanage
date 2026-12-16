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
Assert-Succeeds { Assert-CiDependabotDockerNodeUpdatesGrouped $repoRoot } 'Dependabot Node image updates grouped across Dockerfiles'
if (-not (Get-Command Assert-CiPinnedDependencyReferences -ErrorAction SilentlyContinue)) {
  throw 'The local CI runner does not validate the grouped Docker and Go pins.'
}

Assert-Succeeds { Assert-CiPinnedDependencyReferences $repoRoot } 'grouped Docker and Go pins accepted'

$fixtureRoot = [System.IO.Path]::GetFullPath((Join-Path ([System.IO.Path]::GetTempPath()) "demanage-ci-pins-$([guid]::NewGuid().ToString('N'))"))
$tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar)
if (-not $fixtureRoot.StartsWith($tempRoot + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw 'Pin regression fixtures must remain under the system temp directory.'
}
$fixtureFiles = @('backend/Dockerfile', 'frontend/Dockerfile', 'docker-compose.yml', '.github/workflows/go.yml', '.github/dependabot.yml')
try {
  foreach ($relativePath in $fixtureFiles) {
    $source = Join-Path $repoRoot $relativePath
    $destination = Join-Path $fixtureRoot $relativePath
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
    Copy-Item -LiteralPath $source -Destination $destination
  }

  $dependabotFile = Join-Path $fixtureRoot '.github/dependabot.yml'
  $groupedDependabotConfig = Get-Content -LiteralPath $dependabotFile -Raw
  $splitDependabotConfig = @'
version: 2
updates:
  - package-ecosystem: "docker"
    directory: "/backend"
    schedule:
      interval: "weekly"
  - package-ecosystem: "docker"
    directory: "/frontend"
    schedule:
      interval: "weekly"
'@
  [System.IO.File]::WriteAllText($dependabotFile, $splitDependabotConfig)
  Assert-Throws { Assert-CiDependabotDockerNodeUpdatesGrouped $fixtureRoot } 'separate Dependabot Docker updates rejected'
  [System.IO.File]::WriteAllText($dependabotFile, $groupedDependabotConfig)

  $majorUpdatesMissing = $groupedDependabotConfig.Replace('          - "major"', '')
  [System.IO.File]::WriteAllText($dependabotFile, $majorUpdatesMissing)
  Assert-Throws { Assert-CiDependabotDockerNodeUpdatesGrouped $fixtureRoot } 'Docker major updates must be grouped across both files'
  [System.IO.File]::WriteAllText($dependabotFile, $groupedDependabotConfig)

  $fixtureSuffix = [guid]::NewGuid().ToString('N')
  $futureNodeImage = 'node:26.16.0-trixie-slim-fixture-' + $fixtureSuffix + '@sha256:' + ('a' * 64)
  $backendDockerfile = Join-Path $fixtureRoot 'backend/Dockerfile'
  $backendText = Get-Content -LiteralPath $backendDockerfile -Raw
  $frontendDockerfile = Join-Path $fixtureRoot 'frontend/Dockerfile'
  $frontendText = Get-Content -LiteralPath $frontendDockerfile -Raw
  $backendNodeMatch = [regex]::Match($backendText, '(?m)^FROM\s+(?<reference>node:\S+)')
  $frontendNodeMatch = [regex]::Match($frontendText, '(?m)^FROM\s+(?<reference>node:\S+)')
  if (-not $backendNodeMatch.Success -or -not $frontendNodeMatch.Success) { throw 'Node image references are missing from the upgrade fixture.' }
  $nodeImage = $backendNodeMatch.Groups['reference'].Value
  $frontendNodeImage = $frontendNodeMatch.Groups['reference'].Value
  $futureBackend = $backendText.Replace($nodeImage, $futureNodeImage)
  $futureFrontend = $frontendText.Replace($frontendNodeImage, $futureNodeImage)
  if ($futureBackend -ceq $backendText -or $futureFrontend -ceq $frontendText) { throw 'Node upgrade fixture was not changed.' }
  [System.IO.File]::WriteAllText($backendDockerfile, $futureBackend)
  [System.IO.File]::WriteAllText($frontendDockerfile, $futureFrontend)

  $composeFile = Join-Path $fixtureRoot 'docker-compose.yml'
  $composeText = Get-Content -LiteralPath $composeFile -Raw
  $futurePgAdminImage = 'dpage/pgadmin4:9.21.0-fixture-' + $fixtureSuffix + '@sha256:' + ('b' * 64)
  $pgAdminMatch = [regex]::Match($composeText, '(?m)^\s+image:\s*(?<reference>dpage/pgadmin4:\S+)')
  if (-not $pgAdminMatch.Success) { throw 'pgAdmin image reference is missing from the upgrade fixture.' }
  $pgAdminImage = $pgAdminMatch.Groups['reference'].Value
  $futureCompose = $composeText.Replace($pgAdminImage, $futurePgAdminImage)
  if ($futureCompose -ceq $composeText) { throw 'pgAdmin upgrade fixture was not changed.' }
  [System.IO.File]::WriteAllText($composeFile, $futureCompose)

  $goWorkflow = Join-Path $fixtureRoot '.github/workflows/go.yml'
  $goText = Get-Content -LiteralPath $goWorkflow -Raw
  $setupGoMatches = [regex]::Matches($goText, '(?m)^\s*-\s*uses:\s*(?<reference>actions/setup-go@\S+)')
  if ($setupGoMatches.Count -eq 0) { throw 'setup-go references are missing from the upgrade fixture.' }
  $setupGoReferences = @($setupGoMatches | ForEach-Object { $_.Groups['reference'].Value } | Select-Object -Unique)
  $setupGoMajors = @($setupGoReferences | ForEach-Object {
    $majorMatch = [regex]::Match($_, '^actions/setup-go@v(?<major>[1-9][0-9]*)$')
    if (-not $majorMatch.Success) { throw 'Cannot derive a major-version setup-go pin from the upgrade fixture.' }
    [int]$majorMatch.Groups['major'].Value
  })
  $futureSetupGoMajor = [int](($setupGoMajors | Measure-Object -Maximum).Maximum) + 1
  $futureSetupGoReference = "actions/setup-go@v$futureSetupGoMajor"
  $futureGo = $goText
  foreach ($setupGoReference in $setupGoReferences) {
    $futureGo = $futureGo.Replace($setupGoReference, $futureSetupGoReference)
  }
  if ($futureGo -ceq $goText) { throw 'setup-go upgrade fixture was not changed.' }
  [System.IO.File]::WriteAllText($goWorkflow, $futureGo)
  Assert-Succeeds { Assert-CiPinnedDependencyReferences $fixtureRoot } 'valid future Docker and Go pins accepted'

  $mismatchedFrontend = $futureFrontend.Replace($futureNodeImage, $nodeImage)
  if ($mismatchedFrontend -ceq $futureFrontend) { throw 'Node parity fixture was not changed.' }
  [System.IO.File]::WriteAllText($frontendDockerfile, $mismatchedFrontend)
  Assert-Throws { Assert-CiPinnedDependencyReferences $fixtureRoot } 'different Node image pins rejected'
  [System.IO.File]::WriteAllText($frontendDockerfile, $futureFrontend)

  $unpinnedNodeImage = 'node:26.16.0-trixie-slim'
  $unpinnedBackend = $futureBackend.Replace($futureNodeImage, $unpinnedNodeImage)
  $unpinnedFrontend = $futureFrontend.Replace($futureNodeImage, $unpinnedNodeImage)
  if ($unpinnedBackend -ceq $futureBackend -or $unpinnedFrontend -ceq $futureFrontend) { throw 'Node digest fixture was not changed.' }
  [System.IO.File]::WriteAllText($backendDockerfile, $unpinnedBackend)
  [System.IO.File]::WriteAllText($frontendDockerfile, $unpinnedFrontend)
  Assert-Throws { Assert-CiPinnedDependencyReferences $fixtureRoot } 'Node images without digests rejected'
  [System.IO.File]::WriteAllText($backendDockerfile, $futureBackend)
  [System.IO.File]::WriteAllText($frontendDockerfile, $futureFrontend)

  $unpinnedCompose = $futureCompose.Replace($futurePgAdminImage, 'dpage/pgadmin4:9.21.0')
  if ($unpinnedCompose -ceq $futureCompose) { throw 'pgAdmin digest fixture was not changed.' }
  [System.IO.File]::WriteAllText($composeFile, $unpinnedCompose)
  Assert-Throws { Assert-CiPinnedDependencyReferences $fixtureRoot } 'pgAdmin image without digest rejected'
  [System.IO.File]::WriteAllText($composeFile, $futureCompose)

  $unpinnedGo = $futureGo.Replace($futureSetupGoReference, 'actions/setup-go@main')
  if ($unpinnedGo -ceq $futureGo) { throw 'setup-go pin fixture was not changed.' }
  [System.IO.File]::WriteAllText($goWorkflow, $unpinnedGo)
  Assert-Throws { Assert-CiPinnedDependencyReferences $fixtureRoot } 'unpinned setup-go action rejected'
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
