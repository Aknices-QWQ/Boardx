@echo off
rem Copyright (C) 2026 Boardx contributors
rem SPDX-License-Identifier: AGPL-3.0-only
rem Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0scripts\Dev-Service-Manager.ps1"
