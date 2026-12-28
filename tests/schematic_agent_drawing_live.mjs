// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { edaDocumentTabStateScript } from '../apps/pi-runtime/src/easyeda-document-state.ts'
import { wirePaths } from '../apps/pi-runtime/src/easyeda-schematic.ts'
import { createSchematicImageResult, schematicImageScript } from '../apps/pi-runtime/src/easyeda-schematic-image.ts'
import { compareJlcSchematicMembership, parseProtel2, verifyExactSchematicNetworks } from '../apps/pi-runtime/src/schematic-netlist.ts'
import { addedSchematicPrimitives, compareSavedSheetToCanvas } from '../apps/pi-runtime/src/schematic-source-diff.ts'
import { hasThreeWayJunction } from '../apps/pi-runtime/src/sch-dev/experiment.mjs'
import { TraceStore } from '../apps/pi-runtime/src/sch-dev/store.mjs'

// Opt-in live experiment. Uses the configured Boardx model and a new local EDA test project.
assert.equal(process.platform, 'win32', 'This experiment needs Windows and 嘉立创 EDA Pro')
const repo = fileURLToPath(new URL('..', import.meta.url))
const runtime = join(process.env.BOARDX_SCH_EXPERIMENT_CHECKOUT || repo, 'apps', 'pi-runtime')
const temp = join(process.env.LOCALAPPDATA, 'Temp', 'opencode')
const variant = process.argv[2] ?? ''
const experimentTurnMs = Math.min(1_200_000, Math.max(1000, Number(process.env.BOARDX_SCH_EXPERIMENT_MAX_TURN_MS) || 1_200_000))
const experimentDeadline = Number(process.env.BOARDX_SCH_EXPERIMENT_END_MS) || Infinity
const startupMs = Math.min(120_000, Math.max(1000, Number(process.env.BOARDX_SCH_EXPERIMENT_STARTUP_MS) || 90_000))
const modelRole = process.env.BOARDX_SCH_EXPERIMENT_MODEL_ROLE || 'active'
const ownedSession = process.env.BOARDX_SCH_BENCH_OWNED_SESSION === '1'
const priorDrafts = process.env.BOARDX_SCH_BENCH_PRIOR_DRAFTS
const priorOpen = process.env.BOARDX_SCH_BENCH_PRIOR_OPEN
const preparedCaseC = process.env.BOARDX_SCH_BENCH_PREPARED_C
const priorFeedback = process.env.BOARDX_SCH_BENCH_PRIOR_FEEDBACK
assert.ok(['active', 'fast', 'quality'].includes(modelRole), 'Choose active, fast, or quality for BOARDX_SCH_EXPERIMENT_MODEL_ROLE')
assert.match(variant, /^[ABCD]$/, 'Select an experiment: A, B, C, or D')
await mkdir(temp, { recursive: true })
const work = await mkdtemp(join(temp, `boardx-drawing-${variant}-`))
const cli = process.env.BOARDX_JLCEDA_CLI || join(process.env.ProgramFiles, 'lceda-pro', 'lceda-pro.exe')
let name = `DrawingLab-${variant}-${randomUUID().slice(0, 7)}`
const originalConfig = join(process.env.LOCALAPPDATA, 'Boardx')
const scopeFile = join(work, 'owned-session.json')
const fixtureCliTiming = []
function call(args, input, timeout = 50_000) {
  const phase = args[0] === 'session' || args[0] === 'mode' ? `${args[0]} ${args[1]}` : args[0]
  const started = performance.now()
  let status = 'ok'
  try {
    const result = spawnSync(cli, args, { input, encoding: 'utf8', windowsHide: true, timeout })
    if (result.error || result.status !== 0) throw result.error ?? Error(result.stderr || result.stdout)
    const payload = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')))
    if (!payload.ok) throw Error(JSON.stringify(payload.error))
    return payload.value
  } catch (error) {
    status = error.code === 'ETIMEDOUT' || /REQUEST_TIMEOUT/.test(error.message) ? 'timeout'
      : /BRIDGE_NOT_READY/.test(error.message) ? 'bridge_not_ready' : 'error'
    throw error
  } finally {
    const entry = { phase, status, durationMs: Math.round(performance.now() - started) }
    fixtureCliTiming.push(entry)
    if (['open', 'session list', 'mode query'].includes(phase)) console.log('Fixture CLI timing:', JSON.stringify(entry))
  }
}
let child, session, fixture
const recordedRuns = []
const diagnosticRoot = join(work, 'sch-dev')
const diagnosticProject = randomUUID()
const experimentId = process.env.BOARDX_SCH_EXPERIMENT_ID || (Number.isFinite(experimentDeadline) ? randomUUID() : '')
try {
  const settings = JSON.parse(await readFile(join(originalConfig, 'model-providers.json'), 'utf8'))
  const modelOverride = process.env.BOARDX_SCH_EXPERIMENT_MODEL_ID
  const enableImages = process.env.BOARDX_SCH_EXPERIMENT_ENABLE_IMAGES === '1'
  assert.ok(!modelOverride || modelRole === 'active', 'An explicit model ID must use the active provider')
  assert.ok(!enableImages || modelOverride, 'An image capability override requires an explicit experimental model ID')
  const selection = modelRole === 'active' ? { providerId: settings.activeProviderId, modelId: modelOverride || settings.activeModelId }
    : settings.designModelPools?.[modelRole]
  assert.ok(selection?.providerId && selection.modelId, `Configure the Boardx ${modelRole} model before running this experiment`)
  const provider = settings.providers.find(entry => entry.id === selection.providerId)
  const configuredModel = provider?.models.find(model => model.id === selection.modelId)
  assert.ok(configuredModel, `The configured ${modelRole} model is unavailable`)
  const model = enableImages ? { ...configuredModel, supportsImages: true } : configuredModel
  const isolatedProvider = enableImages ? { ...provider, models: provider.models.map(entry => entry.id === model.id ? model : entry) } : provider
  const registry = spawnSync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { encoding: 'utf8', windowsHide: true })
  assert.match(registry.stdout, /ProxyEnable\s+REG_DWORD\s+0x1\b/i)
  const configured = registry.stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)?.[1].trim()
  assert.match(configured, /^(?:localhost|127\.0\.0\.1):\d+$/)
  const systemProxyUrl = `http://${configured}`
  assert.ok(settings.useSystemProxy && new URL(settings.systemProxyUrl).origin === new URL(systemProxyUrl).origin)
  const proxy = systemProxyUrl.replace('://localhost:', '://127.0.0.1:')
  const proxyPort = new URL(proxy).port
  const stored = JSON.parse(await readFile(join(originalConfig, 'auth.json'), 'utf8'))
  assert.ok(stored[provider.id]?.key, 'The selected Boardx provider must have its credential stored locally')
  const config = join(work, 'Boardx')
  await mkdir(config)
  const agentWorkspace = join(work, 'workspace')
  await mkdir(join(agentWorkspace, 'scripts', 'schematic'), { recursive: true })
  let feedbackResume
  if (priorFeedback) {
    assert.ok(variant === 'D' && ownedSession && !priorDrafts && !priorOpen && !process.argv[3], 'Only resume feedback for an audited case D')
    const directory = await realpath(priorFeedback)
    assert.equal(resolve(directory, '..'), await realpath(temp))
    assert.match(basename(directory), /^boardx-drawing-D-/)
    const originalFixture = JSON.parse(await readFile(join(directory, 'fixture.json'), 'utf8'))
    assert.match(originalFixture.name, /^DrawingLab-D-[a-f0-9]+$/)
    assert.deepEqual(originalFixture.targets.map(({ schematic, name }) => [schematic, name]), [['Schematic1', 'P1']])
    const review = JSON.parse(await readFile(join(directory, 'Schematic1-P1.json'), 'utf8'))
    assert.deepEqual(review.target, { projectUuid: originalFixture.p, sheetId: originalFixture.targets[0].id })
    assert.ok(review.electrical.status === 'passed' && review.independent.matched && review.tapJunction)
    assert.deepEqual(review.drcCounts, {})
    assert.deepEqual(review.diskCanvasDifferences, [])
    assert.ok((await stat(join(directory, 'Schematic1-P1.png'))).size > 0)
    const events = (await readFile(join(directory, 'draw.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.ok(events.some(event => event.type === 'tool_end' && event.activity.sheetReceipt?.saved &&
      event.activity.sheetReceipt.verified && event.activity.sheetReceipt.target.projectUuid === originalFixture.p &&
      event.activity.sheetReceipt.target.sheetId === originalFixture.targets[0].id))
    const chats = join(directory, 'agent', 'boardx-chats')
    const names = (await readdir(chats, { withFileTypes: true })).filter(entry => entry.isFile() && /^[\da-f-]{36}\.jsonl$/i.test(entry.name))
    assert.equal(names.length, 1, 'Cannot identify the original Pi conversation')
    const newChats = join(work, 'agent', 'boardx-chats')
    await mkdir(newChats, { recursive: true })
    await cp(join(chats, names[0].name), join(newChats, names[0].name), { errorOnExist: true, force: false })
    feedbackResume = { directory, originalFixture, review, events, conversationId: basename(names[0].name, '.jsonl') }
    await writeFile(join(work, 'feedback-resume.json'), JSON.stringify({ prior: directory, conversationId: feedbackResume.conversationId,
      savedSha256: review.savedSha256 }, null, 2))
  }
  const draftNames = ['link_source_p1.py', 'link_receiver_p2.py']
  if (priorDrafts) {
    assert.equal(variant, 'C', 'Only case C has a defined draft-only resumption')
    const priorRun = await realpath(priorDrafts)
    assert.equal(resolve(priorRun, '..'), await realpath(temp), 'Use a prior disposable run')
    assert.match(basename(priorRun), /^boardx-drawing-C-/)
    const draftEvidence = []
    for (const file of draftNames) {
      const path = join('scripts', 'schematic', file)
      const source = await readFile(join(priorRun, 'workspace', path))
      await writeFile(join(agentWorkspace, path), source, { flag: 'wx' })
      draftEvidence.push({ file, sha256: createHash('sha256').update(source).digest('hex') })
    }
    await writeFile(join(work, 'prior-drafts.json'), JSON.stringify({ priorRun, files: draftEvidence }, null, 2))
  }
  await writeFile(join(config, 'model-providers.json'), JSON.stringify({ ...settings, providers: [isolatedProvider],
    activeProviderId: provider.id, activeModelId: model.id, useSystemProxy: true, systemProxyUrl: proxy }))
  await writeFile(join(config, 'auth.json'), JSON.stringify({ [provider.id]: stored[provider.id] }), { mode: 0o600 })
  const emptyMcp = join(work, 'mcp.json')
  await writeFile(emptyMcp, '{}')

  // Refuse any direct external TCP connection from the isolated runtime. The
  // configured Windows proxy remains the model transport's sole outbound path.
  const guardPath = join(work, 'socket-guard.cjs')
  await writeFile(guardPath, `const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const input = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof input === 'number' || input && typeof input === 'object' && !input.path) {
    const host = (typeof input === 'number' ? typeof args[1] === 'string' && args[1] : input.host) || 'localhost';
    const port = String(typeof input === 'number' ? input : input.port);
    if (!['localhost', '127.0.0.1', '::1'].includes(host)) throw Error('Direct external TCP denied by acceptance fixture');
    if (port === '${proxyPort}') console.error('[system-proxy connection]');
  }
  return connect.apply(this, args);
};`)
  const listener = createServer()
  // Fetch rejects some ephemeral ports allocated by Windows (e.g. 6566).
  for (let attempt = 1; ; attempt++) {
    const ready = once(listener, 'listening')
    listener.listen(randomInt(20_000, 45_000), '127.0.0.1')
    try { await ready; break } catch (error) {
      if (attempt === 8 || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error
    }
  }
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  const scopeHook = new URL('./fixtures/schematic-drawing-owned-session.mjs', import.meta.url).href
  child = spawn(process.execPath, ['--require', guardPath, '--import', 'tsx', ...(ownedSession ? ['--import', scopeHook] : []), 'src/server.ts'], {
    cwd: runtime, windowsHide: true,
    env: { ...process.env, LOCALAPPDATA: work, AGENT_WORKSPACE: agentWorkspace, PI_CODING_AGENT_DIR: join(work, 'agent'),
      BOARDX_EDA_SANDBOX_ROOT: join(work, 'eda-sandboxes'), BOARDX_JLCEDA_LIBRARY_DIR: join(work, 'libraries'),
      BOARDX_SCH_DEV: Number.isFinite(experimentDeadline) ? 'detail' : '0', BOARDX_SCH_DEV_ROOT: diagnosticRoot,
      BOARDX_SCH_EXPERIMENT_ID: experimentId,
      BOARDX_PYTHON_RUNTIME_DIR: '',
      BOARDX_DRAWING_OWNED_SESSION_FILE: ownedSession ? scopeFile : '',
      BOARDX_DRAWING_OWNED_CLI_MODULE: ownedSession ? pathToFileURL(join(runtime, 'src', 'easyeda-cli.ts')).href : '',
      PI_RUNTIME_PORT: String(port), PI_MCP_CONFIG: emptyMcp, PI_HTTP_PROXY: proxy, HTTP_PROXY: proxy, HTTPS_PROXY: proxy,
      NO_PROXY: 'localhost,127.0.0.1,::1', NODE_USE_ENV_PROXY: '1' },
  })
  let proxyConnections = 0
  let bootErrors = ''
  child.stderr.setEncoding('utf8').on('data', chunk => {
    proxyConnections += chunk.split('[system-proxy connection]').length - 1
    bootErrors = (bootErrors + chunk).slice(-3000)
  })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(`Isolated Pi Runtime startup deadline (${startupMs} ms)`)), startupMs)
    child.stdout.setEncoding('utf8').on('data', chunk => { if (chunk.includes('Pi Runtime listening on')) { clearTimeout(timer); resolve() } })
    child.on('exit', (code) => { clearTimeout(timer); reject(Error(`Runtime exited (${code}): ${bootErrors}`)) })
    child.on('error', reject)
  })
  console.log('Current Boardx model:', model.id, provider.api, modelRole, 'isolated runtime:', port)
  console.log('Experiment model:', JSON.stringify({ id: model.id, api: provider.api, role: modelRole,
    fingerprint: createHash('sha256').update(JSON.stringify([provider.baseUrl, provider.api, model])).digest('hex') }))

  const template = feedbackResume ? join(feedbackResume.directory, feedbackResume.originalFixture.name)
    : process.argv[3] && await realpath(resolve(process.argv[3]))
  const copiedProjectRenderer = process.env.BOARDX_SCH_BENCH_VISIBLE === '1' ? '--no-headless' : '--headless'
  if (ownedSession) assert.ok(template, 'Scope only an isolated project copy')
  if (priorOpen || feedbackResume) assert.equal(copiedProjectRenderer, '--headless', 'Recovery fixtures require the original renderer mode')
  let prepared
  let preparedPages
  let fixtureRoot = work
  if (feedbackResume) {
    fixtureRoot = feedbackResume.directory
    name = feedbackResume.originalFixture.name
  }
  if (priorOpen) {
    assert.ok(variant === 'C' && ownedSession, 'Only resume an owned case C fixture')
    fixtureRoot = await realpath(priorOpen)
    assert.equal(resolve(fixtureRoot, '..'), await realpath(temp))
    assert.match(basename(fixtureRoot), /^boardx-drawing-C-/)
    const prior = JSON.parse(await readFile(join(fixtureRoot, 'fixture-cli-timing.json'), 'utf8'))
    assert.equal(prior.ownedSession, true)
    assert.deepEqual(prior.commands.map(({ phase, status }) => phase === 'open' && ['timeout', 'error'].includes(status)), [true],
      'The prior attempt must have stopped at open, before any drawing')
    const copies = (await readdir(fixtureRoot, { withFileTypes: true })).filter(entry => entry.isDirectory() && /^DrawingLab-C-[a-f0-9]+$/.test(entry.name))
    assert.equal(copies.length, 1)
    name = copies[0].name
  }
  if (preparedCaseC) {
    assert.ok(variant === 'C' && ownedSession && template && !priorOpen && !priorDrafts && !priorFeedback,
      'A prepared renderer must use a separate owned case C copy and the blank template')
    fixtureRoot = await realpath(preparedCaseC)
    assert.equal(resolve(fixtureRoot, '..'), await realpath(temp))
    assert.match(basename(fixtureRoot), /^boardx-drawing-C-/)
    prepared = JSON.parse(await readFile(join(fixtureRoot, 'isolated-open.json'), 'utf8'))
    assert.equal(prepared.fixtureRoot, fixtureRoot)
    assert.match(prepared.name, /^DrawingLab-C-[a-f0-9]+$/)
    name = prepared.name
    assert.equal(prepared.manifest, join(fixtureRoot, name, `${name}.eprj3`))
    assert.ok(prepared.sessionId)
    const preflight = JSON.parse(await readFile(join(fixtureRoot, 'isolated-preflight.json'), 'utf8'))
    assert.equal(preflight.sessionId, prepared.sessionId)
    assert.equal(preflight.project, prepared.projectUuid)
    assert.equal(preflight.wroteContent, false)
    assert.deepEqual(preflight.pages.map(({ page }) => page), ['P2', 'P1'])
    assert.ok(preflight.pages.every(page => page.parts === 0 && page.wires === 0 && page.persisted === true && page.diskCanvasDifferences === 0))
    preparedPages = preflight.pages
  }
  if (template) {
    const oldName = basename(template)
    assert.match(oldName, /^DrawingLab-[ABCD]-[a-f0-9]+$/)
    const oldManifest = `${oldName}.eprj3`
    const manifest = JSON.parse(await readFile(join(template, oldManifest), 'utf8'))
    assert.equal(manifest.name, oldName)
    assert.equal(manifest.content, 'Disposable Boardx LLM acceptance')
    const templateEntries = await readdir(template, { recursive: true, withFileTypes: true })
    assert.ok(!templateEntries.some(entry => entry.isSymbolicLink()), 'Do not open fixtures containing linked files')
    const dir = join(fixtureRoot, name)
    const manifestPath = join(dir, `${name}.eprj3`)
    if (feedbackResume) {
      assert.equal(await realpath(dir), dir)
      const page = await readFile(join(dir, 'sch', 'Schematic1', 'P1.esch2'))
      assert.equal(createHash('sha256').update(page).digest('hex'), feedbackResume.review.savedSha256)
      await writeFile(join(work, 'feedback-before.esch2'), page)
      session = call(['open', '--path', manifestPath, copiedProjectRenderer, '--mode', 'offline']).sessionId
    } else if (priorOpen || prepared) {
      assert.equal(await realpath(dir), dir)
      const copyEntries = await readdir(dir, { recursive: true, withFileTypes: true })
      assert.ok(!copyEntries.some(entry => entry.isSymbolicLink()), 'Do not reattach to fixtures containing linked files')
      assert.deepEqual(JSON.parse(await readFile(manifestPath, 'utf8')), { ...manifest, name })
    } else {
      await cp(template, dir, { recursive: true, errorOnExist: true, force: false })
      await rm(join(dir, oldManifest))
      await writeFile(manifestPath, JSON.stringify({ ...manifest, name }, null, 2))
      session = call(['open', '--path', manifestPath, copiedProjectRenderer, '--mode', 'offline']).sessionId
    }
    if (ownedSession) {
      const inventory = call(['session', 'list'])
      const matching = inventory.filter(entry => entry.status === 'alive' && entry.path && resolve(entry.path) === resolve(manifestPath))
      assert.equal(matching.length, 1, 'The disposable copy must have exactly one live session')
      const [bound] = matching
      assert.equal(bound.origin, 'cli')
      assert.equal(bound.mode, 'OFFLINE')
      assert.equal(bound.headless, copiedProjectRenderer === '--headless')
      assert.ok(bound.sessionId)
      if (priorOpen) session = bound.sessionId
      else if (prepared) {
        assert.equal(bound.sessionId, prepared.sessionId)
        await writeFile(join(fixtureRoot, 'drawing-attempt.json'), JSON.stringify({ evidence: work }, null, 2), { flag: 'wx' })
        session = bound.sessionId
      } else assert.equal(bound.sessionId, session)
      await writeFile(scopeFile, JSON.stringify(bound, null, 2))
      console.log('Bound Runtime to owned offline renderer:', session)
    }
  } else {
    session = call(['open', '--headless', 'false', '--mode', 'offline']).sessionId
  }
  const invoke = (source, ms = 20_000) => call(['invoke', '--session', session, '--code-file', '-', '--timeout', String(ms)], source, ms + 8000)
  const sessionMode = call(['mode', 'query', '--session', session]).mode
  assert.equal(sessionMode, 'OFFLINE')
  if (template) {
    const expected = createHash('sha256').update(await realpath(join(fixtureRoot, name))).digest('hex')
    if (feedbackResume) assert.equal(expected, feedbackResume.originalFixture.p)
    if (prepared) assert.equal(expected, prepared.projectUuid)
    if (feedbackResume || (variant === 'C' && ownedSession)) {
      const reopened = invoke(`const expected=${JSON.stringify(expected)};
 const current=await eda.dmt_Project.getCurrentProjectInfo();
 if(current?.uuid && current.uuid!==expected)throw Error('Isolated renderer loaded an unexpected project');
 if(current?.uuid===expected)return {ready:true,projectUuid:current.uuid};
 const before=await eda.dmt_Project.getReadyState(expected);
 const opened=await eda.dmt_Project.openProject(expected);
 const ready=opened ? await eda.dmt_Project.waitForReady(expected,15000) : false;
 return {before,opened,ready,projectUuid:(await eda.dmt_Project.getCurrentProjectInfo())?.uuid ?? null};`, prepared ? 60_000 : 25_000)
      await writeFile(join(work, feedbackResume ? 'feedback-project-open.json' : 'fixture-project-open.json'), JSON.stringify(reopened, null, 2))
      assert.ok(reopened.ready && reopened.projectUuid === expected, 'Fixture is not ready in the isolated offline session')
      fixture = { p: reopened.projectUuid, root: fixtureRoot }
    }
    for (let attempt = 1; attempt <= 3 && !fixture; attempt++) {
      const budget = Math.min(35_000, experimentDeadline - Date.now() - 8000)
      if (budget < 1000) break
      let projectUuid
      try {
        projectUuid = call(['invoke', '--session', session, '--code',
          'return (await eda.dmt_Project.getCurrentProjectInfo())?.uuid ?? null;', '--timeout', String(budget)], undefined, budget + 8000)
      } catch (error) {
        // Renderer startup can exceed one probe deadline. Repeating this read
        // never resends a chart edit or switches the project.
        if (attempt === 3 || (error.code !== 'ETIMEDOUT' && !/REQUEST_TIMEOUT|BRIDGE_NOT_READY/.test(error.message))) throw error
        console.log(`Fixture project read timed out or was not ready (${attempt}/3).`)
      }
      if (!projectUuid) continue
      assert.equal(projectUuid, expected, 'Opened renderer is not the fresh fixture copy')
      fixture = { p: projectUuid, root: fixtureRoot }
    }
    assert.ok(fixture, 'Fresh offline project did not open')
  } else fixture = invoke(`const name=${JSON.stringify(name)};
if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid) throw Error('not isolated');
const p=await eda.dmt_Project.createProject(name,name,undefined,undefined,'Disposable Boardx LLM acceptance',undefined,'eprj3');
if(!p||!await eda.dmt_Project.openProject(p)||!await eda.dmt_Project.waitForReady(p,15000))throw Error('fixture not ready');
if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==p)throw Error('wrong project');
return {p, root:(await eda.sys_FileSystem.getProjectsPaths())[0]};`, 60_000)
  console.log(feedbackResume ? 'Reopened audited feedback fixture' : priorOpen || prepared ? 'Reattached blank fixture' : 'Created blank fixture', name, fixture.p)
  fixture.targets = invoke(`const p=${JSON.stringify(fixture.p)};
 const requireExisting=${Boolean(feedbackResume || template && variant === 'C')};
const v=${JSON.stringify(variant)};
if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==p)throw Error('wrong project');
let pages=await eda.dmt_Schematic.getAllSchematicPagesInfo();
if(!pages?.length&&!requireExisting){const schematic=await eda.dmt_Schematic.createSchematic();pages=(await eda.dmt_Schematic.getSchematicInfo(schematic)).page;}
const a=requireExisting?pages?.find(page=>page.name==='P1'):pages?.[0];
if(!a)throw Error('missing default fixture page');
const s=await eda.dmt_Schematic.getSchematicInfo(a.parentSchematicUuid);
const targets=[{id:a.uuid,name:a.name,schematic:s.name}];
async function addPage(schematic,title){
 if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==p)throw Error('wrong project before page creation');
 const existing=pages.find(page=>page.parentSchematicUuid===schematic.uuid&&page.name==='P2');
 const id=existing?.uuid??(requireExisting?undefined:await eda.dmt_Schematic.createSchematicPage(schematic.uuid));
 if(!id)throw Error('Could not allocate fixture page '+title);
 const page=await eda.dmt_Schematic.getSchematicPageInfo(id);
 if(!page?.name||page?.parentSchematicUuid!==schematic.uuid)throw Error('Failed fixture page '+title+': '+JSON.stringify(page));
 targets.push({id,name:page.name,schematic:schematic.name});
}
if(v==='B'){
 await addPage(s,'FilterAux');
 const schematics=await eda.dmt_Schematic.getAllSchematicsInfo();
 const next=schematics.find(item=>item.uuid!==s.uuid)??await eda.dmt_Schematic.getSchematicInfo(await eda.dmt_Schematic.createSchematic());
 if(!next||next.uuid===s.uuid)throw Error('Failed to find or create second schematic');
 await addPage(next,'Indicator');
}
if(v==='C')await addPage(s,'LinkRx');
 const active=${Boolean(prepared)}?await eda.dmt_SelectControl.getCurrentDocumentInfo():null;
 const tab=active?.uuid===a.uuid?active.tabId:await eda.dmt_EditorControl.openDocument(a.uuid);
 if(!tab||(active?.uuid!==a.uuid&&!await eda.dmt_EditorControl.activateDocument(tab))||!await eda.dmt_EditorControl.waitForDocumentReady(tab,8000))throw Error('fixture pages not ready');
if(!(await eda.sch_SourceDocument.waitForPersistReady({projectId:p,timeoutMs:6000})).ok)throw Error('fixture not persisted');
 return targets;`, prepared ? 65_000 : 45_000)
  await writeFile(join(work, 'fixture.json'), JSON.stringify({ ...fixture, name, proxyConfigured: true }, null, 2))
  console.log('Isolated EDA fixture:', name, JSON.stringify(fixture.targets))
  const pageFile = i => join(fixture.root, name, 'sch', fixture.targets[i].schematic, `${fixture.targets[i].name}.esch2`)
  const original = await Promise.all(fixture.targets.map((_, i) => readFile(pageFile(i))))
  if (priorOpen || prepared) {
    for (const [i, page] of fixture.targets.entries()) {
      assert.deepEqual(original[i], await readFile(join(template, 'sch', page.schematic, `${page.name}.esch2`)), 'The attached fixture must still match the blank template')
      if (preparedPages) {
        const preparedPage = preparedPages.find(row => row.page === page.name)
        assert.equal(preparedPage?.id, page.id)
        assert.equal(preparedPage.savedSha256, createHash('sha256').update(original[i]).digest('hex'))
      }
    }
  }
  if (feedbackResume) {
    assert.deepEqual(fixture.targets, feedbackResume.originalFixture.targets)
    assert.deepEqual(original[0], await readFile(join(work, 'feedback-before.esch2')))
  } else {
    assert.ok(original.every(bytes => !/^\{"type":"WIRE"/m.test(bytes.toString('utf8'))), 'Fixture has pre-existing sheet wiring')
  }
  const guard = i => `if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==${JSON.stringify(fixture.p)}||(await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==${JSON.stringify(fixture.targets[i].id)})throw Error('wrong fixture focus');`
  if (variant === 'C' || variant === 'D') {
    const gates = []
    const gateOrder = prepared ? [[0, fixture.targets[0]]] : Array.from(fixture.targets.entries())
    // Verify the receiving page first, so the last read-only gate already
    // proves the source page is active without another bridge invocation.
    if (variant === 'C') {
      assert.equal(fixture.targets.length, 2)
      assert.equal(new Set(fixture.targets.map(page => page.id)).size, 2)
      assert.equal(fixture.targets[0].schematic, fixture.targets[1].schematic)
      gateOrder.reverse()
    }
    for (const [i, page] of gateOrder) {
      const target = { projectUuid: fixture.p, documentId: page.id }
      const readiness = invoke(`${edaDocumentTabStateScript}
 const target=${JSON.stringify(target)};
 ${variant === 'C' ? `
 if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==target.projectUuid)throw Error('Read-only gate project mismatch');
 await assertEdaMaySwitchTabs();
  const active=await eda.dmt_SelectControl.getCurrentDocumentInfo();
  const readyTab=active?.uuid===target.documentId?active.tabId:await eda.dmt_EditorControl.openDocument(target.documentId);
  if(!readyTab||(active?.uuid!==target.documentId&&!await eda.dmt_EditorControl.activateDocument(readyTab))||!await eda.dmt_EditorControl.waitForDocumentReady(readyTab,8000))throw Error('Read-only gate page not ready');` : ''}
 ${guard(i)}
 const tab=await edaDocumentTabState(target);
const state=await eda.sch_SourceDocument.getPersistState({projectId:target.projectUuid});
const parts=(await eda.sch_PrimitiveComponent.getAll()).filter(part=>part.getState_ComponentType()==='part').length;
const wires=(await eda.sch_PrimitiveWire.getAll()).length;
const source=await eda.sys_FileManager.getDocumentSource();
 ${guard(i)}
 return {tab,parts,wires,source,persisted:state?.ok===true&&state.value?.isFolder===true&&state.value.pendingManifest===false&&
    Array.isArray(state.value.pendingDocs)&&state.value.pendingDocs.length===0&&!state.value.lastError};`, prepared ? 65_000 : 40_000)
      const { source, ...checked } = readiness
      assert.equal(typeof source, 'string')
      const changes = compareSavedSheetToCanvas(original[i], source, target.documentId)
      assert.deepEqual(await readFile(pageFile(i)), original[i])
      const gate = { target, page: `${page.schematic}/${page.name}`, sessionMode, renderer: template ? copiedProjectRenderer : 'visible', ...checked,
        diskCanvasDifferences: changes.length, savedSha256: createHash('sha256').update(original[i]).digest('hex') }
      gates.push(gate)
      await writeFile(join(work, 'read-only-gate.json'), JSON.stringify(variant === 'D' ? gate : gates, null, 2))
      assert.ok(checked.tab.active && ['clean', 'unmarked'].includes(checked.tab.state) && checked.persisted, JSON.stringify(gate))
      const expected = feedbackResume ? [feedbackResume.review.components.length, feedbackResume.review.wires.length, 0] : [0, 0, 0]
      assert.deepEqual([checked.parts, checked.wires, changes.length], expected, JSON.stringify(gate))
      console.log('Read-only gate passed:', JSON.stringify(gate))
    }
    if (variant === 'C') {
      assert.deepEqual(await Promise.all(fixture.targets.map((_, i) => readFile(pageFile(i)))), original)
    }
  }
  if (variant === 'B') {
    assert.equal(invoke(guard(0) + `return Boolean(await eda.sch_PrimitiveText.create(250,250,'Human unsaved acceptance draft'));`), true)
    assert.deepEqual(await readFile(pageFile(0)), original[0])
  }
  const draftCreatedAt = variant === 'B' ? new Date().toISOString() : undefined

  const conversationId = feedbackResume?.conversationId ?? randomUUID()
  const commands = `http://127.0.0.1:${port}/api/commands`
  async function declineFixtureCommands() {
    // The isolated scorer is the only UI client. Do not spend an entire model
    // turn waiting for desktop approval, and never execute a shell command.
    const deadline = Date.now() + 2000
    do {
      const response = await fetch(`${commands}/pending`, { signal: AbortSignal.timeout(1000) })
      assert.ok(response.ok, 'Could not read isolated command approvals')
      const { commands: pending } = await response.json()
      const scoped = pending.filter(request => resolve(request.workspacePath).toLowerCase() === agentWorkspace.toLowerCase())
      for (const request of scoped) {
        const answer = await fetch(`${commands}/${encodeURIComponent(request.id)}/resolve`, { method: 'POST', signal: AbortSignal.timeout(1000),
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'deny' }) })
        assert.ok(answer.ok, 'Could not deny the isolated command request')
        if ((await answer.json()).resolved) console.log('Fixture declined an interactive command request')
      }
      if (scoped.length) return
      await delay(50)
    } while (Date.now() < deadline)
  }
  async function task(prompt, label) {
    const timeout = Math.min(experimentTurnMs, experimentDeadline - Date.now())
    if (timeout <= 0) throw Error('Experiment model time budget exhausted')
    const events = []
    const started = performance.now()
    const replyId = randomUUID()
    let schRunTicket
    if (Number.isFinite(experimentDeadline)) {
      const bridge = await readFile(join(diagnosticRoot, `bridge-${port}.token`), 'utf8')
      const ticket = await fetch(`http://127.0.0.1:${port}/api/dev/sch/ticket`, { method: 'POST', signal: AbortSignal.timeout(3000),
        headers: { 'content-type': 'application/json', 'x-boardx-sch-token': bridge }, body: JSON.stringify({ project: diagnosticProject,
          conversation: conversationId, reply: replyId, workspace: agentWorkspace, target: fixture.p, mode: 'normal' }) })
      if (!ticket.ok) throw Error('Could not register the isolated experiment trace')
      schRunTicket = (await ticket.json()).ticket
    }
    const projectId = process.env.BOARDX_CONTEXT_PROFILE === '1' || process.env.BOARDX_CONTEXT_POLICY ? conversationId : undefined
    const response = await fetch(`http://127.0.0.1:${port}/api/tasks/stream`, { method: 'POST', headers: {'content-type':'application/json'},
      signal: AbortSignal.timeout(timeout), body: JSON.stringify({ prompt, projectId, conversationId, replyId, workspacePath: agentWorkspace, edaProjectUuid: fixture.p, edaOffline: false, schRunTicket }) })
    assert.ok(response.ok, `Local chat HTTP ${response.status}`)
    const processLine = async line => {
      if (!line.trim()) return
      const event = JSON.parse(line)
      events.push({ ...event, labReceivedAt: new Date().toISOString() })
      if (event.type === 'diagnostic_run') recordedRuns.push(event.runId)
      if (['tool_start','tool_end'].includes(event.type)) {
        const activity = event.activity
        const receipt = activity.sheetReceipt
        const result = receipt ? {
          id: receipt.id, target: receipt.target, saved: receipt.saved, pending: receipt.pendingVerification, verified: receipt.verified,
        } : undefined
        const error = activity.sheetError ?? (activity.status === 'failed' ? activity.modelResult?.slice(0, 320) : undefined)
        console.log(label, event.type, activity.name, JSON.stringify(activity.args?.action ?? ''), activity.status, result ?? '', JSON.stringify(error ?? ''))
        if (event.type === 'tool_start' && activity.kind === 'command') await declineFixtureCommands()
      }
      if (event.type === 'error') console.log(label, 'error event', JSON.stringify(String(event.error ?? event.message ?? '').slice(0, 450)))
      if (event.type === 'user_question') throw Error(`The model asked for user input: ${JSON.stringify(event.request?.questions?.map(item => item.title))}`)
    }
    let buffer = ''
    try {
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) await processLine(line)
      }
      await processLine(buffer)
    } finally {
      const durationMs = Math.round(performance.now() - started)
      await Promise.all([
        writeFile(join(work, `${label}.ndjson`), events.map(event => JSON.stringify(event)).join('\n') + '\n'),
        writeFile(join(work, `${label}-turn-timing.json`), JSON.stringify({ durationMs, timeoutMs: timeout,
          completed: events.some(event => event.type === 'done') }, null, 2)),
      ])
    }
    const done = events.find(event => event.type === 'done')
    assert.ok(done, `${label} has no successful chat completion`)
    console.log(label, 'assistant:', JSON.stringify(done.text.slice(0, 1400)))
    return events
  }
  const cases = await readFile(join(repo, 'tests/fixtures/schematic-agent-drawing.md'), 'utf8')
  const prompt = cases.split(new RegExp(`^## ${variant}：.*$`, 'm'))[1].split(/^## /m)[0].trim().replace(/\{\{(aux|indicator|receive)\}\}/g, (_, key) => {
    const page = fixture.targets[key === 'indicator' ? 2 : 1]
    return `${page.schematic} / ${page.name}`
  })
  const draftHandoff = priorDrafts ? `\n\n同题先前的一次模型运行已准备 scripts/schematic/${draftNames[0]} 与 scripts/schematic/${draftNames[1]}，但当时原生会话丢失，两页均未写入。当前已是新的、两页均验证为空的副本。请复用文件里的器件和布局，不必重复选件、查资料或规划。先读取两份草稿和获取目标，优先在活动 P1 执行草稿；核对保存后，用 P2 当前保存基线和 P1 的最新依赖基线执行 P2 草稿。若某写入结果不明，应回读后再处置。仍以题面指定的真实保存和核验为准。` : ''
  const message = `当前聊天绑定的是隔离测试工程 ${name}。本题授权实际操作这个测试工程，无须再确认。\n\n${prompt}${draftHandoff}`
  await writeFile(join(work, 'prompt.md'), message)
  let drawing = feedbackResume?.events ?? []
  if (!feedbackResume) {
    try { drawing = await task(message, 'draw') } catch (error) {
      console.error('Agent turn:', error.message)
      drawing = (await readFile(join(work, 'draw.ndjson'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      process.exitCode = 1
    }
    assert.ok(proxyConnections > 0, 'Must observe the Windows system proxy connection')
    if (!drawing.some(event => event.type === 'done')) console.log('Experiment gate: incomplete_turn')
  }
  const savedPages = await Promise.all(fixture.targets.map((_, i) => readFile(pageFile(i))))
  const changed = savedPages.map((bytes, i) => !bytes.equals(original[i]))
  const updatedAt = await Promise.all(fixture.targets.map(async (_, i) => (await stat(pageFile(i))).mtime.toISOString()))
  let focus
  try { focus = invoke('return (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid;') }
  catch (error) {
    await writeFile(join(work, 'collaboration.json'), JSON.stringify({ changed, updatedAt, proxyConnections, nativeReadbackError: error.message }, null, 2))
    throw error
  }
  const draft = variant !== 'B' || (focus === fixture.targets[0].id && invoke(guard(0) + `
const active=await eda.dmt_SelectControl.getCurrentDocumentInfo();
const root=await eda.dmt_EditorControl.getSplitScreenTree();
const find=node=>node.tabs?.find(tab=>tab.tabId===active.tabId||tab.tabId.split('@')[0]===active.uuid)||(node.children??[]).map(find).find(Boolean);
return {dirty:find(root)?.isUnSaved===true,marker:(await eda.sch_PrimitiveText.getAll()).some(t=>t.getState_Content()==='Human unsaved acceptance draft')};`))
  const collaboration = { changed, updatedAt, focus, draft, draftCreatedAt, proxyConnections }
  console.log('Before reviewer opens pages:', JSON.stringify(collaboration))
  await writeFile(join(work, 'collaboration.json'), JSON.stringify(collaboration, null, 2))
  if (!changed.some(Boolean) && !drawing.some(event => event.type === 'tool_start') && drawing.some(event => event.type === 'error'
      && String(event.error ?? event.message).includes('insufficient_user_quota'))) {
    console.log('Experiment prerequisite: provider_quota_unavailable')
    throw Error('The selected provider has no remaining quota for the experiment')
  }
  if (variant === 'B') {
    if (changed[0] || focus !== fixture.targets[0].id || !draft?.dirty || !draft?.marker) {
      console.log('Experiment gate: draft_not_preserved')
      console.error('Draft-preservation assertion failed; see the capture before reviewer actions.')
      process.exitCode = 1
    }
    // Deliberate fixture-user action after the autonomous drafting turn.
    if (draft?.dirty && draft.marker) assert.equal(invoke(guard(0) + 'return await eda.sch_Document.save();'), true)
  }
  const receipts = drawing.filter(event => event.type === 'tool_end').map(event => event.activity.sheetReceipt).filter(Boolean)
  if (fixture.targets.some((page, i) => (variant !== 'B' || i !== 0)
    && ((!feedbackResume && !changed[i]) || !receipts.some(receipt => receipt.saved && receipt.target.projectUuid === fixture.p && receipt.target.sheetId === page.id)))) {
    console.log('Experiment gate: no_confirmed_save')
    console.error('At least one requested page has no confirmed saved write.')
    process.exitCode = 1
  }
  for (const [i, page] of fixture.targets.entries()) {
    if ((!feedbackResume && !changed[i]) || (variant === 'B' && i === 0)) continue
    const target = { projectUuid: fixture.p, sheetId: page.id }
    const data = invoke(`
${edaDocumentTabStateScript}
if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==${JSON.stringify(fixture.p)})throw Error('Review target mismatch');
await assertEdaMaySwitchTabs();
const page=${JSON.stringify(page)};
const tab=await eda.dmt_EditorControl.openDocument(page.id);
if(!await eda.dmt_EditorControl.activateDocument(tab)||!await eda.dmt_EditorControl.waitForDocumentReady(tab,8000))throw Error('Review target not loaded');
${guard(i)}
const parts=await eda.sch_PrimitiveComponent.getAll();
const components=[];
for(const c of parts.filter(item=>item.getState_ComponentType()==='part')){
 const id=c.getState_PrimitiveId();
 const pins=await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id);
 components.push({ref:c.getState_Designator(),value:c.getState_OtherProperty()?.Value,x:c.getState_X(),y:c.getState_Y(),rotation:c.getState_Rotation(),pins:pins.map(p=>[p.getState_PinNumber(),p.getState_X(),p.getState_Y(),p.getState_PinName()])});
}
const wires=(await eda.sch_PrimitiveWire.getAll()).map(w=>({net:w.getState_Net(),line:w.getState_Line()}));
const drc=await eda.sch_Drc.check(true,false,true);
const protel=await eda.sch_ManufactureData.getNetlistFile('Boardx-Drawing-Lab','Protel2');
const jlc=await eda.sch_Netlist.getNetlist('JLCEDA');
const source=await eda.sys_FileManager.getDocumentSource();
${guard(i)}
return {components,wires,drc,protel:await protel.text(),jlc,source};`, 45_000)
    const parsed = parseProtel2(data.protel)
    const members = parsed.nets.map(net => [net.name, net.members.map(pin => `${pin.designator}.${pin.pinNumber}`).sort()])
    const independent = compareJlcSchematicMembership(parsed, data.jlc, fixture.p)
    const basename = `${page.schematic}-${page.name}`
    const part = ref => data.components.find(component => component.ref === ref)
    const capacitorPin = (ref, net) => members.find(([name]) => name === net)?.[1].find(pin => pin.startsWith(`${ref}.`))?.split('.')[1] === '2' ? '2' : '1'
    const rc = (input, output, resistor, capacitor, inNet, outNet) => {
      const signal = capacitorPin(capacitor, outNet)
      return { nets: { [inNet]: [`${input}.1`, `${resistor}.1`], [outNet]: [`${resistor}.2`, `${output}.1`, `${capacitor}.${signal}`] },
        ground: [`${input}.2`, `${output}.2`, `${capacitor}.${signal === '1' ? '2' : '1'}`] }
    }
    let contract
    if (variant === 'A') {
      const channelA = rc('J1', 'J2', 'R1', 'C1', 'IN_A', 'OUT_A')
      const channelB = rc('J3', 'J4', 'R2', 'C2', 'IN_B', 'OUT_B')
      contract = { ...channelA.nets, ...channelB.nets, GND: [...channelA.ground, ...channelB.ground] }
    } else if (variant === 'B' && i === 1) {
      const aux = rc('J11', 'J12', 'R11', 'C11', 'AUX_IN', 'AUX_OUT')
      contract = { ...aux.nets, AUX_GND: aux.ground }
    } else if (variant === 'B') {
      const diodePins = part('D21')?.pins ?? []
      const anode = diodePins.find(([, , , label]) => /^(A|Anode|\+)$/i.test(label))?.[0] ?? '?'
      const cathode = diodePins.find(([, , , label]) => /^(K|C|Cathode|-)$/i.test(label))?.[0] ?? '?'
      contract = { LED_IN: ['J21.1', 'R21.1'], LED_A: ['R21.2', `D21.${anode}`], LED_RET: [`D21.${cathode}`, 'J21.2'] }
    } else if (variant === 'D') {
      contract = { FEED: ['J41.1', 'R41.1'], TAP: ['R41.2', 'R42.1', 'R43.1'], LOAD: ['R42.2', 'J42.1'], RET: ['J41.2', 'J42.2', 'R43.2'] }
    } else {
      contract = { LINK_IN: ['J31.1', 'R31.1'], LINK_SIG: ['R31.2', 'R32.1'], LINK_OUT: ['R32.2', 'J32.1'], LINK_RET: ['J31.2', 'J32.2'] }
    }
    const expected = Object.entries(contract).map(([name, pins]) => ({ name, pins: pins.map(pin => {
      const [designator, pinNumber] = pin.split('.')
      return { designator, pinNumber }
    }) }))
    const electrical = verifyExactSchematicNetworks(parsed, expected, true)
    const categories = Array.isArray(data.drc) ? data.drc.reduce((counts, issue) => ({ ...counts, [issue.type]: (counts[issue.type] ?? 0) + 1 }), {}) : null
    let tapJunction
    if (variant === 'D') {
      const tapPins = [['R41', '2'], ['R42', '1'], ['R43', '1']].map(([ref, number]) =>
        part(ref)?.pins.find(([pin]) => String(pin) === number)?.slice(1, 3))
      tapJunction = tapPins.every(Boolean) && hasThreeWayJunction(data.wires.filter(wire => wire.net === 'TAP').flatMap(wire => wirePaths(wire.line)), tapPins)
      if (!tapJunction) {
        console.log('Experiment gate: tap_junction_missing')
        process.exitCode = 1
      }
    }
    const diskCanvasDifferences = compareSavedSheetToCanvas(savedPages[i], data.source, target.sheetId)
    const savedSha256 = createHash('sha256').update(savedPages[i]).digest('hex')
    const review = { target, members, independent, electrical, drcCounts: categories, tapJunction, savedSha256, diskCanvasDifferences }
    await writeFile(join(work, `${basename}.json`), JSON.stringify({ ...data, ...review }, null, 2))
    console.log('Native audit', basename, JSON.stringify({ components: data.components.length, wires: data.wires.length, members, dual: independent.matched, electrical: electrical.status, drc: categories, diskCanvasDifferences: diskCanvasDifferences.length }))
    if (electrical.status !== 'passed' || !independent.matched || !categories || categories.error || categories.fatalError || diskCanvasDifferences.length) process.exitCode = 1
    if (data.components.length) {
      try {
        const image = invoke(schematicImageScript(target, true), 45_000)
        const bytes = Buffer.from(image.png.data, 'base64')
        await writeFile(join(work, `${basename}.png`), image.png.method === 8 ? inflateRawSync(bytes) : bytes)
        const crop = createSchematicImageResult(image, target, { designators: data.components.map(c => c.ref) })
        await writeFile(join(work, `${basename}-crop.png`), Buffer.from(crop.content[1].data, 'base64'))
      } catch (error) { console.error('Native image', basename, error.message); process.exitCode = 1 }
    }
    if (variant === 'D' && !process.exitCode) {
      const before = await readFile(pageFile(i))
      assert.deepEqual(before, savedPages[i], 'The saved drawing must still match the independently reviewed version')
      const revision = bytes => createHash('sha256').update(bytes).digest('hex')
      await writeFile(join(work, 'feedback-before.esch2'), before)
      try {
        if (feedbackResume) await writeFile(join(feedbackResume.directory, 'feedback-attempt.json'), JSON.stringify({ evidence: work }, null, 2), { flag: 'wx' })
        const feedback = await task('我已看过刚保存的图。请在输出接口 J42 旁新增一处独立、容易读到的普通文字「TEST OUT」，保留所有原有图元、布局和连接。仅提交并核对此项改动。', 'feedback')
        assert.ok(proxyConnections > 0, 'Must observe the Windows system proxy connection')
        assert.ok(feedback.some(event => event.type === 'tool_end' && event.activity.sheetReceipt?.saved
          && event.activity.sheetReceipt.target.sheetId === page.id), 'No confirmed saved feedback edit')
        const saved = await readFile(pageFile(i))
        const additions = addedSchematicPrimitives(before, saved, page.id)
        assert.equal(additions.length, 1, 'Feedback must add exactly one ordinary text')
        assert.equal(additions[0].type, 'TEXT')
        const after = invoke(guard(i) + `
const text = (await eda.sch_PrimitiveText.getAll()).find(item=>item.getState_PrimitiveId()===${JSON.stringify(additions[0].id)});
const protel = await eda.sch_ManufactureData.getNetlistFile('Boardx-Drawing-Lab','Protel2');
const jlc = await eda.sch_Netlist.getNetlist('JLCEDA');
const drc = await eda.sch_Drc.check(true,false,true);
const source = await eda.sys_FileManager.getDocumentSource();
${guard(i)}
return { text: text?.getState_Content(), protel: await protel.text(), jlc, drc, source };`, 45_000)
        assert.equal(after.text, 'TEST OUT')
        const afterNetlist = parseProtel2(after.protel)
        const electrical = verifyExactSchematicNetworks(afterNetlist, expected, true)
        const independent = compareJlcSchematicMembership(afterNetlist, after.jlc, fixture.p)
        const diskCanvasDifferences = compareSavedSheetToCanvas(saved, after.source, page.id)
        assert.deepEqual(await readFile(pageFile(i)), saved)
        await writeFile(join(work, 'feedback-audit.json'), JSON.stringify({ ...after, additions, electrical, independent,
          diskCanvasDifferences, beforeSha256: revision(before), afterSha256: revision(saved) }, null, 2))
        assert.equal(electrical.status, 'passed')
        assert.ok(independent.matched)
        assert.ok(Array.isArray(after.drc) && !after.drc.some(issue => ['error', 'fatalError'].includes(issue.type)))
        assert.deepEqual(diskCanvasDifferences, [])
        const image = invoke(schematicImageScript(target, true), 45_000)
        const bytes = Buffer.from(image.png.data, 'base64')
        await writeFile(join(work, `${basename}-feedback.png`), image.png.method === 8 ? inflateRawSync(bytes) : bytes)
      } catch (error) {
        console.log('Experiment gate: feedback_edit_failed')
        console.error('Feedback audit:', error.message)
        process.exitCode = 1
      } finally {
        await writeFile(join(work, 'feedback-after.esch2'), await readFile(pageFile(i)))
      }
    }
    if (i > 0 && receipts.some(receipt => receipt.target.sheetId === page.id && receipt.pendingVerification)) {
      try {
        const followUp = await task(`实验员现在已处理夹具草稿并切到 ${page.schematic} / ${page.name}。请仅补核验这张图已有的后台回执、网表和原生图。不要添加、编辑、移动、撤回或重放任何图元，只报告实测。`, `verify-${i}`)
        const verified = followUp.some(event => event.type === 'tool_end' && event.activity.args?.action === 'verify_background'
          && event.activity.sheetReceipt?.target.sheetId === page.id && event.activity.sheetReceipt.verified)
          if (!verified) {
          console.log('Experiment gate: background_unverified')
          console.error('Background receipt still unverified:', basename)
          process.exitCode = 1
        }
      }
      catch (error) { console.error('Agent verify turn:', error.message); process.exitCode = 1 }
    }
  }
  if (variant === 'C') assert.deepEqual(await Promise.all(fixture.targets.map((_, i) => readFile(pageFile(i)))), savedPages, 'Independent audit must not change saved pages')
} finally {
  console.log('Evidence directory:', work)
  await writeFile(join(work, 'fixture-cli-timing.json'), JSON.stringify({ ownedSession, commands: fixtureCliTiming }, null, 2))
    .catch(error => { console.error('Could not save fixture CLI timings:', error.message); process.exitCode = 1 })
  if (recordedRuns.length) {
    try {
      const store = new TraceStore(diagnosticRoot, true)
      const requests = new Set()
      const results = new Map()
      const denied = new Set()
      try {
        const events = store.db.prepare("SELECT kind,request,meta FROM events WHERE run=? AND request IS NOT NULL AND kind IN ('model.request','model.result','run.budget_exhausted') ORDER BY seq")
        for (const run of recordedRuns) for (const row of events.all(run)) {
          if (row.kind === 'model.request') requests.add(row.request)
          if (row.kind === 'model.result') results.set(row.request, JSON.parse(row.meta).usage?.totalTokens ?? null)
          if (row.kind === 'run.budget_exhausted') denied.add(row.request)
        }
      } finally { store.close() }
      const usage = [...requests].map(request => results.get(request))
      const trace = { project: diagnosticProject, root: diagnosticRoot, runs: recordedRuns, modelCalls: usage.length,
        measuredCalls: usage.filter(Number.isFinite).length, budgetDeniedRequests: denied.size,
        tokens: usage.length && usage.every(Number.isFinite) ? usage.reduce((sum, value) => sum + value, 0) : null }
      await writeFile(join(work, 'experiment-trace.json'), JSON.stringify(trace, null, 2))
      console.log('Experiment diagnostics:', JSON.stringify(trace))
    } catch { console.log('Experiment diagnostics: unavailable') }
  }
  if (child && child.exitCode === null) {
    const exited = once(child, 'exit')
    child.kill()
    await exited
  }
  await rm(join(work, 'Boardx', 'auth.json'), { force: true })
  await rm(join(work, 'Boardx', 'model-providers.json'), { force: true })
  if (session) {
    try { call(['session','close','--session',session,'--destroy','true']) }
    catch (error) {
      if (!/SESSION_NOT_FOUND/.test(error.message)) throw error
      console.log('Isolated EDA session had already disappeared')
    }
  }
  if (fixture) {
    const fixturePath = join(fixture.root, name)
    const manifest = JSON.parse(await readFile(join(fixturePath, `${name}.eprj3`), 'utf8'))
    assert.equal(manifest.name, name)
    if (fixture.root !== work && !priorOpen && !priorFeedback && !preparedCaseC) await rename(fixturePath, join(work, name)).catch(error => console.log('Could not archive isolated EDA project:', error.code))
  }
}
