// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { TraceStore } from '../apps/pi-runtime/src/sch-dev/store.mjs'

const runtime = fileURLToPath(new URL('../apps/pi-runtime/', import.meta.url))
const cli = join(runtime, 'src', 'sch-dev', 'cli.mjs')

test('diagnostic store reopens an in-flight native write without upgrading it or losing its feedback', async () => {
  const root = await mkdtemp(join(process.env.OPENCODE_TEST_TMP ?? tmpdir(), 'boardx-sch-interrupted-'))
  const project = randomUUID(), run = randomUUID(), event = randomUUID(), id = randomUUID()
  const conversation = randomUUID(), reply = randomUUID()
  try {
    const writer = new TraceStore(root)
    try {
      const saved = writer.batch([
        { type: 'begin', data: { run, project, conversation, reply, coverage: 'observed', meta: {} } },
        { type: 'feedback', data: { project, run, conversation, reply, event, id, text: '检查尚未确认的写入' } },
        { type: 'event', run, event: { id: event, at: Date.now(), kind: 'sdk.native', meta: { phase: 'dispatching' }, body: { tool: 'wire' } } },
      ])
      assert.equal(saved[1].anchor, 'pending')
    } finally { writer.close() }
    const readerBeforeTakeover = new TraceStore(root, true)
    try { assert.equal(readerBeforeTakeover.feedback(project, id).outcome, 'interrupted') }
    finally { readerBeforeTakeover.close() }
    const resumed = new TraceStore(root)
    try {
      const feedback = resumed.feedback(project, id)
      assert.equal(feedback.outcome, 'interrupted')
      assert.equal(feedback.anchor, 'linked')
      assert.equal(feedback.runMeta.tail, 'unknown_tail')
      assert.equal(feedback.event.meta.phase, 'dispatching')
      assert.ok(!feedback.nearby.items.some(event => event.kind === 'tool.finished'))
      const blob = resumed.db.prepare('SELECT blob FROM events WHERE id=?').get(event).blob
      assert.deepEqual(resumed.event(project, event, true).body, { tool: 'wire' })
      await writeFile(resumed.blobPath(project, blob), '{"tool":"wrong"}')
      assert.equal(resumed.event(project, event, true).meta.coverage, 'missing')
    } finally { resumed.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('offline feedback finds terminal and sheet evidence past the SDK preview page', async () => {
  const root = await mkdtemp(join(process.env.OPENCODE_TEST_TMP ?? tmpdir(), 'boardx-sch-sdk-feedback-'))
  const project = randomUUID(), run = randomUUID(), invocation = randomUUID(), id = randomUUID(), annotationId = randomUUID(), sheetEvent = randomUUID()
  const conversation = randomUUID(), reply = randomUUID(), request = randomUUID()
  const event = (kind, meta = {}, body, eventId = randomUUID()) => ({ type: 'event', run,
    event: { id: eventId, at: Date.now(), invocation, request, kind, meta, body } })
  try {
    const writer = new TraceStore(root)
    try {
      writer.batch([
        { type: 'begin', data: { run, project, conversation, reply, coverage: 'observed', meta: {} } },
        { type: 'event', run, event: { id: randomUUID(), at: Date.now(), kind: 'model.request', request, meta: {}, body: { observed: 'fixture' } } },
        event('tool.started', { tool: 'schematic_operations', action: 'get_context', providerToolCallId: 'call_1' }, {}, invocation),
        event('eda.queue', { durationMs: 15 }),
        event('eda.cli', { phase: 'invoke', state: 'started' }),
        event('eda.cli', { phase: 'invoke', state: 'finished', durationMs: 310, cliDurationMs: 58, outcome: 'ok' }),
        event('eda.cli', { phase: 'invoke', state: 'finished', durationMs: 500, outcome: 'timeout' }),
        event('eda.cli', { phase: 'render', state: 'finished', durationMs: 400, outcome: 'error', reason: 'bridge_not_ready' }),
        ...Array.from({ length: 80 }, () => event('sdk.python', { phase: 'started' }, {})),
        event('sdk.native', { phase: 'dispatching', operation: 'rename' }, { changes: 1 }),
        { type: 'event', run, event: { id: sheetEvent, at: Date.now(), kind: 'sheet.state', invocation,
          meta: { role: 'after', verified: true, saved: true }, body: { components: [] } } },
        event('tool.finished', {}, { ok: true }),
        { type: 'end', run, outcome: 'completed' },
        { type: 'feedback', data: { project, run, conversation, reply, event: invocation, id, text: '查看已保存图页' } },
        { type: 'feedback', data: { project, run, conversation, reply, id: annotationId, text: '从回复标注历史图页', annotation: { sheetEvent } } },
      ])
    } finally { writer.close() }
    const result = JSON.parse(execFileSync(process.execPath, [cli, 'feedback', 'show', id, '--root', root], { encoding: 'utf8' }))
    assert.ok(result.evidence.some(item => item.kind === 'tool.finished'))
    assert.ok(result.evidence.some(item => item.kind === 'sheet.state' && item.meta.saved))
    assert.ok(!result.missing.includes('tool_result') && !result.missing.includes('after_state'))
    const annotated = JSON.parse(execFileSync(process.execPath, [cli, 'feedback', 'show', annotationId, '--root', root], { encoding: 'utf8' }))
    assert.equal(annotated.anchor, 'run')
    assert.deepEqual(annotated.relatedRefs, { invocation, sourceRequest: request, view: sheetEvent,
      toolResult: annotated.evidence.find(item => item.kind === 'tool.finished').id })
    assert.equal(annotated.evidence[0].id, sheetEvent)
    assert.ok(annotated.evidence.some(item => item.kind === 'model.request'))
    assert.ok(annotated.evidence.some(item => item.kind === 'sdk.native' && item.meta.phase === 'dispatching'))
    assert.deepEqual(annotated.missing, [])
    const listed = JSON.parse(execFileSync(process.execPath, [cli, 'feedback', 'list', '--state', 'open', '--root', root], { encoding: 'utf8' }))
    assert.deepEqual(new Set(listed.items.map(item => item.id)), new Set([id, annotationId]))
    const stats = JSON.parse(execFileSync(process.execPath, [cli, 'run', 'stats', '--project', project, '--root', root], { encoding: 'utf8' }))
    assert.deepEqual(stats.edaTiming, [
      { tool: 'schematic_operations', action: 'get_context', phase: 'queue', samples: 1, failures: 0, timeouts: 0, bridgeNotReady: 0, totalMs: 15, maxMs: 15,
        cliReportedSamples: 0, cliReportedTotalMs: 0 },
      { tool: 'schematic_operations', action: 'get_context', phase: 'invoke', samples: 2, failures: 1, timeouts: 1, bridgeNotReady: 0, totalMs: 810, maxMs: 500,
        cliReportedSamples: 1, cliReportedTotalMs: 58 },
      { tool: 'schematic_operations', action: 'get_context', phase: 'render', samples: 1, failures: 1, timeouts: 0, bridgeNotReady: 1, totalMs: 400, maxMs: 400,
        cliReportedSamples: 0, cliReportedTotalMs: 0 },
    ])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('desktop ticket, real Pi stream, persisted feedback and offline CLI share a stable run and request', { timeout: 60000 }, async t => {
  const folder = await mkdtemp(join(process.env.OPENCODE_TEST_TMP ?? tmpdir(), 'boardx-sch-runtime-'))
  const root = join(folder, 'diagnostics')
  const providerId = 'fixture-local'
  let modelRequests = 0
  const provider = createServer(async (request, response) => {
    for await (const chunk of request) assert.ok(chunk)
    modelRequests++
    const first = modelRequests === 1
    const delta = first ? { tool_calls: [{ index: 0, id: 'call_1', type: 'function',
      function: { name: 'load_skills', arguments: '{"skills":["web-search"]}' } }] } : { content: 'fixture answer' }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(`data: ${JSON.stringify({ id: `fixture-${modelRequests}`, choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`)
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  let child
  try {
    const data = join(folder, 'Boardx')
    const workspace = join(folder, 'workspace')
    const piAgentDir = join(folder, 'agent')
    await Promise.all([mkdir(data), mkdir(workspace), mkdir(piAgentDir)])
    await Promise.all([
      writeFile(join(data, 'model-providers.json'), JSON.stringify({ activeProviderId: providerId, activeModelId: 'fixture', useSystemProxy: false,
        providers: [{ id: providerId, name: 'Fixture', api: 'openai-completions', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, models: [{ id: 'fixture', name: 'Fixture' }] }] })),
      writeFile(join(data, 'auth.json'), JSON.stringify({ [providerId]: { type: 'api_key', key: 'sk-fixture-secret' } })),
      writeFile(join(piAgentDir, 'settings.json'), JSON.stringify({ cacheWarming: 'off', retry: { enabled: false } })),
      writeFile(join(folder, 'mcp.json'), '{}'),
    ])
    const reservation = createServer()
    reservation.listen(0, '127.0.0.1')
    await once(reservation, 'listening')
    const requestedPort = reservation.address().port
    await new Promise(resolve => reservation.close(resolve))
    child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: runtime, windowsHide: true,
      env: { ...process.env, LOCALAPPDATA: folder, PI_CODING_AGENT_DIR: piAgentDir, PI_RUNTIME_PORT: String(requestedPort), PI_MCP_CONFIG: join(folder, 'mcp.json'),
        AGENT_WORKSPACE: workspace, BOARDX_SCH_DEV: 'detail', BOARDX_SCH_DEV_ROOT: root, PI_HTTP_PROXY: '', HTTP_PROXY: '', HTTPS_PROXY: '' } })
    const text = []
    child.stderr.setEncoding('utf8').on('data', data => text.push(data))
    const port = await new Promise((resolve, reject) => {
      child.once('exit', code => reject(Error(`Runtime exit ${code}: ${text.join('')}`)))
      child.stdout.setEncoding('utf8').on('data', chunk => {
        const match = /Pi Runtime listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(chunk)
        if (match) resolve(Number(match[1]))
      })
    })
    assert.ok(port > 0)
    const tokenPath = join(root, `bridge-${port}.token`)
    let token
    for (let attempt = 0; attempt < 50 && !token; attempt++) {
      token = await readFile(tokenPath, 'utf8').catch(() => undefined)
      if (!token) await delay(40)
    }
    assert.ok(token)
    const post = (path, body, headers) => fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    })
    const address = { project: randomUUID(), conversation: randomUUID(), reply: randomUUID() }
    const authenticated = { 'x-boardx-sch-token': token }
    assert.equal((await post('/api/dev/sch/list', address)).status, 403)
    assert.equal((await post('/api/dev/sch/list', address, { ...authenticated, Origin: 'http://localhost:1420' })).status, 403)
    const ticketResponse = await post('/api/dev/sch/ticket', { ...address, workspace }, authenticated)
    assert.equal(ticketResponse.status, 200, await ticketResponse.clone().text())
    const { ticket } = await ticketResponse.json()
    const task = await post('/api/tasks/stream', { schRunTicket: ticket, prompt: 'Ask the fixture to use its declared skill. password=fixture-sentinel',
      workspacePath: workspace, conversationId: address.conversation, replyId: address.reply, edaOffline: true })
    const events = (await task.text()).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(events.find(event => event.type === 'done')?.text, 'fixture answer', JSON.stringify(events.slice(-4)))
    const run = events.find(event => event.type === 'diagnostic_run')?.runId
    const event = events.find(event => event.type === 'tool_start')?.activity.diagnosticEventId
    assert.ok(run && event)
    const input = { ...address, run, event, id: randomUUID(), text: '查看具体工具输入' }
    assert.equal((await post('/api/dev/sch/feedback', input, authenticated)).status, 201)
    assert.equal((await post('/api/dev/sch/feedback', input, authenticated)).status, 200)
    assert.equal((await post('/api/dev/sch/feedback', { ...input, text: 'different' }, authenticated)).status, 409)
    assert.equal((await post('/api/dev/sch/feedback', { ...input, project: randomUUID() }, authenticated)).status, 404)
    const exited = once(child, 'exit')
    child.kill()
    await exited
    const report = JSON.parse(execFileSync(process.execPath, [cli, 'feedback', 'show', input.id, '--root', root], { encoding: 'utf8' }))
    assert.equal(report.anchor, 'linked')
    assert.equal(report.run, run)
    assert.ok(report.event.request, 'tool is linked to the emitting request')
    assert.ok(report.evidence.some(item => item.kind === 'model.request'))
    const reader = new TraceStore(root, true)
    try {
      const bodies = reader.db.prepare('SELECT project,id FROM events WHERE blob IS NOT NULL').all()
        .map(row => JSON.stringify(reader.event(row.project, row.id, true).body)).join('\n')
      assert.doesNotMatch(bodies, /sk-fixture-secret|fixture-sentinel/)
      assert.match(bodies, /fixture answer/)
    } finally { reader.close() }
    assert.equal(modelRequests, 2)
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill()
      await once(child, 'exit')
    }
    await new Promise(resolve => provider.close(resolve))
    await rm(folder, { recursive: true, force: true })
  }
})
