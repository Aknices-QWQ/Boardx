// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

type Status = 'reserved' | 'invoking' | 'completed' | 'rejected' | 'reconcile_required' | 'resolved_by_user'
type Receipt = { details: Record<string, unknown>; isError: boolean }
type Row = {
  operationId: string; projectUuid: string; pcbUuid: string | null; revision: string;
  status: Status; sessionId: string | null; result: string | null; request: string;
}
const columns = 'operation_id AS operationId, project_uuid AS projectUuid, pcb_uuid AS pcbUuid, revision, status, session_id AS sessionId, result, request'

/** Global to one Boardx installation so multiple workspaces share a native PCB write guard. */
export class PcbWriteJournal {
  private readonly db: DatabaseSync

  constructor(file = join(process.env.LOCALAPPDATA ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'Boardx', 'pcb-writes.sqlite')) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS pcb_writes (
        project_uuid TEXT NOT NULL, operation_id TEXT NOT NULL, pcb_uuid TEXT,
        revision TEXT NOT NULL, request TEXT NOT NULL,
        status TEXT NOT NULL, session_id TEXT, result TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(project_uuid, operation_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS pcb_writes_pending_project
        ON pcb_writes(project_uuid) WHERE status IN ('reserved', 'invoking', 'reconcile_required');
    `)
  }

  get(projectUuid: string, operationId: string) {
    return this.db.prepare(`SELECT ${columns} FROM pcb_writes WHERE project_uuid = ? AND operation_id = ?`)
      .get(projectUuid, operationId) as Row | undefined
  }

  list(projectUuid: string, pcbUuid?: string) {
    return this.db.prepare(`SELECT ${columns} FROM pcb_writes WHERE project_uuid = ? AND (? IS NULL OR pcb_uuid = ? OR pcb_uuid IS NULL)
      ORDER BY updated_at DESC LIMIT 50`).all(projectUuid, pcbUuid ?? null, pcbUuid ?? null) as unknown as Row[]
  }

  reserve(projectUuid: string, pcbUuid: string | undefined, operationId: string, input: object) {
    const request = JSON.stringify(input, (_key, value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value)
    const revision = createHash('sha256').update(request).digest('hex')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const previous = this.get(projectUuid, operationId)
      if (previous) {
        if (previous.revision !== revision) throw new Error('PCB 操作 ID 已绑定另一请求，请使用新的 operationId。')
        const replay = previous.result ? JSON.parse(previous.result) as Receipt : {
          details: { operationId, status: 'reconcile_required', error: '操作已受理或中断；请查 PCB 历史，不重发。' }, isError: true,
        }
        this.db.exec('COMMIT')
        return { revision, replay }
      }
      const pending = this.db.prepare(`SELECT operation_id FROM pcb_writes WHERE project_uuid = ?
        AND status IN ('reserved', 'invoking', 'reconcile_required')`).get(projectUuid)
      if (pending) throw new Error(`工程有未结 PCB 操作 ${String(pending.operation_id)}；请查 PCB 历史，核对前暂停写入。`)
      const now = Date.now()
      this.db.prepare(`INSERT INTO pcb_writes (project_uuid, pcb_uuid, operation_id, revision, request, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?)`).run(projectUuid, pcbUuid ?? null, operationId, revision, request, now, now)
      this.db.exec('COMMIT')
      return { revision }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  invoking(projectUuid: string, operationId: string, sessionId: string) {
    if (!sessionId) throw new Error('无法记录 PCB 原生会话。')
    const update = this.db.prepare(`UPDATE pcb_writes SET status = 'invoking', session_id = ?, updated_at = ?
      WHERE project_uuid = ? AND operation_id = ? AND status = 'reserved'`).run(sessionId, Date.now(), projectUuid, operationId)
    if (update.changes !== 1) throw new Error('PCB 原生命令缺少待执行记录。')
  }

  settle(projectUuid: string, operationId: string, status: 'completed' | 'rejected' | 'reconcile_required', receipt: Receipt) {
    const update = this.db.prepare(`UPDATE pcb_writes SET status = ?, result = ?, updated_at = ?
      WHERE project_uuid = ? AND operation_id = ? AND status IN ('reserved', 'invoking')`)
      .run(status, JSON.stringify(receipt), Date.now(), projectUuid, operationId)
    if (update.changes !== 1) throw new Error('PCB 操作记录状态已变化。')
  }

  recover(row: Row, status: 'completed' | 'rejected' | 'resolved_by_user', receipt: Receipt) {
    const update = this.db.prepare(`UPDATE pcb_writes SET status = ?, result = ?, updated_at = ?
      WHERE project_uuid = ? AND operation_id = ? AND status = ? AND revision = ?`)
      .run(status, JSON.stringify(receipt), Date.now(), row.projectUuid, row.operationId, row.status, row.revision)
    return update.changes === 1
  }

  close() { this.db.close() }
}
