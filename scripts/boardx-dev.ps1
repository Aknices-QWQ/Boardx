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

function Start-ManagedStack([string]$Workspace, $State, [string]$StatePath, [string]$RunnerPath, [string]$LogsPath) {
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

  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    Write-Host '未找到 npm。请安装 Node.js 并确保 npm 在 PATH 中。' -ForegroundColor Red
    return 2
  }
  $hasPackageFile = Test-Path -LiteralPath (Join-Path $Workspace 'package.json') -PathType Leaf
  $hasTauriConfig = Test-Path -LiteralPath (Join-Path $Workspace 'src-tauri/tauri.conf.json') -PathType Leaf
  if (-not $hasPackageFile -or -not $hasTauriConfig) {
    Write-Host "绑定的工作区缺少 Boardx 启动文件：$Workspace" -ForegroundColor Red
    return 2
  }
  $rootDependenciesInstalled = Test-Path -LiteralPath (Join-Path $Workspace 'node_modules') -PathType Container
  $runtimeDependenciesInstalled = Test-Path -LiteralPath (Join-Path $Workspace 'apps/pi-runtime/node_modules') -PathType Container
  if (-not $rootDependenciesInstalled -or -not $runtimeDependenciesInstalled) {
    Write-Host '开发依赖尚未安装。请先在仓库根目录和 apps/pi-runtime 目录安装依赖。' -ForegroundColor Red
    return 2
  }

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
  try {
    $process = Start-Process -FilePath $powerShellHost.Source -ArgumentList $arguments -WorkingDirectory $Workspace `
      -WindowStyle Hidden -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog -PassThru
    Start-Sleep -Milliseconds 1200
    $process.Refresh()
    if ($process.HasExited) {
      Write-Host "Boardx 开发栈启动进程已退出。请检查日志：$stderrLog" -ForegroundColor Red
      return 1
    }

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
    Write-Host "Boardx 开发栈已启动（PID $($process.Id)）。"
    Write-Host "标准输出：$stdoutLog"
    Write-Host "错误输出：$stderrLog"
    return 0
  } catch {
    if ($process -and -not $process.HasExited) {
      $taskkill = Join-Path $env:SystemRoot 'System32/taskkill.exe'
      if (Test-Path -LiteralPath $taskkill) { & $taskkill /PID $process.Id /T /F | Out-Null }
    }
    Write-Host "启动 Boardx 开发栈失败：$($_.Exception.Message)" -ForegroundColor Red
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
    if ($processHandle) { $processHandle.WaitForExit(10000) }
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

$commandName = 'help'
if ($args.Count -gt 0) { $commandName = ([string]$args[0]).ToLowerInvariant() }
if ($args.Count -gt 1) {
  Write-Host '每次调用只接受一个子命令。' -ForegroundColor Red
  Write-Host '用法：boardx-dev [status|start|stop|restart]'
  exit 2
}

if ($commandName -in @('help', '--help', '-h')) {
  Write-Host '用法：boardx-dev [status|start|stop|restart]'
  Write-Host '  status   查看绑定工作区的开发栈状态'
  Write-Host '  start    启动 Vite 与 Tauri 开发栈'
  Write-Host '  stop     停止由 boardx-dev 启动的进程树'
  Write-Host '  restart  安全重启由 boardx-dev 管理的开发栈'
  exit 0
}
if ($commandName -notin @('status', 'start', 'stop', 'restart')) {
  Write-Host "未知子命令：$commandName" -ForegroundColor Red
  Write-Host '用法：boardx-dev [status|start|stop|restart]'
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
