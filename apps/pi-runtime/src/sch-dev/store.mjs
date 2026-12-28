// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { DatabaseSync } from 'node:sqlite'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const defaultRoot = () => resolve(process.env.BOARDX_SCH_DEV_ROOT ?? join(
  process.env.LOCALAPPDATA ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'Boardx', 'sch-dev'))
export const digest = value => createHash('sha256').update(value).digest('hex')
export const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

const schema = `
  CREATE TABLE IF NOT EXISTS writer (id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL, until_ms INTEGER NOT NULL) STRICT;
  INSERT OR IGNORE INTO writer VALUES (1, 0, 0);
  CREATE TABLE IF NOT EXISTS runs (
    run TEXT PRIMARY KEY, project TEXT NOT NULL, conversation TEXT NOT NULL, reply TEXT NOT NULL,
    epoch INTEGER NOT NULL, created INTEGER NOT NULL, ended INTEGER, outcome TEXT, next_seq INTEGER NOT NULL DEFAULT 1,
    coverage TEXT NOT NULL, meta TEXT NOT NULL, UNIQUE(project,run)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS run_lookup ON runs(project,conversation,reply,created DESC);
  CREATE INDEX IF NOT EXISTS run_recent ON runs(project,created DESC);
  CREATE TABLE IF NOT EXISTS blobs (
    project TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(project,hash)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, run TEXT NOT NULL, project TEXT NOT NULL, seq INTEGER NOT NULL,
    at INTEGER NOT NULL, kind TEXT NOT NULL, invocation TEXT, request TEXT, meta TEXT NOT NULL, blob TEXT,
    UNIQUE(run, seq), UNIQUE(project,run,id), FOREIGN KEY(project,run) REFERENCES runs(project,run) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS event_tool ON events(run,invocation,seq);
  CREATE INDEX IF NOT EXISTS event_request ON events(run,request,seq);
  CREATE INDEX IF NOT EXISTS event_blob ON events(project,blob);
  CREATE TABLE IF NOT EXISTS feedback (
    project TEXT NOT NULL, id TEXT NOT NULL, run TEXT NOT NULL, requested TEXT, linked TEXT,
    anchor TEXT NOT NULL, fingerprint TEXT NOT NULL, text TEXT NOT NULL, annotation TEXT, created INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'open', resolution TEXT, PRIMARY KEY(project,id),
    FOREIGN KEY(project,run) REFERENCES runs(project,run),
    FOREIGN KEY(project,run,linked) REFERENCES events(project,run,id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS feedback_recent ON feedback(project,state,created DESC);
  CREATE INDEX IF NOT EXISTS feedback_run ON feedback(run,anchor,requested);
  CREATE TABLE IF NOT EXISTS disabled_projects (project TEXT PRIMARY KEY) STRICT;
  CREATE TABLE IF NOT EXISTS expired (project TEXT NOT NULL, run TEXT NOT NULL, expired_at INTEGER NOT NULL, PRIMARY KEY(project,run)) STRICT;
`

const leaseMs = 15000
const maxBytes = 3 * 1024 ** 3
const softLimit = 2 * 1024 ** 3
const retentionMs = 30 * 86400000

export class TraceStore {
  constructor(root = defaultRoot(), readOnly = false) {
    this.root = root
    if (!readOnly) mkdirSync(root, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(root, 'trace.sqlite'), { readOnly, timeout: 1000 })
    try {
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000;')
      const version = this.db.prepare('PRAGMA user_version').get().user_version
      if (version > 1 || (readOnly && version !== 1)) throw new Error('unsupported_schema')
      if (!readOnly) {
        this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;')
        this.transaction(() => this.db.exec(`${schema} PRAGMA user_version=1;`))
        this.epoch = this.transaction(() => {
          const now = Date.now()
          const lease = this.db.prepare('UPDATE writer SET epoch=epoch+1, until_ms=? WHERE id=1 AND until_ms<=? RETURNING epoch').get(now + leaseMs, now)
          if (!lease) throw new Error('writer_busy')
          this.db.prepare(`UPDATE runs SET ended=?, outcome='interrupted',
            meta=json_set(meta,'$.tail','unknown_tail','$.interruption','writer_lost') WHERE ended IS NULL AND epoch<?`).run(now, lease.epoch)
          this.db.exec("UPDATE feedback SET anchor='unavailable' WHERE anchor='pending' AND run IN (SELECT run FROM runs WHERE ended IS NOT NULL)")
          return lease.epoch
        })
        this.removeOrphans()
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  transaction(action) {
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

  renew() {
    const now = Date.now()
    if (!this.db.prepare('UPDATE writer SET until_ms=? WHERE id=1 AND epoch=? AND until_ms>?').run(now + leaseMs, this.epoch, now).changes) {
      throw new Error('writer_lost')
    }
  }

  close() {
    try {
      if (this.epoch !== undefined) this.db.prepare('UPDATE writer SET until_ms=0 WHERE id=1 AND epoch=?').run(this.epoch)
    } finally { this.db.close() }
  }

  begin(data) {
    const { run, project, conversation, reply, meta, coverage } = data
    this.db.prepare('INSERT INTO runs(run,project,conversation,reply,epoch,created,coverage,meta) VALUES(?,?,?,?,?,?,?,?)')
      .run(run, project, conversation, reply, this.epoch, Date.now(), coverage, JSON.stringify(meta))
  }

  append(run, event, space, allowClosed = false) {
    const owner = this.db.prepare('SELECT project,next_seq,epoch,ended FROM runs WHERE run=?').get(run)
    if (!owner || (!allowClosed && (owner.epoch !== this.epoch || owner.ended !== null)) || this.db.prepare('SELECT 1 FROM events WHERE id=?').get(event.id)) return
    const { project, next_seq: seq } = owner
    let blob = null
    if (event.body !== undefined) {
      const body = JSON.stringify(event.body)
      const bytes = Buffer.byteLength(body)
      if (space.remaining >= bytes) {
        const hash = digest(body)
        try {
          if (!this.db.prepare('SELECT 1 FROM blobs WHERE project=? AND hash=?').get(project, hash)) {
            this.publish(project, hash, body)
            this.db.prepare('INSERT INTO blobs VALUES (?,?,?,?)').run(project, hash, bytes, '')
            space.remaining -= bytes
          }
          blob = hash
        } catch { event.meta = { ...event.meta, coverage: 'missing', reason: 'payload_write_failed' } }
      } else event.meta = { ...event.meta, coverage: 'missing', reason: 'storage_budget' }
    }
    this.db.prepare('INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(event.id, run, project, seq, event.at, event.kind, event.invocation ?? null, event.request ?? null, JSON.stringify(event.meta), blob)
    this.db.prepare('UPDATE runs SET next_seq=next_seq+1 WHERE run=?').run(run)
    this.db.prepare("UPDATE feedback SET linked=?, anchor='linked' WHERE project=? AND run=? AND requested=? AND anchor='pending'")
      .run(event.id, project, run, event.id)
  }

  blobPath(project, hash) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('invalid_blob_id')
    return join(this.root, 'blobs', digest(project), `${hash}.json`)
  }

  publish(project, hash, body) {
    const dir = join(this.root, 'blobs', digest(project))
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const path = this.blobPath(project, hash)
    if (existsSync(path) && digest(readFileSync(path)) === hash) return
    const temporary = join(dir, `${randomUUID()}.tmp`)
    try {
      const file = openSync(temporary, 'wx', 0o600)
      try { writeFileSync(file, body); fsyncSync(file) } finally { closeSync(file) }
      renameSync(temporary, path)
    } finally { rmSync(temporary, { force: true }) }
  }

  removeOrphans() {
    const root = join(this.root, 'blobs')
    if (!existsSync(root)) return
    try {
      const projects = new Map(this.db.prepare('SELECT DISTINCT project FROM blobs').all().map(row => [digest(row.project), row.project]))
      const hasBlob = this.db.prepare('SELECT 1 FROM blobs WHERE project=? AND hash=?')
      const cutoff = Date.now() - 3600_000
      for (const directory of readdirSync(root, { withFileTypes: true })) {
        if (!directory.isDirectory() || !/^[a-f0-9]{64}$/.test(directory.name)) continue
        const project = projects.get(directory.name)
        const dir = join(root, directory.name)
        for (const file of readdirSync(dir, { withFileTypes: true })) {
          const hash = /^([a-f0-9]{64})\.json$/.exec(file.name)?.[1]
          if (!file.isFile() || (!hash && !/^[a-f0-9-]{36}\.tmp$/.test(file.name))) continue
          const path = join(dir, file.name)
          if (statSync(path).mtimeMs < cutoff && (!hash || !project || !hasBlob.get(project, hash))) rmSync(path, { force: true })
        }
      }
    } catch { /* Reclaiming debris must not prevent diagnostics from opening. */ }
  }

  end(run, outcome) {
    this.db.prepare('UPDATE runs SET outcome=?,ended=? WHERE run=? AND epoch=? AND ended IS NULL').run(outcome, Date.now(), run, this.epoch)
    this.db.prepare("UPDATE feedback SET anchor='unavailable' WHERE run=? AND anchor='pending'").run(run)
  }

  saveFeedback(input, space) {
    const { project, id, conversation, reply, text, annotation = null, event = null } = input
    const fingerprint = digest(JSON.stringify([conversation, reply, input.run ?? null, event, text, annotation, input.attachment]))
    const old = this.db.prepare('SELECT id,run,anchor,fingerprint FROM feedback WHERE project=? AND id=?').get(project, id)
    if (old) return old.fingerprint === fingerprint ? { id, run: old.run, anchor: old.anchor, duplicate: true } : { error: 'id_conflict' }
    let record = input.run
      ? this.db.prepare('SELECT * FROM runs WHERE project=? AND run=? AND conversation=? AND reply=?').get(project, input.run, conversation, reply)
      : this.db.prepare('SELECT * FROM runs WHERE project=? AND conversation=? AND reply=? ORDER BY created DESC LIMIT 1').get(project, conversation, reply)
    if (!record && input.run) return { error: 'scope_not_found' }
    if (!record) {
      if (!input.legacy) return { error: 'scope_not_found' }
      const run = randomUUID()
      this.begin({ run, project, conversation, reply, coverage: 'legacy', meta: input.legacy })
      this.end(run, 'completed')
      record = this.db.prepare('SELECT * FROM runs WHERE run=?').get(run)
    }
    const anchor = event ? this.db.prepare('SELECT run,project FROM events WHERE id=?').get(event) : undefined
    if (anchor && (anchor.run !== record.run || anchor.project !== project)) return { error: 'scope_not_found' }
    const anchorState = !event ? 'run' : anchor ? 'linked' : record.ended === null ? 'pending' : 'unavailable'
    let savedAnnotation = annotation
    if (input.attachment) {
      const artifact = randomUUID()
      this.append(record.run, { id: artifact, at: Date.now(), kind: 'feedback.image', meta: { source: 'user_image',
        width: input.attachment.width, height: input.attachment.height }, body: { image: input.attachment.image } }, space, true)
      savedAnnotation = { ...annotation, attachment: artifact }
    }
    this.db.prepare('INSERT INTO feedback(project,id,run,requested,linked,anchor,fingerprint,text,annotation,created) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(project, id, record.run, event, anchor ? event : null, anchorState, fingerprint, text, savedAnnotation ? JSON.stringify(savedAnnotation) : null, Date.now())
    return { id, run: record.run, anchor: anchorState }
  }

  batch(commands) {
    return this.transaction(() => {
      this.renew()
      const space = { remaining: maxBytes - this.db.prepare('SELECT COALESCE(SUM(bytes),0) bytes FROM blobs').get().bytes }
      return commands.map(command => {
        switch (command.type) {
          case 'begin': return this.begin(command.data)
          case 'event': return this.append(command.run, command.event, space)
          case 'end': return this.end(command.run, command.outcome)
          case 'feedback': return this.saveFeedback(command.data, space)
          case 'resolve': {
            const { project, id, state, reason } = command.data
            const changed = this.db.prepare('UPDATE feedback SET state=?,resolution=? WHERE project=? AND id=?').run(state, reason, project, id).changes
            return changed ? { id, state } : { error: 'scope_not_found' }
          }
          case 'project_enabled': {
            const { project, enabled } = command.data
            if (enabled) this.db.prepare('DELETE FROM disabled_projects WHERE project=?').run(project)
            else this.db.prepare('INSERT OR IGNORE INTO disabled_projects VALUES (?)').run(project)
            return { enabled }
          }
          default: throw new Error('invalid_command')
        }
      })
    })
  }

  prune(now = Date.now()) {
    const garbage = this.transaction(() => {
      this.renew()
      this.db.prepare("UPDATE feedback SET anchor='unavailable' WHERE anchor='pending' AND created < ?").run(now - 60000)
      const used = this.db.prepare('SELECT COALESCE(SUM(bytes),0) bytes FROM blobs').get().bytes
      const cutoff = used > softLimit ? now : now - retentionMs
      const runs = this.db.prepare(`SELECT run,project FROM runs WHERE ended < ?
        AND NOT EXISTS(SELECT 1 FROM feedback WHERE feedback.run=runs.run) ORDER BY created LIMIT 30`).all(cutoff)
      for (const row of runs) {
        this.db.prepare('INSERT OR IGNORE INTO expired VALUES (?,?,?)').run(row.project, row.run, now)
        this.db.prepare('DELETE FROM runs WHERE run=?').run(row.run)
      }
      let removedPayloads = false
      if (used > softLimit) {
        const candidates = this.db.prepare(`SELECT e.id FROM events e JOIN runs r ON r.run=e.run WHERE e.blob IS NOT NULL
          AND r.ended IS NOT NULL AND NOT EXISTS(SELECT 1 FROM feedback f WHERE f.run=e.run AND (
            (f.state IN ('open','investigating','needs_evidence') AND f.requested IS NULL) OR f.linked=e.id OR
            f.linked IN(SELECT a.id FROM events a WHERE a.run=e.run AND
              ((a.invocation IS NOT NULL AND a.invocation=e.invocation) OR (a.request IS NOT NULL AND a.request=e.request))) OR
            json_extract(f.annotation,'$.imageEvent')=e.id OR json_extract(f.annotation,'$.sheetEvent')=e.id OR json_extract(f.annotation,'$.attachment')=e.id
          )) ORDER BY r.ended,e.seq LIMIT 100`).all()
        for (const { id } of candidates) this.db.prepare(`UPDATE events SET blob=NULL,
          meta=json_set(meta,'$.coverage','expired','$.reason','retention_budget') WHERE id=?`).run(id)
        removedPayloads = candidates.length > 0
      }
      this.db.prepare('DELETE FROM expired WHERE expired_at < ?').run(now - retentionMs * 3)
      return runs.length || removedPayloads ? this.db.prepare(`DELETE FROM blobs WHERE NOT EXISTS(
        SELECT 1 FROM events WHERE events.project=blobs.project AND events.blob=blobs.hash) RETURNING project,hash`).all() : []
    })
    if (garbage.length) this.transaction(() => {
      this.renew()
      for (const { project, hash } of garbage) {
        if (this.db.prepare('SELECT 1 FROM blobs WHERE project=? AND hash=?').get(project, hash)) continue
        try { rmSync(this.blobPath(project, hash), { force: true }) } catch { /* The index already marks it unavailable. */ }
      }
    })
  }

  listFeedback(project, state, limit = 10) {
    return this.db.prepare(`SELECT project,id,run,anchor,state,created,substr(text,1,220) text FROM feedback
       WHERE (? IS NULL OR project=?) AND (? IS NULL OR state=?) ORDER BY created DESC LIMIT ?`)
      .all(project ?? null, project ?? null, state ?? null, state ?? null, limit)
  }

  feedback(project, id) {
    const row = this.db.prepare(`SELECT f.*, r.coverage,r.outcome,r.epoch,r.meta run_meta FROM feedback f JOIN runs r ON r.run=f.run
      WHERE f.project=? AND f.id=?`).get(project, id)
    if (!row) return undefined
    const { fingerprint: _fingerprint, epoch: _epoch, run_meta, annotation, ...feedback } = row
    const event = row.linked ? this.event(project, row.linked) : null
    const nearby = this.events(project, row.run, Math.max(0, (event?.seq ?? 1) - 6), 12)
    const outcome = this.outcome(row)
    return { ...feedback, outcome, unknownTail: outcome === 'interrupted',
      annotation: annotation ? JSON.parse(annotation) : null, runMeta: JSON.parse(run_meta), event, nearby }
  }

  outcome(row) {
    if (row.outcome) return row.outcome
    const lease = this.db.prepare('SELECT epoch,until_ms FROM writer WHERE id=1').get()
    return lease?.epoch === row.epoch && lease.until_ms > Date.now() ? 'active_or_unconfirmed' : 'interrupted'
  }

  event(project, id, withBody = false) {
    const row = this.db.prepare('SELECT * FROM events WHERE project=? AND id=?').get(project, id)
    return row && this.format(row, withBody)
  }

  format(row, withBody = false) {
    const { meta, blob, ...rest } = row
    const result = { ...rest, meta: JSON.parse(meta), hasBody: blob !== null }
    if (!withBody || !blob) return result
    const stored = this.db.prepare('SELECT body,bytes FROM blobs WHERE project=? AND hash=?').get(row.project, blob)
    try {
      const body = stored && (stored.body || readFileSync(this.blobPath(row.project, blob), 'utf8'))
      if (!body || digest(body) !== blob) throw new Error('bad_blob')
      result.body = JSON.parse(body)
    } catch { result.meta = { ...result.meta, coverage: 'missing', reason: 'blob_unavailable' } }
    return result
  }

  events(project, run, after = 0, limit = 20, invocation, request) {
    const found = this.db.prepare('SELECT * FROM runs WHERE project=? AND run=?').get(project, run)
    if (!found) return { status: this.db.prepare('SELECT 1 FROM expired WHERE project=? AND run=?').get(project, run) ? 'expired' : 'not_found' }
    const rows = this.db.prepare(`SELECT * FROM events WHERE project=? AND run=? AND seq>?
      AND (? IS NULL OR invocation=?) AND (? IS NULL OR request=?) ORDER BY seq LIMIT ?`)
      .all(project, run, after, invocation ?? null, invocation ?? null, request ?? null, request ?? null, limit + 1)
    const items = []
    let bytes = 0
    for (const row of rows.slice(0, limit)) {
      const item = this.format(row)
      bytes += Buffer.byteLength(JSON.stringify(item))
      if (items.length && bytes > 12000) break
      items.push(item)
    }
    const outcome = this.outcome(found)
    return { status: 'ok', coverage: found.coverage, outcome, unknownTail: outcome === 'interrupted',
      items, nextCursor: rows.length > items.length ? items.at(-1).seq : null }
  }

  recent(project, limit) {
    return this.db.prepare('SELECT run,project,created,ended,outcome,coverage,epoch FROM runs WHERE project=? ORDER BY created DESC LIMIT ?').all(project, limit)
      .map(row => ({ run: row.run, project: row.project, created: row.created, ended: row.ended, coverage: row.coverage, outcome: this.outcome(row) }))
  }

  projectStatus(project) {
    return {
      enabled: !this.db.prepare('SELECT 1 FROM disabled_projects WHERE project=?').get(project),
      bytes: this.db.prepare('SELECT COALESCE(SUM(bytes),0) bytes FROM blobs WHERE project=?').get(project).bytes,
      runs: this.db.prepare('SELECT count(*) count FROM runs WHERE project=?').get(project).count,
      feedback: this.db.prepare('SELECT count(*) count FROM feedback WHERE project=?').get(project).count,
    }
  }
}
