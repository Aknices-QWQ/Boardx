// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const runtime = fileURLToPath(new URL('../apps/pi-runtime/', import.meta.url))

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

function toolCall(name, args) {
  return { tool_calls: [{ index: 0, id: `call_${randomUUID().replaceAll('-', '')}`, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] }
}

test('product Pi chat distinguishes replies, reviewed designs, truncated output and repeated failures', { timeout: 110_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'boardx-agent-orchestration-'))
  const workspace = join(dir, 'workspace')
  const config = join(dir, 'Boardx')
  const agent = join(dir, 'agent')
  const responses = []
  const requests = []
  const cancelledReply = randomUUID()
  const disconnectPrompt = '从零完成一个断线测试电路的原理图和仿真。'
  let stopDelegate
  const disconnectStarted = Promise.withResolvers()
  const disconnectClosed = Promise.withResolvers()
  let child
  let providerError
  const provider = createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const payload = JSON.parse(Buffer.concat(chunks).toString())
      requests.push(payload)
      const messages = JSON.stringify(payload.messages)
      let next
      if (JSON.stringify(payload.messages.findLast(message => message.role === 'user')).includes(disconnectPrompt)) {
        response.once('close', disconnectClosed.resolve)
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.flushHeaders()
        disconnectStarted.resolve()
        return
      } else if (messages.includes('执行独立的只读工程调查')) {
        const names = payload.tools?.map(tool => tool.function.name) ?? []
        if (messages.includes('fixture-cancel')) {
          assert.deepEqual(names, [])
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.flushHeaders()
          await stopDelegate()
          response.end()
          return
        } else if (messages.includes('fixture-dc')) {
          assert.deepEqual(names, ['pcb_sipi'])
          next = messages.includes('artifactPath') ? { delta: { content: '已取得离线数值证据。' } } : {
            delta: toolCall('pcb_sipi', { model: { source: 'fixture', fixed: { s: 3.3, g: 0 },
              branches: [{ id: 'feed', nodes: ['s', 'p'], ohm: 0.05 }, { id: 'return', nodes: ['n', 'g'], ohm: 0.02 }],
              loads: [{ id: 'load', nodes: ['p', 'n'], amps: 0.5 }] } }),
          }
        } else {
          assert.deepEqual(names, ['pdf'])
          next = messages.includes('此 PDF 不在交接任务范围内') ? { delta: { content: '范围外 PDF 已被拒绝。' } }
            : { delta: toolCall('pdf', { action: 'info', file: 'private.pdf' }) }
        }
      } else next = responses.shift()
      assert.ok(next, `unexpected model request ${requests.length}`)
      await next.beforeSend?.()
      const { delta, reason = delta.tool_calls ? 'tool_calls' : 'stop' } = next
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason: reason }] })}\n\ndata: [DONE]\n\n`)
    } catch (error) {
      providerError = error
      response.writeHead(400).end()
    }
  })
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit')
      child.kill()
      await stopped
    }
    await new Promise(resolve => provider.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })

  await Promise.all([mkdir(workspace), mkdir(config), mkdir(agent)])
  const modelPort = await listen(provider)
  const fixture = { id: 'fixture', name: 'Fixture', api: 'openai-completions', baseUrl: `http://127.0.0.1:${modelPort}/v1`,
    models: [{ id: 'primary', name: 'Primary' }, { id: 'quality', name: 'Quality' }] }
  await Promise.all([
    writeFile(join(config, 'model-providers.json'), JSON.stringify({ providers: [fixture], activeProviderId: fixture.id, activeModelId: 'primary',
      useSystemProxy: false, designModelPools: { quality: { providerId: fixture.id, modelId: 'quality' } } })),
    writeFile(join(config, 'auth.json'), JSON.stringify({ [fixture.id]: { type: 'api_key', key: 'local-fixture' } })),
    writeFile(join(agent, 'settings.json'), JSON.stringify({ cacheWarming: 'off', retry: { enabled: false } })),
    writeFile(join(dir, 'mcp.json'), '{}'),
  ])
  const reservation = createServer()
  const port = await listen(reservation)
  await new Promise(resolve => reservation.close(resolve))
  child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: runtime, windowsHide: true, env: {
    ...process.env, LOCALAPPDATA: dir, XDG_CONFIG_HOME: dir, DOTENV_CONFIG_PATH: join(dir, 'no-env'), PI_CODING_AGENT_DIR: agent,
    PI_RUNTIME_PORT: String(port), PI_MCP_CONFIG: join(dir, 'mcp.json'), BOARDX_SCH_DEV: 'off', AGENT_WORKSPACE: workspace,
    BOARDX_DEFER_SKILL_TOOLS: '1', BOARDX_READONLY_DELEGATION: '1',
    PI_API_KEY: '', PI_HTTP_PROXY: '', HTTP_PROXY: '', HTTPS_PROXY: '', NODE_OPTIONS: '',
  } })
  await new Promise((resolve, reject) => {
    let logs = ''
    const signal = AbortSignal.timeout(75_000)
    signal.addEventListener('abort', () => reject(new Error(`Runtime startup timeout: ${logs}`)), { once: true })
    child.once('error', reject)
    child.once('exit', code => reject(new Error(`Runtime exited ${code}: ${logs}`)))
    child.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk })
    child.stdout.setEncoding('utf8').on('data', chunk => {
      logs += chunk
      if (logs.includes(`Pi Runtime listening on http://127.0.0.1:${port}`)) resolve()
    })
  })

  const submit = (prompt, conversationId, replyId, signal = AbortSignal.timeout(15_000)) =>
    fetch(`http://127.0.0.1:${port}/api/tasks/stream`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, signal, body: JSON.stringify({
        prompt, workspacePath: workspace, edaOffline: true, conversationId, replyId, projectId: conversationId,
      }) })
  const run = async (prompt, scripted, conversationId = randomUUID(), replyId = randomUUID()) => {
    responses.push(...scripted)
    const result = await submit(prompt, conversationId, replyId)
    assert.equal(result.status, 200)
    const events = (await result.text()).trim().split('\n').map(line => JSON.parse(line))
    assert.ifError(providerError)
    assert.equal(responses.length, 0)
    return events
  }
  const say = content => ({ delta: { content } })
  const design = '从零完成一个传感器电路的原理图和仿真。'
  const conversation = randomUUID()

  const quick = await run('电容的单位是什么？', [say('法拉。')])
  assert.equal(quick.at(-1).type, 'done')
  assert.equal(quick.at(-1).designStatus, undefined)

  const beforeSkill = requests.length
  await run('加载板级分析技能，说明可用能力。', [
    { delta: toolCall('load_skills', { skills: ['pcb-sipi'] }) }, say('已加载板级分析。'),
  ])
  const toolNames = payload => payload.tools.map(tool => tool.function.name)
  assert.ok(!toolNames(requests[beforeSkill]).includes('pcb_sipi'))
  assert.ok(toolNames(requests[beforeSkill + 1]).includes('pcb_sipi'))
  assert.ok(!toolNames(requests[beforeSkill + 1]).includes('simulation_experiment'))

  const beforeHandoff = requests.length
  const delegated = await run('并行调查下面两个独立问题。', [
    { delta: toolCall('delegate_readonly', { tasks: [
      { id: 'fixture-dc', objective: '计算独立负载压降', acceptance: '提交真实工件', analysis: 'dc_network' },
      { id: 'fixture-pdf', objective: '确认仅能访问指定文件', acceptance: '记录范围检查', documents: ['allowed.pdf'] },
    ] }) }, say('收到两项结果。'),
  ])
  assert.equal(requests.length - beforeHandoff, 6)
  assert.equal(delegated.at(-1).type, 'done')
  assert.ok(delegated.some(event => event.type === 'tool_end' && event.activity?.sipi?.method === 'dc_network'), JSON.stringify(delegated))
  const handoff = delegated.find(event => event.type === 'tool_end' && event.activity?.name === 'delegate_readonly')
  assert.match(JSON.stringify(handoff?.activity), /fixture-dc.*artifactPath.*fixture-pdf.*范围外 PDF 已被拒绝/)
  assert.match(JSON.stringify(handoff?.activity), /required_evidence_missing/)

  stopDelegate = async () => {
    const stopped = await fetch(`http://127.0.0.1:${port}/api/chat/replies/${cancelledReply}/stop`, { method: 'POST' })
    assert.equal(stopped.status, 202)
  }
  const cancelled = await run('尝试一个独立调查。', [
    { delta: toolCall('delegate_readonly', { tasks: [
      { id: 'fixture-cancel', objective: '等待中断', acceptance: '本轮停止' },
    ] }) },
  ], randomUUID(), cancelledReply)
  assert.equal(cancelled.at(-1).type, 'done')
  assert.equal(cancelled.at(-1).stopped, true)

  const incomplete = await run(design, [say('目前只有建议。')], conversation)
  assert.equal(incomplete.at(-1).designStatus, 'review_required')
  assert.match(incomplete.at(-1).text, /未结案/)
  const firstRun = incomplete.find(event => event.type === 'design_run')

  const continued = await run('继续，先交付需求概览。', [
    { delta: toolCall('design_checkpoint', { stage: 'review', artifact: '需求概览' }) }, say('PASS'), say('需求概览已复核。'),
  ], conversation)
  assert.equal(continued.find(event => event.type === 'design_run').runId, firstRun.runId)
  assert.equal(continued.find(event => event.type === 'design_checkpoint').checkpoint.passed, true)
  assert.equal(continued.at(-1).designStatus, 'finished')
  const reviewPayload = requests.find(payload => payload.model === 'quality')
  assert.ok(reviewPayload)
  assert.ok(JSON.stringify(reviewPayload.messages).includes(design))
  assert.ok(JSON.stringify(reviewPayload.messages).includes('继续，先交付需求概览。'))

  const disconnectedConversation = randomUUID()
  const disconnectedReply = randomUUID()
  const client = new AbortController()
  const connectionTimeout = AbortSignal.timeout(15_000)
  const disconnected = await submit(disconnectPrompt, disconnectedConversation, disconnectedReply,
    AbortSignal.any([client.signal, connectionTimeout]))
  assert.equal(disconnected.status, 200)
  const duringDisconnect = await disconnected.body.getReader().read()
  assert.match(Buffer.from(duringDisconnect.value).toString(), /"type":"started"/)
  const deadline = new Promise((_, reject) => connectionTimeout.addEventListener('abort', () => reject(connectionTimeout.reason), { once: true }))
  await Promise.race([disconnectStarted.promise, deadline])
  client.abort()
  await Promise.race([disconnectClosed.promise, deadline])
  const beforeReconnect = requests.length
  responses.push(say('继续核对，暂未复核完成。'))
  let reconnect
  do {
    reconnect = await submit('继续断线前的工程任务。', disconnectedConversation, randomUUID(), connectionTimeout)
    if (reconnect.status === 409) {
      await reconnect.text()
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  } while (reconnect.status === 409)
  assert.equal(reconnect.status, 200)
  const afterDisconnect = (await reconnect.text()).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(requests.length - beforeReconnect, 1)
  assert.equal(afterDisconnect.find(event => event.type === 'design_run')?.runId, disconnectedReply)
  assert.equal(afterDisconnect.at(-1).designStatus, 'review_required')

  const steeringReply = randomUUID()
  const steered = await run(design, [
    { delta: toolCall('design_checkpoint', { stage: 'schematic', artifact: '准备写入旧设计' }) }, say('PASS'),
    { delta: toolCall('schematic_write', { target: { projectUuid: 'isolated-fixture', sheetId: 'fixture-page' },
      operations: [{ type: 'placeNetSymbol', kind: 'Power', netName: 'OLD', x: 0, y: 0 }] }), beforeSend: async () => {
      const result = await fetch(`http://127.0.0.1:${port}/api/chat/replies/${steeringReply}/insert`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '修改：本轮先不要写入。' }) })
      assert.equal(result.status, 202)
    } },
    say('保留候选，暂不写入。'),
  ], randomUUID(), steeringReply)
  const rejected = steered.findIndex(event => event.type === 'tool_end' && JSON.stringify(event.activity).includes('有用户修正等待应用'))
  const applied = steered.findIndex(event => event.type === 'inserted')
  assert.ok(rejected >= 0 && rejected < applied, JSON.stringify(steered))
  assert.equal(steered.at(-1).designStatus, 'review_required')

  const truncated = await run('解释这个符号。', [{ delta: { content: '解释的开头' }, reason: 'length' }])
  assert.equal(truncated.at(-1).type, 'error')
  assert.match(truncated.at(-1).error, /长度限制/)

  const beforeLoop = requests.length
  const loop = await run(design, Array.from({ length: 3 }, () => ({ delta: toolCall('load_skills', { skills: ['missing'] }) })))
  assert.equal(requests.length - beforeLoop, 3)
  assert.equal(loop.at(-1).type, 'error')
  assert.match(loop.at(-1).error, /连续三轮/)
  t.diagnostic(`provider requests=${requests.length}; unreviewed design resumed=true; client disconnect aborted the request and resumed the same run; repeated failures stopped after 3 requests`)
})
