// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { useEffect, useState } from 'react'
import { maxQuestionAnswerLength, maxQuestionSupplementLength, type UserQuestionAnswer, type UserQuestionRequest, type UserQuestionResult } from '../shared/user-question'
import { ChatError, ChatQuestion } from './ChatQuestion'

export function WorkflowQuestionForm({
  request,
  disabled = false,
  onSubmit,
}: {
  request: UserQuestionRequest
  disabled?: boolean
  onSubmit: (questionId: string, result: UserQuestionResult) => Promise<void>
}) {
  const initialAnswers = () => request.questions.map((question) => question.type === 'text' ? '' : { selected: [] })
  const [answers, setAnswers] = useState<UserQuestionAnswer[]>(initialAnswers)
  const [step, setStep] = useState(0)
  const [supplement, setSupplement] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')

  useEffect(() => {
    setAnswers(initialAnswers())
    setStep(0)
    setSupplement('')
    setSubmitting(false)
    setSubmitError('')
  }, [request.id])

  const question = request.questions[step]
  const answer = answers[step]
  const isSupplement = step === request.questions.length
  const valid = isSupplement ? supplement.trim().length <= maxQuestionSupplementLength : isValidAnswer(question, answer)

  function updateAnswer(value: UserQuestionAnswer) {
    setAnswers((current) => current.map((item, index) => index === step ? value : item))
  }

  async function advance() {
    if (!valid || disabled || submitting) return
    if (!isSupplement) {
      setStep((current) => current + 1)
      return
    }
    setSubmitting(true)
    setSubmitError('')
    try {
      await onSubmit(request.id, { answers: request.questions.map((item, index) => ({ question: item, answer: answers[index] })), supplement: supplement.trim() })
    } catch (cause) {
      setSubmitError(cause instanceof Error ? cause.message : '无法提交设计答复。')
    } finally {
      setSubmitting(false)
    }
  }

  return <section className="workflow-question">
    <ChatQuestion request={request} answers={answers} step={step} supplement={supplement}
      disabled={disabled || submitting} onChange={updateAnswer} onSupplement={setSupplement} />
    {submitError && <ChatError title="回答提交失败" message={submitError} onDismiss={() => setSubmitError('')} />}
    <div className="question-actions">
      {step > 0 && <button className="chat-composer-action" type="button" disabled={disabled || submitting} onClick={() => {
        setSubmitError('')
        setStep(current => current - 1)
      }}>上一步</button>}
      <button className="send-button" type="button" disabled={disabled || submitting || !valid} onClick={() => void advance()}>
        {submitting ? '提交中…' : isSupplement ? '提交回答' : step + 1 === request.questions.length ? '核对回答' : '下一题'}
      </button>
    </div>
  </section>
}

function isValidAnswer(question: UserQuestionRequest['questions'][number], answer: UserQuestionAnswer | undefined) {
  if (!question) return false
  if (question.type === 'text') return typeof answer === 'string' && Boolean(answer.trim()) && answer.length <= maxQuestionAnswerLength
  if (!answer || typeof answer === 'string') return false
  if (!answer.selected.every((option) => question.options.includes(option))) return false
  const count = answer.selected.length + Number(answer.other !== undefined)
  if (!count || (question.type === 'single' && count !== 1)) return false
  return answer.other === undefined || (Boolean(answer.other.trim()) && answer.other.length <= maxQuestionAnswerLength)
}
