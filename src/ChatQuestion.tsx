// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { useId, useLayoutEffect, useRef } from 'react'
import { CheckCheck, ChevronDown, CircleAlert, ListChecks, MessageCircleQuestion, X } from 'lucide-react'
import { maxQuestionAnswerLength, maxQuestionSupplementLength, questionAnswerText, questionSupplementPrompt, type UserQuestion, type UserQuestionAnswer, type UserQuestionRequest, type UserQuestionResult } from '../shared/user-question'
import './ChatQuestion.css'

export function ChatError({ message, title, onDismiss }: { message: string; title?: string; onDismiss?: () => void }) {
  return <div className="chat-error" role="alert">
    <CircleAlert size={16} aria-hidden="true" />
    <div>{title && <strong>{title}</strong>}<p>{message}</p></div>
    {onDismiss && <button type="button" aria-label="关闭错误提示" onClick={onDismiss}><X size={15} /></button>}
  </div>
}

export function ChatQuestion({ request, answers, step, supplement, disabled, onChange, onSupplement }: {
  request: UserQuestionRequest
  answers: UserQuestionAnswer[]
  step: number
  supplement: string
  disabled: boolean
  onChange: (answer: UserQuestionAnswer) => void
  onSupplement: (value: string) => void
}) {
  const groupId = useId()
  const question = request.questions[step]
  const answer = answers[step]
  const total = request.questions.length
  const titleId = `${groupId}-title`
  const panel = useRef<HTMLElement>(null)
  const previousStep = useRef(step)
  useLayoutEffect(() => {
    if (previousStep.current === step) return
    previousStep.current = step
    const section = panel.current
    if (!section) return
    const target = question ? section.querySelector<HTMLElement>('input:checked') ?? section.querySelector<HTMLElement>('input, textarea') : section
    target?.focus({ preventScroll: true })
    if (target && target !== section) target.scrollIntoView({ block: 'nearest' })
  }, [step, question])
  return <section key={`${request.id}-${step}`} ref={panel} tabIndex={-1} className="chat-question" aria-labelledby={titleId}>
    <div className="chat-question-heading" aria-live="polite">
      {question ? <MessageCircleQuestion size={16} /> : <ListChecks size={16} />}
      <span id={question ? undefined : titleId}>{question ? `第 ${step + 1} / ${total} 题` : '确认回答'}</span>
      <small>{question ? { single: '单选', multiple: '多选', text: '填写' }[question.type] : `共 ${total} 项`}</small>
    </div>
    {question ? <strong id={titleId}>{question.title}</strong> : <>
      <AnswerList results={request.questions.map((item, index) => ({ question: item, answer: answers[index] }))} />
      <label htmlFor={`${groupId}-text`}>{questionSupplementPrompt} <small>选填</small></label>
    </>}
    {question && question.type !== 'text' ? <fieldset className="chat-question-options" aria-labelledby={titleId} disabled={disabled}>
      <QuestionOptions question={question} answer={typeof answer === 'object' ? answer : { selected: [] }} groupId={groupId} onChange={onChange} />
    </fieldset> : <textarea id={`${groupId}-text`} aria-labelledby={question ? titleId : undefined} rows={2} disabled={disabled}
      value={question ? typeof answer === 'string' ? answer : '' : supplement}
      maxLength={question ? maxQuestionAnswerLength : maxQuestionSupplementLength}
      placeholder={question ? '填写回答…' : '补充说明（可留空）'}
      onChange={event => question ? onChange(event.currentTarget.value) : onSupplement(event.currentTarget.value)} />}
  </section>
}

function QuestionOptions({ question, answer, groupId, onChange }: {
  question: Extract<UserQuestion, { options: string[] }>
  answer: Exclude<UserQuestionAnswer, string>
  groupId: string
  onChange: (answer: UserQuestionAnswer) => void
}) {
  const single = question.type === 'single'
  const type = single ? 'radio' : 'checkbox'
  return <>
    {question.options.map((option) => <label key={option}>
      <input type={type} name={`chat-question-choice-${groupId}`} checked={answer.selected.includes(option)} onChange={(event) => {
        if (single) onChange({ selected: [option] })
        else onChange({ ...answer, selected: event.target.checked
          ? [...answer.selected, option]
          : answer.selected.filter((selected) => selected !== option) })
      }} />
      <span>{option}</span>
    </label>)}
    <label>
      <input type={type} name={`chat-question-choice-${groupId}`} checked={answer.other !== undefined} onChange={(event) => {
        onChange({ selected: single ? [] : answer.selected, other: event.target.checked ? '' : undefined })
      }} />
      <span>其他，自行填写</span>
    </label>
    {answer.other !== undefined && <input type="text" aria-label="其他答案" placeholder="填写其他答案…" value={answer.other} maxLength={maxQuestionAnswerLength}
      onChange={(event) => onChange({ ...answer, other: event.target.value })} />}
  </>
}

function AnswerList({ results, supplement }: { results: UserQuestionResult['answers']; supplement?: string }) {
  return <dl className="chat-answer-list">
    {results.map(({ question, answer }, index) => <div key={index}>
      <dt>{question.title}</dt><dd>{questionAnswerText(answer)}</dd>
    </div>)}
    {supplement && <div><dt>补充说明</dt><dd>{supplement}</dd></div>}
  </dl>
}

export function QuestionAnswerSummary({ result }: { result: UserQuestionResult }) {
  return <details className="chat-question-summary" open>
    <summary><CheckCheck size={16} aria-hidden="true" /><strong>我的回答</strong><span>已提交 · {result.answers.length} 项</span><ChevronDown size={15} /></summary>
    <AnswerList results={result.answers} supplement={result.supplement} />
  </details>
}
