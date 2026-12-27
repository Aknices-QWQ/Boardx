// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

export type DrawingMode = 'normal' | 'yolo' | 'sleep'
export type SheetTarget = { projectUuid: string; sheetId: string }
export type SheetMark = {
  kind: 'added' | 'removed' | 'changed'
  label: string
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
}
export type SheetReceipt = {
  id: string
  target: SheetTarget
  sheetName: string
  createdAt: string
  mode: DrawingMode
  restoreOf?: string
  marks: SheetMark[]
  written: 'unknown' | 'none' | 'partial' | 'all'
  verified: boolean
  saved: boolean
  recoveryHash: string
  afterRecoveryHash?: string
  warning?: string
  background?: boolean
  pendingVerification?: boolean
  reverted?: boolean
  drc?: { status: 'passed' | 'issues' | 'unavailable'; errors?: number; warnings?: number }
}
export type SheetAction = 'list' | 'before' | 'locate' | 'keep' | 'undo' | 'restore' | 'verify'
export type SheetReviewGroup = {
  title: string
  sheetName: string
  items: { receiptId: string; index: number; kind: SheetMark['kind']; label: string }[]
}
