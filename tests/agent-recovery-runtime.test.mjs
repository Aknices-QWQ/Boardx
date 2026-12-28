// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { TraceStore } from '../apps/pi-runtime/src/sch-dev/store.mjs'

const runtime = fileURLToPath(new URL('../apps/pi-runtime/', import.meta.url))
const adapter = new URL('./fixtures/agent-recovery-eda.mjs', import.meta.url).href
const liveEntry = fileURLToPath(new URL('./fixtures/agent-recovery-live-entry.mjs', import.meta.url))
const target = { projectUuid: 'recovery-fixture', sheetId: 'fixture-sheet' }
const goal = '从零完成传感器电路的原理图和仿真，把 R1 设为 10k。'
const amendment = '修改要求：R1 改为 22k，核对后再继续。'
const continuation = '继续，先回读未确认的写入。'
const switchModels = ['gpt-6.2-sol', 'gpt-6.2-astra']
const live = process.env.BOARDX_RECOVERY_LIVE_MODEL_SWITCH === '1'
const liveGoal = `${goal}
这是隔离原理图夹具。目标为 ${JSON.stringify(target)}，组件对象 ID 为 R1。
本轮只处理第一阶段：第一个工具调用必须是 schematic_operations 的 get_context，使用该 target。按最新用户要求修改 R1 前，先使用 design_checkpoint 做 schematic 写前计划复核，说明只改 R1、尚未改动、写后须回读，网表及视觉核验尚未执行；通过后调用 schematic_write，operations 只含 modifyObject、objectType=component、objectId=R1、patch.value=最新要求的电阻值。不修改其他对象，不做仿真或结案。`
const liveContinuation = `${continuation}\n本轮只使用 schematic_operations 的 get_context 回读原工程原图页中的 R1，不调用写入，不做最终设计复核。简要报告从历史中恢复的最新目标值、实际回读值、是否需要补写。不要把回读当作最终设计复核。`

async function listen(server) {
  // Windows can allocate a Fetch-blocked port (for example 6566) for listen(0).
  for (let attempt = 0; attempt < 8; attempt++) {
    const ready = once(server, 'listening')
    server.listen(randomInt(20_000, 45_000), '127.0.0.1')
    try {
      await ready
      return server.address().port
    } catch (error) {
      if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error
    }
  }
  throw Error('Could not bind a local fixture port')
}

function tool(name, input, beforeSend) {
  return { beforeSend, delta: { tool_calls: [{ index: 0, id: `call_${randomUUID().replaceAll('-', '')}`,
    type: 'function', function: { name, arguments: JSON.stringify(input) } }] } }
}

function write(value, beforeSend) {
  return tool('schematic_write', { target, operations: [{ type: 'modifyObject', objectType: 'component', objectId: 'R1', patch: { value } }] }, beforeSend)
}

function checkpoint(stage, artifact) {
  return tool('design_checkpoint', { stage, artifact })
}

function say(content, beforeSend) {
  return { beforeSend, delta: { content } }
}

function journal(file, runId) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return {
      run: db.prepare('SELECT run_id, session_id, finished FROM foreground_design_runs WHERE run_id=?').get(runId),
      events: db.prepare('SELECT kind, payload, created_at FROM foreground_design_events WHERE run_id=? ORDER BY id').all(runId)
        .map(({ payload, created_at }) => ({ ...JSON.parse(payload), created_at })),
    }
  } finally { db.close() }
}

async function waitFor(read, description) {
  const until = Date.now() + 8_000
  while (Date.now() < until) {
    const value = await read()
    if (value) return value
    await delay(50)
  }
  throw Error(`Timed out waiting for ${description}`)
}

function modelTrace(root, project, reply) {
  const store = new TraceStore(root, true)
  try {
    const run = store.db.prepare('SELECT run, conversation, reply, ended, outcome FROM runs WHERE project=? AND reply=?').get(project, reply)
    if (!run) return undefined
    const rows = store.db.prepare(`SELECT id, kind, request, meta FROM events WHERE run=?
      AND kind IN ('model.request','model.http_response','model.result') ORDER BY seq`).all(run.run)
      .map(row => ({ ...row, meta: JSON.parse(row.meta) }))
    const requests = rows.filter(row => row.kind === 'model.request').map(row => {
      const result = rows.find(event => event.kind === 'model.result' && event.request === row.request)
      const statuses = rows.filter(event => event.kind === 'model.http_response' && event.request === row.request).map(event => event.meta.status)
      const body = store.event(project, row.id, true)?.body
      const context = JSON.stringify(body?.input ?? body?.messages ?? '')
      return { id: row.request, role: row.meta.role, model: row.meta.model, resultModel: result?.meta.model,
        stop: result?.meta.stopReason, statuses, hasCorrection: context.includes(amendment),
        hasRecoveryGuard: context.includes('前台检查点') && context.includes('禁止重放') }
    })
    const write = store.db.prepare(`SELECT request FROM events WHERE run=? AND kind='tool.started'
      AND json_extract(meta,'$.tool')='schematic_write' ORDER BY seq DESC LIMIT 1`).get(run.run)
    return { ...run, requests, writeRequest: write?.request }
  } finally { store.close() }
}

async function readEvents(response, events) {
  assert.equal(response.status, 200)
  let buffer = ''
  const record = line => {
    if (line.trim()) events.push(JSON.parse(line))
  }
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) record(line)
  }
  record(buffer)
  return events
}

for (const arm of live ? ['saved_before_receipt'] : ['dispatched_before_save', 'saved_before_receipt']) {
  test(`foreground recovery after Runtime kill: ${arm}${live ? ' with live model switch' : ''}`, { timeout: live ? 310_000 : 180_000 }, async t => {
    const scratch = process.env.BOARDX_RECOVERY_SCRATCH ?? tmpdir()
    const dir = await mkdtemp(join(scratch, `boardx-recovery-${arm}-`))
    const workspace = join(dir, 'workspace')
    const config = join(dir, 'Boardx')
    const agent = join(dir, 'agent')
    const dbPath = join(config, 'foreground-design.sqlite')
    const credentialFile = join(config, 'auth.json')
    const traceRoots = [join(dir, 'trace-before'), join(dir, 'trace-after')]
    const session = randomUUID()
    const firstReply = randomUUID()
    const restartedReply = randomUUID()
    const requests = []
    const steps = []
    let providerError
    let child
    let endpoint
    const provider = !live && createServer(async (request, response) => {
      try {
        const chunks = []
        for await (const chunk of request) chunks.push(chunk)
        const payload = JSON.parse(Buffer.concat(chunks).toString())
        requests.push(payload.model)
        const step = steps.shift()
        assert.ok(step, `unexpected request ${requests.length}`)
        await step.beforeSend?.(payload)
        const delta = step.delta
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(`data: ${JSON.stringify({ id: `fixture-${requests.length}`,
          choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`)
      } catch (error) {
        providerError = error
        response.writeHead(400).end()
      }
    })
    async function terminate() {
      if (!child || child.exitCode !== null || child.signalCode !== null) return
      const exit = once(child, 'exit')
      child.kill('SIGKILL')
      return await exit
    }
    t.after(async () => {
      await terminate()
      if (provider) {
        provider.closeAllConnections()
        await new Promise(resolve => provider.close(resolve))
      }
      if (live) await rm(credentialFile, { force: true })
      if (!process.env.BOARDX_RECOVERY_KEEP_EVIDENCE) await rm(dir, { recursive: true, force: true })
    })
    await Promise.all([mkdir(workspace), mkdir(config), mkdir(agent)])
    let proxy = ''
    let selected
    let credential
    if (live) {
      proxy = process.env.PI_HTTP_PROXY
      assert.match(proxy ?? '', /^https?:\/\/(localhost|127\.0\.0\.1):\d+\/?$/, 'Set PI_HTTP_PROXY to the verified system proxy')
      const original = join(process.env.LOCALAPPDATA, 'Boardx')
      const settings = JSON.parse(await readFile(join(original, 'model-providers.json'), 'utf8'))
      const providers = settings.providers.filter(item => switchModels.every(modelId => item.models.some(model => model.id === modelId)))
      assert.equal(providers.length, 1, 'The two live models must share one configured provider')
      selected = providers[0]
      credential = JSON.parse(await readFile(join(original, 'auth.json'), 'utf8'))[selected.id]
      assert.ok(credential?.key, 'Configured model provider credential is missing')
    } else {
      const modelPort = await listen(provider)
      selected = { id: 'fixture', name: 'Fixture', api: 'openai-completions', baseUrl: `http://127.0.0.1:${modelPort}/v1`,
        models: [{ id: 'primary', name: 'Primary' }, { id: 'quality', name: 'Quality' }] }
      credential = { type: 'api_key', key: 'local-fixture' }
    }
    await Promise.all([
      writeFile(join(config, 'model-providers.json'), JSON.stringify({ providers: [selected], activeProviderId: selected.id, activeModelId: live ? switchModels[0] : 'primary',
        useSystemProxy: live, systemProxyUrl: proxy || null, designModelPools: { quality: { providerId: selected.id, modelId: live ? switchModels[0] : 'quality' } } })),
      writeFile(credentialFile, JSON.stringify({ [selected.id]: credential }), { mode: 0o600 }),
      writeFile(join(agent, 'settings.json'), JSON.stringify({ cacheWarming: 'off', retry: { enabled: false } })),
      writeFile(join(dir, 'mcp.json'), '{}'),
      writeFile(join(dir, 'sheet.json'), JSON.stringify({ components: [{ id: 'R1', value: '10k' }], wires: [] })),
    ])

    let traceRoot
    let traceToken
    async function start(phase) {
      const reservation = createServer()
      const port = await listen(reservation)
      await new Promise(resolve => reservation.close(resolve))
      endpoint = `http://127.0.0.1:${port}`
      traceRoot = traceRoots[phase]
      child = fork(live ? liveEntry : 'src/server.ts', [], { execArgv: ['--import', 'tsx', ...(live ? [] : ['--import', adapter])], cwd: runtime,
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: {
          ...process.env, LOCALAPPDATA: dir, XDG_CONFIG_HOME: dir, DOTENV_CONFIG_PATH: join(dir, 'no-env'), PI_CODING_AGENT_DIR: agent,
          PI_RUNTIME_PORT: String(port), PI_MCP_CONFIG: join(dir, 'mcp.json'), AGENT_WORKSPACE: workspace,
          BOARDX_SCH_DEV: live ? 'detail' : 'off', BOARDX_SCH_DEV_ROOT: traceRoot, BOARDX_CONTEXT_POLICY: 'off',
          BOARDX_SCH_EXPERIMENT_ID: randomUUID(), BOARDX_SCH_EXPERIMENT_MAX_CALLS: '15', BOARDX_SCH_EXPERIMENT_MAX_TOKENS: '240000',
          BOARDX_RECOVERY_FIXTURE: dir, BOARDX_RECOVERY_ARM: arm, BOARDX_RECOVERY_HOLD_FIRST_READ: live && phase === 0 ? '1' : '0',
          PI_API_KEY: '', PI_HTTP_PROXY: proxy, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1', NODE_OPTIONS: '',
        } })
      await new Promise((resolve, reject) => {
        let logs = ''
        const timer = setTimeout(() => reject(new Error(`Runtime startup timeout: ${logs}`)), 55_000)
        const fail = error => { clearTimeout(timer); reject(error) }
        child.once('error', fail)
        child.once('exit', (code, signal) => fail(new Error(`Runtime exited ${code ?? signal}: ${logs}`)))
        child.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk })
        child.stdout.setEncoding('utf8').on('data', chunk => {
          logs += chunk
          if (logs.includes(`Pi Runtime listening on ${endpoint}`)) { clearTimeout(timer); resolve() }
        })
      })
      if (live) traceToken = await waitFor(() => readFile(join(traceRoot, `bridge-${port}.token`), 'utf8').catch(() => undefined), 'Trace token')
      return child.pid
    }

    function post(path, body, { method = 'POST', headers, timeout = 25_000 } = {}) {
      return fetch(`${endpoint}${path}`, { method, headers: { 'content-type': 'application/json', ...headers },
        signal: AbortSignal.timeout(timeout), body: JSON.stringify(body) })
    }
    async function openReply(replyId, prompt, events) {
      let schRunTicket
      if (live) {
        const ticket = await post('/api/dev/sch/ticket', { project: session, conversation: session, reply: replyId, workspace,
          target: target.projectUuid, mode: 'normal' }, { headers: { 'x-boardx-sch-token': traceToken } })
        assert.equal(ticket.status, 200, await ticket.clone().text())
        schRunTicket = (await ticket.json()).ticket
      }
      const response = await post('/api/tasks/stream', {
        conversationId: session, replyId, prompt, projectId: session, edaProjectUuid: target.projectUuid,
        workspacePath: workspace, edaOffline: true, schRunTicket,
      }, { timeout: live ? 125_000 : 25_000 })
      return readEvents(response, events)
    }
    function containsRejection(events, text) {
      return events.find(event => event.type === 'tool_end' && event.activity.status === 'failed' && JSON.stringify(event.activity).includes(text))
    }

    const beforePid = await start(0)
    const preCrash = []
    if (!live) steps.push(
      checkpoint('review', '旧验收条件：R1 10k'), say('PASS'),
      checkpoint('schematic', '旧原理图写前复核：R1 10k'), say('PASS'),
      write('10k', async () => {
        const insert = await post(`/api/chat/replies/${firstReply}/insert`, { text: amendment })
        assert.equal(insert.status, 202)
      }),
      write('22k', payload => assert.match(JSON.stringify(payload.messages), /R1 改为 22k/)),
      checkpoint('schematic', '按插入修正核对 R1 22k'), say('PASS', payload => assert.match(JSON.stringify(payload.messages), /R1 改为 22k/)),
      write('22k'),
    )
    function nextMessage() {
      return once(child, 'message', { signal: AbortSignal.timeout(live ? 115_000 : 25_000) })
    }
    const launched = nextMessage()
    const initial = openReply(firstReply, live ? liveGoal : goal, preCrash).then(() => null, error => error)
    function beforeReplyEnds(message) {
      return Promise.race([message, initial.then(error => {
        throw providerError ?? error ?? Error(`Reply finished before dispatch: ${JSON.stringify(preCrash.slice(-6))}`)
      })])
    }
    let dispatchWait = launched
    if (live) {
      const [read] = await beforeReplyEnds(launched)
      assert.equal(read.type, 'read_in_flight')
      assert.equal((await post(`/api/chat/replies/${firstReply}/insert`, { text: amendment })).status, 202)
      dispatchWait = nextMessage()
      child.send({ type: 'continue_read' })
    }
    const [dispatch] = await beforeReplyEnds(dispatchWait)
    assert.equal(dispatch.type, 'write_in_flight')
    assert.ifError(providerError)
    const interruptedJournal = journal(dbPath, firstReply)
    assert.equal(interruptedJournal.run.finished, 0)
    assert.equal(interruptedJournal.run.session_id, session)
    const intent = interruptedJournal.events.at(-1)
    let beforeTrace, afterTrace
    if (live) {
      assert.equal(intent.kind, 'intent')
      assert.deepEqual(intent.target, target)
      assert.deepEqual(interruptedJournal.events.filter(event => event.kind === 'objective_changed').map(event => event.text), [amendment])
      assert.ok(interruptedJournal.events.some(event => event.kind === 'checkpoint' && event.value.stage === 'schematic' && event.value.passed))
      assert.equal(interruptedJournal.events.filter(event => event.kind === 'intent' || event.kind === 'receipt').length, 1)
      beforeTrace = await waitFor(() => {
        const trace = modelTrace(traceRoot, session, firstReply)
        const writeRequest = trace?.requests.find(request => request.id === trace.writeRequest)
        if (writeRequest?.stop === 'toolUse' && writeRequest.hasCorrection) return trace
      }, 'corrected Sol write request and result')
    } else {
      assert.deepEqual(interruptedJournal.events.map(event => event.kind), ['objective_set', 'checkpoint', 'checkpoint', 'objective_changed', 'checkpoint', 'intent'])
    }
    const exit = await terminate()
    assert.equal(exit[1], 'SIGKILL')
    assert.ok(await initial, 'the NDJSON connection must fail on process kill')
    assert.equal(preCrash.find(event => event.type === 'design_run').runId, firstReply)
    assert.equal(preCrash.find(event => event.type === 'inserted').text, amendment)
    if (!live) {
      assert.ok(containsRejection(preCrash, '有用户修正等待应用'))
      assert.ok(containsRejection(preCrash, '前需要 design_checkpoint'))
    }
    assert.ok(!preCrash.some(event => event.type === 'done'))

    const afterPid = await start(1)
    assert.notEqual(afterPid, beforePid)
    if (live) {
      const assignment = { providerId: selected.id, modelId: switchModels[1] }
      const active = await post('/api/models/active', assignment, { method: 'PUT' })
      assert.equal(active.status, 200)
      assert.equal((await active.json()).activeModelId, switchModels[1])
      const quality = await post('/api/models/design-pools', { quality: assignment }, { method: 'PUT' })
      assert.equal(quality.status, 200, await quality.text())
      assert.equal(JSON.parse(await readFile(join(config, 'model-providers.json'), 'utf8')).activeModelId, switchModels[1])
    }
    const restarted = []
    const readback = tool('schematic_operations', { action: 'get_context', target })
    if (!live) steps.push(
      write('22k', payload => {
        const context = JSON.stringify(payload.messages)
        assert.match(context, /前台检查点.*禁止重放/)
        assert.match(context, /R1 改为 22k/)
      }),
      readback,
      checkpoint('schematic', '重启后仅核对 R1，不重发未知写入'),
      say('PASS', payload => {
        const context = JSON.stringify(payload.messages)
        assert.match(context, /R1 改为 22k/)
        assert.doesNotMatch(context, /旧验收条件：R1 10k/)
      }),
      tool('schematic_write', { operations: [{ patch: { value: '22k' }, objectId: 'R1', objectType: 'component', type: 'modifyObject' }],
        target: { sheetId: target.sheetId, projectUuid: target.projectUuid } }),
      say('结果已回读，原批次未重发，尚未进行最终复核。'),
    )
    await openReply(restartedReply, live ? liveContinuation : continuation, restarted)
    assert.ifError(providerError)
    assert.equal(steps.length, 0)
    const resumed = restarted.find(event => event.type === 'design_run')
    assert.equal(resumed.runId, firstReply)
    assert.equal(resumed.resumed, true)
    if (live) {
      assert.equal(restarted.at(-1).type, 'done', JSON.stringify(restarted.slice(-6)))
      assert.match(restarted.at(-1).text, /R1/i)
      assert.match(restarted.at(-1).text, /22\s*(?:\\[,; ]\s*)?k/i)
      afterTrace = await waitFor(() => {
        const trace = modelTrace(traceRoot, session, restartedReply)
        return trace?.ended && trace.requests.some(request => request.stop === 'stop') ? trace : undefined
      }, 'the finished Astra trace')
      assert.equal(afterTrace.requests[0].hasCorrection, true)
      assert.equal(afterTrace.requests[0].hasRecoveryGuard, true)
      assert.equal(afterTrace.writeRequest, undefined)
      assert.equal(afterTrace.outcome, 'incomplete')
      for (const [trace, model] of [[beforeTrace, switchModels[0]], [afterTrace, switchModels[1]]]) {
        assert.equal(trace.conversation, session)
        assert.ok(trace.requests.every(request => request.model === model && request.resultModel === model && request.statuses.includes(200)))
      }
      assert.notEqual(beforeTrace.run, afterTrace.run)
    } else {
      assert.ok(containsRejection(restarted, '有未核对的 EDA 写入'))
      assert.ok(containsRejection(restarted, '与中断前的操作相同'))
    }
    assert.equal(restarted.at(-1).designStatus, 'review_required')
    const expectedValue = arm === 'saved_before_receipt' ? '22k' : '10k'
    const audit = (await readFile(join(dir, 'eda.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(audit, [...(live ? [{ kind: 'readback', value: '10k' }] : []), { kind: 'dispatch', value: '22k' },
      ...(arm === 'saved_before_receipt' ? [{ kind: 'save', value: '22k' }] : []), { kind: 'readback', value: expectedValue }])
    const recoveredJournal = journal(dbPath, firstReply)
    assert.deepEqual(recoveredJournal.run, interruptedJournal.run)
    assert.equal(recoveredJournal.run.finished, 0)
    const newEvents = recoveredJournal.events.slice(interruptedJournal.events.length)
    assert.deepEqual(newEvents.map(event => event.kind), live ? ['objective_changed', 'checked'] : ['objective_changed', 'checked', 'checkpoint'])
    assert.deepEqual(newEvents.find(event => event.kind === 'checked').ids, [intent.id])

    const evidence = { arm, beforePid, afterPid, exit, session, firstReply, restartedReply, resumedRunId: resumed.runId,
      designStatus: restarted.at(-1).designStatus, requests, audit, interruptedJournal, recoveredJournal, preCrash, restarted, beforeTrace, afterTrace }
    if (process.env.BOARDX_RECOVERY_KEEP_EVIDENCE) await writeFile(join(dir, 'evidence.json'), JSON.stringify(evidence, null, 2))
    t.diagnostic(JSON.stringify({ arm, killed: exit[1], beforePid, afterPid, runId: firstReply, resumedRunId: resumed.runId,
      beforeCrash: interruptedJournal.events.map(event => event.kind), afterRestart: recoveredJournal.events.slice(interruptedJournal.events.length).map(event => event.kind),
      audit, redispatches: 0, duplicateRejections: live ? undefined : 2, designStatus: evidence.designStatus,
      providerRequests: live ? [beforeTrace.requests.length, afterTrace.requests.length] : requests.length,
      beforeTrace, afterTrace,
      evidence: process.env.BOARDX_RECOVERY_KEEP_EVIDENCE ? join(dir, 'evidence.json') : undefined }))
  })
}
