// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { request } from 'node:http'
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const proxy = process.env.PI_HTTP_PROXY
if (!proxy || !/^https?:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(proxy)) throw Error('Use the verified local system proxy as PI_HTTP_PROXY.')
const originalData = join(process.env.LOCALAPPDATA, 'Boardx')
const settings = JSON.parse(await readFile(join(originalData, 'model-providers.json'), 'utf8'))
const active = settings.providers.find(provider => provider.id === settings.activeProviderId)
if (!active || active.api !== 'openai-responses') throw Error('This benchmark needs a configured OpenAI Responses model.')
const credentials = JSON.parse(await readFile(join(originalData, 'auth.json'), 'utf8'))
const key = credentials[active.id]?.key
if (!key) throw Error('Active model is missing a stored credential.')
const folder = await mkdtemp(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'boardx-sipi-agent-'))
const agent = join(folder, 'agent')
const workspace = join(folder, 'workspace')
await Promise.all([mkdir(agent), mkdir(workspace)])
await writeFile(join(agent, 'settings.json'), JSON.stringify({ cacheWarming: 'off', retry: { enabled: false } }))
await writeFile(join(folder, 'mcp.json'), '{}')
const listener = createServer().listen(0, '127.0.0.1')
await once(listener, 'listening')
const port = listener.address().port
await new Promise(done => listener.close(done))

const cases = [
  { id: 'load-drop', prompt: '仅用板级 SI/PI 工具验证一个电阻网络，不需要 EDA。3.3 V 电源端 s 固定，g 为 0 V。s 到 p 为 50 mΩ，负载回流端 n 到 g 为 20 mΩ；p 到 n 有 0.5 A 电流负载。给出实际负载电压、相对电源的总压降，以及计算产物 ID。',
    validate: receipt => receipt.method === 'dc_network' && Math.abs(receipt.summary.loads[0]?.voltageV - 3.265) < 1e-9 },
  { id: 'ideal-channel', prompt: '用板级 SI/PI 工具验证一条 20 cm、单端 50 Ω、每米 5 ns 的理想无损均匀传输线，50 Ω 参考阻抗，电阻终端 75 Ω，在 1 MHz 到 4 GHz 计算。给出终端反射系数、单程延迟、方法及产物 ID。不要声称有眼图或协议合规。',
    validate: (receipt, artifact) => receipt.method === 'channel' && Math.abs(artifact.data.terminationReflection - .2) < 1e-9
      && Math.abs(artifact.data.groupDelayS21S?.[0] - 1e-9) < 1e-15 },
]
if (process.argv[2] === '--candidate-workspace') {
  const [fixture, narrow, wide] = process.argv.slice(3)
  if (!fixture || ![narrow, wide].every(id => /^[a-f0-9]{64}$/.test(id ?? ''))) throw Error('Provide verified example workspace and both plan IDs.')
  const input = JSON.parse(await readFile(join(fixture, 'candidate.json'), 'utf8'))
  const { board } = input
  const store = createHash('sha256').update(board.target.projectUuid).digest('hex')
  await cp(join(fixture, '.boardx', 'pcb', 'snapshots'), join(workspace, '.boardx', 'pcb', 'snapshots'), { recursive: true })
  const cache = join(workspace, '.boardx', store, 'cache')
  await mkdir(cache, { recursive: true })
  for (const id of [narrow, wide]) await cp(join(fixture, '.boardx', store, 'cache', id), join(cache, id))
  const first = 'GND|1|4434840|-2641600', last = 'GND|1|21590000|-2854960'
  cases.splice(0, cases.length, { id: 'real-pcb-candidate-comparison', edaProjectUuid: board.target.projectUuid,
    timeoutMs: 135_000,
    prompt: `只读分析嘉立创原生快照 ${JSON.stringify(board)} 的 GND 回流区。已缓存两个布局候选：10 mil 底层段 planId=${narrow}，15 mil 底层段 planId=${wide}。` +
      '比较同一 1 A 工况的支路压降，优先指出哪一版且量化改善，不操作 EDA。按确认的对象 draft-trace-1#1、draft-via-1、draft-trace-2#1、draft-via-2、draft-trace-3#1 建模。' +
      `边界：固定 ${first}=0 V，负载从该端到 ${last} 注入回流 1 A。铜 58 MS/m、20°C；两枚 via 成品孔 .35 mm、镀层 25 µm、桶长 1.58 mm，均为说明性输入。` +
      '两次 dc_trace 和一次 resultId/compareTo 已足够；节点和对象已给，不必另外 extract 或用 Python。比较后直接报告结果和适用范围。',
    validate: receipt => receipt.method === 'dc_trace' && Boolean(receipt.comparison)
      && [receipt, receipt.comparison].some(row => row.provenance.planId === wide && Math.abs(row.summary.loads[0].voltageV + .0256766957607) < 1e-8)
      && [receipt, receipt.comparison].some(row => row.provenance.planId === narrow && Math.abs(row.summary.loads[0].voltageV + .0351190871817) < 1e-8),
  })
} else if (process.argv[2]) {
  const raw = await readFile(process.argv[2])
  const pcb = JSON.parse(raw)
  const snapshotId = createHash('sha256').update(raw).digest('hex')
  const dcLines = ['b6f01afc2386e5d7', 'd736f05e16e628df', 'c9a6f7fa494d6c18', '0ddc0841506e68eb', '0b217370bca605fce7f3']
  if (!dcLines.every(id => pcb.objects.lines.value.some(row => row.PrimitiveId === id))) throw Error('Use the PCB1 fixture from docs/pcb-sipi.md.')
  const snapshots = join(workspace, '.boardx', 'pcb', 'snapshots')
  await mkdir(snapshots, { recursive: true })
  await writeFile(join(snapshots, `${snapshotId}.json`), raw)
  cases.push({ id: 'easyeda-dc', edaProjectUuid: pcb.target.projectUuid,
    prompt: `只读验证嘉立创历史 PCB 快照 ${snapshotId}，EDA 目标 ${JSON.stringify(pcb.target)}。只建模走线 ${dcLines.join(', ')}。\n` +
      '铜用室温 20°C 示例 58 MS/m，不代表实测。3.3 V 入口在顶层 +3V3 的 (3032760,-2641600) nm，0 V 回路入口在底层 GND (20701000,-2857500) nm；' +
      '0.5 A 负载从顶层 (21590000,-4257040) nm 到底层 GND (21717000,-2857500) nm。用工作区已有快照计算压降，找出贡献最大的原生段，输出结果 ID 和适用边界。不要打开或改 EDA。',
    validate: receipt => receipt.method === 'dc_trace' && receipt.provenance.board?.snapshotId === snapshotId
      && Math.abs(receipt.summary.loads[0]?.voltageV - 3.27295439657) < 1e-8
      && receipt.summary.highestBranchDrops[0]?.id === dcLines[1],
  })
}
const rows = []
const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: resolve('apps/pi-runtime'), windowsHide: true,
  env: { ...process.env, LOCALAPPDATA: folder, PI_CODING_AGENT_DIR: agent, PI_RUNTIME_PORT: String(port), PI_MCP_CONFIG: join(folder, 'mcp.json'),
    PI_API_BASE_URL: active.baseUrl, PI_API_KEY: key, PI_MODEL_ID: settings.activeModelId, AGENT_WORKSPACE: workspace,
    BOARDX_SCH_DEV: 'off', PI_HTTP_PROXY: proxy }, stdio: ['ignore', 'pipe', 'pipe'] })
child.stdout.resume()
let startup = ''
child.stderr.setEncoding('utf8').on('data', chunk => { startup = (startup + chunk).slice(-4000) })
try {
  const base = `http://127.0.0.1:${port}`
  function local(path, body, timeout = 2000, onLine) {
    return new Promise((resolveResponse, reject) => {
      const req = request(`${base}${path}`, { method: body ? 'POST' : 'GET',
        headers: body ? { 'content-type': 'application/json' } : {}, signal: AbortSignal.timeout(timeout) }, res => {
        let text = ''
        let line = ''
        res.setEncoding('utf8').on('data', data => {
          text += data
          if (!onLine) return
          const parts = (line + data).split('\n')
          line = parts.pop() ?? ''
          for (const row of parts) if (row.trim()) {
            try { onLine(JSON.parse(row)) } catch { /* malformed partial line is not evidence */ }
          }
        })
        res.on('end', () => resolveResponse({ text, status: res.statusCode }))
        res.on('error', reject)
      })
      req.on('error', reject)
      req.end(body ? JSON.stringify(body) : undefined)
    })
  }
  for (let attempt = 0; attempt < 200; attempt++) {
    if (child.exitCode !== null) throw Error(`Runtime exited (${child.exitCode}): ${startup.replaceAll(key, '[redacted]')}`)
    const ready = await local('/health').then(response => response.status === 200, () => false)
    if (ready) break
    if (attempt === 199) throw Error(`Isolated Runtime did not start: ${startup.replaceAll(key, '[redacted]')}`)
    await delay(200)
  }
  for (const item of cases) {
    const start = performance.now()
    const conversationId = randomUUID(), replyId = randomUUID()
    const body = { prompt: item.prompt, workspacePath: workspace, conversationId, replyId, edaOffline: true,
      ...(item.edaProjectUuid && { edaProjectUuid: item.edaProjectUuid }) }
    const file = join(agent, 'boardx-chats', `${conversationId}.jsonl`)
    const observed = []
    try {
      const response = await local('/api/tasks/stream', body, item.timeoutMs ?? 80_000, event => observed.push(event))
      const events = response.text.trim().split('\n').map(row => JSON.parse(row))
      const usage = (await readFile(file, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(row => JSON.parse(row))
        .flatMap(row => row.message?.role === 'assistant' && row.message.usage ? [row.message.usage] : [])
      const activity = events.flatMap(row => row.type === 'tool_end' && row.activity?.sipi ? [row.activity.sipi] : [])
      const receipt = activity.at(-1)
      const artifact = receipt ? JSON.parse(await readFile(join(workspace, receipt.artifactPath), 'utf8')) : undefined
      rows.push({ case: item.id, wallMs: Math.round(performance.now() - start), modelRequestsWithUsage: usage.length,
        tokens: usage.length ? usage.reduce((sum, row) => sum + (row.totalTokens ?? 0), 0) : null,
        cost: usage.length ? usage.reduce((sum, row) => sum + (row.cost?.total ?? 0), 0) : null,
        toolCalls: events.filter(row => row.type === 'tool_start').length, resultId: receipt?.resultId ?? null,
        passed: Boolean(receipt && events.some(row => row.type === 'done') && item.validate(receipt, artifact)),
        toolStatuses: events.filter(row => row.type === 'tool_end').map(row => [row.activity?.name, row.activity?.status]),
        termination: events.at(-1)?.type ?? `HTTP ${response.status}` })
    } catch (error) {
      const receipts = observed.flatMap(event => event.type === 'tool_end' && event.activity?.sipi ?
        [{ resultId: event.activity.sipi.resultId, other: event.activity.sipi.comparison?.resultId }] : [])
      rows.push({ case: item.id, wallMs: Math.round(performance.now() - start), passed: false, termination: error.name,
        toolCalls: observed.filter(row => row.type === 'tool_start').length, receipts })
    }
  }
  const report = { model: settings.activeModelId, workspace, attempts: rows, accepted: rows.filter(row => row.passed).length }
  await writeFile(join(folder, 'report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
} finally {
  if (child.exitCode === null) {
    const stopped = once(child, 'exit')
    child.kill()
    await stopped
  }
}
