# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

$repository = Split-Path -Parent $PSScriptRoot
$expectedUrl = 'https://github.com/Aknices-QWQ/Boardx'
$ErrorActionPreference = 'Continue'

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

    $settings = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction Stop
    $proxy = [string]$settings.ProxyServer
    if ($proxy.Contains('=')) {
        $httpsEntry = $proxy.Split(';') | Where-Object { $_ -match '^https=' } | Select-Object -First 1
        $proxy = $httpsEntry -replace '^https=', ''
    }
    if ($settings.ProxyEnable -ne 1 -or $proxy -notmatch '^(https?://)?(\[[0-9a-f:]+\]|[a-z0-9.-]+):\d+$') {
        throw 'No explicit Windows system proxy for HTTPS is configured.'
    }
    if ($proxy -notmatch '^https?://') { $proxy = "http://$proxy" }
    $env:HTTPS_PROXY = $proxy
    $env:HTTP_PROXY = $proxy
    $env:NO_PROXY = ''
    $env:GIT_TERMINAL_PROMPT = '0'
    $env:GCM_INTERACTIVE = 'never'
    $networkConfig = @('-c', "http.proxy=$proxy", '-c', "http.$expectedUrl.proxy=$proxy",
        '-c', "remote.origin.proxy=$proxy", '-c', 'http.followRedirects=false',
        '-c', 'http.lowSpeedLimit=1024', '-c', 'http.lowSpeedTime=90')

    Push-Location -LiteralPath $repository -ErrorAction Stop
    try {
        $fetchUrl = & $git remote get-url --all origin
        if ($LASTEXITCODE -ne 0 -or @($fetchUrl).Count -ne 1 -or $fetchUrl -cne $expectedUrl) {
            throw 'origin does not point to the expected GitHub repository.'
        }
        $pushUrl = & $git remote get-url --push --all origin
        if ($LASTEXITCODE -ne 0 -or @($pushUrl).Count -ne 1 -or $pushUrl -cne $expectedUrl) {
            throw 'The push URL for origin does not match the expected GitHub repository.'
        }

        $localRef = 'refs/heads/main'
        $head = (& $git rev-parse --verify $localRef 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) { throw "Local main branch not found: $head" }
        Write-Log "Checking origin/main against local main ($head)."

        $fetchOutput = (& $git @networkConfig fetch --no-tags --no-recurse-submodules origin refs/heads/main 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) { throw "git fetch failed: $fetchOutput" }

        $remoteHead = (& $git rev-parse --verify refs/remotes/origin/main 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) { throw "Could not resolve origin/main: $remoteHead" }
        & $git merge-base --is-ancestor $head $remoteHead
        if ($LASTEXITCODE -eq 0) {
            Write-Log 'Nothing to push; origin/main already contains local main.'
            return
        }
        & $git merge-base --is-ancestor $remoteHead $head
        if ($LASTEXITCODE -ne 0) { throw 'Local main and origin/main have diverged or cannot be compared.' }

        Write-Log "Pushing $head to origin/main."
        # Send normal-sized packs with a content length for compatibility with the system proxy.
        $pushConfig = @('-c', 'http.version=HTTP/1.1', '-c', 'http.postBuffer=134217728',
            '-c', 'remote.origin.mirror=false')
        $pushOutput = (& $git @networkConfig @pushConfig push --porcelain --no-follow-tags --recurse-submodules=no origin "${head}:$localRef" 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) { throw "git push failed: $pushOutput" }
        Write-Log "Push succeeded; origin/main now includes $head."
    } finally {
        Pop-Location
    }
} catch {
    Write-Log ("ERROR: " + $_.Exception.Message)
    exit 1
}
