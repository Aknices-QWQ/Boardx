// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createForegroundReviewTool, type ForegroundCheckpoint } from './foreground-review.js'
import type { DesignModelMetrics } from './hardware-design-graph.js'

const metrics: DesignModelMetrics = {
  role: 'quality',
  providerId: 'mock',
  modelId: 'mock-quality',
  candidate: 'setup',
  durationMs: 5,
  modelCalls: 1,
  toolCalls: 0,
  toolDurationMs: 0,
}

function execute(tool: ReturnType<typeof createForegroundReviewTool>, input: unknown, signal?: AbortSignal) {
  return tool.execute('call-1', input as never, signal, undefined, undefined as never)
}

test('design_checkpoint records a passing review and returns the verdict to the chat', async () => {
  const prompts: string[] = []
  const recorded: ForegroundCheckpoint[] = []
  const tool = createForegroundReviewTool({
    evidence: () => [{ toolName: 'schematic_write', saved: true, verified: true }, { toolName: 'schematic_review', visual: true }],
    review: async (prompt) => { prompts.push(prompt); return { text: 'PASS\n网表与视觉审查均有回执。', metrics } },
    record: async checkpoint => { recorded.push(checkpoint) },
  })
  assert.equal(tool.name, 'design_checkpoint')
  assert.equal(tool.executionMode, 'sequential')

  const result = await execute(tool, { stage: 'schematic', artifact: '已按分块完成原理图并保存。', evidence: '主代理称已检查' })

  assert.equal(result.isError, undefined)
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].passed, true)
  assert.equal(recorded[0].stage, 'schematic')
  assert.equal(recorded[0].retryCount, 0)
  assert.deepEqual(recorded[0].metrics, [metrics])
  assert.equal((recorded[0].toolReceipts as unknown[]).length, 2)
  assert.match((result.content[0] as { text: string }).text, /通过/)
  assert.match(prompts[0], /没有可用工具/)
  assert.match(prompts[0], /原生图视觉审查/)
  assert.match(prompts[0], /阶段产物（模型提供，仅作摘要，非独立证据）/)
  assert.match(prompts[0], /真实工具回执（系统采集快照/)
  assert.match(prompts[0], /schematic_review/)
  assert.match(prompts[0], /第一行必须是精确的 PASS/)
})

test('a passing checkpoint starts a fresh bounded review cycle for later writes in the same stage', async () => {
  const recorded: ForegroundCheckpoint[] = []
  const tool = createForegroundReviewTool({
    evidence: () => [{ toolName: 'schematic_write', saved: true, verified: true }],
    review: async () => ({ text: 'PASS', metrics }),
    record: async checkpoint => { recorded.push(checkpoint) },
  })
  for (const artifact of ['第一批已核验', '第二批已核验', '第三批已核验', '最终已核验']) {
    const result = await execute(tool, { stage: 'schematic', artifact })
    assert.equal(result.isError, undefined)
  }
  assert.equal(recorded.length, 4)
  assert.ok(recorded.every(checkpoint => checkpoint.passed && checkpoint.retryCount === 0))
})

test('design_checkpoint records failed reviews, requires exact PASS, and limits attempts per stage', async () => {
  const recorded: ForegroundCheckpoint[] = []
  const replies = ['PASSED: 看起来不错', 'REVISE: 缺少仿真回执', '']
  const tool = createForegroundReviewTool({
    evidence: () => [{ toolName: 'ngspice_simulate', isError: false }],
    review: async () => ({ text: replies.shift() ?? '', metrics }),
    record: async checkpoint => { recorded.push(checkpoint) },
  })

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await execute(tool, { stage: 'schematic', artifact: `产物 ${attempt}` })
    assert.equal(result.isError, true)
    assert.equal((result.details as { passed: boolean }).passed, false)
  }
  assert.equal(recorded.length, 3)
  assert.deepEqual(recorded.map(checkpoint => checkpoint.passed), [false, false, false])
  assert.deepEqual(recorded.map(checkpoint => checkpoint.retryCount), [0, 1, 2])
  assert.match(JSON.stringify(recorded[0].verification), /review_not_passed/)
  assert.match(JSON.stringify(recorded[2].verification), /empty_review/)

  const limited = await execute(tool, { stage: 'schematic', artifact: '第四次' })
  assert.equal(limited.isError, true)
  assert.equal((limited.details as { limitReached: boolean }).limitReached, true)
  assert.equal(recorded.length, 3)

  const otherStage = createForegroundReviewTool({
    evidence: () => [],
    review: async () => ({ text: 'PASS', metrics }),
    record: async checkpoint => { recorded.push(checkpoint) },
  })
  const allowed = await execute(otherStage, { stage: 'pcb', artifact: 'PCB 布局摘要' })
  assert.equal(allowed.isError, undefined)
  assert.equal(recorded.at(-1)?.stage, 'pcb')
  assert.equal(recorded.at(-1)?.passed, true)
})

test('design_checkpoint does not pass when the review is unavailable and records the failure', async () => {
  const recorded: ForegroundCheckpoint[] = []
  const tool = createForegroundReviewTool({
    evidence: () => [{ toolName: 'research', isError: false }],
    review: async () => { throw new Error('模型不可达') },
    record: async checkpoint => { recorded.push(checkpoint) },
  })

  const result = await execute(tool, { stage: 'components', artifact: 'LDO 候选' })

  assert.equal(result.isError, true)
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].passed, false)
  assert.match(JSON.stringify(recorded[0].verification), /review_unavailable/)
  assert.match(JSON.stringify(recorded[0].verification), /模型不可达/)

  const brokenEvidence = createForegroundReviewTool({
    evidence: () => { throw new Error('回执不可用') },
    review: async () => { throw new Error('不应调用') },
    record: async checkpoint => { recorded.push(checkpoint) },
  })
  const evidenceResult = await execute(brokenEvidence, { stage: 'components', artifact: 'LDO 候选' })
  assert.equal(evidenceResult.isError, true)
  assert.equal(recorded.at(-1)?.passed, false)
  assert.match(JSON.stringify(recorded.at(-1)?.verification), /evidence_unavailable/)
})

test('design_checkpoint aborts without reviewing or recording duplicate side effects', async () => {
  const recorded: ForegroundCheckpoint[] = []
  const controller = new AbortController()
  let reviewCalls = 0
  const tool = createForegroundReviewTool({
    evidence: () => [],
    review: async (_prompt, signal) => {
      reviewCalls += 1
      controller.abort()
      assert.equal(signal, controller.signal)
      return { text: 'PASS', metrics }
    },
    record: async checkpoint => { recorded.push(checkpoint) },
  })

  const result = await execute(tool, { stage: 'review', artifact: '最终摘要' }, controller.signal)

  assert.equal(result.isError, true)
  assert.equal((result.details as { aborted: boolean }).aborted, true)
  assert.equal(reviewCalls, 1)
  assert.equal(recorded.length, 0)

  const preAborted = await execute(tool, { stage: 'review', artifact: '最终摘要' }, controller.signal)
  assert.equal(preAborted.isError, true)
  assert.equal(reviewCalls, 1)
  assert.equal(recorded.length, 0)
})
