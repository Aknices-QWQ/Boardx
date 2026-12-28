// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { promisify } from 'node:util'

const runtime = fileURLToPath(new URL('../apps/pi-runtime/', import.meta.url))
const runProgram = promisify(execFile)

async function listener(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const done = once(child, 'exit')
  child.kill()
  await done
}

test('real Pi session publishes an experiment card and the HTTP endpoint reopens the same waveform after restart', {
  timeout: 180_000, skip: process.platform !== 'win32' && !process.env.BOARDX_NGSPICE_PATH,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'boardx-simulation-runtime-'))
  const workspacePath = join(dir, 'workspace')
  const config = join(dir, 'Boardx')
  const agent = join(dir, 'agent')
  await Promise.all([mkdir(workspacePath), mkdir(config), mkdir(agent)])
  let fixtureProblem
  let modelRequests = 0
  const deck = 'HTTP RC\nV1 in 0 5\nR1 in out 1k\nC1 out 0 1u IC=0\n.tran 2u 3m uic\n.save v(out)\n.end'
  const provider = createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const first = modelRequests++ === 0
      assert.ok(input.tools.some(tool => tool.function.name === 'simulation_experiment'), 'product session exposes simulation tool')
      const delta = first ? { tool_calls: [{ index: 0, id: 'call_simulate', type: 'function', function: {
        name: 'simulation_experiment', arguments: JSON.stringify({ action: 'submit', source: { kind: 'spice', deck }, expect: {
          signal: 'v(out)', metric: 'at', at: 0.001, min: 3.159, max: 3.162,
        } }),
      } }] } : { content: 'Experiment submitted.' }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(`data: ${JSON.stringify({ id: `fixture-${modelRequests}`, choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`)
    } catch (error) { fixtureProblem = error; response.writeHead(400).end() }
  })
  let child
  let runtimePort
  let starts = 0
  const projectId = randomUUID()
  t.after(async () => {
    await stop(child)
    await new Promise(resolve => provider.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })
  const modelPort = await listener(provider)
  const fixtureProvider = { id: 'simulation-fixture', name: 'Fixture', api: 'openai-completions', baseUrl: `http://127.0.0.1:${modelPort}/v1`, models: [{ id: 'fixture', name: 'Fixture' }] }
  const models = { activeProviderId: fixtureProvider.id, activeModelId: 'fixture', useSystemProxy: false, providers: [fixtureProvider] }
  await Promise.all([
    writeFile(join(config, 'model-providers.json'), JSON.stringify(models)),
    writeFile(join(config, 'auth.json'), JSON.stringify({ [fixtureProvider.id]: { type: 'api_key', key: 'local-fixture' } })),
    writeFile(join(agent, 'settings.json'), JSON.stringify({ cacheWarming: 'off', retry: { enabled: false } })),
    writeFile(join(dir, 'mcp.json'), '{}'),
  ])

  const connect = async () => {
    const startup = ++starts
    const reservation = createServer()
    const port = await listener(reservation)
    runtimePort = port
    await new Promise(resolve => reservation.close(resolve))
    child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: runtime, windowsHide: true, env: {
      ...process.env, LOCALAPPDATA: dir, XDG_CONFIG_HOME: dir, DOTENV_CONFIG_PATH: join(dir, 'no-env'), PI_CODING_AGENT_DIR: agent,
      PI_RUNTIME_PORT: String(port), PI_MCP_CONFIG: join(dir, 'mcp.json'), BOARDX_SCH_DEV: 'off', AGENT_WORKSPACE: workspacePath,
      PI_API_KEY: '', PI_HTTP_PROXY: '', HTTP_PROXY: '', HTTPS_PROXY: '', NODE_OPTIONS: '', BOARDX_CONTEXT_POLICY: 'off',
      BOARDX_DEFER_SKILL_TOOLS: '0', BOARDX_READONLY_DELEGATION: '0', TSX_DISABLE_CACHE: '1',
    } })
    await new Promise((resolve, reject) => {
      let logs = ''
      const abort = AbortSignal.timeout(60_000)
      abort.addEventListener('abort', () => reject(Error(`Runtime startup ${startup} timeout: ${logs}`)), { once: true })
      child.once('error', reject)
      child.once('exit', code => reject(Error(`Runtime exited ${code}: ${logs}`)))
      child.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk })
      child.stdout.setEncoding('utf8').on('data', chunk => {
        logs += chunk
        if (logs.includes(`Pi Runtime listening on http://127.0.0.1:${port}`)) resolve()
      })
    })
    return (route, body) => fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    })
  }

  let post = await connect()
  const task = await post('/api/tasks/stream', { workspacePath, projectId, edaOffline: true,
    conversationId: randomUUID(), replyId: randomUUID(), prompt: 'Run one isolated RC validation experiment.' })
  const events = (await task.text()).trim().split('\n').map(line => JSON.parse(line))
  assert.ifError(fixtureProblem)
  assert.equal(events.find(event => event.type === 'done')?.text, 'Experiment submitted.', JSON.stringify(events.slice(-4)))
  const runId = events.find(event => event.type === 'tool_end' && event.activity?.simulationRunId)?.activity.simulationRunId
  assert.ok(runId)
  const simulation = '/api/simulation/experiment'
  await copyFile(new URL('./fixtures/simulation-multipage.json', import.meta.url), join(workspacePath, 'circuit.json'))
  const inspected = await post(simulation, { workspacePath, projectId, operation: { action: 'inspect_snapshot', snapshotPath: 'circuit.json' } })
  assert.equal(inspected.status, 200, await inspected.clone().text())
  const circuit = await inspected.json()
  assert.equal(circuit.status, 'inspected')
  assert.equal(circuit.parity.matched, true)
  assert.equal(circuit.ports[0].node, circuit.ports[1].node)
  assert.notEqual(circuit.ports[2].node, circuit.ports[3].node)
  assert.equal(circuit.snapshotBytes, undefined)
  const foreign = await fetch(`http://127.0.0.1:${runtimePort}${simulation}`, { method: 'POST', headers: {
    'Content-Type': 'application/json', Origin: 'https://fixture.invalid',
  }, body: JSON.stringify({ workspacePath, projectId, operation: { action: 'status', runId } }) })
  assert.equal(foreign.status, 403)
  const operation = async request => {
    const response = await post(simulation, { workspacePath, projectId, operation: { ...request, runId } })
    assert.equal(response.status, 200, await response.clone().text())
    return await response.json()
  }
  const status = await operation({ action: 'status', waitMs: 8000 })
  assert.equal(status.status, 'completed')
  assert.equal(status.cases[0].check.status, 'passed')
  const original = await operation({ action: 'waveform', caseIndex: 0, signal: 'v(out)', start: .0009, end: .0011, at: .001, plot: true })
  assert.ok(Math.abs(original.interpolated.point[1] - 3.160602794) < .001)
  assert.ok(original.timeWeighted.rms > 3 && original.timeWeighted.rms < 3.4)
  assert.equal(Buffer.from(original.image, 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  await stop(child)
  post = await connect()
  const restored = await operation({ action: 'status' })
  assert.equal(restored.cases[0].rawHash, status.cases[0].rawHash)
  const reopened = await operation({ action: 'waveform', caseIndex: 0, signal: 'v(out)', start: .0009, end: .0011, at: .001 })
  assert.deepEqual(reopened.interpolated, original.interpolated)
  if (process.platform === 'win32') {
    assert.ok(status.cases[0].peakCommitBytes > 0 && status.cases[0].peakCommitBytes <= 384 * 1024 * 1024)
    const python = fileURLToPath(new URL('../src-tauri/resources/python/python.exe', import.meta.url))
    const script = `import json, sys
from boardx.simulation import ExperimentClient, read_waveform
client = ExperimentClient(sys.argv[1], int(sys.argv[2]), sys.argv[3])
deck = 'Script optimization\\nV1 in 0 5\\nR1 in out {{R}}\\nR2 out 0 1k\\n.op\\n.save v(out)\\n.end'
cases = [dict(label=str(value), values={'R': value}) for value in (680, 1000, 1500)]
job = client.call('submit', source=dict(kind='spice', deck=deck, cases=cases))
report = client.wait(job['runId'], seconds=20)
assert report['status'] == 'completed', report
def score(candidate):
    from pathlib import Path
    wave = read_waveform(Path(sys.argv[1]) / candidate['artifacts']['raw'], sha256=candidate['rawHash'])
    return abs(float(wave.signal('v(out)')[0]) - 2.5)
best = min(report['cases'], key=score)
print(json.dumps(dict(best=best['label'], runs=report['simulations'], error=score(best))))`
    const optimization = await runProgram(python, ['-B', '-c', script, workspacePath, String(runtimePort), projectId], { timeout: 25_000, windowsHide: true })
    assert.deepEqual(JSON.parse(optimization.stdout), { best: '1000', runs: 3, error: 0 })
  }
  const interruptedResponse = await post(simulation, { workspacePath, projectId, operation: {
    action: 'submit', source: { kind: 'spice', deck: deck.replace('.tran 2u 3m uic', '.tran 1n 2 uic') },
  } })
  assert.equal(interruptedResponse.status, 200)
  const interrupted = await interruptedResponse.json()
  assert.ok(['queued', 'running'].includes(interrupted.status))
  await stop(child)
  post = await connect()
  const recovery = async operation => {
    const response = await post(simulation, { workspacePath, projectId, operation })
    assert.equal(response.status, 200, await response.clone().text())
    return await response.json()
  }
  assert.equal((await recovery({ action: 'status', runId: interrupted.runId })).status, 'interrupted')
  const retry = await recovery({ action: 'resume', runId: interrupted.runId })
  assert.notEqual(retry.runId, interrupted.runId)
  assert.equal(retry.parentRunId, interrupted.runId)
  assert.equal((await recovery({ action: 'cancel', runId: retry.runId })).cancellationRequested, true)
  const stopped = await recovery({ action: 'status', runId: retry.runId, waitMs: 8000 })
  assert.equal(stopped.status, 'cancelled')
})
