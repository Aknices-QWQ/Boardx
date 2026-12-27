// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const memoryTypes = ['constraint', 'decision', 'knowledge', 'episode', 'procedure'] as const
type MemoryType = typeof memoryTypes[number]
export type ContextSource = { conversation: string; reply: string }
export type Observation = { tool: string; action: string; content: ObservationPart[] }
export type ObservationPart = { type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string }
type MemoryState = 'active' | 'stale' | 'revoked'
type MemoryRecord = {
  key: string; revision: number; type: MemoryType; text: string; state: MemoryState;
  dependencies: string; evidence: string | null; source: string; updated: number;
}
type MemoryInput = { key: string; expectedRevision?: number; type: MemoryType; text: string; dependsOn: string[]; evidence?: string }
const maxHeadCount = 128
const maxPinnedChars = 10_000
const maxArchiveBytes = 8 * 1024 * 1024
const archiveStorageLimit = 256 * 1024 * 1024
const keyFormat = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,79}$/
const defaultPath = join(process.env.LOCALAPPDATA ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'Boardx', 'project-context.sqlite')

function memoryKey(value: unknown) {
  if (typeof value !== 'string' || !keyFormat.test(value)) throw new Error('记忆 key 必须为 1–80 位字母、数字或 . _ : / -。')
  return value.toLowerCase()
}

function version(value: unknown) {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('expectedRevision 必须为正整数。')
  return value
}

function memoryInput(data: Record<string, unknown>): MemoryInput {
  const type = memoryTypes.find(item => item === data.type)
  if (!type) throw new Error(`type 必须为 ${memoryTypes.join('、')}。`)
  if (typeof data.text !== 'string' || !data.text.trim() || data.text.length > 1500) throw new Error('text 必须为 1–1500 字符。')
  if (data.evidence !== undefined && (typeof data.evidence !== 'string' || data.evidence.length > 400)) throw new Error('evidence 必须为最多 400 字符的来源引用。')
  if (data.dependsOn !== undefined && (!Array.isArray(data.dependsOn) || data.dependsOn.length > 12)) throw new Error('dependsOn 最多列出 12 个 key。')
  return {
    key: memoryKey(data.key), type, text: data.text.trim(), expectedRevision: version(data.expectedRevision),
    dependsOn: [...new Set((data.dependsOn as unknown[] | undefined ?? []).map(memoryKey))].sort(), evidence: data.evidence as string | undefined,
  }
}

function publicRecord(row: MemoryRecord) {
  const { dependencies, source, ...memory } = row
  return { ...memory, dependsOn: JSON.parse(dependencies) as string[], source: JSON.parse(source) as ContextSource }
}

export class ProjectContextStore {
  private readonly db: DatabaseSync

  constructor(path = defaultPath) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path, { timeout: 2000 })
    try {
      const schema = this.db.prepare('PRAGMA user_version').get()?.user_version
      if (typeof schema !== 'number' || schema < 0 || schema > 3) throw new Error('不支持此版本的工程记忆数据库。')
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;')
      this.transaction(() => {
        this.db.exec(`
        CREATE TABLE IF NOT EXISTS memories (
          project TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL,
          type TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL,
          dependencies TEXT NOT NULL, evidence TEXT, source TEXT NOT NULL, updated INTEGER NOT NULL,
          PRIMARY KEY(project, key, revision)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS memory_heads (
          project TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL,
          PRIMARY KEY(project, key), FOREIGN KEY(project, key, revision) REFERENCES memories(project, key, revision)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS observations (
          project TEXT NOT NULL, id TEXT NOT NULL, bytes INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY(project, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS observation_refs (
          ref INTEGER PRIMARY KEY, project TEXT NOT NULL, conversation TEXT NOT NULL, id TEXT NOT NULL,
          UNIQUE(project, conversation, id), FOREIGN KEY(project, id) REFERENCES observations(project, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS observation_locations (
          ref INTEGER NOT NULL, location TEXT NOT NULL, PRIMARY KEY(ref,location),
          FOREIGN KEY(ref) REFERENCES observation_refs(ref)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS context_sessions (
          conversation TEXT PRIMARY KEY, project TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS context_events (
          id INTEGER PRIMARY KEY, project TEXT NOT NULL, conversation TEXT NOT NULL, reply TEXT NOT NULL,
          at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS context_events_project ON context_events(project,id);
        `)
        if (schema === 1) this.db.exec(`
          INSERT INTO observation_refs(project,conversation,id) SELECT project,conversation,id FROM observation_access;
          DROP TABLE observation_access;
        `)
        this.db.exec('PRAGMA user_version=3;')
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = action()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private heads(project: string) {
    return this.db.prepare(`SELECT m.key,m.revision,m.type,m.text,m.state,m.dependencies,m.evidence,m.source,m.updated
      FROM memory_heads h JOIN memories m USING(project,key,revision) WHERE h.project=? ORDER BY key`).all(project) as MemoryRecord[]
  }

  bindSession(project: string, conversation: string) {
    this.db.prepare('INSERT OR IGNORE INTO context_sessions VALUES(?,?)').run(conversation, project)
    if (this.db.prepare('SELECT project FROM context_sessions WHERE conversation=?').get(conversation)?.project !== project) {
      throw new Error('该会话已关联其他 Boardx 工程。请从当前工程新建会话。')
    }
  }

  private append(project: string, row: MemoryRecord) {
    this.db.prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?,?,?,?)').run(
      project, row.key, row.revision, row.type, row.text, row.state, row.dependencies, row.evidence, row.source, row.updated,
    )
    this.db.prepare(`INSERT INTO memory_heads VALUES(?,?,?) ON CONFLICT(project,key) DO UPDATE SET revision=excluded.revision`)
      .run(project, row.key, row.revision)
  }

  private change(project: string, source: ContextSource, key: string, expectedRevision: number | undefined, input?: MemoryInput, purge = false) {
    return this.transaction(() => {
      const heads = new Map(this.heads(project).map(row => [row.key, row]))
      const previous = heads.get(key)
      if (previous?.revision !== expectedRevision) throw new Error(`版本冲突：${key} 的当前版本为 ${previous?.revision ?? '不存在'}；请先用 /memory list 核对。`)
      if (!input && !previous) throw new Error('找不到要撤销的记忆。')
      if (!previous && heads.size >= maxHeadCount) throw new Error('工程记忆条目已达到当前版本的上限。')
      if (input && previous?.state === 'active' && previous.type === input.type && previous.text === input.text &&
          previous.evidence === (input.evidence ?? null) && JSON.stringify((JSON.parse(previous.dependencies) as string[]).sort()) === JSON.stringify(input.dependsOn)) {
        return { key, revision: previous.revision, state: previous.state, invalidated: [] }
      }
      const invalidated = new Set([key])
      for (const target of invalidated) {
        for (const row of heads.values()) {
          if ((JSON.parse(row.dependencies) as string[]).includes(target)) invalidated.add(row.key)
        }
      }
      const dependsOn = input?.dependsOn ?? []
      for (const dependency of dependsOn) {
        if (invalidated.has(dependency)) throw new Error(`循环依赖：${key} → ${dependency}。`)
        if (heads.get(dependency)?.state !== 'active') throw new Error(`依赖 ${dependency} 当前没有有效版本。`)
      }
      const changeSource = JSON.stringify(source)
      const updated = Date.now()
      const revision = (previous?.revision ?? 0) + 1
      const row: MemoryRecord = input
        ? { key, revision, type: input.type, text: input.text, state: 'active', dependencies: JSON.stringify(dependsOn),
          evidence: input.evidence ?? null, source: changeSource, updated }
        : { ...previous!, revision, state: 'revoked', text: '', evidence: null, dependencies: '[]', source: changeSource, updated }
      this.append(project, row)
      invalidated.delete(key)
      const stale: string[] = []
      for (const target of invalidated) {
        const dependent = heads.get(target)!
        if (dependent.state !== 'active') continue
        this.append(project, { ...dependent, revision: dependent.revision + 1, state: 'stale', source: changeSource, updated })
        stale.push(target)
      }
      if (this.pinned(project).length > maxPinnedChars) throw new Error('固定约束已超过上下文预算；请合并或撤销不再有效的条目。')
      if (purge) this.db.prepare('DELETE FROM memories WHERE project=? AND key=? AND revision<?').run(project, key, revision)
      return { key, revision, state: row.state, invalidated: stale }
    })
  }

  pinned(project: string) {
    const rows = this.heads(project)
    if (!rows.length) return ''
    return JSON.stringify({
      active: rows.filter(row => row.state === 'active' && (row.type === 'constraint' || row.type === 'decision'))
        .map(({ key, revision, type, text }) => ({ key, revision, type, text })),
      invalid: rows.filter(row => row.state !== 'active').map(({ key, revision, state }) => ({ key, revision, state })),
    })
  }

  search(project: string, query: string) {
    const term = query.trim().toLowerCase().slice(0, 120)
    const rows = this.heads(project)
    const exact = rows.find(row => row.key === term)
    if (exact && exact.state !== 'active') return [{ key: exact.key, revision: exact.revision, state: exact.state }]
    return rows.filter(row => row.state === 'active' && (!term || row.key.includes(term) || row.text.toLowerCase().includes(term)))
      .sort((a, b) => Number(b.key === term) - Number(a.key === term) || b.updated - a.updated)
      .slice(0, 6).map(publicRecord)
  }

  command(project: string, source: ContextSource, command: string) {
    const match = /^\/memory(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(command)
    if (!match) throw new Error('无效的 /memory 指令。')
    const [, action, rest = ''] = match
    if (action === 'list') return this.heads(project).map(({ key, revision, type, state }) => ({ key, revision, type, state }))
    if (action === 'export') return this.heads(project).map(publicRecord)
    if (action === 'profile') {
      return this.db.prepare('SELECT id,conversation,reply,at,kind,data FROM context_events WHERE project=? ORDER BY id DESC LIMIT 30')
        .all(project).reverse().map(row => ({ ...row, data: JSON.parse(String(row.data)) }))
    }
    if (action === 'history') {
      return (this.db.prepare('SELECT key,revision,type,text,state,dependencies,evidence,source,updated FROM memories WHERE project=? AND key=? ORDER BY revision DESC LIMIT 25')
        .all(project, memoryKey(rest.trim())) as MemoryRecord[]).map(publicRecord)
    }
    if (action === 'set' || action === 'forget' || action === 'purge') {
      const data: unknown = JSON.parse(rest)
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('请在命令后提供 JSON 对象。')
      const fields = data as Record<string, unknown>
      const key = memoryKey(fields.key)
      if (action === 'purge' && fields.confirm !== key) throw new Error('清除不可撤回；confirm 必须等于记忆 key。')
      return this.change(project, source, key, version(fields.expectedRevision), action === 'set' ? memoryInput(fields) : undefined, action === 'purge')
    }
    return { commands: ['/memory set {"key":"power.vdd","type":"constraint","text":"1.80 V"}',
      '/memory forget {"key":"power.vdd","expectedRevision":1}', '/memory list', '/memory history power.vdd', '/memory export', '/memory profile',
      '/memory purge {"key":"power.vdd","expectedRevision":2,"confirm":"power.vdd"}'] }
  }

  recordProfile(project: string, source: ContextSource, kind: string, data: Record<string, unknown>) {
    try {
      const id = this.db.prepare('INSERT INTO context_events(project,conversation,reply,at,kind,data) VALUES(?,?,?,?,?,?)')
        .run(project, source.conversation, source.reply, Date.now(), kind, JSON.stringify(data)).lastInsertRowid
      if (Number(id) % 100 === 0) this.db.prepare(`DELETE FROM context_events WHERE id IN (
        SELECT id FROM context_events ORDER BY id DESC LIMIT -1 OFFSET 10000
      )`).run()
    } catch { /* Optional diagnostic storage must not affect the task. */ }
  }

  archive(project: string, conversation: string, value: Observation, location = `${value.tool}/${value.action}`): string | undefined {
    const content = JSON.stringify(value)
    const bytes = Buffer.byteLength(content)
    if (bytes > maxArchiveBytes) return undefined
    const id = createHash('sha256').update(content).digest('hex')
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT 1 FROM observations WHERE project=? AND id=?').get(project, id)
      if (!existing) {
        const total = Number(this.db.prepare('SELECT COALESCE(SUM(bytes),0) AS bytes FROM observations WHERE project=?').get(project)?.bytes)
        if (total + bytes > archiveStorageLimit) return undefined
        this.db.prepare('INSERT INTO observations VALUES(?,?,?,?)').run(project, id, bytes, content)
      }
      this.db.prepare('INSERT OR IGNORE INTO observation_refs(project,conversation,id) VALUES(?,?,?)').run(project, conversation, id)
      const ref = this.db.prepare('SELECT ref FROM observation_refs WHERE project=? AND conversation=? AND id=?').get(project, conversation, id)?.ref
      if (typeof ref !== 'number') return undefined
      this.db.prepare('INSERT OR IGNORE INTO observation_locations VALUES(?,?)').run(ref, location.slice(0, 400))
      return `obs_${ref}`
    })
  }

  findObservations(project: string, conversation: string, query: string) {
    const term = query.trim().toLowerCase().slice(0, 120)
    const exactField = /^(?:page=[0-9]+|(?:sheet|board|project)=[^\s]+)$/.test(term)
    const matches = exactField ? "instr(' '||lower(l.location)||' ',' '||?||' ')" : 'instr(lower(l.location),?)'
    return (this.db.prepare(`SELECT r.ref,l.location FROM observation_refs r LEFT JOIN observation_locations l USING(ref)
      WHERE r.project=? AND r.conversation=? AND (?='' OR ${matches}>0)
      ORDER BY r.ref DESC,l.location LIMIT 12`).all(project, conversation, term, term) as { ref: number; location: string | null }[])
      .map(({ ref, location }) => ({ archiveId: `obs_${ref}`, location }))
  }

  readObservation(project: string, conversation: string, id: string): Observation | undefined {
    const ref = /^obs_([1-9][0-9]{0,14})$/.exec(id)
    if (!ref && !/^[0-9a-f]{64}$/.test(id)) return undefined
    const row = this.db.prepare(`SELECT o.id,o.content FROM observation_refs a JOIN observations o USING(project,id)
      WHERE a.project=? AND a.conversation=? AND ${ref ? 'a.ref' : 'a.id'}=?`).get(project, conversation, ref ? Number(ref[1]) : id)
    if (typeof row?.content !== 'string' || createHash('sha256').update(row.content).digest('hex') !== row.id) return undefined
    return JSON.parse(row.content) as Observation
  }

  close() { this.db.close() }
}
