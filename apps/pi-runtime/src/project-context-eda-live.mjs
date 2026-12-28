// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { decode } from '@toon-format/toon'
import { withEasyedaSdkProject } from './easyeda-cli.ts'
import { archiveOldObservations } from './project-context.ts'
import { ProjectContextStore } from './project-context-store.ts'
import { compareJlcSchematicMembership, parseProtel2 } from './schematic-netlist.ts'

const [flag, templatePath, selectedPolicy] = process.argv.slice(2)
assert.ok(['--live', '--preflight', '--replay-only'].includes(flag) && templatePath && process.platform === 'win32',
  'Use node --import tsx src/project-context-eda-live.mjs --live|--preflight|--replay-only <verified DrawingLab-A fixture> [observe|archive] on Windows.')
assert.ok(!selectedPolicy || ['observe', 'archive'].includes(selectedPolicy))
const template = resolve(templatePath)
const sourceName = basename(template)
assert.match(sourceName, /^DrawingLab-A-[a-f0-9]+$/)
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const manifest = await json(join(template, `${sourceName}.eprj3`))
assert.equal(manifest.name, sourceName)
assert.equal(manifest.content, 'Disposable Boardx LLM acceptance')
const replayPath = join(dirname(template), 'draw.ndjson')
const fixtureRecord = await json(join(dirname(template), 'fixture.json'))
assert.equal(fixtureRecord.name, sourceName)
const templateTarget = fixtureRecord.targets.find(item => item.name === 'P1' && item.schematic === 'Schematic1')
assert.match(templateTarget?.id ?? '', /^[a-f0-9]+$/)
const replayEvents = (await readFile(replayPath,'utf8')).trim().split('\n').map(line => JSON.parse(line))
const sdkReads = replayEvents.filter(event => event.type === 'tool_end' && event.activity.status === 'completed' &&
  event.activity.args?.action === 'get_context' && typeof event.activity.modelResult === 'string')
const recorded = sdkReads.sort((a,b) => b.activity.modelResult.length - a.activity.modelResult.length)[0]?.activity
assert.ok(recorded && Buffer.byteLength(recorded.modelResult) >= 2048,
  'The validated fixture must be accompanied by a real, model-visible SDK get_context result in its sibling draw.ndjson.')
const replay = { content: [{ type: 'text', text: recorded.modelResult }] }
const replayedParts = decode(recorded.modelResult).components.filter(item => item.designator && item.device?.uuid)
  .map(item => ({ ref: item.designator, device: item.device.name, uuid: item.device.uuid }))
assert.equal(replayedParts.length, 8, 'The historical SDK observation must identify every fixed part')
const digest = value => createHash('sha256').update(value).digest('hex')
const model = 'gpt-6.2-sol'
if (flag === '--replay-only') {
  const exported = await json(join(dirname(template),'Schematic1-P1.json'))
  assert.ok(exported.independent.matched && exported.components.length === 8, 'Fixture has no independent eight-part netlist certificate')
  const store = new ProjectContextStore(':memory:')
  try {
    const transcript = SessionManager.inMemory(template)
    const measurement = seedHistory(transcript, { id:'fixture',api:'openai-responses' }, recorded.args, replay)
    const projection = transcript.buildSessionProjection()
    const savedIds = []
    const { edits, bytes } = archiveOldObservations({ contextEntries: projection.entries, contextMessages: projection.messages,
      llmMessages: [], pendingMessages: [], canContinue: false }, 500_000, (item, location) => {
      const key = store.archive('project','session',item,location)
      if (key) savedIds.push(key)
      return key
    }, { input: 1000, output: 20, cacheRead: 50_000, cacheWrite: 0, reserve: 16_384 })
    assert.ok(bytes > 144_000 && edits.length > 0)
    for (const edit of edits) transcript.appendContextEdit(edit.targetId,edit.replacement)
    const paired = messages => messages.filter(item => item.role==='toolResult').map(item => item.toolCallId)
    assert.deepEqual(paired(transcript.buildSessionProjection().messages),paired(projection.messages))
    assert.deepEqual(store.readObservation('project','session',savedIds[0])?.content,replay.content)
    console.log('REPLAY_VERIFIED', JSON.stringify({ ...measurement, archivedReads: edits.length, archivedUtf8Bytes: bytes,
      toolPairs: measurement.replays, exactRecovery: true, existingComponents: exported.components.length, independentNetlistsMatched: true }))
  } finally { store.close() }
  process.exit(0)
}
const local = process.env.LOCALAPPDATA
const config = join(local, 'Boardx')
const runtime = process.env.BOARDX_CONTEXT_EDA_RUNTIME ? resolve(process.env.BOARDX_CONTEXT_EDA_RUNTIME) : fileURLToPath(new URL('..', import.meta.url))
const temp = join(local, 'Temp', 'opencode')
const cli = process.env.BOARDX_JLCEDA_CLI || join(process.env.ProgramFiles, 'lceda-pro', 'lceda-pro.exe')
const asyncExec = promisify(execFile)
const scriptPath = 'scripts/schematic/rename_fixture.py'
const renameSource = `def run(project, sch):
    parts = list(sch.components)
    resistors = [part for part in parts if part.ref == 'R1']
    if len(resistors) != 1 or any(part.ref == 'R101' for part in parts):
        raise ValueError('Expected exactly one R1 and no R101')
    resistors[0].rename('R101')
`

async function readModelConfig() {
  const settings = await json(join(config, 'model-providers.json'))
  const candidates = settings.providers.filter(item => item.api === 'openai-responses' && item.models.some(value => value.id === model))
  const provider = candidates.find(item => item.id === settings.activeProviderId) ?? (candidates.length === 1 ? candidates[0] : undefined)
  assert.ok(provider, 'Configure one GPT-6.2 Sol Responses provider first')
  assert.equal(new URL(provider.baseUrl).protocol, 'https:')
  const proxy = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
    $uri=[uri]$env:BOARDX_CONTEXT_EDA_PROVIDER
    $proxy=[System.Net.WebRequest]::GetSystemWebProxy()
    $result=$proxy.GetProxy($uri)
    if ($proxy.IsBypassed($uri) -or -not $result.IsLoopback) { exit 1 }
    $result.AbsoluteUri
  `], { encoding: 'utf8', env: { ...process.env, BOARDX_CONTEXT_EDA_PROVIDER: provider.baseUrl } }).trim()
  const credential = (await json(join(config, 'auth.json')))[provider.id]
  assert.ok(credential?.type === 'api_key' && credential.key)
  return { settings, provider, proxy, credential }
}

async function native(args, source) {
  const options = { encoding: 'utf8', timeout: args[0] === 'session' && args[1] === 'list' ? 45_000 : 72_000,
    maxBuffer: 12 * 1024 * 1024, windowsHide: true }
  let stdout
  try {
    if (source === undefined) ({ stdout } = await asyncExec(cli, args, options))
    else stdout = execFileSync(cli, args, { ...options, input: source })
  } catch (error) {
    const code = /BRIDGE_NOT_READY|SESSION_DEAD|ECONNRESET|ETIMEDOUT|REQUEST_TIMEOUT|COMMAND_TIMEOUT/.exec(`${error.code} ${error.stdout} ${error.stderr}`)?.[0]
    throw Error(`EDA ${args[0]}: ${code ?? error.code ?? 'failed'}`)
  }
  const result = JSON.parse(stdout.slice(stdout.indexOf('{')))
  if (!result.ok) throw Error(`EDA ${args[0]}: ${result.error?.code ?? 'failed'}`)
  return result.value
}

async function ownSessions(manifestPath) {
  const expected = (await realpath(manifestPath)).toLowerCase()
  const sessions = await native(['session','list'])
  const matches = []
  for (const item of sessions) {
    if (item.status !== 'alive' || item.origin !== 'cli' || typeof item.path !== 'string') continue
    const candidate = item.path.toLowerCase().endsWith('.eprj3') ? item.path : join(item.path,`${basename(item.path)}.eprj3`)
    const actual = await realpath(candidate).catch(() => '')
    if (actual.toLowerCase() === expected) matches.push(item)
  }
  return matches
}

async function files(path, root = path) {
  const entries = await readdir(path, { withFileTypes: true })
  assert.ok(!entries.some(item => item.isSymbolicLink()), 'Fixtures must not contain links')
  const records = []
  for (const item of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(path, item.name)
    if (item.isDirectory()) records.push(...await files(full, root))
    else records.push([full.slice(root.length + 1), digest(await readFile(full))])
  }
  return records
}

function nativeRead(session, project, sheet) {
  return native(['invoke','--session',session,'--code-file','-','--timeout','62000'], `
    if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==${JSON.stringify(project)} ||
        (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==${JSON.stringify(sheet)}) throw Error('Wrong fixture');
    const jlc=await eda.sch_Netlist.getNetlist('JLCEDA');
    const protel=await eda.sch_ManufactureData.getNetlistFile('ContextFixture','Protel2');
    const parts=(await eda.sch_PrimitiveComponent.getAll()).filter(x=>x.getState_ComponentType()==='part')
      .map(x=>({ref:x.getState_Designator(),id:x.getState_PrimitiveId(),x:x.getState_X(),y:x.getState_Y(),rotation:x.getState_Rotation()}));
    return {jlc,protel:await protel.text(),parts};`)
}

async function startRuntime(root, workspace, agent, policy, { settings, provider, proxy, credential }) {
  const data = join(root, 'Boardx'), guard = join(root, 'proxy.cjs'), mcp = join(root, 'mcp.json')
  await mkdir(data)
  await Promise.all([
    writeFile(join(data, 'model-providers.json'), JSON.stringify({ ...settings, providers: [provider], activeProviderId: provider.id,
      activeModelId: model, useSystemProxy: true, systemProxyUrl: proxy })),
    writeFile(join(data, 'auth.json'), JSON.stringify({ [provider.id]: credential }), { mode: 0o600 }),
    writeFile(join(agent, 'settings.json'), JSON.stringify({ cacheWarming: 'off', retry: { enabled: false }, transport: 'sse' })),
    writeFile(mcp, '{}'),
    writeFile(guard, `const net=require('node:net'); const connect=net.Socket.prototype.connect;
      net.Socket.prototype.connect=function(...args){const x=Array.isArray(args[0])?args[0][0]:args[0];
      if(typeof x==='number'||x&&typeof x==='object'&&!x.path){const host=(typeof x==='number'?typeof args[1]==='string'&&args[1]:x.host)||'localhost';
      if(!['127.0.0.1','::1','localhost'].includes(host)) throw Error('Direct outbound connection blocked');}
      return connect.apply(this,args);};`),
  ])
  const child = spawn(process.execPath, ['--require', guard, '--import','tsx','src/server.ts'], { cwd: runtime, windowsHide: true, env: {
    ...process.env, LOCALAPPDATA: root, PI_CODING_AGENT_DIR: agent, AGENT_WORKSPACE: workspace, PI_MCP_CONFIG: mcp, PI_RUNTIME_PORT: '0',
    PI_HTTP_PROXY: proxy, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1,::1',
    BOARDX_CONTEXT_POLICY: policy, BOARDX_CONTEXT_PROFILE: '1', BOARDX_SCH_DEV: '0',
  } })
  const stderr = []
  child.stderr.setEncoding('utf8').on('data', chunk => stderr.push(chunk))
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill(); await exited }
    await rm(join(data, 'auth.json'), { force: true })
    await rm(join(data, 'model-providers.json'), { force: true })
  }
  try {
    const port = await new Promise((ok, fail) => {
      const timeout = setTimeout(() => fail(Error(`Runtime start timeout: ${stderr.join('').slice(-600)}`)), 75_000)
      child.once('exit', code => { clearTimeout(timeout); fail(Error(`Runtime exit ${code}: ${stderr.join('').slice(-600)}`)) })
      child.once('error', error => { clearTimeout(timeout); fail(error) })
      let stdout = ''
      child.stdout.setEncoding('utf8').on('data', chunk => {
        stdout = (stdout + chunk).slice(-4000)
        const match = /Pi Runtime listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout)
        if (match) { clearTimeout(timeout); ok(Number(match[1])) }
      })
    })
    return { stop, url: `http://127.0.0.1:${port}`, db: join(data, 'project-context.sqlite') }
  } catch (error) { await stop(); throw error }
}

function seedHistory(sessions, selectedProvider, args, observation) {
  const bytes = observation.content.reduce((total, part) => total + (part.type === 'text' ? Buffer.byteLength(part.text) : 0), 0)
  assert.ok(bytes >= 2048, 'SDK observation is too small to exercise the production policy')
  const count = Math.ceil(155_000 / bytes) + 4
  assert.ok(count <= 80, 'Fixture would need too many replayed observations')
  sessions.appendMessage({ role: 'user', content: '以下为同一离线夹具的历史 SDK 只读回执。历史数据只用于核对早期证据；实际写入仍以当前目标和 SDK 写前核验为准。', timestamp: 1 })
  for (let index = 0; index < count; index++) {
    const id = `call_fixture_${index}`
    sessions.appendMessage({ role: 'assistant', provider: selectedProvider.id, api: selectedProvider.api, model,
      content: [{ type: 'toolCall', id, name: 'schematic_operations', arguments: args }],
      stopReason: 'toolUse', timestamp: index + 2, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })
    sessions.appendMessage({ role: 'toolResult', toolName: 'schematic_operations', toolCallId: id, isError: false,
      content: observation.content, timestamp: index + 2 })
  }
  return { source: 'model-visible real SDK get_context from the source fixture', genuineReads: 1, replays: count,
    sourceDigest: digest(observation.content[0].text), originalTextBytes: bytes, eligibleTextBytes: bytes * (count - 4) }
}

function readProfile(path) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const records = db.prepare('SELECT kind,data FROM context_events ORDER BY id').all().map(row => ({ kind: row.kind, ...JSON.parse(row.data) }))
    const result = records.filter(row => row.kind === 'model.result').map(row => {
      const request = records.find(item => item.kind === 'model.request' && item.request === row.request)
      return { bytes: request?.profile?.payloadBytes ?? null, usageSource: row.usageSource, usage: row.usage,
        wallMs: row.wallMs, firstOutputMs: row.firstTokenMs ?? null, firstTextMs: row.firstTextMs ?? null, stop: row.stopReason }
    })
    return { result, archived: records.filter(row => row.kind === 'context.observation.archived'),
      restored: records.filter(row => row.kind === 'context.observation.restored') }
  } finally { db.close() }
}

async function verify(file, before, target, renameExpected) {
  const result = parseProtel2(before.protel)
  assert.equal(result.status, 'ok')
  assert.ok(compareJlcSchematicMembership(result, before.jlc, target.projectUuid).matched)
  const nets = Object.fromEntries([...result.nets].sort((a,b) => a.name.localeCompare(b.name)).map(net => [net.name, net.members.map(pin =>
    `${renameExpected && pin.designator === 'R101' ? 'R1' : pin.designator}.${pin.pinNumber}`).sort()]))
  assert.deepEqual(Object.keys(nets).sort(), ['GND','IN_A','IN_B','OUT_A','OUT_B'])
  assert.ok(nets.IN_A.includes('R1.1') && nets.OUT_A.includes('R1.2'))
  return { nets, parts: before.parts, savedDigest: digest(await readFile(file)) }
}

const original = await files(template)
const scratch = await mkdtemp(join(temp,'boardx-context-eda-'))
console.log('BENCHMARK_ROOT', scratch)
const arms = (selectedPolicy ? [selectedPolicy] : ['archive','observe']).map(policy => {
  const root = join(scratch, policy)
  const name = `DrawingLab-A-${randomUUID().slice(0,7)}`
  const fixture = join(root, name), fixtureProject = join(fixture, `${name}.eprj3`)
  return { root, name, fixture, fixtureProject, workspace: join(root,'workspace'), agent: join(root,'agent'),
    evidence: { policy, model, root, status: 'incomplete' } }
})

async function prepareArm(arm) {
  const { root, name, fixture, fixtureProject, workspace, agent, evidence } = arm
  try {
    await mkdir(root)
    await Promise.all([cp(template, fixture, { recursive: true, errorOnExist: true, force: false }), mkdir(workspace), mkdir(agent)])
    const script = join(workspace,scriptPath)
    await mkdir(dirname(script), { recursive: true })
    await writeFile(script, renameSource, { flag: 'wx' })
    evidence.scriptDigest = digest(await readFile(script))
    await rename(join(fixture, `${sourceName}.eprj3`), fixtureProject)
    await writeFile(fixtureProject, JSON.stringify({ ...manifest, name }))
    // Let the SDK assign identities using the copy's native project ID rather than its old sidecar.
    for (const stale of ['.schematic-sdk.json','.schematic-sdk.lock']) await rm(join(fixture, stale), { force: true })
    const project = digest(dirname(await realpath(fixtureProject)))
    evidence.stage = 'open_copy'
    let opened
    const openAttempts = evidence.openAttempts = []
    for (const renderer of [['--no-headless'], ['--headless','true']]) {
      try {
        opened = await native(['open','--path',fixtureProject,...renderer,'--mode','offline'])
      } catch (error) {
        openAttempts.push({ renderer: renderer.join(' '), result: error.message })
        if (!/BRIDGE_NOT_READY|ETIMEDOUT|SESSION_DEAD/.test(error.message)) throw error
        const existing = await ownSessions(fixtureProject)
        assert.ok(existing.length <= 1, 'Multiple CLI sessions claim the copied fixture')
        opened = existing[0]
      }
      if (!opened) continue
      assert.equal(opened.mode, 'OFFLINE', 'Fixture renderer must be offline')
      arm.session = opened.sessionId
      assert.equal(typeof arm.session, 'string')
      let currentProject = null
      for (let attempt = 1; attempt <= 3 && !currentProject; attempt++) {
        try {
          currentProject = await native(['invoke','--session',arm.session,'--code',
            'return (await eda.dmt_Project.getCurrentProjectInfo())?.uuid ?? null;', '--timeout','35000'])
          openAttempts.push({ renderer: renderer.join(' '), attempt,
            result: currentProject === project ? 'bound' : currentProject ? 'wrong_project' : 'no_project' })
        } catch (error) {
          openAttempts.push({ renderer: renderer.join(' '), attempt, result: error.message })
          if (!/BRIDGE_NOT_READY|ETIMEDOUT|REQUEST_TIMEOUT|SESSION_DEAD/.test(error.message)) throw error
        }
      }
      if (currentProject === project) break
      assert.equal(currentProject, null, 'The renderer was bound to a different project')
      const owned = await ownSessions(fixtureProject)
      assert.ok(owned.some(item => item.sessionId === arm.session), 'CLI did not confirm ownership of the blank fixture renderer')
      await native(['session','close','--session',arm.session,'--destroy','true'])
      arm.session = undefined
    }
    assert.ok(arm.session, 'Neither renderer loaded the copied fixture')
    const session = arm.session
    const invoke = source => native(['invoke','--session',session,'--code-file','-','--timeout','62000'], source)
    const target = { projectUuid: project, sheetId: templateTarget.id }
    evidence.stage = 'verify_exclusive_session'
    await withEasyedaSdkProject(target, async binding => {
      assert.equal(binding.sessionId, session, 'SDK selected a different renderer')
      assert.equal(binding.projectPath, await realpath(fixtureProject), 'SDK selected a different manifest')
      assert.equal(binding.sheet.name, templateTarget.name)
      assert.equal(binding.schematicName, templateTarget.schematic)
    })
    evidence.stage = 'verify_target'
    await invoke(`
      const p=await eda.dmt_Project.getCurrentProjectInfo(); if(p?.uuid!==${JSON.stringify(project)})throw Error('Wrong copied project');
      const expected=${JSON.stringify(templateTarget.id)};
      if((await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==expected){
        const tab=await eda.dmt_EditorControl.openDocument(expected);
        if(!tab||!await eda.dmt_EditorControl.activateDocument(tab)||!await eda.dmt_EditorControl.waitForDocumentReady(tab,8000))throw Error('Fixture P1 is not ready');
      }
      const actual=await eda.dmt_SelectControl.getCurrentDocumentInfo(); if(actual?.uuid!==expected)throw Error('The copied P1 identity changed');
      return {id:expected};`)
    const sheetFile = join(fixture,'sch','Schematic1','P1.esch2')
    evidence.stage = 'initial_netlists'
    const before = await verify(sheetFile, await nativeRead(session, project, target.sheetId), target, false)
    const otherSheetsBefore = (await files(fixture)).filter(([file]) => file.endsWith('.esch2') && !file.endsWith('\\P1.esch2'))
    assert.ok(before.parts.some(part => part.ref === 'R1') && !before.parts.some(part => part.ref === 'R101'))
    const parts = before.parts.map(part => part.ref).sort()
    assert.deepEqual(parts, replayedParts.map(part => part.ref).sort())
    evidence.parts = replayedParts
    evidence.initialNetlists = { matched: true, networks: Object.keys(before.nets).length }
    evidence.stage = 'preflight_complete'
    evidence.status = 'preflight_passed'
    Object.assign(arm, { target, sheetFile, before, otherSheetsBefore })
    console.log('PREFLIGHT_PASSED', JSON.stringify({ policy: evidence.policy, target, scriptDigest: evidence.scriptDigest }))
  } catch (error) { evidence.error = error.message }
}

async function runArm(arm, config) {
  const { root, workspace, agent, fixture, session, target, sheetFile, before, otherSheetsBefore, evidence } = arm
  const { policy } = evidence
  let server
  evidence.status = 'incomplete'
  try {
    evidence.stage = 'verify_exclusive_session'
    await withEasyedaSdkProject(target, async binding => assert.equal(binding.sessionId,session))
    const conversation = randomUUID(), replyId = randomUUID(), projectId = randomUUID()
    evidence.stage = 'runtime_start'
    server = await startRuntime(root, workspace, agent, policy, config)
    evidence.stage = 'seed_history'
    const directory = join(agent,'boardx-chats')
    const transcript = SessionManager.open(join(directory, `${conversation}.jsonl`),directory,workspace)
    evidence.history = seedHistory(transcript, config.provider, recorded.args, replay)
    console.log('FIXTURE_READY', JSON.stringify({ policy, history: evidence.history }))
    const exactNetworks = { scope: 'specified', networks: Object.entries(before.nets).map(([name, members]) => ({ name, pins: members.map(member => {
      const [designator, pinNumber] = member.split('.')
      return { designator: designator === 'R1' ? 'R101' : designator, pinNumber }
    }) })) }
    const sdkRequest = { action: 'run', target, scriptPath, expectedConnectivity: { exactNetworks } }
    const prompt = `这是原生网表已核验的 RC 离线副本。只将现有 R1 重编号为 R101；保持器件位置、布线和连通关系。先单独调用 schematic_operations，参数 ${JSON.stringify({ action: 'get_target', target })}，确认当前目标；匹配后只调用一次 schematic_sdk_run，参数 ${JSON.stringify(sdkRequest)}。脚本已预置，不要传 source、编辑脚本或查库。交付实际 saved/verified 回执；不要重试结果不明的写入。`
    evidence.stage = 'chat'
    const start = performance.now()
    const response = await fetch(`${server.url}/api/tasks/stream`, { method: 'POST', headers: {'content-type':'application/json'},
      body: JSON.stringify({ projectId, conversationId:conversation, replyId, workspacePath:workspace, edaProjectUuid:target.projectUuid, edaOffline:false, prompt }),
      signal: AbortSignal.timeout(240_000) })
    const chunks = []
    try { for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) chunks.push(chunk) }
    catch (error) { evidence.streamError = error.name }
    evidence.taskWallMs = Math.round(performance.now()-start)
    const ndjson = chunks.join('')
    await writeFile(join(root,'chat.ndjson'),ndjson)
    const events = ndjson.trim().split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
    evidence.toolCalls = events.filter(event => event.type === 'tool_start').map(event => [event.activity.name,event.activity.args?.action])
    const sdkCalls = events.filter(event => event.type === 'tool_start' && event.activity.name === '原理图 SDK 脚本')
    const sdkArgs = sdkCalls[0]?.activity.args
    evidence.preparedScriptUsed = sdkCalls.length === 1 && sdkArgs?.scriptPath === scriptPath && sdkArgs.source === undefined &&
      sdkArgs.target?.projectUuid === target.projectUuid && sdkArgs.target?.sheetId === target.sheetId &&
      sdkArgs.expectedConnectivity?.exactNetworks?.scope === 'specified'
    evidence.done = events.some(event => event.type === 'done')
    evidence.receipts = events.filter(event => event.type === 'tool_end').flatMap(event => event.activity.sheetReceipt ? [event.activity.sheetReceipt] : [])
    evidence.profile = readProfile(server.db)
    evidence.stage = 'independent_readback'
    const after = await verify(sheetFile, await nativeRead(session, target.projectUuid, target.sheetId), target, true)
    const partsById = (rows, prior = false) => rows.map(({ id, ref, x, y, rotation }) =>
      [id, prior && ref === 'R1' ? 'R101' : ref, x, y, rotation]).sort(([a], [b]) => a.localeCompare(b))
    const otherSheetsAfter = (await files(fixture)).filter(([file]) => file.endsWith('.esch2') && !file.endsWith('\\P1.esch2'))
    evidence.independent = { samePinMembership: JSON.stringify(after.nets) === JSON.stringify(before.nets),
      sameNativeIdsAndPlacement: JSON.stringify(partsById(after.parts)) === JSON.stringify(partsById(before.parts,true)),
      otherSheetsUnchanged: JSON.stringify(otherSheetsBefore) === JSON.stringify(otherSheetsAfter),
      scriptUnchanged: digest(await readFile(join(workspace,scriptPath))) === evidence.scriptDigest,
      savedFileChanged: before.savedDigest !== after.savedDigest }
    evidence.status = evidence.done && evidence.preparedScriptUsed && evidence.toolCalls[0]?.[1] === 'get_target' &&
      evidence.receipts.some(receipt => receipt.saved && receipt.verified) && Object.values(evidence.independent).every(Boolean) &&
      (policy === 'archive' ? evidence.profile.archived.length > 0 : evidence.profile.archived.length === 0) ? 'verified' : 'not_verified'
    evidence.stage = 'finished'
  } catch (error) {
    evidence.error = error.message
    if (server && !evidence.profile) try { evidence.profile = readProfile(server.db) } catch { /* No model call was recorded. */ }
  } finally {
    await server?.stop()
    await rm(join(root,'Boardx','auth.json'), { force: true })
    await rm(join(root,'Boardx','model-providers.json'), { force: true })
  }
}

try {
  for (const arm of arms) await prepareArm(arm)
  if (flag === '--live' && arms.every(({ evidence }) => evidence.status === 'preflight_passed')) {
    for (const arm of arms.slice(1)) {
      assert.equal(arm.evidence.scriptDigest, arms[0].evidence.scriptDigest, 'Pair script digests differ')
      assert.deepEqual(arm.before.nets, arms[0].before.nets, 'Pair network baselines differ')
      assert.equal(arm.before.savedDigest, arms[0].before.savedDigest, 'Pair saved page baselines differ')
    }
    const config = await readModelConfig()
    for (const arm of arms) await runArm(arm, config)
  } else if (flag === '--live') console.log('PAIR_PREFLIGHT_FAILED: no model requests sent')
} finally {
  for (const { fixtureProject, root, evidence } of arms) {
    try {
      for (const { sessionId } of await ownSessions(fixtureProject).catch(error => {
        if (error.code === 'ENOENT') return []
        throw error
      })) await native(['session','close','--session',sessionId,'--destroy','true'])
    } catch (error) { evidence.cleanup = error.message }
    await writeFile(join(root,'result.json'), JSON.stringify(evidence,null,2))
    console.log('RESULT', JSON.stringify(evidence))
  }
}
const results = arms.map(({ evidence }) => evidence)
assert.deepEqual(await files(template), original, 'Source fixture changed')
console.log('SOURCE_FIXTURE_UNCHANGED', original.length)
if (results.length === 2 && results.every(result => result.profile?.result.length && result.profile.result.every(call => call.usageSource === 'provider'))) {
  console.log('PAIR', JSON.stringify(results.map(result => ({ policy: result.policy, status: result.status, requests: result.profile.result.length,
    initialBytes: result.profile.result[0]?.bytes ?? null, peakBytes: Math.max(0, ...result.profile.result.map(call => call.bytes ?? 0)),
    input: result.profile.result.reduce((total, { usage }) => total + usage.input + usage.cacheRead + usage.cacheWrite, 0),
    cached: result.profile.result.reduce((total, { usage }) => total + usage.cacheRead, 0),
    output: result.profile.result.reduce((total, { usage }) => total + usage.output, 0), wallMs: result.taskWallMs,
  }))))
}
const requiredStatus = flag === '--preflight' ? 'preflight_passed' : 'verified'
if (results.some(result => result.status !== requiredStatus)) process.exitCode = 1
