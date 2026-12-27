# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

param(
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

function Get-FullPath([string]$Path) {
  return [System.IO.Path]::GetFullPath($Path).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)
}

if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
  throw '当前 Windows 用户未配置 LOCALAPPDATA。'
}

$workspace = Get-FullPath (Join-Path $PSScriptRoot '..')
$installDirectory = Get-FullPath (Join-Path $env:LOCALAPPDATA 'Boardx/dev-cli')
$statePath = Join-Path $installDirectory 'running.json'

function Get-InstalledManagedProcess($State) {
  if (-not $State -or [int]$State.ProcessId -le 0 -or [string]::IsNullOrWhiteSpace([string]$State.Token)) { return $null }
  $process = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$State.ProcessId)" -ErrorAction SilentlyContinue
  if (-not $process -or $process.Name -notin @('powershell.exe', 'pwsh.exe') -or [string]::IsNullOrWhiteSpace([string]$process.CommandLine)) { return $null }
  $runnerPath = Get-FullPath (Join-Path $installDirectory 'boardx-dev-runner.ps1')
  $hasToken = $process.CommandLine.IndexOf([string]$State.Token, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
  $hasRunner = $process.CommandLine.IndexOf($runnerPath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
  if (-not $hasToken -or -not $hasRunner) { return $null }
  return $process
}

function Update-UserPath([string]$InstallPath, [bool]$Add) {
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $entries = @()
  if (-not [string]::IsNullOrWhiteSpace($userPath)) { $entries = @($userPath -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) }
  if ($Add) {
    $present = $false
    foreach ($entry in $entries) {
      try { if ((Get-FullPath $entry) -eq $InstallPath) { $present = $true; break } } catch { }
    }
    if (-not $present) { $entries += $InstallPath }
  } else {
    $entries = @($entries | Where-Object {
      try { (Get-FullPath $_) -ne $InstallPath } catch { $true }
    })
  }
  [Environment]::SetEnvironmentVariable('Path', ($entries -join ';'), 'User')

  $currentEntries = @($env:Path -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  if ($Add) {
    $currentHasPath = $false
    foreach ($entry in $currentEntries) {
      try { if ((Get-FullPath $entry) -eq $InstallPath) { $currentHasPath = $true; break } } catch { }
    }
    if (-not $currentHasPath) { $env:Path = "$InstallPath;$env:Path" }
  } else {
    $env:Path = ($currentEntries | Where-Object {
      try { (Get-FullPath $_) -ne $InstallPath } catch { $true }
    }) -join ';'
  }

  try {
    if (-not ('Boardx.DevCli.EnvironmentBroadcast' -as [type])) {
      Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace Boardx.DevCli {
  public static class EnvironmentBroadcast {
    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint message, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);
  }
}
'@ -ErrorAction Stop
    }
    $broadcastResult = [UIntPtr]::Zero
    [void][Boardx.DevCli.EnvironmentBroadcast]::SendMessageTimeout([IntPtr]0xffff, 0x001a, [UIntPtr]::Zero, 'Environment', 2, 3000, [ref]$broadcastResult)
  } catch { }
}

$installerMutex = [System.Threading.Mutex]::new($false, 'Local\BoardxDevCli')
$installerLockTaken = $false
try {
  try {
    $installerLockTaken = $installerMutex.WaitOne([TimeSpan]::FromSeconds(15))
  } catch [System.Threading.AbandonedMutexException] {
    $installerLockTaken = $true
  }
  if (-not $installerLockTaken) { throw '另一个 boardx-dev 操作正在进行，请稍后重试。' }

if ($Uninstall) {
  if (Test-Path -LiteralPath $statePath -PathType Leaf) {
    try { $state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json }
    catch { throw "无法安全卸载：无法读取进程状态文件 $statePath。请先检查该文件。" }
    if (Get-InstalledManagedProcess $state) { throw 'Boardx 开发栈正由 boardx-dev 运行。请先运行 boardx-dev stop，再卸载 CLI。' }
  }

  Update-UserPath $installDirectory $false
  foreach ($fileName in @('boardx-dev.cmd', 'boardx-dev.ps1', 'boardx-dev-cli.ps1', 'boardx-dev-runner.ps1', 'config.json', 'running.json')) {
    $filePath = Join-Path $installDirectory $fileName
    if (Test-Path -LiteralPath $filePath -PathType Leaf) { Remove-Item -LiteralPath $filePath -Force }
  }
  Write-Host '已从当前用户 PATH 移除 boardx-dev 命令。运行日志保留在安装目录中。'
  return
}

$requiredFiles = @('package.json', 'src-tauri/tauri.conf.json', 'scripts/boardx-dev.ps1', 'scripts/boardx-dev-runner.ps1')
foreach ($relativePath in $requiredFiles) {
  if (-not (Test-Path -LiteralPath (Join-Path $workspace $relativePath) -PathType Leaf)) {
    throw "不是有效的 Boardx 工作区，缺少文件：$relativePath"
  }
}

if (Test-Path -LiteralPath $statePath -PathType Leaf) {
  try { $state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json }
  catch { throw "无法安全更新：无法读取进程状态文件 $statePath。请先检查该文件。" }
  if (Get-InstalledManagedProcess $state) { throw 'Boardx 开发栈当前由 boardx-dev 启动。请先运行 boardx-dev stop，再更新 CLI。' }
}

[void](New-Item -ItemType Directory -Path $installDirectory -Force)
Copy-Item -LiteralPath (Join-Path $workspace 'scripts/boardx-dev.ps1') -Destination (Join-Path $installDirectory 'boardx-dev-cli.ps1') -Force
Copy-Item -LiteralPath (Join-Path $workspace 'scripts/boardx-dev-runner.ps1') -Destination (Join-Path $installDirectory 'boardx-dev-runner.ps1') -Force

$configuration = [PSCustomObject]@{ Workspace = $workspace }
$configurationJson = ConvertTo-Json -InputObject $configuration -Depth 3
[System.IO.File]::WriteAllText((Join-Path $installDirectory 'config.json'), $configurationJson, [System.Text.UTF8Encoding]::new($false))

$commandShim = @'
@echo off
setlocal
for /f "tokens=2 delims=:" %%A in ('chcp') do set "_boardx_old_codepage=%%A"
chcp 65001 >nul
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%LOCALAPPDATA%\Boardx\dev-cli\boardx-dev-cli.ps1" %*
set "_boardx_exit_code=%ERRORLEVEL%"
if defined _boardx_old_codepage chcp %_boardx_old_codepage% >nul
exit /b %_boardx_exit_code%
'@
[System.IO.File]::WriteAllText((Join-Path $installDirectory 'boardx-dev.cmd'), $commandShim, [System.Text.Encoding]::ASCII)
Remove-Item -LiteralPath (Join-Path $installDirectory 'boardx-dev.ps1') -Force -ErrorAction SilentlyContinue

Update-UserPath $installDirectory $true

Write-Host "已安装 boardx-dev 并绑定工作区：$workspace"
Write-Host "当前用户 PATH 已包含：$installDirectory"
Write-Host '可运行 boardx-dev status、start、stop、restart 或 update。'
} finally {
  if ($installerLockTaken) { $installerMutex.ReleaseMutex() }
  $installerMutex.Dispose()
}
