// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

// Operator-invoked, read-only EDA mode. A detached workspace contains only the public input datasheet.
const [role = 'active', variant = 'sdk', pdf, modelId] = process.argv.slice(2)
const matchedScope = variant.endsWith('-projection')
const sdkRoute = variant.startsWith('sdk')
assert.ok(['active', 'fast', 'quality'].includes(role) && ['sdk', 'raw', 'sdk-projection', 'raw-projection'].includes(variant) && pdf,
  'usage: node tests/library_agent_live.mjs active|fast|quality sdk|raw|sdk-projection|raw-projection path-to-tps7a20.pdf [model-id-on-selected-provider]')
const publicPdf = await readFile(resolve(pdf))
assert.equal(createHash('sha256').update(publicPdf).digest('hex'), 'd742b23b3fbec4ada78e9c4fe80e94077c92ec8ef615b021e0507d266008486a', 'Benchmark requires the checked SBVS338H PDF bytes')
const repo = fileURLToPath(new URL('..', import.meta.url))
const root = process.env.LOCALAPPDATA
const original = join(root, 'Boardx')
const settings = JSON.parse(await readFile(join(original, 'model-providers.json'), 'utf8'))
const selected = role === 'active' ? { providerId: settings.activeProviderId, modelId: settings.activeModelId } : settings.designModelPools?.[role]
const provider = settings.providers.find(item => selected?.providerId === item.id)
const model = provider?.models.find(item => (modelId ?? selected?.modelId) === item.id)
assert.ok(model && provider, `No configured ${role} model`)
const registryKey = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`
const reg = name => spawnSync(join(process.env.SystemRoot, 'System32', 'reg.exe'), ['query', registryKey, '/v', name],
  { encoding: 'utf8', windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] })
const enable = reg('ProxyEnable')
const endpoint = reg('ProxyServer')
const hostPort = endpoint.stdout?.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)?.[1].trim()
assert.match(enable.stdout ?? '', /ProxyEnable\s+REG_DWORD\s+0x1\b/i, 'Could not verify proxy is enabled')
assert.match(hostPort, /^(?:localhost|127\.0\.0\.1):\d+$/)
const proxy = `http://${hostPort.replace('localhost', '127.0.0.1')}`
const credentials = JSON.parse(await readFile(join(original, 'auth.json'), 'utf8'))
assert.ok(credentials[provider.id]?.key, 'Selected provider lacks a credential')
const run = await mkdtemp(join(root, 'Temp', 'opencode', 'boardx-library-agent-'))
const isolated = join(run, 'workspace')
const traceRoot = join(run, 'trace')
const config = join(run, 'Boardx')
const authPath = join(config, 'auth.json')
const resultFile = join(run, 'benchmark.json')
const budgetMs = Number(process.env.BOARDX_LIBRARY_AGENT_MS) || 180000
const delivery = matchedScope ? 'datasheet_geometry_projection' : sdkRoute ? 'validated_sdk_draft_and_preview' : 'datasheet_geometry_projection'
const summary = { variant, delivery, budgetMs, role, model: model.id, proxyConnections: 0, toolStarts: {}, toolFailures: {}, passed: false }
let server
const pendingPort = createServer()
pendingPort.listen(0, '127.0.0.1')
await once(pendingPort, 'listening')
const port = pendingPort.address().port
await new Promise(resolve => pendingPort.close(resolve))

const commonProjection = '唯一评分工件是工作区根目录 deliverable.json；不要交付预览、原生源码或制造结论。JSON 格式：{ "partNumber":"...", "package":"...", "view":"top", "pins":[{"number":"...","name":"...","sourcePage":1}], "pads":[{"number":"...","centerMm":[0,0],"sizeMm":[0,0],"shape":"circle","sourcePage":1}], "mapping":{"某引脚号":["某焊盘号"]} }。原点以板图中心为准。'
const route = matchedScope ? `${sdkRoute ? '用 load_skills 加载 library-sdk，并用 Python 的 boardx.library 建立中间器件对象、再投影成指定 JSON。' : '用 pdf、Python 标准库和文件工具直接生成 JSON，不使用 boardx.library 或任何预置器件。'}\n${commonProjection}`
  : sdkRoute ? '用 load_skills 加载 library-sdk，然后用 Python 的 boardx.library 生成工作区根目录 draft.json，并调用 library_sdk validate 和 preview；尽可能完成 compile。'
    : '仅用 pdf、Python 标准库和文件工具生成 draft-raw.json，不使用 boardx.library/helper/预置器件。JSON 格式：{ "partNumber":"...", "package":"...", "view":"top", "pins":[{"number":"...","name":"...","sourcePage":1}], "pads":[{"number":"...","centerMm":[0,0],"sizeMm":[0,0],"shape":"circle","sourcePage":1}], "mapping":{"某引脚号":["某焊盘号"]} }。原点以板图中心为准。'
const prompt = `给 Boardx 做一个独立、离线的器件库试题。唯一资料是工作区 refs/tps7a20.pdf。目标订货号 TPS7A2012PYCJR，必须选 YCJ 而非 YCK。请实际完成 Symbol、Footprint 和 Device 草案，检查顶视与装配视图、原厂端子表和 PCB 推荐板图；引用具体 PDF 页码。为比较铜面几何，本试题统一采用板图中的 NSMD 示例，区分原厂首选工艺。不写实际 EDA 工程或在线库。
${route}
不依赖任何历史工作区或外部搜索。遇到需工艺确认之处，在候选资料中说明，勿伪造。完成即返回文件位置。`

function score(data) {
  const isSdk = sdkRoute && !matchedScope
  const pinSource = p => isSdk ? data.sources?.[p.source]?.page ?? data.sources?.[data.sources?.[p.source]?.basis?.[0]]?.page : p.sourcePage
  const padSource = p => isSdk ? data.sources?.[p.source]?.page ?? data.sources?.[data.sources?.[p.source]?.basis?.[0]]?.page : p.sourcePage
  const pins = isSdk ? data.symbol.pins : data.pins
  const pads = isSdk ? data.footprint.pads : data.pads
  const expected = { A1: ['IN', -0.175, 0.175], A2: ['OUT', 0.175, 0.175], B1: ['EN', -0.175, -0.175], B2: ['GND', 0.175, -0.175] }
  const failures = []
  const check = (ok, label) => { if (!ok) failures.push(label) }
  check((isSdk ? data.device.part_number : data.partNumber) === 'TPS7A2012PYCJR', 'part-number')
  check(/YCJ/i.test(isSdk ? data.device.package : data.package) && !/YCK/i.test(isSdk ? data.device.package : data.package), 'package-variant')
  check((isSdk ? data.footprint.view : data.view) === 'top', 'top-view')
  check(pins.length === 4 && pads.length === 4, 'inventory')
  for (const [num, [pinName, x, y]] of Object.entries(expected)) {
    const p = pins.find(p => p.number === num)
    const a = pads.find(a => a.number === num)
    check(p?.name === pinName && pinSource(p) === 3, `${num}:pin`)
    if (!a || !p) { failures.push(`${num}:missing`); continue }
    const physical = isSdk ? [...a.at, ...a.size].map(n => n / 1e6) : [...a.centerMm, ...a.sizeMm]
    check(physical.length === 4 && physical.every((n, i) => Math.abs(n - [x, y, 0.18, 0.18][i]) <= 0.000001), `${num}:land`)
    check(a.shape === 'circle' && padSource(a) === 36, `${num}:shape/source`)
    const mapping = isSdk ? data.device.pin_map?.[p.id] : data.mapping?.[num]
    check(mapping?.length === 1 && mapping[0] === (isSdk ? a.id : num), `${num}:mapping`)
  }
  return failures
}

async function evaluateWorkspace(directory) {
  const artifactName = matchedScope ? 'deliverable.json' : sdkRoute ? 'draft.json' : 'draft-raw.json'
  const candidates = (await readdir(directory, { recursive: true })).filter(path => matchedScope ? path === artifactName : path.split(/[\\/]/).at(-1) === artifactName)
  const results = []
  for (const path of candidates) {
    try { results.push({ path, failures: score(JSON.parse(await readFile(join(directory, path), 'utf8'))) }) }
    catch (error) { results.push({ path, failures: ['invalid-or-unscorable-artifact'], error: error.message }) }
  }
  return results
}

async function traceTicket(project, conversation, reply) {
  const base = `http://127.0.0.1:${port}/api/dev/sch/ticket`
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const token = await readFile(join(traceRoot, `bridge-${port}.token`), 'utf8').catch(() => '')
    if (token) {
      const response = await fetch(base, { method: 'POST', signal: AbortSignal.timeout(3000),
        headers: { 'content-type': 'application/json', 'x-boardx-sch-token': token },
        body: JSON.stringify({ project, conversation, reply, workspace: isolated, mode: 'normal' }) })
      if (response.ok) return (await response.json()).ticket
    }
    await delay(250)
  }
  return undefined
}

async function measureUsage(project, reply, completed) {
  const database = new DatabaseSync(join(traceRoot, 'trace.sqlite'), { readOnly: true })
  try {
    const run = database.prepare('SELECT run, ended FROM runs WHERE project=? AND reply=?')
    const events = database.prepare("SELECT kind, request, meta FROM events WHERE run=? AND kind IN ('model.request','model.result') ORDER BY seq")
    let trace = run.get(project, reply)
    const until = performance.now() + 3000
    while (completed && !trace?.ended && performance.now() < until) {
      await delay(120)
      trace = run.get(project, reply)
    }
    if (!trace) return null
    const rows = events.all(trace.run)
    const calls = new Set(rows.filter(row => row.kind === 'model.request').map(row => row.request))
    const resultRows = rows.filter(row => row.kind === 'model.result' && calls.has(row.request))
    const resultByRequest = new Map(resultRows.map(row => [row.request, JSON.parse(row.meta)]))
    const results = [...resultByRequest.values()]
    const valid = results.filter(r => r.usage && typeof r.usage.totalTokens === 'number' && r.usage.totalTokens > 0)
    return { modelCalls: calls.size, modelResults: results.length, usageReports: valid.length,
      traceEnded: Boolean(trace.ended), completeUsage: Boolean(trace.ended) && calls.size > 0 && valid.length === calls.size,
      tokens: !valid.length ? null : Object.fromEntries(['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'].map(key =>
        [key, valid.reduce((n, item) => n + (item.usage[key] ?? 0), 0)])),
      usageSources: [...new Set(valid.map(x => x.usageSource))] }
  } finally { database.close() }
}

try {
  await mkdir(config)
  await mkdir(join(isolated, 'refs'), { recursive: true })
  await copyFile(resolve(pdf), join(isolated, 'refs', 'tps7a20.pdf'))
  await writeFile(join(config, 'model-providers.json'), JSON.stringify({ ...settings, providers: [provider],
    activeProviderId: provider.id, activeModelId: model.id, useSystemProxy: true, systemProxyUrl: proxy }))
  await writeFile(authPath, JSON.stringify({ [provider.id]: credentials[provider.id] }), { mode: 0o600 })
  const guard = join(run, 'socket-guard.cjs')
  await writeFile(guard, `const net=require('node:net');const connect=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...args){const o=Array.isArray(args[0])?args[0][0]:args[0];
  if(typeof o==='number'||o&&typeof o==='object'&&!o.path){
    const host=(typeof o==='number'?typeof args[1]==='string'&&args[1]:o.host)||'localhost';
    if(!['localhost','127.0.0.1','::1'].includes(host))throw Error('Direct external connection blocked in benchmark');
    if(String(typeof o==='number'?o:o.port)===${JSON.stringify(new URL(proxy).port)})console.error('BENCH_PROXY');
  } return connect.apply(this,args);};`)
const mcp = join(run, 'mcp.json')
  await writeFile(mcp, '{}')
  const rawInstruction = matchedScope && !sdkRoute ? '\n基线路线约束：不要调用 load_skills 或 library_sdk，也不要读取它们的说明或实现；只使用 PDF、标准库和文件工具。' : ''
  await writeFile(join(run, 'prompt.md'), prompt + rawInstruction)
  server = spawn(process.execPath, ['--require', guard, '--import', 'tsx', 'src/server.ts'], { cwd: join(repo, 'apps', 'pi-runtime'),
    windowsHide: true, env: { ...process.env, LOCALAPPDATA: run, AGENT_WORKSPACE: isolated,
      PI_RUNTIME_PORT: String(port), PI_MCP_CONFIG: mcp, PI_CODING_AGENT_DIR: join(run, 'agent'),
      BOARDX_PYTHON_RUNTIME_DIR: '', BOARDX_DISABLE_LIBRARY_SDK: matchedScope && !sdkRoute ? '1' : '0', BOARDX_SCH_DEV: '1', BOARDX_SCH_DEV_ROOT: traceRoot, PI_HTTP_PROXY: proxy, HTTPS_PROXY: proxy, HTTP_PROXY: proxy,
      NO_PROXY: 'localhost,127.0.0.1,::1', NODE_USE_ENV_PROXY: '1' } })
  server.stderr.setEncoding('utf8').on('data', text => { summary.proxyConnections += text.split('BENCH_PROXY').length - 1 })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Local Pi Runtime did not start')), 70000)
    server.stdout.setEncoding('utf8').on('data', chunk => { if (chunk.includes('Pi Runtime listening on')) { clearTimeout(timer); resolve() } })
    server.once('error', err => { clearTimeout(timer); reject(err) })
    server.once('exit', code => { clearTimeout(timer); reject(Error(`Pi Runtime exited ${code}`)) })
  })
  const start = performance.now()
  const replyId = randomUUID()
  const conversationId = randomUUID()
  const project = randomUUID()
  const schRunTicket = await traceTicket(project, conversationId, replyId).catch(() => undefined)
  const events = []
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/tasks/stream`, { method: 'POST', headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(budgetMs),
      body: JSON.stringify({ prompt: prompt + rawInstruction, conversationId, replyId, workspacePath: isolated, edaOffline: true, schRunTicket }) })
    assert.ok(response.ok, `Local HTTP response ${response.status}`)
    const event = line => {
      if (!line.trim()) return
      const entry = JSON.parse(line)
      events.push(entry)
      if (entry.type === 'tool_start') {
        const name = entry.activity?.name ?? 'unknown'
        summary.toolStarts[name] = (summary.toolStarts[name] ?? 0) + 1
      }
      if (entry.type === 'tool_end' && entry.activity?.status === 'failed') {
        const name = entry.activity?.name ?? 'unknown'
        summary.toolFailures[name] = (summary.toolFailures[name] ?? 0) + 1
      }
      if (entry.type === 'error') summary.error = String(entry.error ?? entry.message).slice(0, 350)
    }
    let buffer = ''
    try {
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        lines.forEach(event)
      }
      event(buffer)
    } catch (error) {
      summary.error ??= error.message
    }
  } finally {
    summary.wallMs = Math.round(performance.now() - start)
    await writeFile(join(run, 'events.ndjson'), events.map(event => JSON.stringify(event)).join('\n'))
    summary.completed = events.some(event => event.type === 'done')
    if (!summary.completed) await fetch(`http://127.0.0.1:${port}/api/chat/replies/${replyId}/stop`, { method: 'POST', signal: AbortSignal.timeout(2000) }).catch(() => undefined)
  }
  if (matchedScope) {
    const calls = events.filter(event => event.type === 'tool_start').map(event => event.activity)
    const sdkGuideLoaded = calls.some(call => call?.name === 'load_skills' && call.args?.skills?.includes('library-sdk'))
    const sdkToolUsed = calls.some(call => call?.name === '器件库 SDK' || call?.name === 'library_sdk')
    const inline = calls.map(call => call?.args?.code).filter(code => typeof code === 'string')
    const scripts = (await readdir(isolated, { recursive: true })).filter(path => path.endsWith('.py'))
    const code = [...inline, ...await Promise.all(scripts.map(path => readFile(join(isolated, path), 'utf8')))]
    const sdkImportObserved = code.some(text => /(?:from\s+boardx\.library\s+import|import\s+boardx\.library\b|from\s+boardx\s+import\s+library\b)/.test(text))
    summary.methodEvidence = { sdkGuideLoaded, sdkToolUsed, sdkImportObserved,
      accepted: sdkRoute ? sdkImportObserved : !(sdkGuideLoaded || sdkToolUsed || sdkImportObserved) }
  }
  assert.ok(summary.proxyConnections > 0, 'No verified system proxy connection')
  summary.artifacts = await evaluateWorkspace(isolated)
  summary.artifactPassed = summary.artifacts.length === 1 && summary.artifacts[0].failures.length === 0
  summary.passed = summary.completed && summary.artifactPassed && (!matchedScope || summary.methodEvidence.accepted)
  if (schRunTicket) {
    try { summary.usage = await measureUsage(project, replyId, summary.completed) }
    catch { summary.usage = null }
  }
} catch (error) {
  summary.error ??= error.message
} finally {
  server?.kill()
  await unlink(authPath).catch(error => { if (error?.code !== 'ENOENT') throw error })
  await writeFile(resultFile, JSON.stringify(summary, null, 2))
  console.log(JSON.stringify({ ...summary, resultFile }, null, 2))
  if (!summary.passed) process.exitCode = 1
}
