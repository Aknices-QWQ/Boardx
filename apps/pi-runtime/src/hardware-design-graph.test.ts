// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import test from 'node:test'
import { buildDesignWorkItemPrompt, buildHardwareDesignGraph, createDesignWorkItem, runDesignWorkItem, type DesignModelMetrics } from './hardware-design-graph.js'

test('hardware design graph executes each specialist in order and returns stage artifacts', async () => {
  const prompts: string[] = []
  const graph = buildHardwareDesignGraph(async (prompt) => {
    prompts.push(prompt)
    return `artifact-${prompts.length}`
  })

  const result = await graph.invoke({ task: '5V to 3.3V, 1A power supply' })

  assert.equal(prompts.length, 6)
  assert.equal(result.requirements, 'artifact-1')
  assert.equal(result.components, 'artifact-2')
  assert.equal(result.schematic, 'artifact-3')
  assert.equal(result.simulation, 'artifact-4')
  assert.equal(result.pcb, 'artifact-5')
  assert.equal(result.review, 'artifact-6')
  assert.match(prompts[1], /artifact-1/)
  assert.match(prompts[5], /artifact-5/)
  assert.match(prompts[2], /原理图绘制要点/)
  assert.match(prompts[2], /相邻无源器件中心距 40–60/)
  assert.doesNotMatch(prompts[2], /USB-C 5V 输入、3\.3V MCU 传感器板/)
})

test('schematic work-item prompt includes visual and electrical audit rules', () => {
  const prompt = buildDesignWorkItemPrompt(createDesignWorkItem('run-0:schematic', 'schematic', 'draw a local circuit', {}))
  assert.match(prompt, /电气审查和视觉审查分别进行/)
  assert.match(prompt, /只有 EDA 明确确认 saved=true 才报告已保存/)
  assert.match(prompt, /普通导线默认省略 netName/)
  assert.match(prompt, /文字与导线重叠时/)
  assert.match(prompt, /原生图审查证据/)
  assert.doesNotMatch(prompt, /USB-C 5V 输入、3\.3V MCU 传感器板/)
  assert.doesNotMatch(prompt, /同一模块内.*局部母线/s)
})

test('schematic quality gate skips inspection without a saved drawing or available tools', async () => {
  const workItem = createDesignWorkItem('run-0:schematic-gate', 'schematic', 'inspect final schematic image', {})
  let gate: { tools: string[]; budget: number } | undefined
  const model = async (_prompt: string, _onEvent: unknown, role: 'fast' | 'quality', tools: string[], maxToolCalls: number) => {
    if (role === 'quality') gate = { tools, budget: maxToolCalls }
    return { text: 'PASS\n图面和连接均已核验。', metrics: { role, candidate: role, providerId: 'p', modelId: role, durationMs: 1, modelCalls: 1, toolCalls: 0, toolDurationMs: 0 } }
  }
  const result = await runDesignWorkItem(workItem, model, undefined, { availableTools: ['schematic_operations', 'schematic_write'] })
  assert.equal(result.passed, true)
  assert.deepEqual(gate, { tools: [], budget: 0 })
  const recoveryReceipts = [{ toolName: 'schematic_write', target: { projectUuid: 'p', sheetId: 's' }, verified: true, saved: true }]
  await runDesignWorkItem(workItem, model, undefined, { availableTools: [], recoveryReceipts })
  assert.deepEqual(gate, { tools: [], budget: 0 })
  await runDesignWorkItem({ ...workItem, maxToolCalls: 1 }, model, undefined, { availableTools: ['schematic_operations'], recoveryReceipts })
  assert.deepEqual(gate, { tools: ['schematic_operations'], budget: 1 })
  const { buildDesignQualityGatePrompt } = await import('./hardware-design-graph.js')
  assert.match(buildDesignQualityGatePrompt(workItem, 'saved'), /只读 schematic_operations 的 read_image/)
})

test('bounded design work items expose only assigned tools and require a quality gate', async () => {
  const workItem = createDesignWorkItem('run-1:components', 'components', 'design a sensor board', {})
  const calls: { role: string; tools: string[]; maxToolCalls: number }[] = []
  const metricsFor = (role: 'fast' | 'quality'): DesignModelMetrics => ({
    role, candidate: role === 'fast' ? 'deepseekv4-flash' : 'astra', providerId: 'provider', modelId: role,
    durationMs: 25, modelCalls: 1, toolCalls: 0, toolDurationMs: 0,
  })
  const result = await runDesignWorkItem(workItem, async (_prompt, _onEvent, role, allowedTools, maxToolCalls) => {
    calls.push({ role, tools: allowedTools, maxToolCalls })
    const text = role === 'fast' ? '候选器件与选型依据' : 'PASS\n验收项均有依据。'
    return { text, metrics: metricsFor(role) }
  }, undefined, { availableTools: ['ask_user', 'lcsc_catalog', 'research', 'pdf', 'pcb_operations', 'bash'] })

  assert.equal(result.passed, true)
  assert.equal(result.retryCount, 0)
  assert.deepEqual(calls.map((call) => call.role), ['fast', 'quality'])
  assert.deepEqual(calls[0].tools, ['ask_user', 'lcsc_catalog', 'research', 'pdf'])
  assert.deepEqual(calls[1].tools, [])
  assert.equal(calls[0].maxToolCalls, workItem.maxToolCalls)
  assert.equal(result.metrics.length, 2)
})

test('a rejected gate gets one read-only revision without repeating write tools', async () => {
  const workItem = createDesignWorkItem('run-2:schematic', 'schematic', 'place and connect the circuit', {})
  const calls: { role: string; tools: string[] }[] = []
  let fastAttempts = 0
  const metricsFor = (role: 'fast' | 'quality'): DesignModelMetrics => ({
    role, candidate: role === 'fast' ? 'gpt luna' : 'sol', providerId: 'provider', modelId: role,
    durationMs: 30, modelCalls: 1, toolCalls: 1, toolDurationMs: 8,
  })
  const result = await runDesignWorkItem(workItem, async (_prompt, _onEvent, role, allowedTools) => {
    calls.push({ role, tools: allowedTools })
    if (role === 'fast') {
      fastAttempts += 1
      return { text: fastAttempts === 1 ? 'first draft' : 'revised after inspection', metrics: metricsFor(role) }
    }
    return { text: calls.filter((call) => call.role === 'quality').length === 1 ? 'REVISE: inspect the actual write result' : 'PASS', metrics: metricsFor(role) }
  }, undefined, { availableTools: ['ask_user', 'schematic_operations', 'schematic_write', 'pcb_operations'] })

  assert.equal(result.passed, true)
  assert.equal(result.retryCount, 1)
  assert.equal(fastAttempts, 2)
  assert.ok(calls[0].tools.includes('schematic_write'))
  assert.deepEqual(calls[2].tools, ['ask_user', 'schematic_operations'])
  assert.deepEqual(calls[3].tools, [])
})

test('retry attempts share the work item tool-call budget', async () => {
  const workItem = createDesignWorkItem('run-3:components', 'components', 'select a regulator', {})
  const attempts: { role: string; maxToolCalls: number }[] = []
  let fastAttempts = 0
  const result = await runDesignWorkItem(workItem, async (_prompt, _onEvent, role, _allowedTools, maxToolCalls) => {
    attempts.push({ role, maxToolCalls })
    if (role === 'fast') {
      fastAttempts += 1
      return {
        text: `draft-${fastAttempts}`,
        metrics: {
          role, candidate: 'deepseekv4-flash', providerId: 'provider', modelId: 'model', durationMs: 10,
          modelCalls: 1, toolCalls: fastAttempts === 1 ? 12 : 2, toolDurationMs: 1,
        },
      }
    }
    const gateCount = attempts.filter((attempt) => attempt.role === 'quality').length
    return {
      text: gateCount === 1 ? 'REVISE: verify the selected current rating' : 'PASS',
      metrics: { role, candidate: 'astra', providerId: 'provider', modelId: 'model', durationMs: 10, modelCalls: 1, toolCalls: 0, toolDurationMs: 0 },
    }
  }, undefined, { availableTools: ['ask_user', 'lcsc_catalog', 'research'] })

  assert.equal(result.passed, true)
  assert.equal(attempts[0].maxToolCalls, workItem.maxToolCalls)
  assert.equal(attempts[2].maxToolCalls, workItem.maxToolCalls - 12)
})

test('final review must explicitly pass and escalates unresolved findings', async () => {
  const workItem = createDesignWorkItem('run-4:review', 'review', 'review the design', {})
  const calls: { role: string; tools: string[] }[] = []
  const result = await runDesignWorkItem(workItem, async (prompt, _onEvent, role, tools) => {
    calls.push({ role, tools })
    const text = prompt.includes('失败信息：') ? '停止交付并由用户处理未解决问题。' : 'REVISE: PCB 保存回执缺失。'
    return {
      text,
      metrics: { role, candidate: 'sol', providerId: 'provider', modelId: 'model', durationMs: 10, modelCalls: 1, toolCalls: 0, toolDurationMs: 0 },
    }
  })

  assert.equal(result.passed, false)
  assert.equal(result.verification.method, 'quality_model_review')
  assert.match(result.verification.escalation ?? '', /用户处理/)
  assert.deepEqual(calls, [{ role: 'quality', tools: [] }, { role: 'quality', tools: [] }])
})

test('quality gate receives tool receipts produced during the current attempt', async () => {
  const workItem = createDesignWorkItem('run-5:schematic', 'schematic', 'write and verify a schematic', {})
  const receipts: unknown[] = []
  let gateSawReceipt = false
  let gateTools: string[] = []
  let gateBudget = 0
  const result = await runDesignWorkItem(workItem, async (prompt, _onEvent, role, tools, maxToolCalls) => {
    if (role === 'fast') {
      receipts.push({ toolName: 'schematic_write', target: { projectUuid: 'p', sheetId: 's' }, verified: true, saved: true })
      return {
        text: 'schematic written, read back, and saved',
        metrics: { role, candidate: 'gpt luna', providerId: 'provider', modelId: 'model', durationMs: 10, modelCalls: 1, toolCalls: 1, toolDurationMs: 2 },
      }
    }
    gateTools = tools
    gateBudget = maxToolCalls
    gateSawReceipt = prompt.includes('"toolName": "schematic_write"') && prompt.includes('"saved": true')
    return {
      text: 'PASS\n写入工具回执确认已核验并保存。',
      metrics: { role, candidate: 'sol', providerId: 'provider', modelId: 'model', durationMs: 10, modelCalls: 1, toolCalls: 0, toolDurationMs: 0 },
    }
  }, undefined, { recoveryReceipts: receipts, availableTools: ['ask_user', 'schematic_operations', 'schematic_write'] })

  assert.equal(result.passed, true)
  assert.equal(gateSawReceipt, true)
  assert.deepEqual(gateTools, ['schematic_operations'])
  assert.equal(gateBudget, 2)
})

test('an exhausted stage quality gate triggers a quality-model escalation', async () => {
  const workItem = createDesignWorkItem('run-6:components', 'components', 'choose a power switch', {})
  let qualityCalls = 0
  const result = await runDesignWorkItem(workItem, async (prompt, _onEvent, role) => {
    if (prompt.includes('失败信息：')) {
      return {
        text: '停止后续设计并由用户补足证据。',
        metrics: { role, candidate: 'astra', providerId: 'provider', modelId: 'model', durationMs: 10, modelCalls: 1, toolCalls: 0, toolDurationMs: 0 },
      }
    }
    if (role === 'quality') qualityCalls += 1
    return {
      text: 'REVISE: 器件额定值缺少来源。',
      metrics: { role, candidate: role === 'fast' ? 'deepseekv4-flash' : 'astra', providerId: 'provider', modelId: 'model', durationMs: 10, modelCalls: 1, toolCalls: 0, toolDurationMs: 0 },
    }
  })

  assert.equal(result.passed, false)
  assert.equal(qualityCalls, 2)
  assert.match(result.verification.escalation ?? '', /用户补足证据/)
  assert.equal(result.metrics.length, 5)
})
