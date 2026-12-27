# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

param(
  [Parameter(Mandatory = $true)][string]$Workspace,
  [Parameter(Mandatory = $true)][string]$Token
)

$ErrorActionPreference = 'Stop'
$env:BOARDX_DEV_MANAGER_TOKEN = $Token
Set-Location -LiteralPath $Workspace
& npm run tauri dev
exit $LASTEXITCODE
