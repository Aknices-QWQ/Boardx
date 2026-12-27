// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import test from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DesignOrchestrationStore } from './design-orchestration-store.js'

test('design stage checkpoints survive store recreation and completed stages are cached', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'boardx-design-checkpoint-'))
  const workflowId = '12345678-1234-4234-8234-123456789abc'
  try {
    const store = new DesignOrchestrationStore(directory)
    const first = await store.beginStage(workflowId, 'schematic', { prompt: 'design task', workspacePath: 'C:/workspace' })
    assert.equal(first.cached, false)
    assert.equal(first.recovering, false)

    await store.recordToolReceipt(workflowId, 'schematic', { kind: 'user_answer', result: { supplement: '5V input' } })
    const restartedStore = new DesignOrchestrationStore(directory)
    const resumed = await restartedStore.beginStage(workflowId, 'schematic', { prompt: 'design task', workspacePath: 'C:/workspace' })
    assert.equal(resumed.cached, false)
    assert.equal(resumed.recovering, true)
    assert.equal(resumed.recoveryReceipts.length, 2)
    assert.equal((resumed.recoveryReceipts[0] as { kind: string }).kind, 'recovery_notice')

    await assert.rejects(
      () => restartedStore.beginStage(workflowId, 'schematic', { prompt: 'different task', workspacePath: 'C:/workspace' }),
      /不同的设计任务或 EDA 项目/,
    )

    await restartedStore.completeStage(workflowId, 'schematic', {
      artifact: 'schematic checkpoint',
      metrics: [{ role: 'fast', modelCalls: 2 }],
      verification: { status: 'passed' },
      retryCount: 1,
      passed: true,
    })
    const cached = await new DesignOrchestrationStore(directory).beginStage(workflowId, 'schematic', {
      prompt: 'design task', workspacePath: 'C:/workspace',
    })
    assert.equal(cached.cached, true)
    assert.equal(cached.stage?.artifact, 'schematic checkpoint')
    assert.deepEqual(cached.stage?.metrics, [{ role: 'fast', modelCalls: 2 }])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
