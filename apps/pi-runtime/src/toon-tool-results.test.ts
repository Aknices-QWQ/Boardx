// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { Type } from '@sinclair/typebox'
import { decode } from '@toon-format/toon'
import { toonToolResults, toonToolResultsForLlm } from './toon-tool-results.js'

function toolResult(content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>, isError = false) {
  return { role: 'toolResult' as const, toolCallId: 'call-123', toolName: 'fixture', content, isError, timestamp: 1 }
}

test('projects structured tool results as TOON without mutating their original messages', () => {
  const original = toolResult([{ type: 'text', text: JSON.stringify({
    rows: [{ designator: 'R1', value: '10k', pin: '01', connected: true }, { designator: 'R2', value: null, pin: '02', connected: false }],
  }) }])
  const projection = toonToolResultsForLlm([original])
  assert.notEqual(projection[0], original)
  assert.ok(original.content[0].type === 'text')
  assert.match(original.content[0].text, /^\{"rows"/)

  const projected = projection[0]
  assert.ok(projected.role === 'toolResult' && projected.content[0].type === 'text')
  assert.deepEqual(decode(projected.content[0].text), JSON.parse(original.content[0].text))
  assert.equal(projected.toolCallId, 'call-123')
  assert.equal(projected.toolName, 'fixture')
  assert.equal(projected.isError, false)
})

test('projects only JSON object and array text while preserving prose, errors, and images', () => {
  const original = toolResult([
    { type: 'text', text: '查询完成。' },
    { type: 'text', text: '{"error":"读取失败","saved":false,"details":null}' },
    { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
    { type: 'text', text: '[{"id":"000045","ok":true}]' },
    { type: 'text', text: '{invalid json' },
    { type: 'text', text: '"plain JSON string"' },
  ], true)
  const projection = toonToolResultsForLlm([original])[0]
  assert.ok(projection.role === 'toolResult')
  assert.equal(projection.isError, true)
  assert.deepEqual(projection.content.map(item => item.type), ['text', 'text', 'image', 'text', 'text', 'text'])
  assert.equal(projection.content[0].type === 'text' && projection.content[0].text, '查询完成。')
  assert.equal(projection.content[2].type === 'image' && projection.content[2].data, 'aGVsbG8=')
  assert.deepEqual(projection.content[1].type === 'text' && decode(projection.content[1].text), { error: '读取失败', saved: false, details: null })
  assert.deepEqual(projection.content[3].type === 'text' && decode(projection.content[3].text), [{ id: '000045', ok: true }])
  assert.equal(projection.content[4].type === 'text' && projection.content[4].text, '{invalid json')
  assert.equal(projection.content[5].type === 'text' && projection.content[5].text, '"plain JSON string"')
  assert.equal(original.content[1].type === 'text' && original.content[1].text, '{"error":"读取失败","saved":false,"details":null}')
})

test('preserves empty objects and inexact numbers without blocking adjacent results', () => {
  const raw = ['{}', '{"v":-0}', '{"id":9223372036854775807}', '[1e-360]', '[1.234567890123456789]', '[1e400]']
  const original = toolResult([...raw, '[1.00,2e-3,-3.5]'].map(text => ({ type: 'text', text })))
  const [result] = toonToolResultsForLlm([original])
  assert.ok(result.role === 'toolResult')
  assert.deepEqual(result.content.slice(0, -1), original.content.slice(0, -1))
  const last = result.content.at(-1)
  assert.ok(last?.type === 'text')
  assert.deepEqual(decode(last.text), [1, 0.002, -3.5])
})

test('applying the projection again does not encode TOON text a second time', () => {
  const original = toolResult([{ type: 'text', text: '{"rows":[{"id":"0001"}]}' }])
  const once = toonToolResultsForLlm([original])
  const twice = toonToolResultsForLlm(once)
  assert.equal(twice[0], once[0])
})

test('Pi sends TOON on tool completion, session reopen and compaction while retaining raw JSON', async (t) => {
  const cwd = await mkdtemp(join(process.env.OPENCODE_TEST_TMP ?? tmpdir(), 'boardx-toon-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const runtime = await ModelRuntime.create({ authPath: join(cwd, 'auth.json'), modelsPath: null, refreshOnCreate: false })
  runtime.registerProvider('fixture', {
    baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-only', api: 'openai-completions',
    models: [{ id: 'test', name: 'test', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  })
  const model = runtime.getModel('fixture', 'test')
  assert.ok(model)
  const requests: { role: string; content: string; tool_call_id?: string; tool_calls?: { function: { arguments: string } }[] }[][] = []
  const args = '{"pin":"01"}'
  const raw = '{"pin":"01","connected":true,"label":null}'
  const details = { internal: 'private-receipt' }
  // Intercept the final HTTP body after the real OpenAI adapter serializes each request.
  const stream = runtime.streamSimple.bind(runtime)
  runtime.streamSimple = (model, context, options) => stream(model, context, { ...options, fetch: async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)).messages)
    const call = requests.length === 1
    const delta = call ? { tool_calls: [{ index: 0, type: 'function', id: 'call_1', function: { name: 'lookup', arguments: args } }] } : { content: 'done' }
    const chunk = { id: 'test', choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  } })

  async function open(sessionManager: SessionManager) {
    const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } })
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noExtensions: true,
      noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true, extensionFactories: [toonToolResults] })
    await resourceLoader.reload()
    const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager, settingsManager, resourceLoader,
      modelRuntime: runtime, model, noTools: 'builtin', customTools: [{
        name: 'lookup', label: 'lookup', description: 'lookup', parameters: Type.Object({ pin: Type.String() }),
        execute: async () => ({ content: [{ type: 'text', text: raw }], details }),
      }] })
    return session
  }

  const manager = SessionManager.create(cwd, cwd)
  const first = await open(manager)
  try {
    await first.prompt(args)
    assert.equal(first.getLastAssistantText(), 'done')
  } finally { first.dispose() }
  const path = manager.getSessionFile()
  assert.ok(path)
  const restored = await open(SessionManager.open(path, cwd))
  try {
    await restored.prompt('continue')
    for (const messages of [requests[1], requests[2]]) {
      const tools = messages.filter(m => m.role === 'tool')
      assert.equal(tools.length, 1)
      assert.equal(tools[0].tool_call_id, 'call_1')
      assert.deepEqual(decode(tools[0].content), JSON.parse(raw))
      assert.deepEqual(messages.find(m => m.role === 'user')?.content, [{ type: 'text', text: args }])
      assert.equal(messages.find(m => m.tool_calls)?.tool_calls?.[0].function.arguments, args)
      assert.ok(!JSON.stringify(messages).includes(details.internal))
    }
    await restored.compact()
    const summary = JSON.stringify(requests[3])
    assert.match(summary, /connected: true/)
    assert.ok(!summary.includes(details.internal))
    const saved = restored.sessionManager.getBranch().find(e => e.type === 'message' && e.message.role === 'toolResult')
    assert.ok(saved?.type === 'message' && saved.message.role === 'toolResult')
    assert.deepEqual(saved.message.content, [{ type: 'text', text: raw }])
    assert.deepEqual(saved.message.details, details)
  } finally { restored.dispose() }
})
