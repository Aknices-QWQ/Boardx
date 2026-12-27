// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ForegroundDesign } from './foreground-design.js'
import { ForegroundDesignStore } from './foreground-design-store.js'

test('foreground design journal persists checkpoints and reuses only unfinished runs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'boardx-foreground-'))
  const path = join(directory, 'journal.sqlite')
  const store = new ForegroundDesignStore(path)
  const signal = new AbortController().signal
  try {
    const first = new ForegroundDesign(store, 'chat-1', 'reply-1', signal)
    assert.equal(first.resumed, false)
    first.checkpoint({ stage: 'components', artifact: '器件已核验', passed: true, retryCount: 0, verification: { status: 'passed' }, metrics: [], toolReceipts: [] })
    const resumed = new ForegroundDesign(store, 'chat-1', 'reply-2', signal)
    assert.equal(resumed.runId, 'reply-1')
    assert.equal(resumed.resumed, true)
    assert.match(resumed.recoveryPrompt(), /器件已核验/)
    resumed.finish()
    const next = new ForegroundDesign(store, 'chat-1', 'reply-3', signal)
    assert.equal(next.runId, 'reply-3')
    assert.equal(next.resumed, false)
  } finally {
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('foreground EDA writes journal intent before execution and requires readback after interruption', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'boardx-foreground-write-'))
  const path = join(directory, 'journal.sqlite')
  let store = new ForegroundDesignStore(path)
  const signal = new AbortController().signal
  const input = { action: 'schematic_write', target: { projectUuid: 'project-1', sheetId: 'sheet-1' }, operations: [{ type: 'place' }] }
  try {
    const foreground = new ForegroundDesign(store, 'chat-1', 'reply-1', signal)
    foreground.checkpoint({ stage: 'schematic', artifact: '将写入新的去耦电容', passed: true, retryCount: 0, verification: { status: 'passed' }, metrics: [], toolReceipts: [] })
    let called = false
    await assert.rejects(foreground.write('schematic_write', input, async () => {
      called = true
      throw new Error('connection lost')
    }), /connection lost/)
    assert.equal(called, true)
    store.close()

    store = new ForegroundDesignStore(path)
    const resumed = new ForegroundDesign(store, 'chat-1', 'reply-2', signal)
    assert.match(resumed.recoveryPrompt(), /禁止重放/)
    await assert.rejects(resumed.write('schematic_write', input, async () => ({ details: { receipt: { verified: true, saved: true } } })), /回读/)
    resumed.observeRead('schematic_operations', 'get_context', {
      details: { projectUuid: 'project-1', sheetId: 'sheet-1', components: [], wires: [] },
    })
    resumed.checkpoint({ stage: 'schematic', artifact: '核对后需补充一个电容', passed: true, retryCount: 0, verification: { status: 'passed' }, metrics: [], toolReceipts: [] })
    await assert.rejects(resumed.write('schematic_write', input, async () => ({ details: { receipt: { verified: true, saved: true } } })), /相同/)
    resumed.checkpoint({ stage: 'schematic', artifact: '仅补充不同操作', passed: true, retryCount: 0, verification: { status: 'passed' }, metrics: [], toolReceipts: [] })
    const result = await resumed.write('schematic_write', { ...input, operations: [{ type: 'place', designator: 'C2' }] }, async () => ({ details: { receipt: { verified: true, saved: true } } }))
    assert.equal(result.details !== undefined, true)
  } finally {
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

