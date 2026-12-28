// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const defaultPath = resolve(
  process.env.LOCALAPPDATA ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
  'Boardx', 'chat-history.sqlite',
)

type StoredProject = { id: string; position: number; payload: string }
type StoredSession = { id: string; project_id: string; position: number; payload: string }
type StoredRun = { id: string; session_id: string; position: number; payload: string }
type ParsedRun = { id: string; value: Record<string, unknown> }
type ParsedSession = { id: string; value: Record<string, unknown>; runs: ParsedRun[] }
type ParsedProject = { id: string; position: number; value: Record<string, unknown>; sessions: ParsedSession[] }

export class ChatHistoryStore {
  private readonly db: DatabaseSync

  constructor(path = defaultPath) {
    mkdirSync(resolve(path, '..'), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS boardx_projects (
        id TEXT PRIMARY KEY,
        position INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS boardx_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES boardx_projects(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS boardx_runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES boardx_sessions(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_history_meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        initialized INTEGER NOT NULL DEFAULT 0
      );
      INSERT OR IGNORE INTO chat_history_meta(singleton, initialized) VALUES (1, 0);
      CREATE INDEX IF NOT EXISTS boardx_sessions_project_idx ON boardx_sessions(project_id, position);
      CREATE INDEX IF NOT EXISTS boardx_runs_session_idx ON boardx_runs(session_id, position);
    `)
  }

  read(): unknown[] {
    const projects = this.db.prepare('SELECT id, payload FROM boardx_projects ORDER BY position').all() as Pick<StoredProject, 'id' | 'payload'>[]
    const sessions = this.db.prepare('SELECT id, project_id, payload FROM boardx_sessions ORDER BY project_id, position').all() as Pick<StoredSession, 'id' | 'project_id' | 'payload'>[]
    const runs = this.db.prepare('SELECT session_id, payload FROM boardx_runs ORDER BY session_id, position').all() as Pick<StoredRun, 'session_id' | 'payload'>[]
    const sessionsByProject = new Map<string, { id: string; value: Record<string, unknown> }[]>()
    const runsBySession = new Map<string, unknown[]>()
    for (const run of runs) {
      const items = runsBySession.get(run.session_id) ?? []
      items.push(JSON.parse(run.payload))
      runsBySession.set(run.session_id, items)
    }
    for (const session of sessions) {
      const items = sessionsByProject.get(session.project_id) ?? []
      const value = JSON.parse(session.payload) as Record<string, unknown>
      items.push({ id: session.id, value: { ...value, runs: runsBySession.get(session.id) ?? [] } })
      sessionsByProject.set(session.project_id, items)
    }
    return projects.map(project => {
      const value = JSON.parse(project.payload) as Record<string, unknown>
      return {
        ...value,
        sessions: (sessionsByProject.get(project.id) ?? []).map(item => item.value),
      }
    })
  }

  findRun(project: string, session: string, run: string): Record<string, unknown> | undefined {
    const row = this.db.prepare(`SELECT r.payload FROM boardx_runs r JOIN boardx_sessions s ON s.id=r.session_id
      WHERE s.project_id=? AND s.id=? AND r.id=?`).get(project, session, run) as { payload: string } | undefined
    return row ? JSON.parse(row.payload) : undefined
  }

  isInitialized(): boolean {
    return Boolean((this.db.prepare('SELECT initialized FROM chat_history_meta WHERE singleton = 1').get() as { initialized?: number } | undefined)?.initialized)
  }

  replace(value: unknown): void {
    if (!Array.isArray(value)) throw new Error('项目备份必须是项目数组。')
    const projects = value.map((project, position) => parseProject(project, position))
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec('DELETE FROM boardx_runs; DELETE FROM boardx_sessions; DELETE FROM boardx_projects;')
      const insertProject = this.db.prepare('INSERT INTO boardx_projects(id, position, payload) VALUES (?, ?, ?)')
      const insertSession = this.db.prepare('INSERT INTO boardx_sessions(id, project_id, position, payload) VALUES (?, ?, ?, ?)')
      const insertRun = this.db.prepare('INSERT INTO boardx_runs(id, session_id, position, payload) VALUES (?, ?, ?, ?)')
      for (const project of projects) {
        const metadata = { ...project.value }
        delete metadata.sessions
        insertProject.run(project.id, project.position, JSON.stringify({ ...metadata, sessions: [] }))
        project.sessions.forEach((session, sessionPosition) => {
          const sessionMetadata = { ...session.value }
          delete sessionMetadata.runs
          insertSession.run(session.id, project.id, sessionPosition, JSON.stringify({ ...sessionMetadata, runs: [] }))
          session.runs.forEach((run, runPosition) => insertRun.run(run.id, session.id, runPosition, JSON.stringify(run.value)))
        })
      }
      this.db.prepare('UPDATE chat_history_meta SET initialized = 1 WHERE singleton = 1').run()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  close() {
    this.db.close()
  }
}

function parseProject(value: unknown, position: number): ParsedProject {
  if (!isRecord(value) || typeof value.id !== 'string' || !Array.isArray(value.sessions)) {
    throw new Error('项目数据格式无效。')
  }
  const project = value
  const projectId = project.id as string
  const projectSessions = project.sessions as unknown[]
  return {
    id: projectId,
    position,
    value: project,
    sessions: projectSessions.map((session): ParsedSession => {
      if (!isRecord(session) || typeof session.id !== 'string' || !Array.isArray(session.runs)) {
        throw new Error('会话数据格式无效。')
      }
      const parsedSession: ParsedSession = {
        id: session.id,
        value: session,
        runs: session.runs.map((run): ParsedRun => {
          if (!isRecord(run) || typeof run.id !== 'string') throw new Error('聊天记录格式无效。')
          return { id: run.id, value: run }
        }),
      }
      return parsedSession
    }),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
