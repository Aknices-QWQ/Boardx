// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { randomUUID } from 'node:crypto'
import { Type } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { askUserToolName, maxQuestionAnswerLength, maxQuestionSupplementLength, type UserQuestion, type UserQuestionAnswer, type UserQuestionRequest, type UserQuestionResult } from '../../../shared/user-question.js'

const title = Type.String({ minLength: 1, maxLength: 240 })
const options = Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { minItems: 2, maxItems: 8 })
const parameters = Type.Object({
  questions: Type.Array(Type.Union([
    Type.Object({ title, type: Type.Literal('text') }),
    Type.Object({ title, type: Type.Literal('single'), options }),
    Type.Object({ title, type: Type.Literal('multiple'), options }),
  ]), { minItems: 1, maxItems: 8 }),
})

function readAnswer(question: UserQuestion, value: unknown): UserQuestionAnswer | undefined {
  if (question.type === 'text') {
    if (typeof value !== 'string') return
    const text = value.trim()
    if (text && text.length <= maxQuestionAnswerLength) return text
    return
  }
  if (!value || typeof value !== 'object' || !('selected' in value) || !Array.isArray(value.selected)) return
  const selected: unknown[] = value.selected
  if (!selected.every((option): option is string => typeof option === 'string' && question.options.includes(option))) return
  if (new Set(selected).size !== selected.length) return
  const other = 'other' in value ? value.other : undefined
  if (other !== undefined && (typeof other !== 'string' || !other.trim() || other.trim().length > maxQuestionAnswerLength)) return
  const count = selected.length + Number(other !== undefined)
  if (!count || (question.type === 'single' && count !== 1)) return
  return { selected, ...(typeof other === 'string' ? { other: other.trim() } : {}) }
}

export function createUserQuestionTool(sendEvent: (event: Record<string, unknown>) => void, lifetime?: AbortSignal) {
  type Outcome = { status: 'answered'; result: UserQuestionResult } | { status: 'cancelled' }
  let pending: { request: UserQuestionRequest; finish: (outcome: Outcome) => void } | undefined

  async function ask(questions: UserQuestion[], signal?: AbortSignal): Promise<UserQuestionResult | undefined> {
    if (lifetime) signal = signal ? AbortSignal.any([signal, lifetime]) : lifetime
    if (pending || signal?.aborted) return
    const request = { id: randomUUID(), questions }
    const outcome = await new Promise<Outcome>((resolve) => {
      const cancel = () => pending?.finish({ status: 'cancelled' })
      const active = { request, finish: (value: Outcome) => {
        if (pending !== active) return
        pending = undefined
        signal?.removeEventListener('abort', cancel)
        sendEvent({ type: 'user_question_closed', id: request.id, ...value })
        resolve(value)
      } }
      pending = active
      signal?.addEventListener('abort', cancel, { once: true })
      sendEvent({ type: 'user_question', request })
      if (signal?.aborted) cancel()
    })
    return outcome.status === 'answered' ? outcome.result : undefined
  }

  const tool: ToolDefinition<typeof parameters> = {
    name: askUserToolName,
    label: '询问用户',
    description: 'Ask only for missing or conflicting information required to complete the current Boardx task safely and correctly. Batch unresolved blockers in one call. Boardx presents them in order and adds a final optional supplement step.',
    promptSnippet: 'Check the request and project context first. Ask before dependent research, selection, simulation, or design changes. Use the answers and supplement together. Follow up only on remaining critical blockers. Accept “未定” (unset) or “随便” (your choice) for optional details without asking again. If cancelled, do not infer answers or immediately repeat the request.',
    parameters,
    executionMode: 'sequential',
    async execute(_toolCallId, input, signal, _onUpdate, _context) {
      if (lifetime) signal = signal ? AbortSignal.any([signal, lifetime]) : lifetime
      if (signal?.aborted) return { content: [{ type: 'text', text: '询问已取消。' }], details: {}, isError: true }
      if (pending) return { content: [{ type: 'text', text: '已有询问正在等待回答。' }], details: {}, isError: true }
      const questions: UserQuestion[] = input.questions.map((question) => question.type === 'text'
        ? { ...question, title: question.title.trim() }
        : { ...question, title: question.title.trim(), options: question.options.map((option) => option.trim()) })
      if (questions.some((question) => !question.title || (question.type !== 'text' &&
        (question.options.includes('') || new Set(question.options).size !== question.options.length)))) {
        return { content: [{ type: 'text', text: '问题标题不能为空，选择题选项必须非空且互不重复。' }], details: {}, isError: true }
      }
      const request = { id: randomUUID(), questions }
      const outcome = await new Promise<Outcome>((resolve) => {
        const cancel = () => pending?.finish({ status: 'cancelled' })
        const active = { request, finish: (value: Outcome) => {
          if (pending !== active) return
          pending = undefined
          signal?.removeEventListener('abort', cancel)
          sendEvent({ type: 'user_question_closed', id: request.id, ...value })
          resolve(value)
        } }
        pending = active
        signal?.addEventListener('abort', cancel, { once: true })
        sendEvent({ type: 'user_question', request })
        if (signal?.aborted) cancel()
      })
      return { content: [{ type: 'text', text: JSON.stringify(outcome) }], details: outcome }
    },
  }

  return {
    tool,
    ask,
    resolve(id: string, input: unknown) {
      if (!pending || pending.request.id !== id) return 'closed'
      if (!input || typeof input !== 'object') return 'invalid'
      if ('cancelled' in input && input.cancelled === true) {
        pending.finish({ status: 'cancelled' })
        return 'accepted'
      }
      const { questions } = pending.request
      if (!('answers' in input) || !Array.isArray(input.answers) || input.answers.length !== questions.length ||
        !('supplement' in input) || typeof input.supplement !== 'string' || input.supplement.trim().length > maxQuestionSupplementLength) return 'invalid'
      const answers: UserQuestionResult['answers'] = []
      for (const [index, question] of questions.entries()) {
        const answer = readAnswer(question, input.answers[index])
        if (answer === undefined) return 'invalid'
        answers.push({ question, answer })
      }
      pending.finish({ status: 'answered', result: { answers, supplement: input.supplement.trim() } })
      return 'accepted'
    },
  }
}
