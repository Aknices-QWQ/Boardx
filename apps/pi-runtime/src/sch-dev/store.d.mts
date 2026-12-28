// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

export class TraceStore {
  constructor(root?: string, readOnly?: boolean)
  close(): void
  event(project: unknown, id: unknown, withBody?: boolean): unknown
  events(project: unknown, run: unknown, after?: unknown, limit?: unknown, invocation?: unknown): unknown
  feedback(project: unknown, id: unknown): unknown
  listFeedback(project: unknown, state?: unknown, limit?: unknown): unknown
  projectStatus(project: unknown): { enabled: boolean; bytes: number; runs: number; feedback: number }
}
