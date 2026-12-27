// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

const contract = await readFile(new URL('../docs/sch-agent-dev-contract.md', import.meta.url), 'utf8')

function example(marker, language) {
  const block = new RegExp(`<!-- ${marker} -->\\r?\\n\`\`\`${language}\\r?\\n([\\s\\S]*?)\\r?\\n\`\`\``).exec(contract)
  assert.ok(block, `Missing ${marker} example`)
  return block[1]
}

function openDb(t, path = ':memory:') {
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  db.exec(example('sch-dev-core-schema-v1', 'sql'))
  return db
}

test('documented foreign keys reject a cross-project run, event parent, or linked feedback', t => {
  const db = openDb(t)
  db.exec(`
    INSERT INTO runs(run_id, project_id, owner_epoch, started_at_ms) VALUES ('r1','p1',1,0), ('r2','p2',1,0);
    INSERT INTO events(event_id, project_id, run_id, seq, at_ms, kind) VALUES ('e1','p1','r1',1,0,'tool'), ('e2','p2','r2',1,0,'tool');
  `)
  assert.throws(() => db.exec(`INSERT INTO events(event_id, project_id, run_id, seq, at_ms, kind)
    VALUES ('wrong-project','p1','r2',2,0,'tool')`), /FOREIGN KEY constraint failed/)
  assert.throws(() => db.exec(`INSERT INTO events(event_id, project_id, run_id, seq, at_ms, kind, parent_event_id)
    VALUES ('wrong-parent','p1','r1',2,0,'tool','e2')`), /FOREIGN KEY constraint failed/)
  assert.throws(() => db.exec(`INSERT INTO feedback
    VALUES ('p1','f1','r1','e2','e2','linked','fingerprint','wrong event')`), /FOREIGN KEY constraint failed/)
  assert.throws(() => db.exec(`INSERT INTO feedback
    VALUES ('p1','f1','r1',NULL,'e1','linked','fingerprint','incoherent anchor')`), /CHECK constraint failed/)
})

test('a pending feedback and its exact anchor can be linked without duplicating a retried submission', t => {
  const db = openDb(t)
  db.exec(`INSERT INTO runs(run_id, project_id, owner_epoch, started_at_ms) VALUES ('r1','p1',1,0)`)
  const insertFeedback = db.prepare(`INSERT INTO feedback
    VALUES ('p1','f1','r1','e2',NULL,'pending',?,'画面线绕远了')
    ON CONFLICT(project_id, feedback_id) DO NOTHING`)
  const lookup = db.prepare('SELECT anchor_state, linked_event_id, request_fingerprint FROM feedback WHERE project_id = ? AND feedback_id = ?')
  assert.equal(insertFeedback.run('same-content').changes, 1)
  assert.equal(insertFeedback.run('same-content').changes, 0)
  assert.equal(lookup.get('p1', 'f1').anchor_state, 'pending')
  assert.equal(insertFeedback.run('different-content').changes, 0)
  assert.equal(lookup.get('p1', 'f1').request_fingerprint, 'same-content', 'writing code can detect a conflicting retry without altering the original')

  db.exec(`BEGIN IMMEDIATE;
    INSERT INTO events(event_id, project_id, run_id, seq, at_ms, kind, parent_event_id)
      VALUES ('e2','p1','r1',2,1,'tool-end','e1');
    INSERT INTO events(event_id, project_id, run_id, seq, at_ms, kind)
      VALUES ('e1','p1','r1',1,0,'tool-start');
    UPDATE runs SET next_seq = 3 WHERE run_id = 'r1';
    UPDATE feedback SET anchor_state = 'linked', linked_event_id = 'e2'
      WHERE project_id = 'p1' AND run_id = 'r1' AND requested_event_id = 'e2' AND anchor_state = 'pending';
    COMMIT;`)
  const result = lookup.get('p1', 'f1')
  assert.equal(result.anchor_state, 'linked')
  assert.equal(result.linked_event_id, 'e2')
  assert.equal(db.prepare('SELECT count(*) AS count FROM feedback').get().count, 1)
  assert.throws(() => db.exec(`INSERT INTO events(event_id, project_id, run_id, seq, at_ms, kind)
    VALUES ('same-sequence','p1','r1',2,2,'tool')`), /UNIQUE constraint failed/)
})

test('writer takeover after reopen leaves the old write evidence unknown and preserves monotonic cursors', async t => {
  const directory = await mkdtemp(join(process.env.OPENCODE_TEST_TMP ?? tmpdir(), 'boardx-sch-dev-contract-'))
  const path = join(directory, 'diagnostic.sqlite')
  try {
    const oldWriter = new DatabaseSync(path)
    try {
      oldWriter.exec(example('sch-dev-core-schema-v1', 'sql'))
      oldWriter.exec(`BEGIN IMMEDIATE;
        UPDATE writer_lease SET owner_epoch = 1, owner_id = 'before-restart', valid_until_ms = 20;
        INSERT INTO runs(run_id, project_id, owner_epoch, started_at_ms, next_seq) VALUES ('r1','p1',1,1,3);
        INSERT INTO events(event_id, project_id, run_id, seq, at_ms, kind, evidence_state)
          VALUES ('started','p1','r1',1,1,'run-start','captured'), ('write','p1','r1',2,2,'write-intent','partial');
        INSERT INTO feedback VALUES ('p1','f1','r1','write','write','linked','original','查这次未确认写入');
        COMMIT;`)
    } finally { oldWriter.close() }

    const writer = new DatabaseSync(path)
    try {
      writer.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE')
      const takeover = writer.prepare(`UPDATE writer_lease
        SET owner_epoch = owner_epoch + 1, owner_id = ?, valid_until_ms = ?
        WHERE owner_epoch = ? AND valid_until_ms <= ?`)
      assert.equal(takeover.run('too-early', 100, 1, 19).changes, 0)
      assert.equal(takeover.run('after-restart', 100, 1, 21).changes, 1)
      writer.exec(`UPDATE runs SET outcome = 'interrupted' WHERE owner_epoch < 2 AND outcome IS NULL;
        UPDATE runs SET retained_from_seq = 2 WHERE run_id = 'r1';
        UPDATE events SET evidence_state = 'expired' WHERE event_id = 'started';
        COMMIT;`)

      const staleAppend = writer.prepare(`INSERT INTO events(event_id, project_id, run_id, seq, at_ms, kind)
        SELECT 'stale', r.project_id, r.run_id, r.next_seq, 22, 'write-replayed' FROM runs AS r
        JOIN writer_lease AS w ON w.owner_epoch = r.owner_epoch
        WHERE r.run_id = 'r1' AND w.owner_epoch = ? AND r.outcome IS NULL`)
      assert.equal(staleAppend.run(1).changes, 0)
      const summary = writer.prepare(`SELECT r.outcome, r.retained_from_seq, r.next_seq, e.kind, e.evidence_state
        FROM feedback AS f JOIN runs AS r ON r.run_id = f.run_id
        JOIN events AS e ON e.event_id = f.linked_event_id WHERE f.project_id = 'p1' AND f.feedback_id = 'f1'`).get()
      assert.deepEqual({ ...summary }, { outcome: 'interrupted', retained_from_seq: 2, next_seq: 3,
        kind: 'write-intent', evidence_state: 'partial' })
      const query = writer.prepare('SELECT event_id FROM events WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?')
      assert.equal(0 < summary.retained_from_seq - 1, true, 'an older cursor is expired')
      assert.deepEqual(query.all('r1', summary.retained_from_seq - 1, 20).map(row => row.event_id), ['write'])
    } finally { writer.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('documented retry example preserves feedback ID and represents an unobserved after-state as unknown', () => {
  const { create, accepted, reopened } = JSON.parse(example('sch-dev-feedback-example', 'json'))
  assert.equal(create.feedbackId, accepted.feedbackId)
  assert.equal(create.feedbackId, reopened.feedbackId)
  assert.equal(accepted.anchorState, 'pending')
  assert.equal(reopened.anchorState, 'linked')
  assert.deepEqual(reopened.coverage.find(part => part.part === 'after'), {
    part: 'after', status: 'missing', reason: 'readback_not_observed',
  })
  assert.equal(reopened.writeState.written, 'unknown')
  assert.equal(reopened.writeState.verified, false)
})
