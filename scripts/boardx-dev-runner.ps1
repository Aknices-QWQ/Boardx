param(
  [Parameter(Mandatory = $true)][string]$Workspace,
  [Parameter(Mandatory = $true)][string]$Token
)

$ErrorActionPreference = 'Stop'
$env:BOARDX_DEV_MANAGER_TOKEN = $Token
Set-Location -LiteralPath $Workspace
& npm run tauri dev
exit $LASTEXITCODE
