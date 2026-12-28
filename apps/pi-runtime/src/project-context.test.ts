// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAgentSession, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { Type } from '@sinclair/typebox'
import { createCanvas } from '@napi-rs/canvas'
import { createBoardxResourceLoader } from './agent-policy.js'
import { observeContextRuntime, profileContextPayload, withContextProfile } from './context-profile.js'
import { archiveOldObservations, createProjectContext } from './project-context.js'
import { ProjectContextStore } from './project-context-store.js'

const source = { conversation: 'conversation', reply: 'reply' }
const put = (store: ProjectContextStore, key: string, text: string, options: object = {}) => store.command('project', source,
  `/memory set ${JSON.stringify({ key, type: 'constraint', text, ...options })}`)

test('confirmed constraints survive reopening, enforce revisions and invalidate dependents transitively', async t => {
  const root = await mkdtemp(join(process.env.OPENCODE_TEST_TMP ?? tmpdir(), 'boardx-context-memory-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'context.sqlite')
  let store = new ProjectContextStore(path)
  try {
    store.bindSession('project', 'first-chat')
    assert.throws(() => store.bindSession('other-project', 'first-chat'), /其他/)
    put(store, 'soc', 'RK3568', { type: 'decision' })
    put(store, 'pins', 'U1 pins 12 and 13', { dependsOn: ['soc'] })
    put(store, 'sim', 'verified with 1.80 V in revision B', { type: 'knowledge', dependsOn: ['pins'], evidence: 'fixture/B' })
    assert.throws(() => put(store, 'soc', 'bad update'), /版本冲突/)
    assert.deepEqual(put(store, 'soc', 'RK3568', { type: 'decision', expectedRevision: 1 }), { key: 'soc', revision: 1, state: 'active', invalidated: [] })
    assert.equal(store.search('project', 'sim')[0]?.state, 'active')
    assert.throws(() => put(store, 'soc', 'RK3576', { expectedRevision: 1, dependsOn: ['sim'] }), /循环依赖/)
    assert.deepEqual(put(store, 'soc', 'RK3576', { type: 'decision', expectedRevision: 1 }),
      { key: 'soc', revision: 2, state: 'active', invalidated: ['pins', 'sim'] })
    const observation = { tool: 'pdf', action: 'read', content: [{ type: 'text' as const, text: 'historical page' }] }
    const archive = store.archive('project', 'first-chat', observation, 'pdf/read file=fixture.pdf page=1')
    assert.ok(archive)
    assert.equal(store.archive('project', 'first-chat', observation, 'pdf/read file=fixture.pdf page=10'), archive)
    store.close()
    store = new ProjectContextStore(path)
    store.bindSession('project', 'second-chat')
    assert.equal(store.pinned('other-project'), '')
    assert.match(store.pinned('project'), /RK3576/)
    assert.doesNotMatch(store.pinned('project'), /RK3568|1\.80 V|pins 12/)
    assert.deepEqual(store.search('project', 'SIM'), [{ key: 'sim', revision: 2, state: 'stale' }])
    assert.deepEqual(store.search('project', 'fixture/B'), [])
    assert.deepEqual(store.readObservation('project', 'first-chat', archive), observation)
    assert.deepEqual(store.findObservations('project', 'first-chat', 'page=1'), [{ archiveId: archive, location: 'pdf/read file=fixture.pdf page=1' }])
    assert.deepEqual(store.findObservations('project', 'second-chat', 'page=1'), [])
    assert.deepEqual(store.findObservations('other-project', 'first-chat', 'page=1'), [])
    assert.equal(store.readObservation('project', 'second-chat', archive), undefined)
    assert.equal(store.readObservation('other-project', 'first-chat', archive), undefined)
    store.command('project', { ...source, conversation: 'second-chat' }, '/memory forget {"key":"soc","expectedRevision":2}')
    assert.doesNotMatch(store.pinned('project'), /RK3568|RK3576/)
    assert.match(JSON.stringify(store.command('project', source, '/memory history soc')), /RK3568/)
    assert.match(JSON.stringify(store.command('project', source, '/memory export')), /revoked/)
    assert.throws(() => store.command('project', source, '/memory purge {"key":"soc","expectedRevision":3}'), /清除不可撤回/)
    store.command('project', source, '/memory purge {"key":"soc","expectedRevision":3,"confirm":"soc"}')
    assert.doesNotMatch(JSON.stringify(store.command('project', source, '/memory history soc')), /RK3568|RK3576/)
    assert.match(store.pinned('project'), /revoked/)
  } finally { store.close() }
})

test('request profile separates schema, SDK text, tool arguments, observations and duplicate PNG bytes', () => {
  const png = createCanvas(24, 18).toBuffer('image/png').toString('base64')
  const image = { type: 'input_image', image_url: `data:image/png;base64,${png}` }
  const value = { tools: [{ name: 'read' }], input: [
    { role: 'system', content: 'policy\nSDK instructions' }, { role: 'user', content: [{ text: 'question' }, image] },
    { type: 'function_call', arguments: '{"target":"U1"}' }, { type: 'function_call_output', output: [{ text: 'history' }, image] },
  ] }
  const profile = profileContextPayload(value, { sdk: 'SDK instructions' })
  assert.equal(profile.payloadBytes, Buffer.byteLength(JSON.stringify(value)))
  assert.equal(profile.text.sdk.bytes, 16)
  assert.equal(profile.text.system.bytes, 7)
  assert.equal(profile.text.toolResults.bytes, 7)
  assert.equal(profile.text.toolArguments.bytes, 15)
  assert.equal(profile.imageOccurrences, 2)
  assert.equal(profile.imageEncodedBytes, png.length * 2)
  assert.deepEqual(profile.images, [{ occurrences: 2, encodedBytes: png.length, pixels: [24, 18] }])
})

test('a legacy long digest remains readable after migrating to short archive references', async t => {
  const path = await mkdtemp(join(process.env.OPENCODE_TEST_TMP ?? tmpdir(), 'boardx-context-migration-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  const dbPath = join(path, 'legacy.sqlite')
  const archive = { tool: 'pdf', action: 'read', content: [{ type: 'text' as const, text: 'legacy evidence' }] }
  const body = JSON.stringify(archive)
  const id = createHash('sha256').update(body).digest('hex')
  const old = new DatabaseSync(dbPath)
  try {
    old.exec(`CREATE TABLE observations(project TEXT, id TEXT, bytes INTEGER, content TEXT, PRIMARY KEY(project,id));
      CREATE TABLE observation_access(project TEXT, conversation TEXT, id TEXT, PRIMARY KEY(project,conversation,id));
      PRAGMA user_version=1;`)
    old.prepare('INSERT INTO observations VALUES(?,?,?,?)').run('project', id, Buffer.byteLength(body), body)
    old.prepare('INSERT INTO observation_access VALUES(?,?,?)').run('project', 'chat', id)
  } finally { old.close() }
  const store = new ProjectContextStore(dbPath)
  try {
    assert.deepEqual(store.readObservation('project', 'chat', id), archive)
    assert.equal(store.archive('project', 'chat', archive), 'obs_1')
    assert.deepEqual(store.readObservation('project', 'chat', 'obs_1'), archive)
    assert.equal(store.readObservation('project', 'other-chat', 'obs_1'), undefined)
  } finally { store.close() }
})

test('long-horizon replay: measure original, sliding window, observation masking and recoverable project context', t => {
  const store = new ProjectContextStore(':memory:')
  t.after(() => store.close())
  const rows: Array<{ seed: number; policy: string; bytes: number; pairs: number; earlyConstraint: boolean; exactLookup: boolean }> = []
  const fixturePng = createCanvas(80, 60).toBuffer('image/png').toString('base64')
  for (const seed of [11, 23, 47]) {
    const manager = SessionManager.inMemory(process.cwd())
    const scope = `replay-${seed}`
    const constraint = `Do not swap U${seed}.12 and U${seed}.13; VDD is exactly 1.80 V.`
    manager.appendMessage({ role: 'user', content: constraint, timestamp: 0 })
    store.command(scope, source, `/memory set ${JSON.stringify({ key: 'connector.polarity', type: 'constraint', text: constraint })}`)
    const firstLine = `Saved revision fixture-${seed}, ref U${seed}, current estimate 1.37 mA.`
    let recovered = false
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
    for (let i = 0; i < 200; i++) {
      const id = `call_${i}`
      manager.appendMessage({ role: 'assistant', provider: 'fixture', model: 'fixture', api: 'openai-responses',
        content: [{ type: 'toolCall', id, name: 'schematic_operations', arguments: { action: 'query_graph', iteration: i } }],
        stopReason: 'toolUse', usage, timestamp: i + 1 })
      const readings = Array.from({ length: 55 }, (_, pin) => ({ id: `net_${seed}_${i}_${pin}`, xMil: pin * 10, yMil: i * 17, sample: pin / 40 }))
      manager.appendMessage({ role: 'toolResult', toolName: 'schematic_operations', toolCallId: id, isError: false,
        content: [{ type: 'text', text: `${i === 0 ? firstLine + '\n' : ''}${JSON.stringify(readings)}` },
          ...(i % 20 === 0 ? [{ type: 'image' as const, mimeType: 'image/png', data: fixturePng }] : [])], timestamp: i + 1 })
    }
    const full = manager.buildSessionProjection()
    const original = full.messages
    const recent = original.slice(-40)
    const masked = original.map((message, index) => index < original.length - 40 && message.role === 'toolResult'
      ? { ...message, content: [{ type: 'text' as const, text: '[historical observation removed]' }] } : message)
    for (let batch = 0; batch < 4; batch++) {
      const projection = manager.buildSessionProjection()
      const { edits } = archiveOldObservations({ contextEntries: projection.entries, contextMessages: projection.messages,
        llmMessages: [], pendingMessages: [], canContinue: false }, 500_000, value => {
        const id = store.archive(scope, 'test-chat', value)
        if (id && value.content[0].type === 'text' && value.content[0].text.startsWith(firstLine)) {
          const restored = store.readObservation(scope, 'test-chat', id)
          recovered = restored?.content[0].type === 'text' && restored.content[0].text === value.content[0].text
        }
        return id
      })
      for (const edit of edits) manager.appendContextEdit(edit.targetId, edit.replacement)
    }
    const hybrid = manager.buildSessionProjection().messages
    for (const [policy, messages] of [['A/original', original], ['B/window', recent], ['C/masking', masked], ['H/hybrid', hybrid]] as const) {
      const calls = messages.flatMap(message => message.role === 'assistant'
        ? message.content.flatMap(part => part.type === 'toolCall' ? [part.id] : []) : [])
      const results = messages.flatMap(message => message.role === 'toolResult' ? [message.toolCallId] : [])
      assert.deepEqual(calls, results)
      const serialized = JSON.stringify(messages)
      const pinned = policy === 'H/hybrid' ? store.pinned(scope) : ''
      rows.push({ seed, policy, bytes: Buffer.byteLength(serialized) + Buffer.byteLength(pinned), pairs: calls.length,
        earlyConstraint: serialized.includes(constraint) || pinned.includes(constraint),
        exactLookup: serialized.includes(firstLine) || (policy === 'H/hybrid' && recovered) })
    }
  }
  for (const row of rows) {
    assert.equal(row.earlyConstraint, row.policy !== 'B/window')
    assert.equal(row.exactLookup, ['A/original', 'H/hybrid'].includes(row.policy))
    assert.equal(row.pairs, row.policy === 'B/window' ? 20 : 200)
    if (row.policy === 'H/hybrid') assert.ok(row.bytes < rows.find(base => base.seed === row.seed && base.policy === 'A/original')!.bytes * 0.55)
  }
  t.diagnostic(JSON.stringify(rows))
})

test('mixed SDK replay keeps unknown writes, failed reads and recent evidence while archiving eligible reads', t => {
  const store = new ProjectContextStore(':memory:')
  t.after(() => store.close())
  const project = 'mixed-design'
  const conversation = 'original-chat'
  const manager = SessionManager.inMemory(process.cwd())
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
  const observation = (id: string, name: string, action: string, location: object, large = true, isError = false) => ({
    call: { type: 'toolCall' as const, id, name, arguments: { action, ...location } },
    result: { role: 'toolResult' as const, toolCallId: id, toolName: name, isError, timestamp: 1,
      content: [{ type: 'text' as const, text: `${id}\n${large ? 'fixture evidence '.repeat(2_000) : 'small result'}` }] },
  })
  const oldReads = [
    observation('sch_read', 'schematic_operations', 'query_graph', { target: { projectUuid: 'old-sch', sheetId: 'sheet-a' } }),
    observation('pcb_read', 'pcb_operations', 'read_objects', { target: { projectUuid: 'old-pcb', pcbUuid: 'board-b' } }),
    observation('pdf_read', 'pdf', 'read', { file: 'fixture.pdf', page: 5 }),
  ]
  const protectedResults = [
    observation('write_outcome_unknown', 'schematic_sdk_run', 'run', { target: { sheetId: 'sheet-a' } }),
    observation('failed_read', 'pcb_operations', 'get_context', {}, true, true),
    observation('storage_refused', 'pdf', 'read', { file: 'fixture.pdf', page: 50 }),
    observation('recent_read', 'schematic_operations', 'get_context', { target: { sheetId: 'sheet-a' } }),
  ]
  protectedResults[0].result.content[0].text += '\nstatus=needsReconcile; saved=null; verified=false'
  const append = (items: typeof oldReads, timestamp: number) => {
    manager.appendMessage({ role: 'assistant', model: 'fixture', provider: 'fixture', api: 'openai-responses',
      content: items.map(({ call }) => call), stopReason: 'toolUse', usage, timestamp })
    for (const { result } of items) manager.appendMessage({ ...result, timestamp })
  }
  append([...oldReads, ...protectedResults.slice(0, 3)], 1)
  for (let turn = 2; turn <= 4; turn++) append([observation(`small_${turn}`, 'pdf', 'read', { page: turn }, false)], turn)
  append(protectedResults.slice(3), 5)

  const originals = manager.buildSessionProjection()
  const boundaryPreview = (projection: typeof originals) => ({ contextEntries: projection.entries, contextMessages: projection.messages,
    llmMessages: [], pendingMessages: [], canContinue: false })
  const save = (value: Parameters<ProjectContextStore['archive']>[2], location: string) => location.endsWith('page=50')
    ? undefined : store.archive(project, conversation, value, location)
  const archived = archiveOldObservations(boundaryPreview(originals), 500_000, save)
  assert.equal(archived.edits.length, oldReads.length)
  assert.equal(archived.bytes, oldReads.reduce((sum, { result }) => sum + Buffer.byteLength(result.content[0].text), 0))
  for (const edit of archived.edits) manager.appendContextEdit(edit.targetId, edit.replacement)

  const projected = manager.buildSessionProjection()
  const calls = projected.messages.flatMap(message => message.role === 'assistant' ? message.content : [])
    .flatMap(part => part.type === 'toolCall' ? [part] : [])
  const results = projected.messages.filter(message => message.role === 'toolResult')
  assert.deepEqual(calls.map(call => call.id), results.map(result => result.toolCallId))
  assert.deepEqual(calls.find(call => call.id === 'write_outcome_unknown'), protectedResults[0].call)
  for (const { result } of protectedResults) {
    const original = originals.messages.find(message => message.role === 'toolResult' && message.toolCallId === result.toolCallId)
    assert.deepEqual(results.find(message => message.toolCallId === result.toolCallId), original)
  }
  for (const [i, query] of ['sheet=sheet-a', 'board=board-b', 'page=5'].entries()) {
    const [{ archiveId }] = store.findObservations(project, conversation, query)
    const { call, result } = oldReads[i]
    assert.deepEqual(store.readObservation(project, conversation, archiveId), {
      tool: call.name, action: call.arguments.action, content: result.content,
    })
    const projectedResult = results.find(message => message.toolCallId === call.id)
    assert.ok(projectedResult?.content.some(part => part.type === 'text' && part.text.includes(`archiveId=${archiveId}`)))
    assert.equal(store.readObservation(project, 'handoff-chat', archiveId), undefined)
  }
  assert.deepEqual(store.findObservations(project, conversation, 'page=50'), [])
  assert.deepEqual(archiveOldObservations(boundaryPreview(projected), 500_000, save), { edits: [], bytes: 0 })
  t.diagnostic(`${calls.length} paired tool calls; ${archived.edits.length} archived SDK reads (${archived.bytes} bytes); ${protectedResults.length} protected results unchanged`)
})

function response(...messages: object[]) {
  return new Response(messages.map(message => `data: ${JSON.stringify(message)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } })
}

function toolReply(id: string, name: string, args: object) {
  const item = { type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name, arguments: JSON.stringify(args) }
  return response({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: item.arguments },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: `r_${id}`, status: 'completed', output: [item] } })
}

function textReply() {
  const item = { type: 'message', id: `msg_${randomUUID().replaceAll('-', '')}`, role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }
  return response({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'done' },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'done', status: 'completed', output: [item] } })
}

test('Pi retains tool pairs, reopens the transcript, reads archived evidence and applies the latest project revision', { timeout: 60_000 }, async t => {
  const cwd = await mkdtemp(join(process.env.OPENCODE_TEST_TMP ?? tmpdir(), 'boardx-context-pi-'))
  const store = new ProjectContextStore(join(cwd, 'context.sqlite'))
  const priorAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = cwd
  t.after(async () => {
    if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = priorAgentDir
    store.close()
    await rm(cwd, { recursive: true, force: true })
  })
  const runtime = await ModelRuntime.create({ authPath: join(cwd, 'auth.json'), modelsPath: null, refreshOnCreate: false })
  runtime.registerProvider('fixture', { baseUrl: 'https://context.invalid/v1', apiKey: 'fixture-only', api: 'openai-responses',
    models: ['fixture', 'alternate'].map(id => ({ id, name: id, input: ['text', 'image'], reasoning: false, contextWindow: 500_000, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })) })
  const model = runtime.getModel('fixture', 'fixture')!
  const content = Array.from({ length: 45 }, (_, pin) => `Fixture pin ${pin}: VDD 1.80 V, original coordinate ${pin * 10},180 mil.\n`).join('').repeat(5)
  const png = createCanvas(40, 30).toBuffer('image/png').toString('base64')
  const payloads: { input: { type?: string; role?: string; call_id?: string; output?: unknown }[] }[] = []
  let mode: 'observe' | 'recall' | 'discover' | 'recover-found' | 'finish' = 'observe'
  let turn = 0
  let archiveId: string | undefined
  const stream = runtime.streamSimple.bind(runtime)
  runtime.streamSimple = (selected, context, options) => stream(selected, context, { ...options, fetch: async (_url, init) => {
    const payload = JSON.parse(String(init?.body)) as typeof payloads[number]
    payloads.push(payload)
    const json = JSON.stringify(payload)
    archiveId ??= /archiveId=(obs_[0-9]+)/.exec(json)?.[1]
    const sent = payload.input.filter(item => item.type === 'function_call').map(item => item.call_id)
    const replied = payload.input.filter(item => item.type === 'function_call_output').map(item => item.call_id)
    assert.deepEqual(sent, replied)
    if (mode === 'observe' && turn < 14) return toolReply(String(++turn), 'pdf', { action: 'read', page: turn })
    if (mode === 'recall' && !json.includes('historical: true')) {
      mode = 'finish'
      return toolReply('restore', 'project_context', { action: 'observation', archiveId, imageIndex: 0 })
    }
    if (mode === 'discover') {
      assert.doesNotMatch(JSON.stringify(payload.input.filter(item => item.role !== 'system' && item.role !== 'developer')), /obs_[0-9]+/)
      mode = 'recover-found'
      return toolReply('find', 'project_context', { action: 'find_observations', query: 'page=1' })
    }
    if (mode === 'recover-found') {
      assert.match(json, /pdf\/read page=1/)
      assert.match(json, new RegExp(archiveId!))
      mode = 'finish'
      return toolReply('restore-after-compact', 'project_context', { action: 'observation', archiveId })
    }
    return textReply()
  } })
  observeContextRuntime(runtime)
  const metrics: Record<string, unknown>[] = []
  await withContextProfile((kind, data) => { if (kind === 'model.result') metrics.push(data) },
    () => runtime.streamSimple(model, { messages: [{ role: 'user', content: 'Panel fixture', timestamp: 0 }] }).result())
  assert.equal(metrics[0]?.stopReason, 'toolUse')
  assert.equal(typeof metrics[0]?.firstTokenMs, 'number')
  assert.equal(metrics[0]?.firstTextMs, undefined)
  payloads.length = 0
  turn = 0

  const history = join(cwd, 'session.jsonl')
  async function create(active: boolean, existing = history, conversation = 'first', selected = model) {
    const context = active ? createProjectContext(store, 'project', conversation) : undefined
    const resourceLoader = createBoardxResourceLoader(cwd, 'normal', false, undefined, ['pdf'], context?.extension)
    await resourceLoader.reload()
    return (await createAgentSession({ cwd, agentDir: cwd, resourceLoader, modelRuntime: runtime, model: selected,
      sessionManager: SessionManager.open(existing, cwd, cwd), noTools: 'builtin', settingsManager: SettingsManager.inMemory({
        cacheWarming: 'off', transport: 'sse', compaction: { enabled: false },
      }), customTools: [{ name: 'pdf', label: 'Fixture PDF', description: 'Read the fixture', parameters: Type.Object({ action: Type.String(), page: Type.Integer() }),
        execute: async () => ({ content: [{ type: 'text' as const, text: content }, { type: 'image' as const, mimeType: 'image/png', data: png }], details: {} }),
      }, ...(context ? [context.tool] : [])],
    })).session
  }

  const baseline = await create(false, join(cwd, 'baseline.jsonl'))
  try { await baseline.prompt('Run fixture observations.'); assert.equal(baseline.getLastAssistantText(), 'done') }
  finally { baseline.dispose() }
  const original = Buffer.byteLength(JSON.stringify(payloads.at(-1)))

  put(store, 'power.vdd', 'The confirmed supply is 1.80 V')
  turn = 0
  payloads.length = 0
  const hybrid = await create(true)
  try {
    await hybrid.prompt('Run fixture observations.')
    assert.equal(hybrid.getLastAssistantText(), 'done')
    assert.ok(archiveId)
    assert.match(JSON.stringify(payloads[0]), /The confirmed supply is 1\.80 V/)
    const masked = Buffer.byteLength(JSON.stringify(payloads.at(-1)))
    assert.ok(masked < original * 0.65, `expected smaller payload: ${masked}/${original}`)
    t.diagnostic(`matched Responses fixture: 14 tool calls; final payload baseline=${original} bytes, hybrid=${masked} bytes`)
    const entries = hybrid.sessionManager.getEntries()
    assert.ok(entries.some(e => e.type === 'context_edit'))
    assert.ok(entries.some(e => e.type === 'message' && e.message.role === 'toolResult' && e.message.content[0].type === 'text' && e.message.content[0].text === content))
  } finally { hybrid.dispose() }

  mode = 'recall'
  payloads.length = 0
  const resumed = await create(true)
  try {
    await resumed.prompt('Read the archived figure.')
    assert.equal(resumed.getLastAssistantText(), 'done')
    const restored = JSON.stringify(payloads.at(-1))
    assert.match(restored, /original coordinate 0,180 mil/)
    assert.ok(restored.includes(png))
    resumed.sessionManager.appendCompaction('The previous PDF study was completed.', null, 50_000)
  } finally { resumed.dispose() }

  mode = 'discover'
  const afterCompaction = await create(true)
  try {
    await afterCompaction.prompt('Find the historical PDF page 1 and verify its coordinate.')
    assert.equal(afterCompaction.getLastAssistantText(), 'done', JSON.stringify(afterCompaction.messages.at(-1)))
    assert.match(JSON.stringify(payloads.at(-1)), /original coordinate 0,180 mil/)
  } finally { afterCompaction.dispose() }

  put(store, 'power.vdd', 'The confirmed supply is 3.30 V', { expectedRevision: 1 })
  const newChat = await create(true, join(cwd, 'new-chat.jsonl'), 'new', runtime.getModel('fixture', 'alternate')!)
  try {
    await newChat.prompt('Continue using the active project constraint.')
    const request = JSON.stringify(payloads.at(-1))
    assert.match(request, /"model":"alternate"/)
    assert.match(request, /The confirmed supply is 3\.30 V/)
    assert.doesNotMatch(request, /1\.80 V|archiveId=/)
  } finally { newChat.dispose() }
})
