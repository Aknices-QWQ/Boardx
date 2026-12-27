# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

[CmdletBinding()]
param(
    [string]$Repository = '',
    [string]$Remote = 'origin',
    [string]$Branch = 'main'
)

if (-not $Repository) {
    $Repository = Split-Path -Parent $PSScriptRoot
}

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }

$logDir = Join-Path $Repository '.boardx'
$logFile = Join-Path $logDir 'daily-github-push.log'
if (-not (Test-Path -LiteralPath $logDir)) {
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}

function Write-Log([string]$Message) {
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'), $Message
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
    Write-Output $line
}

try {
    $git = (Get-Command git.exe -ErrorAction Stop).Source

    # Use the existing proxy environment; otherwise fall back to the Windows system proxy.
    if (-not $env:HTTPS_PROXY -and -not $env:https_proxy -and -not $env:HTTP_PROXY -and -not $env:http_proxy) {
        try {
            $inet = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction Stop
            if ($inet.ProxyEnable -eq 1 -and $inet.ProxyServer) {
                $server = [string]$inet.ProxyServer
                if ($server -match '=') {
                    $httpsEntry = ($server -split ';' | Where-Object { $_ -match '^https=' } | Select-Object -First 1)
                    if ($httpsEntry) { $server = $httpsEntry.Substring($httpsEntry.IndexOf('=') + 1) }
                }
                if ($server -notmatch '^[a-zA-Z]+://') { $server = 'http://' + $server }
                $env:HTTP_PROXY = $server
                $env:HTTPS_PROXY = $server
            }
        } catch {
            Write-Log ("Proxy settings could not be read: " + $_.Exception.Message)
        }
    }

    Push-Location -LiteralPath $Repository
    try {
        $localRef = "refs/heads/$Branch"
        $remoteRef = "refs/remotes/$Remote/$Branch"
        $head = (& $git rev-parse --verify $localRef 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) { throw "Local branch '$Branch' not found: $head" }
        Write-Log "Checking $Remote/$Branch against local $Branch ($head)."

        $fetchOutput = (& $git fetch --no-tags $Remote 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) { throw "git fetch failed: $fetchOutput" }

        $aheadText = (& $git rev-list --count "${remoteRef}..${localRef}" 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) { throw "git rev-list failed: $aheadText" }
        $ahead = [int]$aheadText
        if ($ahead -eq 0) {
            Write-Log "Nothing to push; $Remote/$Branch is up to date."
            return
        }

        Write-Log "Pushing $ahead commit(s) from $Branch to $Remote/$Branch."
        $pushOutput = (& $git push --porcelain $Remote "${localRef}:refs/heads/$Branch" 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) { throw "git push failed: $pushOutput" }
        $newHead = (& $git rev-parse --short $localRef 2>&1 | Out-String).Trim()
        Write-Log "Push succeeded; $Remote/$Branch now includes $Branch $newHead."
    } finally {
        Pop-Location
    }
} catch {
    Write-Log ("ERROR: " + $_.Exception.Message)
    exit 1
}
