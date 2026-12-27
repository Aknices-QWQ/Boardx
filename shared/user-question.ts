// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

export const askUserToolName = 'ask_user'
export const maxQuestionAnswerLength = 500
export const maxQuestionSupplementLength = 2000
export const questionSupplementPrompt = '还有什么需要补充的吗？'

export type UserQuestion = { title: string } & (
  | { type: 'text' }
  | { type: 'single' | 'multiple'; options: string[] }
)

export type UserQuestionAnswer = string | { selected: string[]; other?: string }
export type UserQuestionRequest = { id: string; questions: UserQuestion[] }
export type UserQuestionResponse = { answers: UserQuestionAnswer[]; supplement: string }
export type UserQuestionResult = {
  answers: Array<{ question: UserQuestion; answer: UserQuestionAnswer }>
  supplement: string
}

export function questionAnswerText(answer: UserQuestionAnswer) {
  if (typeof answer === 'string') return answer
  return [...answer.selected, ...(answer.other ? [`其他：${answer.other}`] : [])].join('、')
}
