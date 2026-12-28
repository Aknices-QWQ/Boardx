// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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
    assert.equal(resumed.finish(), 'review_required')
    assert.equal(store.hasActive('chat-1'), true)
    resumed.checkpoint({ stage: 'review', artifact: '最终验收', passed: true, retryCount: 0, verification: { status: 'passed' }, metrics: [], toolReceipts: [] })
    assert.equal(resumed.finish(), 'finished')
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
    let awaitingSteering = true
    const foreground = new ForegroundDesign(store, 'chat-1', 'reply-1', signal, () => awaitingSteering)
    foreground.checkpoint({ stage: 'schematic', artifact: '将写入新的去耦电容', passed: true, retryCount: 0, verification: { status: 'passed' }, metrics: [], toolReceipts: [] })
    let called = false
    const execute = async () => {
      called = true
      throw new Error('connection lost')
    }
    await assert.rejects(foreground.write('schematic_write', input, execute), /用户修正/)
    assert.equal(called, false)
    assert.equal(store.read(foreground.runId).some(event => event.kind === 'intent'), false)
    awaitingSteering = false
    await assert.rejects(foreground.write('schematic_write', input, execute), /connection lost/)
    assert.equal(called, true)
    store.close()

    store = new ForegroundDesignStore(path)
    const resumed = new ForegroundDesign(store, 'chat-1', 'reply-2', signal)
    assert.match(resumed.recoveryPrompt(), /禁止重放/)
    assert.equal(resumed.finish(), 'needs_reconciliation')
    await assert.rejects(resumed.write('schematic_write', input, async () => ({ details: { receipt: { verified: true, saved: true } } })), /回读/)
    resumed.observeRead('schematic_operations', 'get_context', {
      details: { projectUuid: 'project-1', sheetId: 'sheet-1', components: [], wires: [] },
    })
    resumed.checkpoint({ stage: 'schematic', artifact: '核对后需补充一个电容', passed: true, retryCount: 0, verification: { status: 'passed' }, metrics: [], toolReceipts: [] })
    await assert.rejects(resumed.write('schematic_write', input, async () => ({ details: { receipt: { verified: true, saved: true } } })), /相同/)
    resumed.checkpoint({ stage: 'schematic', artifact: '仅补充不同操作', passed: true, retryCount: 0, verification: { status: 'passed' }, metrics: [], toolReceipts: [] })
    resumed.checkpoint({ stage: 'review', artifact: '仅覆盖写前版本', passed: true, retryCount: 0, verification: { status: 'passed' }, metrics: [], toolReceipts: [] })
    const result = await resumed.write('schematic_write', { ...input, operations: [{ type: 'place', designator: 'C2' }] }, async () => ({ details: { receipt: { verified: true, saved: true } } }))
    assert.equal(result.details !== undefined, true)
    assert.equal(resumed.finish(), 'review_required')
  } finally {
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('applied steering invalidates review and survives restart without discarding the original objective', () => {
  const store = new ForegroundDesignStore(':memory:')
  const signal = new AbortController().signal
  try {
    const first = new ForegroundDesign(store, 'chat', 'reply-1', signal)
    first.startReply('sensor board at 3.3 V')
    first.checkpoint({ stage: 'review', artifact: '3.3 V result', passed: true, retryCount: 0, verification: {}, metrics: [], toolReceipts: [] })
    first.objectiveChanged('use a 5 V supply')
    assert.equal(first.finish(), 'review_required')

    const resumed = new ForegroundDesign(store, 'chat', 'reply-2', signal)
    resumed.startReply('continue, use USB power')
    resumed.objectiveChanged('limit input current to 100 mA')
    assert.deepEqual(resumed.reviewObjective(), [
      'sensor board at 3.3 V', 'use a 5 V supply', 'continue, use USB power', 'limit input current to 100 mA',
    ])
    assert.equal(resumed.finish(), 'review_required')
  } finally {
    store.close()
  }
})

test('a background page can remain unverified without allowing the design to finish', async () => {
  const store = new ForegroundDesignStore(':memory:')
  const signal = new AbortController().signal
  const target = { projectUuid: 'project', sheetId: 'sheet' }
  try {
    const first = new ForegroundDesign(store, 'chat', 'reply-1', signal)
    first.checkpoint({ stage: 'schematic', artifact: '后台写入', passed: true, retryCount: 0, verification: {}, metrics: [], toolReceipts: [] })
    await first.write('schematic_write', { target }, async () => ({ details: { receipt: { id: 'page-1', background: true } } }))
    const resumed = new ForegroundDesign(store, 'chat', 'reply-2', signal)
    assert.deepEqual(resumed.backgroundReceipts(), [{ receiptId: 'page-1', target }])
    resumed.checkpoint({ stage: 'review', artifact: '最终复核', passed: true, retryCount: 0, verification: {}, metrics: [], toolReceipts: [] })
    assert.equal(resumed.finish(), 'needs_reconciliation')
    assert.equal(resumed.finish(new Set(['other-page'])), 'needs_reconciliation')
    assert.equal(resumed.finish(new Set(['page-1'])), 'finished')
  } finally {
    store.close()
  }
})

test('reading an uncertain operation does not allow replay with reordered object keys', async () => {
  const store = new ForegroundDesignStore(':memory:')
  const signal = new AbortController().signal
  const target = { projectUuid: 'project', sheetId: 'sheet' }
  const input = { target, operations: [{ type: 'place' }] }
  const checkpoint = { stage: 'schematic', artifact: '核对图页', passed: true, retryCount: 0, verification: {}, metrics: [], toolReceipts: [] }
  try {
    const first = new ForegroundDesign(store, 'chat', 'reply-1', signal)
    first.checkpoint(checkpoint)
    await assert.rejects(first.write('schematic_write', input, async () => { throw new Error('unknown outcome') }), /unknown outcome/)
    first.observeRead('schematic_operations', 'get_context', { details: { ...target, components: [], wires: [] } })
    first.checkpoint(checkpoint)
    const dispatch = async () => { assert.fail('uncertain write must not be dispatched again') }
    const reordered = { operations: input.operations, target: { sheetId: target.sheetId, projectUuid: target.projectUuid } }
    await assert.rejects(first.write('schematic_write', reordered, dispatch), /相同/)
    const resumed = new ForegroundDesign(store, 'chat', 'reply-2', signal)
    resumed.checkpoint(checkpoint)
    await assert.rejects(resumed.write('schematic_write', reordered, dispatch), /相同/)

    store.begin('legacy-chat', 'legacy-reply')
    const fingerprint = createHash('sha256').update(JSON.stringify(['schematic_write', input])).digest('hex')
    store.append('legacy-reply', { kind: 'intent', id: 'legacy-write', action: 'schematic_write', target, fingerprint })
    const legacy = new ForegroundDesign(store, 'legacy-chat', 'new-reply', signal)
    legacy.observeRead('schematic_operations', 'get_context', { details: { ...target, components: [], wires: [] } })
    legacy.checkpoint(checkpoint)
    await assert.rejects(legacy.write('schematic_write', input, dispatch), /相同/)
  } finally {
    store.close()
  }
})

