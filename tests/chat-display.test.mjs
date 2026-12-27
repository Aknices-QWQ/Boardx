// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import test from 'node:test'
import { displayTimeline, sessionGroups, toolLabel } from '../src/chat-display.ts'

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
test('tool groups preserve content boundaries and missing events', () => {
  const calls = ['a', 'b', 'c', 'd'].map(call)
  for (const boundary of [{ type: 'text', content: '正文' }, { type: 'user', content: '插入' }, { type: 'question_answer' }, { type: 'image' }, ref('missing')]) {
    const timeline = [ref('a'), ref('b'), boundary, ref('c'), ref('d')]
    const items = displayTimeline(timeline, calls)
    assert.deepEqual(items[0].calls, calls.slice(0, 2))
    assert.deepEqual(items.at(-1).calls, calls.slice(2))
    if (boundary.type === 'image') assert.equal(items[1].type, 'images')
    else if (boundary.type !== 'activity') assert.equal(items[1], boundary)
    assert.equal(timeline.length, 5)
  }
})

test('execution state and engineering receipts never change the batch or order', () => {
  for (const extra of [{ status: 'running' }, { status: 'failed' }, { pcbNotice: 'warning' }, { sheetError: 'error' }, { sheetReceipt: {} }, { sheetReview: {} }]) {
    const calls = [call('a'), { ...call('b'), ...extra }, call('c')]
    const items = displayTimeline(calls.map(c => ref(c.id)), calls)
    assert.deepEqual(items, [{ type: 'tools', calls }])
  }
})

test('mixed USB-UART turn retains 36 calls and four image sources', () => {
  const calls = Array.from({ length: 36 }, (_, i) => call(String(i + 1)))
  calls[32].status = 'failed'
  calls[35].sheetReceipt = { id: 'write' }
  const refs = calls.map(c => ref(c.id))
  const timeline = [...refs.slice(0, 2), { type: 'question_answer' }, ...refs.slice(2, 26),
    { type: 'text', content: 'USB-C' }, ...refs.slice(26, 32),
    ...[28, 29, 31, 32].map(n => ({ type: 'image', activityId: String(n) })), ...refs.slice(32)]
  const items = displayTimeline(timeline, calls)
  const groups = items.filter(item => item.type === 'tools')
  assert.deepEqual(groups.map(g => g.calls.length), [2, 24, 6, 4])
  assert.deepEqual(items[5].images.map(image => image.source.id), ['28', '29', '31', '32'])
  assert.deepEqual(groups.flatMap(g => g.calls), calls)
})

test('whitespace and repeated references do not split the group; unreferenced receipts remain visible', () => {
  const calls = [call('a'), call('b'), { ...call('c'), sheetReceipt: { id: 'write' } }]
  const result = displayTimeline([ref('a'), { type: 'text', content: ' \n' }, ref('b'), ref('a')], calls)
  assert.deepEqual(result.map(g => g.calls.map(c => c.id)), [['a', 'b'], ['c']])
})

test('tool labels describe the action without replaying stale running commentary', () => {
  assert.equal(toolLabel({name: 'Schematic operations', args: { action: 'query_graph' }}), '查询电路连接')
  assert.equal(toolLabel({name: 'Schematic operations', args: { action: 'search_devices', query: 'CH340' }}), '搜索器件 · CH340')
  assert.equal(toolLabel({name: 'PDF 查阅', args: { action: 'view', page: 12 }}), '查看 PDF 第 12 页')
  assert.equal(toolLabel({name: 'unknown', summary: '正在调用unknown'}), 'unknown')
})

test('out-of-order completion keeps the group key and all earlier rows in place', () => {
  const events = ['a', 'b', 'c'].map(ref)
  const calls = ['a', 'b', 'c'].map(id => ({ id, status: 'running' }))
  for (const i of [1, 2, 0]) {
    calls[i] = { ...calls[i], status: i === 1 ? 'failed' : 'completed' }
    const items = displayTimeline(events, calls)
    assert.equal(items.length, 1)
    assert.deepEqual(items[0].calls.map(c => c.id), ['a', 'b', 'c'])
  }
})
