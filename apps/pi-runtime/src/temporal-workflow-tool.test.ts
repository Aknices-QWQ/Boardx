// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createLongDesignTool } from './temporal-workflow-tool.js'

test('long-design tool starts a workflow and returns its durable id to chat', async () => {
  const events: Record<string, unknown>[] = []
  let received: { task: string; workspacePath: string; edaProjectUuid?: string } | undefined
  const tool = createLongDesignTool({
    workspacePath: 'C:/workspace',
    edaProjectUuid: 'eda-project',
    sendEvent: (event) => events.push(event),
  }, async (input) => {
    received = input
    return { workflowId: 'workflow-123' }
  })

  const result = await tool.execute('call-1', { task: '设计一块具有 5V 输入和 3.3V 输出的完整电源板。' }, undefined, () => {}, undefined as never)

  assert.equal(received?.task, '设计一块具有 5V 输入和 3.3V 输出的完整电源板。')
  assert.equal(received?.workspacePath, 'C:/workspace')
  assert.equal(received?.edaProjectUuid, 'eda-project')
  assert.deepEqual(events, [{ type: 'workflow_started', workflowId: 'workflow-123', task: received?.task }])
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].type === 'text' ? result.content[0].text : '', /workflow-123/)
})

test('long-design tool reports a readable startup failure and does not claim success', async () => {
  const events: Record<string, unknown>[] = []
  const tool = createLongDesignTool({ workspacePath: 'C:/workspace', sendEvent: (event) => events.push(event) }, async () => {
    throw new Error('Temporal worker is unavailable')
  })

  const result = await tool.execute('call-2', { task: '设计一块完整的 USB-C 输入电源管理板。' }, undefined, () => {}, undefined as never)

  assert.equal(result.isError, true)
  assert.match(result.content[0].type === 'text' ? result.content[0].text : '', /Temporal worker is unavailable/)
  assert.deepEqual(events, [{ type: 'workflow_start_failed', error: '长程设计未启动：Temporal worker is unavailable' }])
})
