// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { spawn } from 'node:child_process'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { TraceStore } from '../apps/pi-runtime/src/sch-dev/store.mjs'

const runtime = fileURLToPath(new URL('../apps/pi-runtime/', import.meta.url))
const proxy = process.env.PI_HTTP_PROXY
if (!proxy || !/^https?:\/\/(?:localhost|127\.0\.0\.1):\d+\/?$/.test(proxy)) throw Error('Set PI_HTTP_PROXY to the verified system proxy.')
const repetitions = Number(process.argv[2] ?? 1)
if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 8) throw Error('Repetitions must be 1–8.')
const selection = process.argv[3] ?? 'paired'
if (!['paired', 'delegated', 'single-vs-delegated', 'all'].includes(selection)) throw Error('Select paired, delegated, single-vs-delegated, or all.')

const original = join(process.env.LOCALAPPDATA, 'Boardx')
const settings = JSON.parse(await readFile(join(original, 'model-providers.json'), 'utf8'))
const requestedModel = process.env.BOARDX_BENCH_MODEL_ID?.trim()
const modelId = requestedModel || settings.activeModelId
const providers = requestedModel ? settings.providers.filter(item => item.models.some(model => model.id === modelId))
  : settings.providers.filter(item => item.id === settings.activeProviderId)
if (providers.length !== 1) throw Error(`Expected exactly one configured provider for ${modelId}.`)
const [provider] = providers
const auth = JSON.parse(await readFile(join(original, 'auth.json'), 'utf8'))[provider?.id]
if (!auth?.key) throw Error(`No stored API credential for the configured provider of ${modelId}.`)
const root = await mkdtemp(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'boardx-architecture-'))

const analyses = [
  { id: 'dc', method: 'dc_network', prompt: '3.3 V 电源 s，g 为参考地；s 到 p 为 50 mΩ，n 到 g 为 20 mΩ，p 到 n 接 0.5 A 负载。计算实际负载电压与总压降。',
    verify: artifact => Math.abs(artifact.summary.loads[0]?.voltageV - 3.265) < 1e-9 },
  { id: 'channel', method: 'channel', prompt: '20 cm、单端 50 Ω、每米 5 ns 的无损均匀传输线，50 Ω 参考、75 Ω 电阻终端，1 MHz 到 4 GHz。计算终端反射系数与单程延迟。',
    verify: artifact => Math.abs(artifact.data.terminationReflection - 0.2) < 1e-9 && Math.abs(artifact.data.groupDelayS21S?.[0] - 1e-9) < 1e-15 },
]
const datasheetDir = process.env.BOARDX_BENCH_DATASHEETS
const datasheets = [
  { id: 'logic', file: 'sn74lvc1g04.pdf', part: 'SN74LVC1G04 DBV（SOT-23-5）', pins: ['NC', 'A', 'GND', 'Y', 'VCC'] },
  { id: 'opamp', file: 'lm358.pdf', part: 'LM358B D（SOIC-8）', pins: ['OUTA', 'INA-', 'INA+', 'V-', 'INB+', 'INB-', 'OUTB', 'V+'] },
]
const scopes = datasheetDir ? datasheets : analyses
const budget = datasheetDir ? { modelCalls: 12, reportedTokens: 180_000, wallMs: 90_000 }
  : { modelCalls: 10, reportedTokens: 150_000, wallMs: 70_000 }

function jsonAnswer(text) {
  const fenced = text?.match(/```(?:json)?\s*({[\s\S]*?})\s*```/i)?.[1]
  const candidate = fenced ?? text?.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  try { return JSON.parse(candidate) } catch { return {} }
}

async function reservePort() {
  // Some Windows ephemeral ports (e.g. 6566) are rejected by Fetch.
  const server = createServer()
  for (let attempt = 0; attempt < 8; attempt++) {
    const port = randomInt(20_000, 45_000)
    const ready = once(server, 'listening')
    server.listen(port, '127.0.0.1')
    try { await ready } catch (error) {
      if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error
      continue
    }
    await new Promise(resolve => server.close(resolve))
    return port
  }
  throw Error('Could not reserve a loopback port.')
}

function summarizeModelTrace(rows) {
  const requests = rows.filter(row => row.kind === 'model.request')
  const denied = new Set(rows.filter(row => row.kind === 'run.budget_exhausted').map(row => row.request))
  // A request stopped before dispatch still produces a Pi model.result without provider usage.
  const results = rows.filter(row => row.kind === 'model.result' && !denied.has(row.request))
  const usageByRequest = new Map(results.map(row => [row.request, JSON.parse(row.meta).usage]))
  const usage = requests.map(row => usageByRequest.get(row.request))
  const metered = requests.length > 0 && requests.length === results.length &&
    usage.every(value => value && Number.isFinite(value.totalTokens))
  const total = field => metered && usage.every(row => Number.isFinite(row[field]))
    ? usage.reduce((sum, row) => sum + row[field], 0) : null
  return {
    modelCalls: requests.length,
    observedModels: [...new Set(requests.map(row => JSON.parse(row.meta).model).filter(Boolean))],
    budgetDeniedRequests: denied.size,
    reportedTokens: total('totalTokens'), input: total('input'), output: total('output'),
    cacheRead: total('cacheRead'), cacheWrite: total('cacheWrite'),
  }
}

async function runArm(pair, mode) {
  const folder = join(root, `${pair}-${mode}`)
  const agent = join(folder, 'agent')
  const config = join(folder, 'Boardx')
  const traces = join(folder, 'traces')
  const projectId = randomUUID()
  await Promise.all([mkdir(agent, { recursive: true }), mkdir(config, { recursive: true })])
  // Persist only the selected provider in the isolated work area.
  const mcpConfig = join(folder, 'mcp.json')
  await Promise.all([
    writeFile(join(agent, 'settings.json'), JSON.stringify({ cacheWarming: 'off', retry: { enabled: false } })),
    writeFile(join(config, 'model-providers.json'), JSON.stringify({ activeProviderId: provider.id, activeModelId: modelId,
      providers: [provider], useSystemProxy: true, systemProxyUrl: proxy })),
    writeFile(mcpConfig, '{}'),
  ])
  const port = await reservePort()
  const credentialFile = join(config, 'auth.json')
  await writeFile(credentialFile, JSON.stringify({ [provider.id]: auth }), { mode: 0o600 })
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: runtime, windowsHide: true, env: {
    ...process.env, LOCALAPPDATA: folder, XDG_CONFIG_HOME: folder, AGENT_WORKSPACE: folder,
    DOTENV_CONFIG_PATH: join(folder, 'no-env'), PI_CODING_AGENT_DIR: agent, PI_RUNTIME_PORT: String(port), PI_MCP_CONFIG: mcpConfig,
    BOARDX_SCH_DEV: 'detail', BOARDX_SCH_DEV_ROOT: traces, BOARDX_SCH_EXPERIMENT_ID: randomUUID(),
    BOARDX_SCH_EXPERIMENT_MAX_CALLS: String(budget.modelCalls), BOARDX_SCH_EXPERIMENT_MAX_TOKENS: String(budget.reportedTokens),
    BOARDX_DEFER_SKILL_TOOLS: '1', PI_API_KEY: '', PI_HTTP_PROXY: proxy, HTTP_PROXY: proxy, HTTPS_PROXY: proxy,
    NO_PROXY: 'localhost,127.0.0.1', BOARDX_READONLY_DELEGATION: mode === 'delegated' ? '1' : '0',
  } })
  let logs = ''
  child.on('error', error => { logs += error.message })
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => { logs = (logs + chunk).slice(-3000) })
  const base = `http://127.0.0.1:${port}`
  const tokenFile = join(traces, `bridge-${port}.token`)
  const captured = []
  try {
    const readyBy = Date.now() + 75_000
    let token
    while (Date.now() < readyBy && child.exitCode === null) {
      token = await readFile(tokenFile, 'utf8').catch(() => undefined)
      if (token && await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) }).then(r => r.ok, () => false)) break
      await delay(200)
    }
    if (!token || child.exitCode !== null || Date.now() >= readyBy) throw Error(`Isolated Runtime startup failed: ${logs.replaceAll(auth.key, '[redacted]')}`)

    const started = performance.now()
    const deadline = AbortSignal.timeout(budget.wallMs)
    const run = async (items, name) => {
      const workspace = join(folder, name)
      await mkdir(workspace)
      if (datasheetDir) {
        await mkdir(join(workspace, 'refs'))
        await Promise.all(items.map(item => copyFile(join(datasheetDir, item.file), join(workspace, 'refs', item.file))))
      }
      const conversationId = randomUUID(), replyId = randomUUID()
      const headers = { 'content-type': 'application/json' }
      const ticket = await fetch(`${base}/api/dev/sch/ticket`, { method: 'POST', signal: deadline,
        headers: { ...headers, 'x-boardx-sch-token': token }, body: JSON.stringify({ project: projectId,
          conversation: conversationId, reply: replyId, workspace, mode: 'normal' }) })
      if (!ticket.ok) throw Error(`Trace ticket rejected: ${ticket.status}`)
      const prompt = datasheetDir ? [
        '逐项核对指定封装的全部引脚，使用本地 PDF 读取表格原页，不用外网，不凭记忆。',
        ...(mode === 'delegated' ? ['请通过 delegate_readonly 一次提交两项，各自的 documents 只包含对应的一份 PDF，并把两项结构化结果合并。'] : []),
        '最终输出单个 JSON，顶层用下方任务 ID，每项为 {page: 物理 PDF 页码, pins: 从引脚 1 开始按编号排列的功能数组}。双运放用例如 OUTA、INA-、INA+、V-、V+ 的记法。',
        ...items.map(item => `${item.id}: ${item.part}，refs/${item.file}。`),
      ].join('\n') : [
        '离线、只读核对。只用板级 SI/PI 工具及相关技能，无需检索或操作 EDA。给出结果、假设和每项产物 ID，不把等效模型当成合规认证。',
        ...(mode === 'delegated' ? ['本次对照实验请通过 delegate_readonly 一次提交两项独立子任务。分别给 dc 指定 analysis=dc_network、给 channel 指定 analysis=channel；读取回执后汇总。'] : []),
        ...items.map(item => `${item.id}: ${item.prompt}`),
      ].join('\n')
      const result = await fetch(`${base}/api/tasks/stream`, { method: 'POST', signal: deadline, headers, body: JSON.stringify({
        conversationId, replyId, projectId, workspacePath: workspace, edaOffline: true, schRunTicket: (await ticket.json()).ticket, prompt,
      }) })
      if (!result.ok || !result.body) throw Error(`HTTP ${result.status}`)
      const stream = []
      let buffer = ''
      let firstTextMs = null
      const record = line => {
        if (!line.trim()) return
        const event = JSON.parse(line)
        if (event.type === 'text_delta' && firstTextMs === null) firstTextMs = Math.round(performance.now() - started)
        stream.push(event)
      }
      for await (const chunk of result.body.pipeThrough(new TextDecoderStream())) {
        if (deadline.aborted) throw deadline.reason
        buffer += chunk
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) record(line)
      }
      record(buffer)
      const end = stream.at(-1)
      const receipts = stream.map(event => event.activity?.sipi).filter(Boolean)
      const actualPins = datasheetDir ? jsonAnswer(end?.text) : undefined
      const checks = await Promise.all(items.map(async item => {
        if (datasheetDir) {
          const answer = actualPins?.[item.id]
          const matchesEvidence = stream.some(event => event.type === 'tool_end' && event.activity?.status === 'completed'
            && event.activity?.args?.file?.replaceAll('\\', '/') === `refs/${item.file}`
            && ['read', 'view'].includes(event.activity.args.action) && event.activity.args.page === answer?.page)
          const matchesPins = Array.isArray(answer?.pins) && answer.pins.length === item.pins.length
            && item.pins.every((pin, index) => String(answer.pins[index]).toUpperCase().replace(/[\s_]/g, '') === pin)
          return { id: item.id, answer, matchesEvidence, matchesPins, passed: end?.type === 'done' && matchesEvidence && matchesPins }
        }
        const receipt = receipts.find(evidence => evidence.method === item.method)
        const id = receipt?.resultId
        if (!/^[a-f0-9]{64}$/.test(id ?? '')) return { id: item.id, passed: false }
        const artifact = JSON.parse(await readFile(join(workspace, '.boardx', 'sipi', `${id}.json`), 'utf8'))
        return { id: item.id, resultId: id, passed: end?.type === 'done' && end.text.includes(id) && item.verify(artifact) }
      }))
      const tools = stream.filter(event => event.type === 'tool_start')
      return { name, terminal: end?.type, error: end?.error?.replaceAll(auth.key, '[redacted]').slice(0, 600), checks, tools: tools.length, firstTextMs,
        handoffs: tools.filter(event => event.activity?.name === 'delegate_readonly').length }
    }
    const assignments = mode === 'split' ? scopes.map(scope => run([scope], scope.id)) : [run(scopes, mode)]
    const settled = await Promise.allSettled(assignments)
    const wallMs = Math.round(performance.now() - started)
    for (const outcome of settled) captured.push(outcome.status === 'fulfilled' ? outcome.value : { failure: String(outcome.reason?.name ?? 'error') })
    // Trace writes are batched; wait briefly for the terminal records outside the timed arm.
    const store = new TraceStore(traces, true)
    let rows, runs
    try {
      const flushBy = Date.now() + 2_000
      do {
        runs = store.recent(projectId, 10)
        if (runs.length === assignments.length && runs.every(run => run.ended != null)) break
        await delay(50)
      } while (Date.now() < flushBy)
      rows = store.db.prepare(`SELECT kind, request, meta FROM events WHERE project=?
        AND kind IN ('model.request','model.result','run.budget_exhausted') ORDER BY seq`).all(projectId)
    } finally { store.close() }
    const metrics = summarizeModelTrace(rows)
    const { modelCalls, reportedTokens } = metrics
    const metered = reportedTokens !== null
    return { pair, mode, wallMs, outcomes: captured, ...metrics, actualCost: null, reasoningTokens: null,
      coverage: runs.length === assignments.length && runs.every(run => run.ended != null) && metered ? 'recorded' : 'partial',
      withinMeasuredBudget: metered && reportedTokens <= budget.reportedTokens && modelCalls <= budget.modelCalls && wallMs <= budget.wallMs,
      passed: captured.flatMap(result => result.checks ?? []).filter(check => check.passed).length === scopes.length
        && (mode !== 'delegated' || captured.some(result => result.handoffs > 0)) }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
    // Keep only reports/artifacts, never the disposable credential.
    await unlink(credentialFile)
  }
}

const sources = datasheetDir ? Object.fromEntries(await Promise.all(datasheets.map(async ({ file }) =>
  [file, createHash('sha256').update(await readFile(join(datasheetDir, file))).digest('hex')]))) : undefined
const report = { model: modelId, protocol: provider.api, fixture: datasheetDir ? 'datasheets' : 'si-pi', sources, budget, root, rows: [] }
for (let pair = 1; pair <= repetitions; pair++) {
  const modes = { all: ['single', 'split', 'delegated'], delegated: ['delegated'],
    'single-vs-delegated': ['single', 'delegated'], paired: ['single', 'split'] }[selection]
  if (!(pair % 2)) modes.reverse()
  for (const mode of modes) {
    const row = await runArm(pair, mode)
    report.rows.push(row)
    console.log(JSON.stringify(row))
    await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2))
  }
}
console.log(`Evidence: ${join(root, 'report.json')}`)
