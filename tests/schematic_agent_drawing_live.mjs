// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { edaDocumentTabStateScript } from '../apps/pi-runtime/src/easyeda-document-state.ts'
import { createSchematicImageResult, schematicImageScript } from '../apps/pi-runtime/src/easyeda-schematic-image.ts'
import { compareJlcSchematicMembership, parseProtel2, verifyExactSchematicNetworks } from '../apps/pi-runtime/src/schematic-netlist.ts'

// Opt-in live experiment. Uses the configured Boardx model and a new local EDA test project.
assert.equal(process.platform, 'win32', 'This experiment needs Windows and 嘉立创 EDA Pro')
const repo = fileURLToPath(new URL('..', import.meta.url))
const runtime = join(repo, 'apps', 'pi-runtime')
const temp = join(process.env.LOCALAPPDATA, 'Temp', 'opencode')
const variant = process.argv[2] ?? ''
assert.match(variant, /^[ABC]$/, 'Select an experiment: A, B, or C')
await mkdir(temp, { recursive: true })
const work = await mkdtemp(join(temp, `boardx-drawing-${variant}-`))
const cli = process.env.BOARDX_JLCEDA_CLI || join(process.env.ProgramFiles, 'lceda-pro', 'lceda-pro.exe')
const name = `DrawingLab-${variant}-${randomUUID().slice(0, 7)}`
const originalConfig = join(process.env.LOCALAPPDATA, 'Boardx')
function call(args, input, timeout = 50_000) {
  const result = spawnSync(cli, args, { input, encoding: 'utf8', windowsHide: true, timeout })
  if (result.error || result.status !== 0) throw result.error ?? Error(result.stderr || result.stdout)
  const payload = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')))
  if (!payload.ok) throw Error(JSON.stringify(payload.error))
  return payload.value
}
let child, session, fixture
try {
  const settings = JSON.parse(await readFile(join(originalConfig, 'model-providers.json'), 'utf8'))
  assert.ok(settings.activeProviderId && settings.activeModelId)
  const provider = settings.providers.find(entry => entry.id === settings.activeProviderId)
  assert.ok(provider?.models.some(model => model.id === settings.activeModelId))
  const registry = spawnSync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { encoding: 'utf8', windowsHide: true })
  assert.match(registry.stdout, /ProxyEnable\s+REG_DWORD\s+0x1\b/i)
  const configured = registry.stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)?.[1].trim()
  assert.match(configured, /^(?:localhost|127\.0\.0\.1):\d+$/)
  const systemProxyUrl = `http://${configured}`
  assert.ok(settings.useSystemProxy && new URL(settings.systemProxyUrl).origin === new URL(systemProxyUrl).origin)
  const proxy = systemProxyUrl.replace('://localhost:', '://127.0.0.1:')
  const proxyPort = new URL(proxy).port
  const stored = JSON.parse(await readFile(join(originalConfig, 'auth.json'), 'utf8'))
  assert.ok(stored[provider.id]?.key, 'The active Boardx provider must have its credential stored locally')
  const config = join(work, 'Boardx')
  await mkdir(config)
  const agentWorkspace = join(work, 'workspace')
  await mkdir(join(agentWorkspace, 'scripts', 'schematic'), { recursive: true })
  await writeFile(join(config, 'model-providers.json'), JSON.stringify({ ...settings, providers: [provider], useSystemProxy: true, systemProxyUrl: proxy }))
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
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  child = spawn(process.execPath, ['--require', guardPath, '--import', 'tsx', 'src/server.ts'], {
    cwd: runtime, windowsHide: true,
    env: { ...process.env, LOCALAPPDATA: work, AGENT_WORKSPACE: agentWorkspace, PI_CODING_AGENT_DIR: join(work, 'agent'),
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
    const timer = setTimeout(() => reject(Error('Isolated Pi Runtime startup deadline')), 35_000)
    child.stdout.setEncoding('utf8').on('data', chunk => { if (chunk.includes('Pi Runtime listening on')) { clearTimeout(timer); resolve() } })
    child.on('exit', (code) => { clearTimeout(timer); reject(Error(`Runtime exited (${code}): ${bootErrors}`)) })
    child.on('error', reject)
  })
  console.log('Current Boardx model:', settings.activeModelId, provider.api, 'isolated runtime:', port)

  const template = process.argv[3] && resolve(process.argv[3])
  if (template) {
    const oldName = basename(template)
    assert.match(oldName, /^DrawingLab-[ABC]-[a-f0-9]+$/)
    const oldManifest = `${oldName}.eprj3`
    const manifest = JSON.parse(await readFile(join(template, oldManifest), 'utf8'))
    assert.equal(manifest.name, oldName)
    assert.equal(manifest.content, 'Disposable Boardx LLM acceptance')
    const dir = join(work, name)
    await cp(template, dir, { recursive: true, errorOnExist: true, force: false })
    await rm(join(dir, oldManifest))
    await writeFile(join(dir, `${name}.eprj3`), JSON.stringify({ ...manifest, name }, null, 2))
    session = call(['open', '--path', join(dir, `${name}.eprj3`), '--headless', '--mode', 'offline']).sessionId
  } else {
    session = call(['open', '--headless', 'false', '--mode', 'offline']).sessionId
  }
  const invoke = (source, ms = 20_000) => call(['invoke', '--session', session, '--code-file', '-', '--timeout', String(ms)], source, ms + 8000)
  if (template) {
    const expected = createHash('sha256').update(join(work, name)).digest('hex')
    for (let attempt = 0; attempt < 5 && !fixture; attempt++) {
      const project = invoke('return (await eda.dmt_Project.getCurrentProjectInfo()) ?? null;', 12_000)
      if (project?.uuid) {
        assert.equal(project.uuid, expected, 'Opened renderer is not the fresh fixture copy')
        fixture = { p: project.uuid, root: work }
      }
    }
    assert.ok(fixture, 'Fresh offline project did not open')
  } else fixture = invoke(`const name=${JSON.stringify(name)};
if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid) throw Error('not isolated');
const p=await eda.dmt_Project.createProject(name,name,undefined,undefined,'Disposable Boardx LLM acceptance',undefined,'eprj3');
if(!p||!await eda.dmt_Project.openProject(p)||!await eda.dmt_Project.waitForReady(p,15000))throw Error('fixture not ready');
if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==p)throw Error('wrong project');
return {p, root:(await eda.sys_FileSystem.getProjectsPaths())[0]};`, 60_000)
  console.log('Created blank fixture', name, fixture.p)
  fixture.targets = invoke(`const p=${JSON.stringify(fixture.p)};
if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==p)throw Error('wrong project');
let pages=await eda.dmt_Schematic.getAllSchematicPagesInfo();
if(!pages?.length){const schematic=await eda.dmt_Schematic.createSchematic();pages=(await eda.dmt_Schematic.getSchematicInfo(schematic)).page;}
const a=pages?.[0];
if(!a)throw Error('missing default fixture page');
const s=await eda.dmt_Schematic.getSchematicInfo(a.parentSchematicUuid);
const v=${JSON.stringify(variant)};
const targets=[{id:a.uuid,name:a.name,schematic:s.name}];
async function addPage(schematic,title){
 if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==p)throw Error('wrong project before page creation');
 const id=pages.find(page=>page.parentSchematicUuid===schematic.uuid&&page.name==='P2')?.uuid
     ??await eda.dmt_Schematic.createSchematicPage(schematic.uuid);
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
const tab=await eda.dmt_EditorControl.openDocument(a.uuid);
if(!tab||!await eda.dmt_EditorControl.activateDocument(tab)||!await eda.dmt_EditorControl.waitForDocumentReady(tab,8000))throw Error('fixture pages not ready');
if(!(await eda.sch_SourceDocument.waitForPersistReady({projectId:p,timeoutMs:6000})).ok)throw Error('fixture not persisted');
return targets;`, 45_000)
  await writeFile(join(work, 'fixture.json'), JSON.stringify({ ...fixture, name, proxyConfigured: true }, null, 2))
  console.log('Isolated EDA fixture:', name, JSON.stringify(fixture.targets))
  const pageFile = i => join(fixture.root, name, 'sch', fixture.targets[i].schematic, `${fixture.targets[i].name}.esch2`)
  const original = await Promise.all(fixture.targets.map((_, i) => readFile(pageFile(i))))
  assert.ok(original.every(bytes => !/^\{"type":"WIRE"/m.test(bytes.toString('utf8'))), 'Fixture has pre-existing sheet wiring')
  const guard = i => `if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==${JSON.stringify(fixture.p)}||(await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==${JSON.stringify(fixture.targets[i].id)})throw Error('wrong fixture focus');`
  if (variant === 'B') {
    assert.equal(invoke(guard(0) + `return Boolean(await eda.sch_PrimitiveText.create(250,250,'Human unsaved acceptance draft'));`), true)
    assert.deepEqual(await readFile(pageFile(0)), original[0])
  }
  const draftCreatedAt = variant === 'B' ? new Date().toISOString() : undefined

  const conversationId = randomUUID()
  async function task(prompt, label) {
    const events = []
    const replyId = randomUUID()
    const projectId = process.env.BOARDX_CONTEXT_PROFILE === '1' || process.env.BOARDX_CONTEXT_POLICY ? conversationId : undefined
    const response = await fetch(`http://127.0.0.1:${port}/api/tasks/stream`, { method: 'POST', headers: {'content-type':'application/json'},
      signal: AbortSignal.timeout(1_200_000), body: JSON.stringify({ prompt, projectId, conversationId, replyId, workspacePath: agentWorkspace, edaProjectUuid: fixture.p, edaOffline: false }) })
    assert.ok(response.ok, `Local chat HTTP ${response.status}`)
    const processLine = line => {
      if (!line.trim()) return
      const event = JSON.parse(line)
      events.push({ ...event, labReceivedAt: new Date().toISOString() })
      if (['tool_start','tool_end'].includes(event.type)) {
        const activity = event.activity
        const receipt = activity.sheetReceipt
        const result = receipt ? {
          id: receipt.id, target: receipt.target, saved: receipt.saved, pending: receipt.pendingVerification, verified: receipt.verified,
        } : undefined
        const error = activity.sheetError ?? (activity.status === 'failed' ? activity.modelResult?.slice(0, 320) : undefined)
        console.log(label, event.type, activity.name, activity.args?.action ?? '', activity.status, result ?? '', error ?? '')
      }
      if (event.type === 'error') console.log(label, 'error event', String(event.error ?? event.message ?? '').slice(0, 450))
      if (event.type === 'user_question') throw Error(`The model asked for user input: ${JSON.stringify(event.request?.questions?.map(item => item.title))}`)
    }
    let buffer = ''
    try {
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) processLine(line)
      }
      processLine(buffer)
    } finally {
      await writeFile(join(work, `${label}.ndjson`), events.map(event => JSON.stringify(event)).join('\n') + '\n')
    }
    const done = events.find(event => event.type === 'done')
    assert.ok(done, `${label} has no successful chat completion`)
    console.log(label, 'assistant:', done.text.slice(0, 1400))
    return events
  }
  const cases = await readFile(join(repo, 'tests/fixtures/schematic-agent-drawing.md'), 'utf8')
  const prompt = cases.split(new RegExp(`^## ${variant}：.*$`, 'm'))[1].split(/^## /m)[0].trim().replace(/\{\{(aux|indicator|receive)\}\}/g, (_, key) => {
    const page = fixture.targets[key === 'indicator' ? 2 : 1]
    return `${page.schematic} / ${page.name}`
  })
  const message = `当前聊天绑定的是隔离测试工程 ${name}。本题授权实际操作这个测试工程，无须再确认。\n\n${prompt}`
  await writeFile(join(work, 'prompt.md'), message)
  let drawing = []
  try { drawing = await task(message, 'draw') } catch (error) {
    console.error('Agent turn:', error.message)
    drawing = (await readFile(join(work, 'draw.ndjson'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    process.exitCode = 1
  }
  assert.ok(proxyConnections > 0, 'Must observe the Windows system proxy connection')
  const changed = await Promise.all(fixture.targets.map(async (_, i) => !(await readFile(pageFile(i))).equals(original[i])))
  const updatedAt = await Promise.all(fixture.targets.map(async (_, i) => (await stat(pageFile(i))).mtime.toISOString()))
  const focus = invoke('return (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid;')
  const draft = variant !== 'B' || (focus === fixture.targets[0].id && invoke(guard(0) + `
const active=await eda.dmt_SelectControl.getCurrentDocumentInfo();
const root=await eda.dmt_EditorControl.getSplitScreenTree();
const find=node=>node.tabs?.find(tab=>tab.tabId===active.tabId||tab.tabId.split('@')[0]===active.uuid)||(node.children??[]).map(find).find(Boolean);
return {dirty:find(root)?.isUnSaved===true,marker:(await eda.sch_PrimitiveText.getAll()).some(t=>t.getState_Content()==='Human unsaved acceptance draft')};`))
  const collaboration = { changed, updatedAt, focus, draft, draftCreatedAt, proxyConnections }
  console.log('Before reviewer opens pages:', JSON.stringify(collaboration))
  await writeFile(join(work, 'collaboration.json'), JSON.stringify(collaboration, null, 2))
  if (variant === 'B') {
    if (changed[0] || focus !== fixture.targets[0].id || !draft?.dirty || !draft?.marker) {
      console.error('Draft-preservation assertion failed; see the capture before reviewer actions.')
      process.exitCode = 1
    }
    // Deliberate fixture-user action after the autonomous drafting turn.
    if (draft?.dirty && draft.marker) assert.equal(invoke(guard(0) + 'return await eda.sch_Document.save();'), true)
  }
  const receipts = drawing.filter(event => event.type === 'tool_end').map(event => event.activity.sheetReceipt).filter(Boolean)
  if (fixture.targets.some((page, i) => (variant !== 'B' || i !== 0)
    && (!changed[i] || !receipts.some(receipt => receipt.saved && receipt.target.sheetId === page.id)))) {
    console.error('At least one requested page has no confirmed saved write.')
    process.exitCode = 1
  }
  for (const [i, page] of fixture.targets.entries()) {
    if (!changed[i] || (variant === 'B' && i === 0)) continue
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
return {components,wires,drc,protel:await protel.text(),jlc};`, 45_000)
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
    } else {
      contract = { LINK_IN: ['J31.1', 'R31.1'], LINK_SIG: ['R31.2', 'R32.1'], LINK_OUT: ['R32.2', 'J32.1'], LINK_RET: ['J31.2', 'J32.2'] }
    }
    const expected = Object.entries(contract).map(([name, pins]) => ({ name, pins: pins.map(pin => {
      const [designator, pinNumber] = pin.split('.')
      return { designator, pinNumber }
    }) }))
    const electrical = verifyExactSchematicNetworks(parsed, expected, true)
    const categories = Array.isArray(data.drc) ? data.drc.reduce((counts, issue) => ({ ...counts, [issue.type]: (counts[issue.type] ?? 0) + 1 }), {}) : null
    const review = { members, independent, electrical, drcCounts: categories }
    await writeFile(join(work, `${basename}.json`), JSON.stringify({ ...data, ...review }, null, 2))
    console.log('Native audit', basename, JSON.stringify({ components: data.components.length, wires: data.wires.length, members, dual: independent.matched, electrical: electrical.status, drc: categories }))
    if (electrical.status !== 'passed' || !independent.matched || !categories || categories.error || categories.fatalError) process.exitCode = 1
    if (data.components.length) {
      try {
        const image = invoke(schematicImageScript(target, true), 45_000)
        const bytes = Buffer.from(image.png.data, 'base64')
        await writeFile(join(work, `${basename}.png`), image.png.method === 8 ? inflateRawSync(bytes) : bytes)
        const crop = createSchematicImageResult(image, target, { designators: data.components.map(c => c.ref) })
        await writeFile(join(work, `${basename}-crop.png`), Buffer.from(crop.content[1].data, 'base64'))
      } catch (error) { console.error('Native image', basename, error.message); process.exitCode = 1 }
    }
    if (i > 0 && receipts.some(receipt => receipt.target.sheetId === page.id && receipt.pendingVerification)) {
      try {
        const followUp = await task(`实验员现在已处理夹具草稿并切到 ${page.schematic} / ${page.name}。请仅补核验这张图已有的后台回执、网表和原生图。不要添加、编辑、移动、撤回或重放任何图元，只报告实测。`, `verify-${i}`)
        const verified = followUp.some(event => event.type === 'tool_end' && event.activity.args?.action === 'verify_background'
          && event.activity.sheetReceipt?.target.sheetId === page.id && event.activity.sheetReceipt.verified)
        if (!verified) {
          console.error('Background receipt still unverified:', basename)
          process.exitCode = 1
        }
      }
      catch (error) { console.error('Agent verify turn:', error.message); process.exitCode = 1 }
    }
  }
} finally {
  if (child && child.exitCode === null) {
    const exited = once(child, 'exit')
    child.kill()
    await exited
  }
  await rm(join(work, 'Boardx', 'auth.json'), { force: true })
  await rm(join(work, 'Boardx', 'model-providers.json'), { force: true })
  if (session) call(['session','close','--session',session,'--destroy','true'])
  if (fixture) {
    const fixturePath = join(fixture.root, name)
    const manifest = JSON.parse(await readFile(join(fixturePath, `${name}.eprj3`), 'utf8'))
    assert.equal(manifest.name, name)
    if (fixture.root !== work) await rename(fixturePath, join(work, name)).catch(error => console.log('Could not archive isolated EDA project:', error.code))
  }
  console.log('Evidence directory:', work)
}
