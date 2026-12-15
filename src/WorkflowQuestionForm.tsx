import { useEffect, useState } from 'react'
import { maxQuestionAnswerLength, maxQuestionSupplementLength, questionSupplementPrompt, type UserQuestionAnswer, type UserQuestionRequest, type UserQuestionResult } from '../shared/user-question'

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

  return <section className="chat-question workflow-question" aria-live="polite">
    <div className="chat-question-heading">
      <strong>{question?.title ?? questionSupplementPrompt}</strong>
      <span>{isSupplement ? '补充说明' : `${step + 1} / ${request.questions.length}`}</span>
    </div>
    {!isSupplement && question.type === 'text' && <input
      type="text"
      value={typeof answer === 'string' ? answer : ''}
      maxLength={maxQuestionAnswerLength}
      disabled={disabled || submitting}
      onChange={(event) => updateAnswer(event.currentTarget.value)}
      aria-label={question.title}
    />}
    {!isSupplement && question.type !== 'text' && <fieldset className="chat-question-options" disabled={disabled || submitting}>
      {question.options.map((option) => {
        const selection = answer && typeof answer !== 'string' ? answer : { selected: [] as string[] }
        return <label key={option}>
          <input
            type={question.type === 'single' ? 'radio' : 'checkbox'}
            checked={selection.selected.includes(option)}
            onChange={(event) => updateAnswer({
              ...selection,
              selected: question.type === 'single'
                ? [option]
                : event.currentTarget.checked ? [...selection.selected, option] : selection.selected.filter((item) => item !== option),
              other: question.type === 'single' ? undefined : selection.other,
            })}
          />
          <span>{option}</span>
        </label>
      })}
      <label>
        <input
          type={question.type === 'single' ? 'radio' : 'checkbox'}
          checked={Boolean(answer && typeof answer !== 'string' && answer.other !== undefined)}
          onChange={(event) => {
            const selection = answer && typeof answer !== 'string' ? answer : { selected: [] as string[] }
            updateAnswer({
              ...selection,
              selected: question.type === 'single' && event.currentTarget.checked ? [] : selection.selected,
              other: event.currentTarget.checked ? '' : undefined,
            })
          }}
        />
        <span>其他，自行填写</span>
      </label>
      {typeof answer !== 'string' && answer.other !== undefined && <input
        type="text"
        value={answer.other}
        maxLength={maxQuestionAnswerLength}
        disabled={disabled || submitting}
        onChange={(event) => updateAnswer({ ...answer, other: event.currentTarget.value })}
        aria-label="其他答案"
      />}
    </fieldset>}
    {isSupplement && <textarea
      value={supplement}
      maxLength={maxQuestionSupplementLength}
      disabled={disabled || submitting}
      onChange={(event) => setSupplement(event.currentTarget.value)}
      placeholder="补充说明（可留空）"
      aria-label={questionSupplementPrompt}
      rows={2}
    />}
    {submitError && <div className="chat-error" role="alert">{submitError}</div>}
    <div className="chat-composer-actions">
      {step > 0 && <button className="chat-composer-action" type="button" disabled={disabled || submitting} onClick={() => setStep((current) => current - 1)}>上一步</button>}
      <button className="send-button" type="button" disabled={disabled || submitting || !valid} onClick={() => void advance()}>
        {submitting ? '正在提交…' : isSupplement ? '提交答复并继续' : '下一题'}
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
