import assert from 'node:assert/strict'
import test from 'node:test'
import { displayTimeline, sessionGroups } from '../src/chat-display.ts'

const now = new Date(2026, 11, 27, 12)
const atDay = day => new Date(2026, 11, day).getTime()
const session = (title, day) => ({ title, updatedAt: atDay(day), runs: [] })

test('session groups follow local midnight and do not reorder stored sessions', () => {
  const sessions = [session('older', 25), session('yesterday', 26), session('today', 27)]
  const groups = sessionGroups(sessions, '', now)
  assert.deepEqual(groups.map(g => [g.label, g.sessions[0].title]), [['今天', 'today'], ['昨天', 'yesterday'], ['更早', 'older']])
  assert.equal(sessions[0].title, 'older')
})

test('search includes user additions and replies but skips tool payloads', () => {
  const sessions = [{ ...session('电源', 27), runs: [{ prompt: '5V', result: '输出',
    timeline: [{ type: 'user', content: 'MP1584' }], activities: [{ result: 'internal' }] }] }]
  for (const term of ['电源', '5v', '输出', ' mp1584 ']) assert.equal(sessionGroups(sessions, term, now).length, 1)
  assert.deepEqual(sessionGroups(sessions, 'internal', now), [])
})

const call = id => ({ id, status: 'completed' })
const ref = activityId => ({ type: 'activity', activityId })
test('only consecutive successful tools collapse, without crossing content or missing events', () => {
  const calls = ['a', 'b', 'c', 'd'].map(call)
  for (const boundary of [{ type: 'text' }, { type: 'user' }, { type: 'question_answer' }, { type: 'image' }, ref('missing')]) {
    const timeline = [ref('a'), ref('b'), boundary, ref('c'), ref('d')]
    const items = displayTimeline(timeline, calls)
    assert.deepEqual(items[0].calls, calls.slice(0, 2))
    assert.deepEqual(items.at(-1).calls, calls.slice(2))
    if (boundary.type !== 'activity') assert.equal(items[1], boundary)
    assert.equal(timeline.length, 5)
  }
})

test('in-progress calls, failures and engineering receipts remain separate', () => {
  for (const extra of [{ status: 'running' }, { status: 'failed' }, { pcbNotice: 'warning' }, { sheetError: 'error' }, { sheetReceipt: {} }, { sheetReview: {} }]) {
    const calls = [call('a'), { ...call('b'), ...extra }, call('c')]
    const items = displayTimeline(calls.map(c => ref(c.id)), calls)
    assert.deepEqual(items.map(item => item.calls), calls.map(c => [c]))
  }
})
