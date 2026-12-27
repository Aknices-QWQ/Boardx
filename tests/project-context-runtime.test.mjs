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

test('project chat memory commands are local, persist across Runtime restart and do not cross project boundaries', { timeout: 200_000 }, async () => {
  const root = await mkdtemp(join(process.env.OPENCODE_TEST_TMP ?? tmpdir(), 'boardx-project-context-http-'))
  const profile = join(root, 'Boardx')
  const agent = join(root, 'agent')
  const workspace = join(root, 'workspace')
  const requests = []
  const provider = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(`data: ${JSON.stringify({ id: `response-${requests.length}`, choices: [{ index: 0, delta: { content: 'fixture answer' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  let child
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill()
    await exited
  }
  try {
    await Promise.all([mkdir(profile), mkdir(agent), mkdir(workspace)])
    await Promise.all([
      writeFile(join(profile, 'model-providers.json'), JSON.stringify({ activeProviderId: 'fixture', activeModelId: 'fixture', useSystemProxy: false,
        providers: [{ id: 'fixture', name: 'Fixture', api: 'openai-completions', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, models: [{ id: 'fixture', name: 'Fixture' }] }] })),
      writeFile(join(profile, 'auth.json'), JSON.stringify({ fixture: { type: 'api_key', key: 'sk-fixture-local' } })),
      writeFile(join(agent, 'settings.json'), JSON.stringify({ cacheWarming: 'off', retry: { enabled: false } })),
      writeFile(join(root, 'mcp.json'), '{}'),
    ])
    async function start() {
      child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: runtime, windowsHide: true,
        env: { ...process.env, LOCALAPPDATA: root, PI_CODING_AGENT_DIR: agent, AGENT_WORKSPACE: workspace, PI_RUNTIME_PORT: '0',
          PI_MCP_CONFIG: join(root, 'mcp.json'), PI_HTTP_PROXY: '', HTTP_PROXY: '', HTTPS_PROXY: '', NO_PROXY: '127.0.0.1,localhost',
          BOARDX_SCH_DEV: '0', BOARDX_CONTEXT_POLICY: 'observe', BOARDX_CONTEXT_PROFILE: '1' },
      })
      const stderr = []
      child.stderr.setEncoding('utf8').on('data', value => stderr.push(value))
      const port = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Runtime startup timed out: ${stderr.join('')}`)), 75_000)
        child.once('exit', code => { clearTimeout(timeout); reject(new Error(`Runtime exit ${code}: ${stderr.join('')}`)) })
        child.once('error', error => { clearTimeout(timeout); reject(error) })
        child.stdout.setEncoding('utf8').on('data', chunk => {
          const match = /Pi Runtime listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(chunk)
          if (!match) return
          clearTimeout(timeout)
          resolve(Number(match[1]))
        })
      })
      return async (projectId, conversationId, prompt) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/tasks/stream`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(25_000),
          body: JSON.stringify({ projectId, conversationId, replyId: randomUUID(), prompt, workspacePath: workspace, edaOffline: true }),
        })
        return (await response.text()).trim().split('\n').map(line => JSON.parse(line)).at(-1)
      }
    }

    let chat = await start()
    const project = randomUUID(), otherProject = randomUUID(), first = randomUUID(), second = randomUUID()
    const set = await chat(project, first, '/memory set {"key":"power.vdd","type":"constraint","text":"fixture supply 1.80 V"}')
    assert.equal(set.type, 'done', JSON.stringify(set))
    assert.match(set.text, /"revision": 1/)
    assert.equal(requests.length, 0)
    await stop()

    chat = await start()
    const resumed = await chat(project, second, 'What should the fixture supply be?')
    assert.equal(resumed.text, 'fixture answer', JSON.stringify(resumed))
    assert.match(JSON.stringify(requests.at(-1)), /fixture supply 1\.80 V/)
    const mismatched = await chat(otherProject, second, 'Continue the fixture design.')
    assert.equal(mismatched.type, 'error')
    assert.equal(requests.length, 1)
    assert.equal((await chat(otherProject, randomUUID(), 'What should this fixture supply be?')).text, 'fixture answer')
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /fixture supply 1\.80 V/)
    assert.equal((await chat(project, first, '/memory forget {"key":"power.vdd","expectedRevision":1}')).type, 'done')
    assert.equal((await chat(project, second, 'Check after the update.')).text, 'fixture answer')
    const payload = JSON.stringify(requests.at(-1))
    assert.match(payload, /power\.vdd.*revoked/)
    assert.doesNotMatch(payload, /fixture supply 1\.80 V/)
    assert.equal(requests.length, 3)
    const report = await chat(project, second, '/memory profile')
    assert.match(report.text, /model\.request/)
    assert.match(report.text, /payloadBytes/)
    assert.match(report.text, /firstTokenMs/)
    assert.match(report.text, /firstTextMs/)
    assert.doesNotMatch(report.text, /fixture supply|sk-fixture-local/)
  } finally {
    await stop()
    await new Promise(resolve => provider.close(resolve))
    await rm(root, { recursive: true, force: true })
  }
})
