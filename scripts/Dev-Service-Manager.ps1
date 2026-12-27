# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$workspace = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$appExecutable = [System.IO.Path]::GetFullPath((Join-Path $workspace 'src-tauri/target/debug/app.exe'))
$ownedProcesses = @{}
$services = @(
  [PSCustomObject]@{
    Id = 'boardx'
    Name = 'Boardx 开发栈'
    Description = 'Vite 前端与 Tauri 桌面窗口'
    Command = 'npm run tauri dev'
    Port = 1420
    Available = $true
  },
  [PSCustomObject]@{
    Id = 'temporal-server'
    Name = 'Temporal Server'
    Description = '本地开发服务，端口 7233'
    Command = 'temporal server start-dev'
    Port = 7233
    Available = [bool](Get-Command temporal -ErrorAction SilentlyContinue)
  },
  [PSCustomObject]@{
    Id = 'temporal-worker'
    Name = 'Temporal Worker'
    Description = 'Boardx 长周期工作流 Worker'
    Command = 'npm run temporal-worker'
    Port = 0
    Available = $true
  }
)

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Boardx 开发服务'
$form.StartPosition = 'CenterScreen'
$form.Size = New-Object System.Drawing.Size(690, 430)
$form.MinimumSize = New-Object System.Drawing.Size(630, 390)
$form.BackColor = [System.Drawing.Color]::FromArgb(31, 31, 32)
$form.ForeColor = [System.Drawing.Color]::FromArgb(225, 225, 225)
$form.Font = New-Object System.Drawing.Font('Segoe UI', 9)

$heading = New-Object System.Windows.Forms.Label
$heading.Text = '开发服务'
$heading.Location = New-Object System.Drawing.Point(18, 15)
$heading.Size = New-Object System.Drawing.Size(640, 30)
$heading.Font = New-Object System.Drawing.Font('Segoe UI Semibold', 16)
$heading.ForeColor = [System.Drawing.Color]::FromArgb(235, 235, 235)
$form.Controls.Add($heading)

$description = New-Object System.Windows.Forms.Label
$description.Text = '启动、停止或重启本地开发服务。已运行的外部进程只显示状态，不会被此窗口结束。'
$description.Location = New-Object System.Drawing.Point(20, 49)
$description.Size = New-Object System.Drawing.Size(640, 24)
$description.ForeColor = [System.Drawing.Color]::FromArgb(165, 165, 165)
$form.Controls.Add($description)

$list = New-Object System.Windows.Forms.ListView
$list.Location = New-Object System.Drawing.Point(20, 82)
$list.Size = New-Object System.Drawing.Size(636, 224)
$list.Anchor = 'Top, Bottom, Left, Right'
$list.View = [System.Windows.Forms.View]::Details
$list.FullRowSelect = $true
$list.GridLines = $true
$list.MultiSelect = $false
$list.HideSelection = $false
$list.BackColor = [System.Drawing.Color]::FromArgb(38, 38, 39)
$list.ForeColor = [System.Drawing.Color]::FromArgb(220, 220, 220)
[void]$list.Columns.Add('服务', 155)
[void]$list.Columns.Add('说明', 285)
[void]$list.Columns.Add('状态', 170)
foreach ($service in $services) {
  $item = New-Object System.Windows.Forms.ListViewItem($service.Name)
  [void]$item.SubItems.Add($service.Description)
  [void]$item.SubItems.Add('检查中')
  $item.Tag = $service.Id
  [void]$list.Items.Add($item)
}
$form.Controls.Add($list)

$startButton = New-Object System.Windows.Forms.Button
$startButton.Text = '启动'
$startButton.Location = New-Object System.Drawing.Point(20, 320)
$startButton.Size = New-Object System.Drawing.Size(105, 34)
$startButton.Anchor = 'Bottom, Left'
$form.Controls.Add($startButton)

$stopButton = New-Object System.Windows.Forms.Button
$stopButton.Text = '停止'
$stopButton.Location = New-Object System.Drawing.Point(135, 320)
$stopButton.Size = New-Object System.Drawing.Size(105, 34)
$stopButton.Anchor = 'Bottom, Left'
$form.Controls.Add($stopButton)

$restartButton = New-Object System.Windows.Forms.Button
$restartButton.Text = '重启'
$restartButton.Location = New-Object System.Drawing.Point(250, 320)
$restartButton.Size = New-Object System.Drawing.Size(105, 34)
$restartButton.Anchor = 'Bottom, Left'
$form.Controls.Add($restartButton)

$refreshButton = New-Object System.Windows.Forms.Button
$refreshButton.Text = '刷新状态'
$refreshButton.Location = New-Object System.Drawing.Point(551, 320)
$refreshButton.Size = New-Object System.Drawing.Size(105, 34)
$refreshButton.Anchor = 'Bottom, Right'
$form.Controls.Add($refreshButton)

$footer = New-Object System.Windows.Forms.Label
$footer.Text = '关闭此窗口会让已启动的服务继续运行。Pi Runtime 由 Boardx 管理。'
$footer.Location = New-Object System.Drawing.Point(20, 365)
$footer.Size = New-Object System.Drawing.Size(636, 22)
$footer.Anchor = 'Bottom, Left, Right'
$footer.ForeColor = [System.Drawing.Color]::FromArgb(145, 145, 145)
$form.Controls.Add($footer)

function Test-ListeningPort([int]$port) {
  if ($port -le 0) { return $false }
  try {
    return [bool](Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction Stop | Select-Object -First 1)
  } catch {
    return $false
  }
}

function Get-ExternalServiceState($service) {
  if ($service.Id -eq 'boardx') {
    $hasWindow = [bool](Get-CimInstance Win32_Process -Filter "Name = 'app.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -eq $appExecutable } | Select-Object -First 1)
    if ($hasWindow -or (Test-ListeningPort 1420)) { return '外部运行' }
    return '已停止'
  }
  if ($service.Id -eq 'temporal-server') {
    if (-not $service.Available) { return '未安装 temporal 命令' }
    if (Test-ListeningPort 7233) { return '外部运行' }
    return '已停止'
  }
  $worker = Get-CimInstance Win32_Process -Filter "Name = 'cargo.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $_.CommandLine -like '*apps/temporal-worker/Cargo.toml*' -or $_.CommandLine -like '*apps\temporal-worker\Cargo.toml*'
  } | Select-Object -First 1
  if ($worker) { return '外部运行' }
  return '已停止'
}

function Get-ServiceState($service) {
  if ($ownedProcesses.ContainsKey($service.Id)) {
    $process = $ownedProcesses[$service.Id]
    try {
      $process.Refresh()
      if (-not $process.HasExited) { return '由此窗口运行' }
    } catch { }
    $ownedProcesses.Remove($service.Id)
  }
  return Get-ExternalServiceState $service
}

function Update-ServiceList {
  foreach ($item in $list.Items) {
    $service = $services | Where-Object Id -eq $item.Tag | Select-Object -First 1
    if (-not $service.Available) {
      $item.SubItems[2].Text = '未安装 temporal 命令'
    } else {
      $item.SubItems[2].Text = Get-ServiceState $service
    }
  }
  Update-Buttons
}

function Update-Buttons {
  if (-not $list.SelectedItems.Count) {
    $startButton.Enabled = $false
    $stopButton.Enabled = $false
    $restartButton.Enabled = $false
    return
  }
  $service = $services | Where-Object Id -eq $list.SelectedItems[0].Tag | Select-Object -First 1
  $state = Get-ServiceState $service
  $canControl = $state -eq '由此窗口运行'
  $startButton.Enabled = $service.Available -and -not $canControl -and $state -ne '外部运行'
  $stopButton.Enabled = $canControl
  $restartButton.Enabled = $service.Available -and ($canControl -or $state -eq '已停止')
  if ($service.Id -eq 'temporal-worker' -and -not (Test-ListeningPort 7233) -and $state -ne '由此窗口运行') {
    $startButton.Enabled = $false
    $restartButton.Enabled = $false
  }
}

function Start-ManagedService($service) {
  $state = Get-ServiceState $service
  if ($state -eq '外部运行') {
    [System.Windows.Forms.MessageBox]::Show("$($service.Name) 已由其他进程运行。为避免启动重复实例，管理器不会再次启动。", '服务已运行', 'OK', 'Information') | Out-Null
    return
  }
  if (-not $service.Available) {
    [System.Windows.Forms.MessageBox]::Show('未找到 Temporal CLI。请安装 Temporal CLI 后再启动本地 Server。', '服务不可用', 'OK', 'Warning') | Out-Null
    return
  }
  if ($service.Id -eq 'temporal-worker' -and -not (Test-ListeningPort 7233)) {
    [System.Windows.Forms.MessageBox]::Show('请先启动 Temporal Server。', '需要 Temporal Server', 'OK', 'Warning') | Out-Null
    return
  }

  $startInfo = New-Object System.Diagnostics.ProcessStartInfo
  $startInfo.FileName = $env:ComSpec
  $startInfo.Arguments = "/d /s /c `"$($service.Command)`""
  $startInfo.WorkingDirectory = $workspace
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  try {
    $process = [System.Diagnostics.Process]::Start($startInfo)
    if ($process) {
      $ownedProcesses[$service.Id] = $process
      $list.SelectedItems[0].SubItems[2].Text = '正在启动'
      Update-Buttons
    }
  } catch {
    [System.Windows.Forms.MessageBox]::Show("启动 $($service.Name) 失败。`r`n$($_.Exception.Message)", '启动失败', 'OK', 'Error') | Out-Null
  }
}

function Stop-ManagedService($service) {
  if (-not $ownedProcesses.ContainsKey($service.Id)) { return }
  $process = $ownedProcesses[$service.Id]
  try {
    $process.Refresh()
    if (-not $process.HasExited) {
      $stop = Start-Process -FilePath 'taskkill.exe' -ArgumentList "/PID $($process.Id) /T /F" -PassThru -Wait -WindowStyle Hidden
      if ($stop.ExitCode -ne 0) { throw "taskkill exited with code $($stop.ExitCode)" }
    }
    $ownedProcesses.Remove($service.Id)
  } catch {
    [System.Windows.Forms.MessageBox]::Show("停止 $($service.Name) 失败。`r`n$($_.Exception.Message)", '停止失败', 'OK', 'Error') | Out-Null
  }
  Update-ServiceList
}

$list.add_SelectedIndexChanged({ Update-Buttons })
$startButton.add_Click({
  if ($list.SelectedItems.Count) {
    $service = $services | Where-Object Id -eq $list.SelectedItems[0].Tag | Select-Object -First 1
    Start-ManagedService $service
  }
})
$stopButton.add_Click({
  if ($list.SelectedItems.Count) {
    $service = $services | Where-Object Id -eq $list.SelectedItems[0].Tag | Select-Object -First 1
    Stop-ManagedService $service
  }
})
$restartButton.add_Click({
  if ($list.SelectedItems.Count) {
    $service = $services | Where-Object Id -eq $list.SelectedItems[0].Tag | Select-Object -First 1
    if ($ownedProcesses.ContainsKey($service.Id)) { Stop-ManagedService $service }
    if ((Get-ServiceState $service) -eq '已停止') { Start-ManagedService $service }
  }
})
$refreshButton.add_Click({ Update-ServiceList })

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1200
$timer.add_Tick({ Update-ServiceList })
$timer.Start()
$form.add_FormClosed({ $timer.Stop() })
Update-ServiceList
[void]$form.ShowDialog()
