// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

export type EasyedaOpenDecision = { action: 'save' | 'skip'; snapshot: string }

export type EasyedaOpenResult =
  | { status: 'confirm'; snapshot: string; projects: string[]; unsaved: string[]; replacing?: string }
  | { status: 'opened'; project: { uuid: string; name: string }; windowTitle?: string }
