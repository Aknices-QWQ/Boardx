// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createAgentSession, ModelRuntime, SessionManager, SettingsManager, type AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import { Type } from '@sinclair/typebox'
import { createBoardxResourceLoader } from './agent-policy.js'
import { observeChatImages } from './chat-images.js'
import { observeModelRuntime, TraceRun, type TraceEvent } from './sch-dev/capture.js'
import { streamSdkObservations } from './sch-dev/sdk-stream.js'

type Api = 'openai-completions' | 'openai-responses'
type Payload = Record<string, unknown>
const fixtureUrl = 'https://sch-dev-fixture.invalid/v1'
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXC8AAAAASUVORK5CYII='
const toolName = 'schematic_operations'
const args = '{"pin":"01"}'
const rawToolText = '{"pin":"01","connected":true}'
const internalDetails = 'fixture-internal-receipt'

test('an SDK dispatch is observable during execution and an incomplete final record never becomes a receipt', { timeout: 5000 }, async () => {
  const cwd = await mkdtemp(join(process.env.OPENCODE_TEST_TMP ?? tmpdir(), 'boardx-sdk-capture-'))
  const path = join(cwd, 'sdk-observations.jsonl')
  const events: TraceEvent[] = []
  let observed: () => void = () => undefined
  const dispatched = new Promise<void>(resolve => { observed = resolve })
  const trace = new TraceRun(randomUUID(), true, event => {
    events.push(event)
    if (event.kind === 'sdk.native') observed()
    return true
  })
  const finish = trace.within(() => streamSdkObservations(path, { projectUuid: 'fixture-project', sheetId: 'fixture-sheet' }))
  let timer: ReturnType<typeof setTimeout> | undefined
  let finished = false
  try {
    const returning = Buffer.from('{"kind":"native","phase":"returned","step":2,"data":"已返回"}\n')
    const split = returning.indexOf('已') + 1
    await appendFile(path, Buffer.concat([
      Buffer.from('{"kind":"native","phase":"dispatching","operation":"wire","step":2,"at":1000}\n'), returning.subarray(0, split),
    ]))
    await Promise.race([dispatched, new Promise<void>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('SDK event was not forwarded while the subprocess was still active')), 3000)
    })])
    assert.equal(events[0].meta.phase, 'dispatching')
    assert.equal(events[0].at, 1000)
    await appendFile(path, Buffer.concat([returning.subarray(split), Buffer.from('{"kind":"native","phase":"returned"')]))
    await trace.within(finish)
    finished = true
    assert.deepEqual(events.map(event => [event.kind, event.meta.phase, event.meta.reason]), [
      ['sdk.native', 'dispatching', undefined], ['sdk.native', 'returned', undefined], ['sdk.gap', undefined, 'partial_python_record'],
    ])
    assert.equal(events[1].body, '已返回')
  } finally {
    if (timer) clearTimeout(timer)
    if (!finished) await trace.within(finish)
    await rm(cwd, { recursive: true, force: true })
  }
})

function sse(...events: object[]) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

function publicReply(api: Api, text: string, inputTokens = 31, includeUsage = true) {
  if (api === 'openai-responses') {
    const item = { id: 'msg_fixture', type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }
    const usage = includeUsage ? { input_tokens: inputTokens, input_tokens_details: { cached_tokens: 7 }, output_tokens: 5, total_tokens: inputTokens + 5 } : undefined
    return sse(
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: text },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'fixture-result', status: 'completed', output: [item], usage } },
    )
  }
  const usage = includeUsage ? { prompt_tokens: inputTokens, prompt_tokens_details: { cached_tokens: 7 }, completion_tokens: 5, total_tokens: inputTokens + 5 } : undefined
  return sse({ id: 'fixture-result', choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }], usage })
}

function toolReply(api: Api) {
  if (api === 'openai-responses') {
    const item = { type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: toolName, arguments: args }
    return sse(
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'fixture-tool', status: 'completed', output: [item] } },
    )
  }
  const toolCall = { index: 0, type: 'function', id: 'call_fixture', function: { name: toolName, arguments: args } }
  return sse({ id: 'fixture-tool', choices: [{ index: 0, delta: { tool_calls: [toolCall] }, finish_reason: 'tool_calls' }] })
}

async function fixture(t: TestContext, api: Api, options: {
  reply: (attempt: number, payload: Payload) => Response
  settings?: Parameters<typeof SettingsManager.inMemory>[0]
}) {
  const cwd = await mkdtemp(join(process.env.OPENCODE_TEST_TMP ?? tmpdir(), 'boardx-sch-capture-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = cwd
  t.after(() => {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir
  })
  const runtime = await ModelRuntime.create({ authPath: join(cwd, 'auth.json'), modelsPath: null, refreshOnCreate: false })
  runtime.registerProvider('fixture', {
    baseUrl: fixtureUrl, apiKey: 'fixture-only', api,
    models: [{ id: 'model', name: 'Model', input: ['text', 'image'], reasoning: false, contextWindow: 128000, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  })
  const model = runtime.getModel('fixture', 'model')
  assert.ok(model)
  const httpBodies: Payload[] = []
  const runtimeCalls: Array<{ payloads: Payload[]; statuses: number[]; hadPayloadHook: boolean }> = []
  const stream = runtime.streamSimple.bind(runtime)
  runtime.streamSimple = (model, context, requestOptions) => {
    const call = { payloads: [] as Payload[], statuses: [] as number[], hadPayloadHook: Boolean(requestOptions?.onPayload) }
    runtimeCalls.push(call)
    return stream(model, context, {
      ...requestOptions,
      onPayload: async (payload, requestModel) => {
        const transformed = await requestOptions?.onPayload?.(payload, requestModel)
        call.payloads.push(JSON.parse(JSON.stringify(transformed ?? payload)))
        return transformed
      },
      onResponse: async (response, requestModel) => {
        call.statuses.push(response.status)
        await requestOptions?.onResponse?.(response, requestModel)
      },
      fetch: async (url, init) => {
        assert.equal(String(url), `${fixtureUrl}/${api === 'openai-responses' ? 'responses' : 'chat/completions'}`)
        const payload = JSON.parse(String(init?.body)) as Payload
        httpBodies.push(payload)
        return options.reply(httpBodies.length, payload)
      },
    })
  }

  const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', transport: 'sse',
    compaction: { enabled: false, keepRecentTokens: 1 }, ...options.settings })
  const resourceLoader = createBoardxResourceLoader(cwd, 'normal', false, undefined, [toolName])
  await resourceLoader.reload()
  const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager: SessionManager.inMemory(cwd),
    settingsManager, resourceLoader, modelRuntime: runtime, model, noTools: 'builtin', customTools: [{
      name: toolName, label: '原理图查询夹具', description: '只返回合成几何和图像',
      parameters: Type.Object({ pin: Type.String(), target: Type.Optional(Type.String()) }),
      execute: async (_id, input) => {
        assert.deepEqual(input, { pin: '01' })
        return { content: [{ type: 'text', text: rawToolText }, { type: 'image', mimeType: 'image/png', data: png }],
          details: { marker: internalDetails } }
      },
    }] })
  t.after(() => session.dispose())
  const sessionPayloads: Payload[] = []
  const events: AgentSessionEvent[] = []
  const modelImages: Array<{ activityId: string; data?: string }> = []
  const images = observeChatImages(event => modelImages.push(event))
  const originalOnPayload = session.agent.onPayload
  session.agent.onPayload = async (payload, requestModel) => {
    const transformed = await originalOnPayload?.(payload, requestModel)
    sessionPayloads.push(JSON.parse(JSON.stringify(transformed ?? payload)))
    images.onPayload(transformed ?? payload, requestModel.input.includes('image'))
    return transformed
  }
  session.subscribe(event => { events.push(event); images.onAgentEvent(event) })
  return { cwd, session, model, runtime, httpBodies, runtimeCalls, sessionPayloads, events, modelImages }
}

for (const api of ['openai-completions', 'openai-responses'] as const) {
  test(`${api}: diagnostic capture leaves the actual model requests unchanged`, async t => {
    const requests: Payload[][] = []
    for (const enabled of [false, true]) {
      await t.test(enabled ? 'recording enabled' : 'recording disabled', async sub => {
        const probe = await fixture(sub, api, { reply: attempt => attempt === 1 ? toolReply(api) : publicReply(api, 'done') })
        observeModelRuntime(probe.runtime)
        const saved: TraceEvent[] = []
        const run = new TraceRun(randomUUID(), true, event => { saved.push(event); return true })
        if (enabled) await run.within(() => probe.session.prompt('读取引脚，然后报告。'))
        else await probe.session.prompt('读取引脚，然后报告。')
        assert.equal(probe.session.getLastAssistantText(), 'done')
        assert.equal(saved.filter(event => event.kind === 'model.request').length, enabled ? 2 : 0)
        const cacheKeys = new Set(probe.httpBodies.map(payload => payload.prompt_cache_key))
        assert.equal(cacheKeys.size, 1)
        const paths = [probe.cwd, probe.cwd.replaceAll('\\', '/')]
        requests.push(probe.httpBodies.map(payload => JSON.parse(JSON.stringify(payload, (key, value: unknown) => {
          if (key === 'prompt_cache_key') {
            assert.equal(typeof value, 'string')
            return '<session-key>'
          }
          return typeof value === 'string' ? paths.reduce((text, path) => text.replaceAll(path, '<workspace>'), value) : value
        }))))
      })
    }
    assert.deepEqual(requests[0], requests[1])
  })

  test(`${api}: session payload equals the wire body after tool schema, TOON and image projection`, async t => {
    const probe = await fixture(t, api, { reply: attempt => attempt === 1 ? toolReply(api) : publicReply(api, 'done') })
    await probe.session.prompt('读取引脚，然后报告。')
    assert.equal(probe.session.getLastAssistantText(), 'done')
    assert.equal(probe.httpBodies.length, 2)
    assert.deepEqual(probe.sessionPayloads, probe.httpBodies)
    assert.deepEqual(probe.runtimeCalls.map(call => call.payloads.length), [1, 1])
    const firstBody = JSON.stringify(probe.httpBodies[0])
    assert.match(firstBody, /读取引脚/)
    assert.match(firstBody, /Boardx 内置 Agent 行为约束/)
    assert.match(firstBody, /只返回合成几何和图像/)
    if (api === 'openai-responses') assert.match(firstBody, /"strict":false/)
    const secondBody = JSON.stringify(probe.httpBodies[1])
    assert.match(secondBody, /connected: true/)
    assert.ok(secondBody.includes(png))
    assert.ok(!secondBody.includes(internalDetails))
    assert.equal(probe.modelImages.length, 1)
    assert.equal(probe.modelImages[0].data, png)
    const toolMessage = probe.session.messages.find(message => message.role === 'toolResult')
    assert.ok(toolMessage)
    assert.deepEqual(toolMessage.content[0], { type: 'text', text: rawToolText })
    assert.equal(probe.modelImages[0].activityId, toolMessage.toolCallId)
    const result = probe.session.messages.findLast(message => message.role === 'assistant')
    assert.ok(result)
    assert.deepEqual({ input: result.usage.input, cache: result.usage.cacheRead, total: result.usage.totalTokens }, { input: 24, cache: 7, total: 36 })
  })
}

test('an image in a tool result can be absent from both the wire request and the model-image event', async t => {
  const api = 'openai-completions'
  const probe = await fixture(t, api, { settings: { images: { blockImages: true } },
    reply: attempt => attempt === 1 ? toolReply(api) : publicReply(api, 'done', 31, false) })
  await probe.session.prompt('读取引脚。')
  assert.equal(probe.session.getLastAssistantText(), 'done')
  assert.equal(probe.httpBodies.length, 2)
  assert.ok(JSON.stringify(probe.session.messages).includes(png))
  assert.ok(!JSON.stringify(probe.httpBodies[1]).includes(png))
  assert.deepEqual(probe.modelImages, [])
  const result = probe.session.messages.findLast(message => message.role === 'assistant')
  assert.ok(result)
  assert.equal(result.usage.totalTokens, 0, 'Pi initializes usage to zero when the provider does not report it')
})

for (const reason of ['manual', 'threshold'] as const) {
  test(`${reason} compaction is visible in Pi events and at ModelRuntime, outside the session payload hook`, async t => {
    const api = 'openai-completions'
    const compaction = { enabled: reason === 'threshold', keepRecentTokens: 1, reserveTokens: 16000 }
    const probe = await fixture(t, api, { settings: { compaction }, reply: (attempt, body) => {
      const request = JSON.stringify(body)
      if (request.includes('structured context checkpoint')) return publicReply(api, 'fixture history summary')
      if (request.includes('Create a concise checkpoint')) return publicReply(api, 'fixture turn-prefix summary')
      return publicReply(api, 'done', attempt === 2 ? 116000 : 31)
    } })
    await probe.session.prompt('First requirement: isolate the return path.')
    await probe.session.prompt('Second requirement: retain connector polarity.')
    if (reason === 'manual') await probe.session.compact()
    const compactionEvents = probe.events.filter(event => event.type === 'compaction_start' || event.type === 'compaction_end')
    assert.deepEqual(compactionEvents.map(event => [event.type, event.reason]), [['compaction_start', reason], ['compaction_end', reason]])
    const finished = compactionEvents[1]
    assert.ok(finished?.type === 'compaction_end' && finished.result)
    assert.ok(finished.result.firstKeptEntryId)
    assert.equal(probe.httpBodies.length, 4, 'this split-turn compaction makes two summary requests')
    assert.equal(probe.sessionPayloads.length, 2)
    assert.deepEqual(probe.runtimeCalls.map(call => call.hadPayloadHook), [true, true, false, false])
    assert.deepEqual(probe.runtimeCalls.slice(2).flatMap(call => call.payloads), probe.httpBodies.slice(2))
    assert.match(JSON.stringify(probe.httpBodies[2]), /isolate the return path/)
    const stored = probe.session.sessionManager.getBranch().find(entry => entry.type === 'compaction')
    assert.ok(stored)
    assert.equal(stored.firstKeptEntryId, finished.result.firstKeptEntryId)
    assert.match(stored.summary, /fixture history summary/)
    assert.match(stored.summary, /fixture turn-prefix summary/)
    await probe.session.prompt('Continue after compaction.')
    assert.match(JSON.stringify(probe.sessionPayloads[2]), /fixture history summary/)
  })
}

test('a direct completeSimple review can carry its own payload observer without a Pi session event', async t => {
  const api = 'openai-responses'
  const probe = await fixture(t, api, { reply: () => publicReply(api, 'review done') })
  const captured: Payload[] = []
  const result = await probe.runtime.completeSimple(probe.model, {
    systemPrompt: 'review fixture', messages: [{ role: 'user', content: 'Check the pin list.', timestamp: 0 }],
  }, {
    maxTokens: 2048,
    onPayload: payload => { captured.push(JSON.parse(JSON.stringify(payload))) },
  })
  assert.equal(result.stopReason, 'stop')
  assert.equal(probe.httpBodies.length, 1)
  assert.deepEqual(captured, probe.httpBodies)
  assert.deepEqual(probe.sessionPayloads, [])
  assert.deepEqual(probe.events, [])
})

test('a payload may be observed before a transport failure with no HTTP response or usage', async t => {
  const probe = await fixture(t, 'openai-completions', {
    settings: { retry: { enabled: false, provider: { maxRetries: 0 } } },
    reply: () => { throw new TypeError('fixture connection failure') },
  })
  await probe.session.prompt('Transport fixture.')
  assert.equal(probe.sessionPayloads.length, 1)
  assert.deepEqual(probe.sessionPayloads, probe.httpBodies)
  assert.deepEqual(probe.runtimeCalls.map(call => call.statuses), [[]])
  const result = probe.session.messages.findLast(message => message.role === 'assistant')
  assert.ok(result)
  assert.equal(result.stopReason, 'error')
  assert.equal(result.usage.totalTokens, 0)
})

for (const api of ['openai-completions', 'openai-responses'] as const) {
  for (const retry of ['provider', 'agent'] as const) {
    test(`${api}: ${retry} retry can be distinguished from payload creation`, async t => {
      const probe = await fixture(t, api, {
        settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: retry === 'provider' ? 1 : 0 } } },
        reply: attempt => attempt === 1
          ? Response.json({ error: { message: 'fixture rate limit' } }, { status: 429, headers: { 'retry-after-ms': '1' } })
          : publicReply(api, 'done'),
      })
      await probe.session.prompt('Retry fixture.')
      assert.equal(probe.session.getLastAssistantText(), 'done')
      assert.equal(probe.httpBodies.length, 2)
      assert.deepEqual(probe.runtimeCalls.flatMap(call => call.statuses), [429, 200])
      const agentRetryEvents = probe.events.map(event => event.type).filter(type => type.startsWith('auto_retry_'))
      if (retry === 'provider') {
        assert.deepEqual(probe.httpBodies[0], probe.httpBodies[1])
        assert.deepEqual(probe.sessionPayloads, probe.httpBodies.slice(0, 1))
        assert.deepEqual(agentRetryEvents, [])
      } else {
        assert.deepEqual(probe.sessionPayloads, probe.httpBodies)
        assert.deepEqual(agentRetryEvents, ['auto_retry_start', 'auto_retry_end'])
      }
    })
  }
}
