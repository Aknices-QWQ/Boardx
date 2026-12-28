// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export type ForegroundJournalEvent = {
  kind: 'intent' | 'receipt' | 'checked' | 'background_receipt' | 'checkpoint' | 'objective_set' | 'objective_changed' | 'finished'
  [key: string]: unknown
}

const defaultPath = resolve(
  process.env.LOCALAPPDATA ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
  'Boardx', 'foreground-design.sqlite',
)

/** Local, synchronous SQLite journal. Writes commit before the next tool side effect starts. */
export class ForegroundDesignStore {
  private readonly db: DatabaseSync

  constructor(path = defaultPath) {
    mkdirSync(resolve(path, '..'), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS foreground_design_events (
        id INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS foreground_design_runs (
        run_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        finished INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS foreground_design_events_run_idx
        ON foreground_design_events(run_id, id);
      CREATE INDEX IF NOT EXISTS foreground_design_runs_session_idx
        ON foreground_design_runs(session_id, finished, created_at DESC);
    `)
  }

  begin(sessionId: string, proposedRunId: string): { runId: string; resumed: boolean } {
    const active = this.db.prepare('SELECT run_id FROM foreground_design_runs WHERE session_id = ? AND finished = 0 ORDER BY created_at DESC LIMIT 1').get(sessionId) as { run_id?: string } | undefined
    if (active?.run_id) return { runId: active.run_id, resumed: true }
    this.db.prepare('INSERT OR IGNORE INTO foreground_design_runs(run_id, session_id, created_at) VALUES (?, ?, ?)').run(proposedRunId, sessionId, Date.now())
    return { runId: proposedRunId, resumed: false }
  }

  hasActive(sessionId: string) {
    return Boolean(this.db.prepare('SELECT run_id FROM foreground_design_runs WHERE session_id = ? AND finished = 0 LIMIT 1').get(sessionId))
  }

  read(runId: string): ForegroundJournalEvent[] {
    return this.db.prepare('SELECT payload FROM foreground_design_events WHERE run_id = ? ORDER BY id').all(runId)
      .map(row => JSON.parse(String(row.payload)) as ForegroundJournalEvent)
  }

  append(runId: string, event: ForegroundJournalEvent) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('INSERT INTO foreground_design_events(run_id, session_id, kind, payload, created_at) VALUES (?, (SELECT session_id FROM foreground_design_runs WHERE run_id = ?), ?, ?, ?)')
        .run(runId, runId, event.kind, JSON.stringify(event), Date.now())
      if (event.kind === 'finished') this.db.prepare('UPDATE foreground_design_runs SET finished = 1, finished_at = ? WHERE run_id = ?').run(Date.now(), runId)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  close() { this.db.close() }
}
