import { useId, type ReactNode } from 'react'
import { maxQuestionAnswerLength, questionAnswerText, questionSupplementPrompt, type UserQuestion, type UserQuestionAnswer, type UserQuestionResult } from '../shared/user-question'

export function ChatQuestion({ question, answer, step, total, disabled, onChange, children }: {
  question?: UserQuestion
  answer?: UserQuestionAnswer
  step: number
  total: number
  disabled: boolean
  onChange: (answer: UserQuestionAnswer) => void
  children?: ReactNode
}) {
  const groupId = useId()
  return <section className="chat-question" aria-labelledby="chat-question-title">
    <div className="chat-question-heading">
      <strong id="chat-question-title">{question?.title ?? questionSupplementPrompt}</strong>
      <span>{question ? `${step + 1} / ${total}` : '补充说明'}</span>
    </div>
    {question && question.type !== 'text' && <fieldset className="chat-question-options" aria-labelledby="chat-question-title" disabled={disabled}>
      <QuestionOptions question={question} answer={typeof answer === 'object' ? answer : { selected: [] }} groupId={groupId} onChange={onChange} />
    </fieldset>}
    {children}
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
    {answer.other !== undefined && <input type="text" aria-label="其他答案" value={answer.other} maxLength={maxQuestionAnswerLength}
      onChange={(event) => onChange({ ...answer, other: event.target.value })} />}
  </>
}

export function QuestionAnswerSummary({ result, preview = false }: { result: UserQuestionResult; preview?: boolean }) {
  return <div className="chat-question-summary" aria-label={preview ? '答案预览' : '已提交的答案'}>
    <dl>
      {result.answers.map(({ question, answer }, index) => <div key={index}>
        <dt>{question.title}</dt><dd>{questionAnswerText(answer)}</dd>
      </div>)}
      {!preview && <div><dt>补充说明</dt><dd>{result.supplement || '无'}</dd></div>}
    </dl>
  </div>
}
