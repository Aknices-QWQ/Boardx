# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'Boardx\temporal'
$cli = Join-Path $root '1.10.2\temporal.exe'
$worker = Join-Path $PSScriptRoot '..\apps\temporal-worker\target\debug\forge-temporal-worker.exe'
$null = New-Item -ItemType Directory -Force -Path $root

function Test-BoardxPort([int]$Port) {
  $socket = New-Object Net.Sockets.TcpClient
  try {
    $socket.Connect('127.0.0.1', $Port)
    return $true
  } catch { return $false } finally { $socket.Dispose() }
}

function Start-BoardxService($Executable, $Arguments, $Name, $Port) {
  $process = Start-Process -FilePath $Executable -ArgumentList $Arguments -WorkingDirectory $root -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput "$root\$Name.log" -RedirectStandardError "$root\$Name.err.log"
  $deadline = (Get-Date).AddSeconds(35)
  while (!(Test-BoardxPort $Port)) {
    if ($process.HasExited -or (Get-Date) -gt $deadline) { throw "Check $root\$Name.err.log and $root\$Name.log" }
    Start-Sleep -Milliseconds 400
  }
}

if (!(Test-BoardxPort 7233)) {
  if (!(Test-Path $cli)) { $cli = (Get-Command temporal.exe).Source }
  Start-BoardxService $cli 'server start-dev --ip 127.0.0.1 --db-filename boardx.db --headless' 'server' 7233
}
if (!(Test-BoardxPort 4181)) {
  & cargo.exe build --manifest-path "$PSScriptRoot\..\apps\temporal-worker\Cargo.toml"
  if ($LASTEXITCODE) { throw 'Worker build failed' }
  Start-BoardxService $worker ' ' 'worker' 4181
}
$health = Invoke-RestMethod http://127.0.0.1:4181/health -TimeoutSec 5
if ($health.runtime -ne 'temporal' -or $health.status -ne 'ready') { throw 'Unexpected service on port 4181' }
Write-Host 'Boardx Temporal ready (7233, 4181)'
