# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }

$banner = @'
BBBB   OOO   A   RRRR  DDDD   X X
B   B O   O A A  R   R D   D   X
BBBB  O   O AAA  RRRR  D   D   X
B   B O   O A A  R R   D   D  X X
BBBB   OOO  A A  R  RR DDDD  X   X
'@
Write-Host $banner.Trim() -ForegroundColor Cyan

function Get-FullPath([string]$Path) {
  return [System.IO.Path]::GetFullPath($Path).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)
}

function Read-ManagedState([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  try {
    return Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
  } catch {
    throw "CLI 的进程状态文件无法读取：$Path。请先检查或移走该状态文件。"
  }
}

function Write-ManagedState($State, [string]$Path) {
  $temporaryPath = "${Path}.tmp"
  $json = ConvertTo-Json -InputObject $State -Depth 5
  [System.IO.File]::WriteAllText($temporaryPath, $json, [System.Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath $temporaryPath -Destination $Path -Force
}

function Get-ProcessById([int]$ProcessId) {
  return Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction SilentlyContinue
}

function Get-ManagedProcess($State, [string]$Workspace, [string]$RunnerPath) {
  if (-not $State) { return $null }
  if ([string]::IsNullOrWhiteSpace([string]$State.Token) -or [int]$State.ProcessId -le 0) { return $null }
  try {
    if ((Get-FullPath ([string]$State.Workspace)) -ne $Workspace) { return $null }
  } catch { return $null }

  $process = Get-ProcessById ([int]$State.ProcessId)
  if (-not $process -or [string]::IsNullOrWhiteSpace([string]$process.CommandLine)) { return $null }
  if ($process.Name -notin @('powershell.exe', 'pwsh.exe')) { return $null }
  if ($process.CommandLine.IndexOf([string]$State.Token, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { return $null }
  if ($process.CommandLine.IndexOf($RunnerPath, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { return $null }

  return $process
}

function Test-ListeningPort([int]$Port) {
  try {
    return [bool](Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop | Select-Object -First 1)
  } catch {
    return $false
  }
}

function Get-ExternalState([string]$Workspace) {
  $appPath = Get-FullPath (Join-Path $Workspace 'src-tauri/target/debug/app.exe')
  $app = Get-CimInstance Win32_Process -Filter "Name = 'app.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $_.ExecutablePath -and (Get-FullPath $_.ExecutablePath) -eq $appPath
  } | Select-Object -First 1
  if ($app) { return '检测到此工作区的 Tauri 窗口进程' }
  if (Test-ListeningPort 1420) { return '开发端口 1420 已被占用' }
  return $null
}

function Remove-ManagedState([string]$Path) {
  if (Test-Path -LiteralPath $Path -PathType Leaf) { Remove-Item -LiteralPath $Path -Force }
}

function Show-Status([string]$Workspace, $State, [string]$StatePath, [string]$RunnerPath) {
  $managedProcess = Get-ManagedProcess $State $Workspace $RunnerPath
  Write-Host "工作区：$Workspace"
  if ($managedProcess) {
    Write-Host "状态：由 boardx-dev 启动（PID $($State.ProcessId)）" -ForegroundColor Green
    Write-Host "日志：$($State.StdoutLog)"
    return
  }

  if ($State) { Remove-ManagedState $StatePath }
  $externalReason = Get-ExternalState $Workspace
  if ($externalReason) {
    Write-Host "状态：外部运行（$externalReason）；CLI 不会停止该实例" -ForegroundColor Yellow
  } else {
    Write-Host '状态：已停止'
  }
}

function Test-DevEnvironment([string]$Workspace, [string]$RunnerPath) {
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    Write-Host '未找到 npm。请安装 Node.js 并确保 npm 在 PATH 中。' -ForegroundColor Red
    return $false
  }
  $hasPackageFile = Test-Path -LiteralPath (Join-Path $Workspace 'package.json') -PathType Leaf
  $hasTauriConfig = Test-Path -LiteralPath (Join-Path $Workspace 'src-tauri/tauri.conf.json') -PathType Leaf
  if (-not $hasPackageFile -or -not $hasTauriConfig -or -not (Test-Path -LiteralPath $RunnerPath -PathType Leaf)) {
    Write-Host "绑定的工作区缺少 Boardx 启动文件：$Workspace" -ForegroundColor Red
    return $false
  }
  $rootDependenciesInstalled = Test-Path -LiteralPath (Join-Path $Workspace 'node_modules') -PathType Container
  $runtimeDependenciesInstalled = Test-Path -LiteralPath (Join-Path $Workspace 'apps/pi-runtime/node_modules') -PathType Container
  if (-not $rootDependenciesInstalled -or -not $runtimeDependenciesInstalled) {
    Write-Host '开发依赖尚未安装。请先在仓库根目录和 apps/pi-runtime 目录安装依赖。' -ForegroundColor Red
    return $false
  }
  return $true
}

function Start-ManagedStack([string]$Workspace, $State, [string]$StatePath, [string]$RunnerPath, [string]$LogsPath, [switch]$WaitForReady) {
  $managedProcess = Get-ManagedProcess $State $Workspace $RunnerPath
  if ($managedProcess) {
    Write-Host "Boardx 开发栈已经由 boardx-dev 运行（PID $($State.ProcessId)）。"
    return 0
  }

  if ($State) { Remove-ManagedState $StatePath }
  $externalReason = Get-ExternalState $Workspace
  if ($externalReason) {
    Write-Host "未启动：$externalReason。为避免重复实例，boardx-dev 不会启动开发栈。" -ForegroundColor Yellow
    return 3
  }
  if (-not (Test-DevEnvironment $Workspace $RunnerPath)) { return 2 }

  $powerShellHost = Get-Command powershell.exe -ErrorAction SilentlyContinue
  if (-not $powerShellHost) { $powerShellHost = Get-Command pwsh.exe -ErrorAction SilentlyContinue }
  if (-not $powerShellHost) {
    Write-Host '未找到 Windows PowerShell 或 PowerShell 7。' -ForegroundColor Red
    return 2
  }

  [void](New-Item -ItemType Directory -Path $LogsPath -Force)
  $token = [Guid]::NewGuid().ToString('N')
  $timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $stdoutLog = Join-Path $LogsPath "boardx-dev-$timestamp-$($token.Substring(0, 8)).out.log"
  $stderrLog = Join-Path $LogsPath "boardx-dev-$timestamp-$($token.Substring(0, 8)).err.log"
  $quotedRunner = '"' + $RunnerPath + '"'
  $quotedWorkspace = '"' + $Workspace + '"'
  $arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $quotedRunner -Workspace $quotedWorkspace -Token $token"

  $process = $null
  $stateRegistered = $false
  try {
    $process = Start-Process -FilePath $powerShellHost.Source -ArgumentList $arguments -WorkingDirectory $Workspace `
      -WindowStyle Hidden -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog -PassThru
    Start-Sleep -Milliseconds 1200
    $process.Refresh()
    if ($process.HasExited) { throw '开发栈启动进程已退出。' }

    $processInfo = Get-ProcessById $process.Id
    $hasManagedToken = $processInfo -and $processInfo.CommandLine.IndexOf($token, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
    $hasRunnerPath = $processInfo -and $processInfo.CommandLine.IndexOf($RunnerPath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
    if (-not $hasManagedToken -or -not $hasRunnerPath) {
      $taskkill = Join-Path $env:SystemRoot 'System32/taskkill.exe'
      if (Test-Path -LiteralPath $taskkill) { & $taskkill /PID $process.Id /T /F | Out-Null }
      Write-Host '无法核实开发进程身份，已取消登记。' -ForegroundColor Red
      return 1
    }

    $stateToSave = [PSCustomObject]@{
      ProcessId = $process.Id
      Token = $token
      Workspace = $Workspace
      StdoutLog = $stdoutLog
      StderrLog = $stderrLog
    }
    Write-ManagedState $stateToSave $StatePath
    $stateRegistered = $true
    Write-Host "标准输出：$stdoutLog"
    Write-Host "错误输出：$stderrLog"
    if ($WaitForReady) {
      Wait-BoardxReady $Workspace $process
      Write-Host '更新成功，Vite、Boardx 桌面窗口和新 Pi Runtime 已就绪。' -ForegroundColor Green
    } else {
      Write-Host "Boardx 开发栈已启动（PID $($process.Id)）。"
    }
    return 0
  } catch {
    Write-Host "启动 Boardx 开发栈失败：$($_.Exception.Message)" -ForegroundColor Red
    if ($WaitForReady) {
      foreach ($log in @($stdoutLog, $stderrLog)) {
        Write-Host "日志：$log"
        Get-Content -LiteralPath $log -Tail 20 -Encoding UTF8 -ErrorAction SilentlyContinue | Out-Host
      }
    }
    if ($stateRegistered) {
      [void](Stop-ManagedStack $Workspace $stateToSave $StatePath $RunnerPath)
    } elseif ($process -and -not $process.HasExited) {
      $taskkill = Join-Path $env:SystemRoot 'System32/taskkill.exe'
      if (Test-Path -LiteralPath $taskkill) { & $taskkill /PID $process.Id /T /F | Out-Null }
    }
    return 1
  }
}

function Stop-ManagedStack([string]$Workspace, $State, [string]$StatePath, [string]$RunnerPath) {
  $managedProcess = Get-ManagedProcess $State $Workspace $RunnerPath
  if (-not $managedProcess) {
    if ($State) { Remove-ManagedState $StatePath }
    $externalReason = Get-ExternalState $Workspace
    if ($externalReason) {
      Write-Host "Boardx 正由外部进程运行（$externalReason）；出于安全考虑不执行停止。" -ForegroundColor Yellow
      return 3
    }
    Write-Host 'Boardx 开发栈已经停止。'
    return 0
  }

  $taskkill = Join-Path $env:SystemRoot 'System32/taskkill.exe'
  if (-not (Test-Path -LiteralPath $taskkill -PathType Leaf)) {
    Write-Host '找不到 taskkill.exe，无法安全停止由 CLI 启动的进程树。' -ForegroundColor Red
    return 1
  }
  & $taskkill /PID $managedProcess.ProcessId /T /F | Out-Null
  $taskkillExitCode = $LASTEXITCODE
  try {
    $processHandle = Get-Process -Id $managedProcess.ProcessId -ErrorAction SilentlyContinue
    if ($processHandle) { [void]$processHandle.WaitForExit(10000) }
  } catch { }

  $remaining = Get-ProcessById ([int]$managedProcess.ProcessId)
  $hasRemainingToken = $remaining -and $remaining.CommandLine -and
    $remaining.CommandLine.IndexOf([string]$State.Token, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and
    $remaining.CommandLine.IndexOf($RunnerPath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
  if ($hasRemainingToken) {
    Write-Host "无法停止 CLI 管理的进程树（taskkill 退出码 $taskkillExitCode）；状态记录已保留。" -ForegroundColor Red
    return 1
  }
  Remove-ManagedState $StatePath
  Write-Host 'Boardx 开发栈已停止。'
  return 0
}

function Test-RunnerChild([int]$ProcessId, $Runner) {
  # Reject unrelated instances, even if they appeared while this build was running.
  for ($depth = 0; $depth -lt 32; $depth++) {
    $child = Get-ProcessById $ProcessId
    if (-not $child -or $child.CreationDate -lt $Runner.StartTime) { return $false }
    if ($child.ParentProcessId -eq $Runner.Id) { return $true }
    $ProcessId = $child.ParentProcessId
  }
  return $false
}

function Test-ViteReady($Runner) {
  $listener = Get-NetTCPConnection -LocalPort 1420 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $listener -or -not (Test-RunnerChild $listener.OwningProcess $Runner)) { return $false }
  $request = [System.Net.WebRequest]::Create('http://127.0.0.1:1420/@vite/client')
  $request.Proxy = $null
  $request.Timeout = 2000
  try {
    $response = $request.GetResponse()
    try { return $response.StatusCode -eq 200 -and $response.ContentType -match 'javascript' }
    finally { $response.Close() }
  } catch [System.Net.WebException] { return $false }
}

function Get-WorkspacePiRuntime([string]$Workspace) {
  $owners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object {
    $_.LocalPort -eq 4180 -and $_.LocalAddress -in @('127.0.0.1', '0.0.0.0', '::')
  } | Select-Object -ExpandProperty OwningProcess -Unique)
  if ($owners.Count -eq 0) { return $null }
  if ($owners.Count -ne 1) { throw '端口 4180 有多个监听进程，无法确认 Pi Runtime 归属。' }

  # Match the actual tsx server, including an orphan from an earlier Tauri window.
  $server = Get-ProcessById $owners[0]
  $preflight = Get-FullPath (Join-Path $Workspace 'apps/pi-runtime/node_modules/tsx/dist/preflight.cjs')
  $command = ([string]$server.CommandLine).Replace('/', '\')
  if ($server.Name -ne 'node.exe' -or $command -notmatch ('\s--require\s+"?' + [regex]::Escape($preflight) + '"?\s') -or
      $command -notmatch '\s"?src\\server\.ts"?\s*$') {
    throw "端口 4180 被其他服务占用或无法核实为本工作区的 Pi Runtime（PID $($owners[0])）。请先检查该进程。"
  }
  return $server
}

function Stop-PreviousPiRuntime([string]$Workspace, $Previous) {
  # The managed tree may already have taken Pi down. Never stop a new listener.
  $current = Get-WorkspacePiRuntime $Workspace
  if (-not $current) { return }
  if (-not $Previous -or $current.ProcessId -ne $Previous.ProcessId -or $current.CreationDate -ne $Previous.CreationDate) {
    throw '更新期间端口 4180 的进程已更换，请检查 Pi Runtime 后重试。'
  }
  $process = Get-Process -Id $current.ProcessId -ErrorAction Stop
  try {
    # Hold the handle while checking the start time to guard against PID reuse.
    [void]$process.Handle
    if ([Math]::Abs(($process.StartTime - $current.CreationDate).TotalMilliseconds) -ge 1) {
      throw 'Pi Runtime 进程身份已变化，已取消重启。'
    }
    Write-Host "停止旧 Pi Runtime（PID $($process.Id)）..."
    $process.Kill()
    if (-not $process.WaitForExit(10000)) { throw '等待旧 Pi Runtime 退出超时。' }
  } finally { $process.Dispose() }
}

function Test-PiRuntimeHealth {
  $request = [System.Net.WebRequest]::Create('http://127.0.0.1:4180/health')
  $request.Proxy = $null
  $request.AllowAutoRedirect = $false
  $request.Timeout = 2000
  $request.ReadWriteTimeout = 2000
  try {
    $response = $request.GetResponse()
    try {
      $reader = [System.IO.StreamReader]::new($response.GetResponseStream())
      try { $health = $reader.ReadToEnd() | ConvertFrom-Json }
      finally { $reader.Dispose() }
      return $response.StatusCode -eq 200 -and $health.runtime -eq 'pi' -and $health.status -eq 'ready'
    } finally { $response.Close() }
  } catch { return $false }
}

function Test-PiRuntimeReady([string]$Workspace, $Runner) {
  $server = Get-WorkspacePiRuntime $Workspace
  if (-not $server) { return $false }
  if (-not (Test-RunnerChild $server.ProcessId $Runner)) { throw '4180 端口的 Pi Runtime 不属于本次启动的开发栈。' }
  if (-not (Test-PiRuntimeHealth)) { return $false }
  Write-Host "Pi Runtime 已就绪（PID $($server.ProcessId)）。"
  return $true
}

function Wait-BoardxReady([string]$Workspace, $Runner) {
  $appPath = Get-FullPath (Join-Path $Workspace 'src-tauri/target/debug/app.exe')
  $timer = [System.Diagnostics.Stopwatch]::StartNew()
  while ($timer.Elapsed.TotalMinutes -lt 3) {
    if ($Runner.HasExited) { throw "启动进程已退出，退出码 $($Runner.ExitCode)。" }
    $app = Get-Process -Name app -ErrorAction SilentlyContinue | Where-Object {
      $_.Path -eq $appPath -and $_.MainWindowHandle -ne [IntPtr]::Zero -and (Test-RunnerChild $_.Id $Runner)
    } | Select-Object -First 1
    if ($app -and (Test-ViteReady $Runner) -and (Test-PiRuntimeReady $Workspace $Runner) -and
        -not $app.HasExited -and -not $Runner.HasExited) { return }
    Start-Sleep -Milliseconds 500
  }
  throw '等待 Vite、Boardx 桌面窗口和 Pi Runtime 就绪超时（3 分钟）。'
}

function Invoke-UpdateBuild([string]$Stage, [string]$Command, [string]$LogPath) {
  Write-Host "$Stage ... 日志：$LogPath"
  # Merge native stderr before Windows PowerShell can treat compiler warnings as terminating errors.
  & $env:ComSpec /d /c "$Command 2>&1" | Tee-Object -FilePath $LogPath | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "$Stage 失败，退出码 $LASTEXITCODE。日志：$LogPath" }
}

function Update-ManagedStack([string]$Workspace, $State, [string]$StatePath, [string]$RunnerPath, [string]$LogsPath) {
  Write-Host "[1/4] 检查开发环境：$Workspace"
  if (-not (Get-ManagedProcess $State $Workspace $RunnerPath)) {
    $externalReason = Get-ExternalState $Workspace
    if ($externalReason) {
      Write-Host "无法更新：$externalReason。请先关闭外部实例。" -ForegroundColor Yellow
      return 3
    }
  }
  if (-not (Test-DevEnvironment $Workspace $RunnerPath)) { return 2 }
  foreach ($tool in @('node.exe', 'npm.cmd', 'rustc.exe', 'cargo.exe')) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
      Write-Host "未找到 $tool，请检查开发工具和 PATH。" -ForegroundColor Red
      return 2
    }
  }
  foreach ($file in @('src-tauri/Cargo.toml', 'node_modules/.bin/tauri.cmd', 'node_modules/.bin/tsc.cmd', 'node_modules/.bin/vite.cmd', 'apps/pi-runtime/node_modules/tsx/dist/cli.mjs')) {
    if (-not (Test-Path -LiteralPath (Join-Path $Workspace $file) -PathType Leaf)) {
      Write-Host "工作区缺少 $file，请检查源码和开发依赖。" -ForegroundColor Red
      return 2
    }
  }

  [void](New-Item -ItemType Directory -Path $LogsPath -Force)
  $logBase = Join-Path $LogsPath "update-$(Get-Date -Format 'yyyyMMdd-HHmmss-fff')"
  Push-Location -LiteralPath $Workspace
  try {
    Invoke-UpdateBuild '[2/4] 编译前端' 'npm.cmd run build' "$logBase.frontend.log"
    $previousPi = Get-WorkspacePiRuntime $Workspace
    if ($previousPi -and -not (Test-PiRuntimeHealth)) {
      throw '无法通过 4180 端口的 /health 确认旧 Pi Runtime，请检查服务后重试。'
    }
    $stopCode = Stop-ManagedStack $Workspace $State $StatePath $RunnerPath
    if ($stopCode -ne 0) { return $stopCode }
    # tauri dev can keep watching after a compiler error. Check its debug profile synchronously first.
    Invoke-UpdateBuild '[3/4] 编译 Rust/Tauri' 'cargo.exe build --manifest-path src-tauri/Cargo.toml --no-default-features' "$logBase.rust.log"
    Write-Host '[4/4] 同步重启 Pi Runtime，等待 Vite、桌面窗口和 Pi 就绪 ...'
    Stop-PreviousPiRuntime $Workspace $previousPi
    return Start-ManagedStack $Workspace $null $StatePath $RunnerPath $LogsPath -WaitForReady
  } finally { Pop-Location }
}

$commands = @('status', 'start', 'stop', 'restart', 'update')
$usage = "用法：boardx-dev [$($commands -join '|')]"
$commandName = 'help'
if ($args.Count -gt 0) { $commandName = ([string]$args[0]).ToLowerInvariant() }
if ($args.Count -gt 1) {
  Write-Host '每次调用只接受一个子命令。' -ForegroundColor Red
  Write-Host $usage
  exit 2
}

if ($commandName -in @('help', '--help', '-h')) {
  Write-Host $usage
  Write-Host '  status   查看绑定工作区的开发栈状态'
  Write-Host '  start    启动 Vite 与 Tauri 开发栈'
  Write-Host '  stop     停止由 boardx-dev 启动的进程树'
  Write-Host '  restart  安全重启由 boardx-dev 管理的开发栈'
  Write-Host '  update   编译本地源码，同步重启 Pi Runtime，等待 Vite、桌面窗口和 Pi 就绪'
  exit 0
}
if ($commandName -notin $commands) {
  Write-Host "未知子命令：$commandName" -ForegroundColor Red
  Write-Host $usage
  exit 2
}

$configurationPath = Join-Path $PSScriptRoot 'config.json'
$statePath = Join-Path $PSScriptRoot 'running.json'
$runnerPath = Get-FullPath (Join-Path $PSScriptRoot 'boardx-dev-runner.ps1')
$logsPath = Join-Path $PSScriptRoot 'logs'
if (-not (Test-Path -LiteralPath $configurationPath -PathType Leaf)) {
  Write-Host "找不到 CLI 配置：$configurationPath。请重新运行 scripts/Install-Boardx-Dev.ps1。" -ForegroundColor Red
  exit 2
}

try {
  $configuration = Get-Content -LiteralPath $configurationPath -Raw | ConvertFrom-Json
  $workspace = Get-FullPath ([string]$configuration.Workspace)
  if (-not (Test-Path -LiteralPath $workspace -PathType Container)) { throw "绑定的工作区不存在：$workspace。请在该仓库重新运行安装脚本。" }
} catch {
  Write-Host "读取 CLI 配置失败：$($_.Exception.Message)" -ForegroundColor Red
  exit 2
}

$mutex = [System.Threading.Mutex]::new($false, 'Local\BoardxDevCli')
$lockTaken = $false
$exitCode = 1
try {
  try {
    $lockTaken = $mutex.WaitOne([TimeSpan]::FromSeconds(15))
  } catch [System.Threading.AbandonedMutexException] {
    $lockTaken = $true
  }
  if (-not $lockTaken) { throw '另一个 boardx-dev 操作正在进行，请稍后重试。' }

  $state = Read-ManagedState $statePath
  switch ($commandName) {
    'status' {
      Show-Status $workspace $state $statePath $runnerPath
      $exitCode = 0
    }
    'start' {
      $exitCode = Start-ManagedStack $workspace $state $statePath $runnerPath $logsPath
    }
    'stop' {
      $exitCode = Stop-ManagedStack $workspace $state $statePath $runnerPath
    }
    'update' {
      $exitCode = Update-ManagedStack $workspace $state $statePath $runnerPath $logsPath
    }
    'restart' {
      $managedProcess = Get-ManagedProcess $state $workspace $runnerPath
      if (-not $managedProcess -and $state) { Remove-ManagedState $statePath }
      $externalReason = if ($managedProcess) { $null } else { Get-ExternalState $workspace }
      if ($externalReason) {
        Write-Host "Boardx 正由外部进程运行（$externalReason）；出于安全考虑不执行重启。" -ForegroundColor Yellow
        $exitCode = 3
      } else {
        $stopCode = Stop-ManagedStack $workspace $state $statePath $runnerPath
        if ($stopCode -eq 0) { $exitCode = Start-ManagedStack $workspace $null $statePath $runnerPath $logsPath }
        else { $exitCode = $stopCode }
      }
    }
  }
} catch {
  Write-Host $_.Exception.Message -ForegroundColor Red
  $exitCode = 1
} finally {
  if ($lockTaken) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}

exit $exitCode
