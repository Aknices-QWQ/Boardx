// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createUserQuestionTool } from './ask-user.js'

test('ask_user waits for validated answers and returns the optional supplement', async () => {
  const events: Record<string, unknown>[] = []
  const controller = new AbortController()
  const { tool, resolve } = createUserQuestionTool((event) => events.push(event))
  const execution = tool.execute('call-1', { questions: [
    { title: '输出电压', type: 'text' },
    { title: '是否隔离', type: 'single', options: ['隔离', '非隔离'] },
  ] }, controller.signal, undefined, undefined as never)

  const opened = events[0] as { type: string; request: { id: string } }
  assert.equal(opened.type, 'user_question')
  assert.equal(resolve(opened.request.id, {
    answers: ['5 V', { selected: ['未知'] }], supplement: '',
  }), 'invalid')

  assert.equal(resolve(opened.request.id, {
    answers: ['5 V', { selected: ['隔离'] }], supplement: '峰值负载为 1 A',
  }), 'accepted')
  const result = await execution
  assert.equal(result.isError, undefined)
  assert.deepEqual(result.details, {
    status: 'answered',
    result: {
      answers: [
        { question: { title: '输出电压', type: 'text' }, answer: '5 V' },
        { question: { title: '是否隔离', type: 'single', options: ['隔离', '非隔离'] }, answer: { selected: ['隔离'] } },
      ],
      supplement: '峰值负载为 1 A',
    },
  })
  assert.equal(events.at(-1)?.type, 'user_question_closed')
})

test('ask_user cancellation resolves the pending tool without an answer', async () => {
  const events: Record<string, unknown>[] = []
  const { tool, resolve } = createUserQuestionTool((event) => events.push(event))
  const execution = tool.execute('call-2', { questions: [{ title: '输入电压范围', type: 'text' }] }, undefined, undefined, undefined as never)
  const opened = events[0] as { request: { id: string } }
  assert.equal(resolve(opened.request.id, { cancelled: true }), 'accepted')
  const result = await execution
  assert.deepEqual(result.details, { status: 'cancelled' })
})
