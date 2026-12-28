// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { cp, mkdtemp, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createSchematicTool, createSchematicWriteTool, sheetHistoryAction } from '../apps/pi-runtime/src/easyeda-schematic.ts'
import { compareJlcSchematicMembership, parseProtel2 } from '../apps/pi-runtime/src/schematic-netlist.ts'
import { createSchematicSdkTool } from '../apps/pi-runtime/src/schematic-sdk.ts'
import { compareSavedSheetToCanvas, savedPageBodyRevision } from '../apps/pi-runtime/src/schematic-source-diff.ts'
import { TraceRun } from '../apps/pi-runtime/src/sch-dev/capture.ts'
import { edaDocumentTabStateScript } from '../apps/pi-runtime/src/easyeda-document-state.ts'
import { reconnectConnectivity, reconnectEdit, reconnectMembership } from './fixtures/schematic-reconnect-contract.mjs'

// Opt-in on Windows with EDA Pro installed. An optional SDK fixture manifest is always copied before opening.
const cli = process.env.BOARDX_JLCEDA_CLI || join(process.env.ProgramFiles, 'lceda-pro', 'lceda-pro.exe')
const workspace = await mkdtemp(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'boardx-sdk-cases-'))
const template = process.argv[2] ? await realpath(process.argv[2]) : undefined
const name = template ? basename(template, '.eprj3') : `BoardxSDKCases-${randomUUID().slice(0, 8)}`
const copiedSuite = ['receipts', 'background', 'draft'].includes(process.argv[3])
const runTransaction = !copiedSuite || process.argv[3] === 'receipts'
const draftOnly = process.argv[3] === 'draft'
const compareCapture = process.argv[3] === 'compare-capture'
assert.ok(process.argv[3] === undefined || template && (copiedSuite || compareCapture),
  'Use <SDK fixture manifest> with receipts, background, draft or compare-capture')
const captureMode = process.env.BOARDX_SCH_SDK_LIVE_CAPTURE ?? 'detail'
assert.ok(['off', 'native', 'detail'].includes(captureMode))
const cases = []
const observationCounts = new Map()
const toolTimings = []
const trace = new TraceRun(randomUUID(), captureMode === 'detail', event => {
  appendFileSync(join(workspace, 'sdk-observations.ndjson'), JSON.stringify(event) + '\n')
  observationCounts.set(event.kind, (observationCounts.get(event.kind) ?? 0) + 1)
  return true
})
const traced = action => captureMode === 'off' ? action() : trace.within(action)
let session, fixture, failure
let originalTemplate
let reconnectStage

function command(args, input, timeout = 50_000) {
  const result = spawnSync(cli, args, { input, encoding: 'utf8', windowsHide: true, timeout })
  if (result.error || result.status !== 0) throw result.error ?? new Error(result.stderr || result.stdout)
  const response = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')))
  if (!response.ok) throw new Error(JSON.stringify(response.error))
  return response.value
}

function invoke(source, timeout = 20_000) {
  return command(['invoke', '--session', session, '--code-file', '-', '--timeout', String(timeout)], source, timeout + 8000)
}

function pass(id, title, evidence) {
  cases.push({ id, title, evidence })
  console.log(`${id} PASS ${title}: ${JSON.stringify(evidence)}`)
}

const pins = (...endpoints) => endpoints.map(([designator, pinNumber]) => ({ designator, pinNumber: String(pinNumber) }))
const expected = (name, members) => ({ exactNetworks: { scope: 'specified', networks: [{ name, pins: members }] } })
const edges = paths => paths.flatMap(line => {
  const segments = []
  for (let i = 0; i + 3 < line.length; i += 2) {
    const a = line.slice(i, i + 2).join(',')
    const b = line.slice(i + 2, i + 4).join(',')
    segments.push([a, b].sort().join(':'))
  }
  return segments
}).sort()

const hash = value => createHash('sha256').update(value).digest('hex')
async function fixtureFiles(root, omitted) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  assert.ok(!entries.some(entry => entry.isSymbolicLink()), 'Do not open fixtures containing linked files')
  const paths = entries.filter(entry => entry.isFile() && /\.(eprj3|esch2|ecfg|epcb2|epan2)$/i.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name)).filter(path => path !== omitted)
  return Object.fromEntries(await Promise.all(paths.map(async path => [relative(root, path), hash(await readFile(path))])))
}

async function executeSuite() {
  if (template) {
    reconnectStage = 'copy'
    const source = dirname(template)
    assert.match(name, /^BoardxSDKCases-[a-f0-9]{8}$/)
    assert.equal(basename(source), name)
    const manifest = JSON.parse(await readFile(template, 'utf8'))
    assert.equal(manifest.name, name)
    assert.equal(manifest.content, 'Isolated Schematic SDK cases')
    originalTemplate = await fixtureFiles(source)
    const copy = join(workspace, name)
    await cp(source, copy, { recursive: true, errorOnExist: true, filter: path => !basename(path).startsWith('.schematic-sdk') })
    assert.deepEqual(await fixtureFiles(copy), originalTemplate)
    const project = hash(await realpath(copy))
    reconnectStage = 'open'
    const renderer = process.env.BOARDX_SCH_BENCH_VISIBLE === '0' ? ['--headless', 'true'] : ['--no-headless']
    session = command(['open', '--path', join(copy, basename(template)), ...renderer, '--mode', 'offline']).sessionId
    assert.ok(session)
    assert.equal(command(['mode', 'query', '--session', session]).mode, 'OFFLINE')
    reconnectStage = 'project_identity'
    let openedProject
    for (let attempt = 1; attempt <= 3 && !openedProject; attempt++) {
      try {
        openedProject = command(['invoke', '--session', session, '--code',
          'return (await eda.dmt_Project.getCurrentProjectInfo())?.uuid ?? null;', '--timeout', '35000'], undefined, 43_000)
      } catch (error) {
        if (attempt === 3 || (error.code !== 'ETIMEDOUT' && !/REQUEST_TIMEOUT|BRIDGE_NOT_READY/.test(error.message))) throw error
        console.log(`Read-only project probe ${attempt}/3: ${error.code ?? error.message.trim()}`)
      }
      if (!openedProject && attempt < 3) await delay(1000)
    }
    assert.equal(openedProject, project, 'The renderer must open the fresh copy')
    reconnectStage = 'activate_fixture_page'
    const pages = invoke(`const expected=${JSON.stringify(project)};
if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==expected) throw Error('Wrong isolated copy');
const schematic=(await eda.dmt_Schematic.getAllSchematicsInfo()).find(item=>item.name==='Schematic1');
const pages=schematic && await eda.dmt_Schematic.getAllSchematicPagesInfo();
const first=pages?.find(page=>page.parentSchematicUuid===schematic.uuid&&page.name==='P1');
const second=pages?.find(page=>page.parentSchematicUuid===schematic.uuid&&page.name==='P2');
if (!first||!second) throw Error('Missing the SDK reconnect fixture sheets');
const tab=await eda.dmt_EditorControl.openDocument(first.uuid);
if (!tab||!await eda.dmt_EditorControl.activateDocument(tab)||!await eda.dmt_EditorControl.waitForDocumentReady(tab,8000)) throw Error('Reconnect fixture canvas not ready');
return [first,second].map(page=>({id:page.uuid,name:page.name}));`, 35_000)
    fixture = { project, schematic: 'Schematic1', pages, root: workspace }
  } else {
    session = command(['open', '--headless', 'false', '--mode', 'offline']).sessionId
    fixture = invoke(`const name=${JSON.stringify(name)};
if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid) throw Error('Test session was not blank');
const project=await eda.dmt_Project.createProject(name,name,undefined,undefined,'Isolated Schematic SDK cases',undefined,'eprj3');
if (!project || !await eda.dmt_Project.openProject(project) || !await eda.dmt_Project.waitForReady(project,15000)) throw Error('Test project not ready');
const active=await eda.dmt_Project.getCurrentProjectInfo();
if (active?.uuid!==project || (active.name!==name && active.friendlyName!==name)) throw Error('Unexpected test project');
let pages=await eda.dmt_Schematic.getAllSchematicPagesInfo();
if (!pages?.length) {
  const created=await eda.dmt_Schematic.createSchematic();
  pages=(await eda.dmt_Schematic.getSchematicInfo(created)).page;
}
const first=pages[0];
const schematic=await eda.dmt_Schematic.getSchematicInfo(first.parentSchematicUuid);
const second=await eda.dmt_Schematic.createSchematicPage(schematic.uuid,'P2');
const tab=await eda.dmt_EditorControl.openDocument(first.uuid);
if (!second||!tab||!await eda.dmt_EditorControl.activateDocument(tab)||!await eda.dmt_EditorControl.waitForDocumentReady(tab,8000)) throw Error('Test pages not ready');
const ready=await eda.sch_SourceDocument.waitForPersistReady({projectId:project,timeoutMs:8000});
if (!ready?.ok || ready.value?.notApplicable) throw Error('Test project not persisted');
return {project,schematic:schematic.name,pages:[first,await eda.dmt_Schematic.getSchematicPageInfo(second)].map(p=>({id:p.uuid,name:p.name})),root:(await eda.sys_FileSystem.getProjectsPaths())[0]};`, 75_000)
  }
  console.log('Fixture:', name, fixture.pages.map(page => page.name).join(', '))

  const root = join(fixture.root, name)
  const file = i => join(root, 'sch', fixture.schematic, `${fixture.pages[i].name}.esch2`)
  const target = i => ({ projectUuid: fixture.project, sheetId: fixture.pages[i].id })
  const sdk = createSchematicSdkTool(workspace, fixture.project)
  let copiedBefore
  const readTool = createSchematicTool()
  const history = (action, id) => sheetHistoryAction(workspace, fixture.project, action, id)
  const guard = i => `if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==${JSON.stringify(fixture.project)}||
    (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==${JSON.stringify(fixture.pages[i].id)})throw Error('Wrong SDK test canvas');`
  const activate = (from, to) => invoke(guard(from) + `const tab=await eda.dmt_EditorControl.openDocument(${JSON.stringify(fixture.pages[to].id)});
    return Boolean(tab&&await eda.dmt_EditorControl.activateDocument(tab)&&await eda.dmt_EditorControl.waitForDocumentReady(tab,8000));`)
  const run = async (id, i, args) => {
    const started = performance.now()
    try { return (await traced(() => sdk.execute(id, { target: target(i), ...args }))).details }
    finally { toolTimings.push({ id, elapsedMs: Math.round(performance.now() - started) }) }
  }
  const get = async (i, action, extra = {}) => {
    const result = await readTool.execute(action, { action, target: target(i), ...extra })
    assert.ok(!result.isError, JSON.stringify(result.details))
    return result.details
  }
  const observe = (i, includeSource = false) => invoke(guard(i) + `
const items=[];
for(const part of await eda.sch_PrimitiveComponent.getAll()){
  if(part.getState_ComponentType()!=='part')continue;
  const id=part.getState_PrimitiveId();
  items.push({id,ref:part.getState_Designator(),x:part.getState_X(),y:part.getState_Y(),rotation:part.getState_Rotation(),
    pins:(await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id)).map(pin=>({number:pin.getState_PinNumber(),x:pin.getState_X(),y:pin.getState_Y()}))});
}
const protel=await eda.sch_ManufactureData.getNetlistFile('Boardx-SDK-test','Protel2');
const jlc=await eda.sch_Netlist.getNetlist('JLCEDA');
return {items,jlc,protel:await protel.text()${includeSource ? ',source:await eda.sys_FileManager.getDocumentSource()' : ''}};`, 45_000)
  const byRef = (readback, ref) => {
    const component = readback.items.find(item => item.ref === ref)
    assert.ok(component, `Missing actual EDA component ${ref}`)
    return component
  }
  if (template) {
    reconnectStage = 'read_only_gate'
    const current = target(0)
    const ready = invoke(`${edaDocumentTabStateScript}
${guard(0)}
const target=${JSON.stringify(current)};
const tab=await edaDocumentTabState({projectUuid:target.projectUuid,documentId:target.sheetId});
const persisted=await eda.sch_SourceDocument.getPersistState({projectId:target.projectUuid});
${guard(0)}
return {target,tab,persisted:persisted?.ok===true&&persisted.value?.isFolder===true&&persisted.value.pendingManifest===false&&
  Array.isArray(persisted.value.pendingDocs)&&persisted.value.pendingDocs.length===0&&!persisted.value.lastError};`, 40_000)
    assert.deepEqual(ready.target, current)
    assert.ok(ready.tab.active && ['clean', 'unmarked'].includes(ready.tab.state) && ready.persisted, JSON.stringify(ready))
    const before = observe(0, true)
    copiedBefore = before
    const beforeBytes = await readFile(file(0))
    const differences = compareSavedSheetToCanvas(beforeBytes, before.source, current.sheetId)
    const copiedFiles = await fixtureFiles(root)
    assert.deepEqual(copiedFiles, originalTemplate, 'The read-only gate must leave the copied saved files untouched')
    await writeFile(join(workspace, 'reconnect-before.json'), JSON.stringify({ ...ready, differences,
      savedSha256: hash(beforeBytes), items: before.items, protel: before.protel, jlc: before.jlc }, null, 2))
    assert.deepEqual(differences, [], 'Preflight saved page must match the active canvas')
    console.log('Read-only gate passed:', JSON.stringify({ ...ready, diskCanvasDifferences: differences.length }))
    if (compareCapture) {
      const path = 'read_pair.py'
      await writeFile(join(workspace, path), `def run(project, sch):
    left, right = project.component('R41').pin(2), project.component('R42').pin(1)
    return {'pins': [[left.x, left.y], [right.x, right.y]],
            'network': sch.verify_netlist({'SDK_PAIR': [('R41', 2), ('R42', 1)]})}
`, { flag: 'wx' })
      const samples = []
      let baseline
      reconnectStage = 'compare_capture'
      try {
        for (const enabled of [false, true, true, false, false, true]) {
          const events = []
          const observer = new TraceRun(randomUUID(), false, event => { events.push(event); return true })
          const started = performance.now()
          const execute = () => sdk.execute('observe-pair', { target: current, scriptPath: path })
          const result = await (enabled ? observer.within(execute) : execute())
          samples.push({ enabled, elapsedMs: Math.round(performance.now() - started), status: result.details.status,
            nativeSteps: events.filter(event => event.kind === 'sdk.native').length, error: result.details.error })
          assert.ok(!result.isError && result.details.execution?.ok, JSON.stringify(result.details))
          const { execution, receipt, status } = result.details
          assert.equal(status, 'unchanged')
          assert.ok(execution.value.network.passed && receipt.verified && receipt.written === 'none' && !receipt.saved)
          assert.equal(events.some(event => event.kind === 'sdk.native'), enabled)
          baseline ??= execution.value
          assert.deepEqual(execution.value, baseline)
          assert.deepEqual(await fixtureFiles(root), copiedFiles)
        }
      } finally {
        await writeFile(join(workspace, 'capture-comparison.json'), JSON.stringify({ samples }, null, 2))
      }
      pass('SDK-CAPTURE-COMPARE', 'capture on/off preserves native pin and netlist results and the saved files', { samples })
      return
    }
    if (!copiedSuite) {
      await reconnect(before)
      return
    }
  }
  const secondBefore = await readFile(file(1))

  const activeMembers = pins(['R41', 2], ['R42', 1])
  const activeContract = expected('SDK_PAIR', activeMembers)
  const first = copiedBefore ?? await drawAndInspect()
  if (copiedSuite) {
    const baseline = parseProtel2(first.protel)
    assert.equal(baseline.status, 'ok')
    assert.deepEqual(baseline.nets.map(net => [net.name, net.members.map(pin => `${pin.designator}.${pin.pinNumber}`).sort()]),
      [['SDK_PAIR', ['R41.2', 'R42.1']]])
    assert.ok(compareJlcSchematicMembership(baseline, first.jlc, fixture.project).matched)
    assert.deepEqual(first.items.map(item => item.ref).sort(), ['R41', 'R42', 'R44'])
  }
  async function drawAndInspect() {
    const drawn = await run('active-draw', 0, { scriptPath: 'draw_pair.py', expectedConnectivity: activeContract, source: `from schematic import wire

def run(project, sch):
    layout = sch.layout(grid=10, origin=(400, 400))
    a = layout.component('R41', 'C21190')
    b = layout.component('R42', 'C21190')
    c = layout.component('R43', 'C21190')
    layout.place(a, at=(400, 400), anchor='origin')
    layout.place(b, at=(560, 420), anchor='origin')
    layout.place(c, at=(400, 590), anchor='origin')
    layout.align_y(a.pin(2), b.pin(1), anchor='point', on_grid=True)
    plan = layout.solve()
    parts = [sch.add('C21190', ref=ref, at=point, key=ref) for ref, point in plan['positions'].items()]
    left, right = parts[0].pin(2), parts[1].pin(1)
    wire(left, right, net='SDK_PAIR')
    return {'positions': plan['positions'], 'collisions': plan['collisions'],
            'endpoints': [[left.x, left.y], [right.x, right.y]],
            'nativeIds': {part.ref: part.native_uuid for part in parts}}
` })
    assert.equal(drawn.status, 'applied', JSON.stringify(drawn))
    assert.ok(drawn.receipt.saved && drawn.receipt.verified)
    const initial = observe(0)
    const placement = drawn.execution.value
    assert.deepEqual(placement.collisions, [])
    for (const [ref, position] of Object.entries(placement.positions)) {
      const part = byRef(initial, ref)
      assert.deepEqual([part.x, part.y], position)
      assert.equal(part.id, placement.nativeIds[ref])
    }
    const worldPins = activeMembers.map(({ designator, pinNumber }) => {
      const pin = byRef(initial, designator).pins.find(pin => String(pin.number) === pinNumber)
      return [pin.x, pin.y]
    })
    assert.deepEqual(worldPins, placement.endpoints)
    assert.ok(placement.positions.R42[0] > placement.positions.R41[0])
    assert.equal(worldPins[0][1], worldPins[1][1])
    const index = parseProtel2(initial.protel)
    assert.equal(index.status, 'ok')
    assert.deepEqual(index.nets.map(net => [net.name, net.members.map(({ designator, pinNumber }) => `${designator}.${pinNumber}`).sort()]), [['SDK_PAIR', ['R41.2', 'R42.1']]])
    assert.ok(compareJlcSchematicMembership(index, initial.jlc, fixture.project).matched)
    assert.deepEqual(await readFile(file(1)), secondBefore)
    pass('SDK-LIVE-01', 'layout, placement, physical pin coordinates, wiring and two netlists', { receipt: drawn.receipt.id, positions: placement.positions, worldPins })

    const checked = await run('native-inspection', 0, { scriptPath: 'inspect_pair.py', expectedConnectivity: activeContract, source: `def run(project, sch):
    result = sch.verify_netlist({'SDK_PAIR': [('R41', 2), ('R42', 1)]})
    issues = project.validate(sch)
    png = sch.render(path='sdk-pair.png', region={'minX':360,'minY':350,'maxX':620,'maxY':630}, format='png', width=640)
    return {'netlist': result, 'drc': [issue.get('type') for issue in issues], 'png': png.name}
` })
    assert.ok(checked.execution?.ok && checked.receipt.verified, JSON.stringify(checked))
    const inspection = checked.execution.value
    assert.equal(inspection.netlist.passed, true)
    assert.ok(inspection.drc.every(type => type === 'warn'), JSON.stringify(inspection.drc))
    const png = await readFile(join(root, inspection.png))
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
    assert.equal(png.readUInt32BE(16), 640)
    pass('SDK-LIVE-02', 'SDK native netlist, DRC and PNG', { warnings: inspection.drc.length, bytes: png.length, pixels: [png.readUInt32BE(16), png.readUInt32BE(20)] })
    return initial
  }

  const beforeRef = copiedSuite ? 'R44' : 'R43'
  const afterRef = copiedSuite ? 'R45' : 'R44'
  const movedX = copiedSuite ? 490 : 460
  const rotation = copiedSuite ? 180 : 90
  if (runTransaction) await movePart()
  async function movePart() {
    reconnectStage = 'transaction'
    const change = await run('active-transaction', 0, { scriptPath: 'move_rename.py', expectedConnectivity: activeContract, source: `def run(project, sch):
    part = project.component('${beforeRef}')
    with sch.transaction() as patch:
        patch.move(part.id, x=${movedX}, y=590, rotation=${rotation})
        patch.rename(part.id, '${afterRef}')
    return {'ref': part.ref, 'id': part.native_uuid}
` })
    await writeFile(join(workspace, 'transaction-receipt.json'), JSON.stringify(change, null, 2))
    assert.equal(change.status, 'applied', JSON.stringify(change))
    assert.ok(change.receipt.saved && change.receipt.verified)
    const moved = observe(0, true)
    const part = byRef(moved, afterRef)
    assert.equal(part.id, byRef(first, beforeRef).id)
    assert.deepEqual([part.x, part.y, part.rotation], [movedX, 590, rotation])
    assert.ok(!moved.items.some(item => item.ref === beforeRef))
    assert.deepEqual(compareSavedSheetToCanvas(await readFile(file(0)), moved.source, target(0).sheetId), [])
    assert.deepEqual(await readFile(file(1)), secondBefore)
    pass('SDK-LIVE-03', 'move, rotate and rename in one transaction', { receipt: change.receipt.id, before: beforeRef, after: part.ref, id: part.id, rotation: part.rotation })
  }

  const firstBeforeBatch = await readFile(file(0))
  if (!draftOnly) await rejectAndUndoBranch()
  async function rejectAndUndoBranch() {
    reconnectStage = 'background'
    const revision = (await get(1, 'get_saved_revision')).sourceRevision
    const incorrectContract = expected('SDK_BRANCH', pins(['R51', 2], ['R52', 1]))
    // Deliberately omit R53.1 from the independent contract, but wire it in EDA.
    const prepared = await run('prepare-branch', 1, { action: 'prepare_background', scriptPath: 'bad_branch.py',
      sourceRevision: revision, expectedConnectivity: incorrectContract, source: `def run(project, sch):
    a = sch.add('C21190', ref='R51', at=(400, 400), key='branch-left')
    b = sch.add('C21190', ref='R52', at=(560, 400), key='branch-right')
    c = sch.add('C21190', ref='R53', at=(610, 550), key='branch-top')
    left, right, third = a.pin(2), b.pin(1), c.pin(1)
    junction = (480, left.y)
    sch.trace_connected((left, junction), (junction, right), (third, (480, third.y), junction), net='SDK_BRANCH')
    return {'refs': [a.ref, b.ref, c.ref]}
` })
    assert.equal(prepared.status, 'prepared', JSON.stringify(prepared))
    const batch = await run('write-branch', 1, { action: 'run_background', planId: prepared.planId })
    await writeFile(join(workspace, 'background-receipt.json'), JSON.stringify(batch, null, 2))
    assert.equal(batch.status, 'awaitingVerification', JSON.stringify(batch))
    assert.ok(batch.receipt.saved && !batch.receipt.verified)
    assert.equal(invoke(guard(0) + 'return true;'), true)
    assert.deepEqual(await readFile(file(0)), firstBeforeBatch)
    const early = await run('no-focus-verify', 1, { action: 'verify_background', receiptId: batch.receipt.id })
    assert.match(early.error, /不在当前画布/)
    assert.equal(invoke(guard(0) + 'return true;'), true)

    assert.equal(activate(0, 1), true)
    const wrong = await run('verify-extra-pin', 1, { action: 'verify_background', receiptId: batch.receipt.id })
    assert.equal(wrong.status, 'awaitingVerification', JSON.stringify(wrong))
    assert.ok(!wrong.verified && wrong.receipt.pendingVerification)
    const observed = wrong.evidence.connectivity.exactNetworks
    assert.equal(observed.status, 'failed')
    assert.deepEqual(observed.checks[0].actualPins.map(({ designator, pinNumber }) => `${designator}.${pinNumber}`).sort(), ['R51.2', 'R52.1', 'R53.1'])
    assert.ok(wrong.evidence.independentNetlist.matched)
    pass('SDK-LIVE-04', 'background branch and independent rejection of an extra pin', { receipt: batch.receipt.id, actual: observed.checks[0].actualPins, state: wrong.status })

    reconnectStage = 'undo'
    const reverted = await history('undo', batch.receipt.id)
    assert.ok(reverted.receipt.saved && reverted.receipt.verified, JSON.stringify(reverted))
    assert.equal(savedPageBodyRevision(await readFile(file(1)), fixture.pages[1].id), savedPageBodyRevision(secondBefore, fixture.pages[1].id))
    assert.deepEqual(await readFile(file(0)), firstBeforeBatch)
    assert.equal(invoke(guard(1) + `
const tabs=await eda.dmt_EditorControl.getSplitScreenTree();
const dirty=node=>node.tabs?.some(tab=>tab.isUnSaved===true)||(node.children??[]).some(dirty);
if(!tabs||dirty(tabs))throw Error('Do not synchronize a dirty canvas during readback');
return (await eda.sch_Document.waitForAllDocsConsistent({timeoutMs:8000}))?.ok===true;`), true)
    assert.deepEqual(observe(1).items, [])
    pass('SDK-LIVE-05', 'undo the rejected electrical batch without overwriting the other page', { receipt: reverted.receipt.id })
    assert.equal(activate(1, 0), true)
  }

  reconnectStage = 'draft'
  const p2Version = (await get(1, 'get_saved_revision')).sourceRevision
  assert.equal(invoke(guard(0) + "return Boolean(await eda.sch_PrimitiveText.create(700,320,'Human SDK test draft'));"), true)
  const refused = await run('dirty-dependency', 1, { action: 'run_background', scriptPath: 'must_not_run.py', sourceRevision: p2Version,
    source: 'def run(project, sch):\n    raise RuntimeError("This fixture script must not run")\n',
    dependencies: [{ sheetId: fixture.pages[0].id, sourceRevision: (await get(0, 'compare_saved')).savedRevision }] })
  assert.match(refused.error, /有草稿/)
  assert.deepEqual(await readFile(file(0)), firstBeforeBatch)
  assert.equal(invoke(guard(0) + "return (await eda.sch_PrimitiveText.getAll()).some(t=>t.getState_Content()==='Human SDK test draft');"), true)
  assert.equal((await get(1, 'get_saved_revision')).sourceRevision, p2Version)
  pass('SDK-LIVE-06', 'dirty dependency blocks a write and preserves the human draft', { reason: refused.error })

  async function reconnect(before) {
    const leftPart = byRef(before, 'R41'), rightPart = byRef(before, 'R42')
    const endpoint = (part, number) => {
      const pin = part.pins.find(pin => String(pin.number) === number)
      assert.ok(pin, `Missing actual EDA pin ${part.ref}.${number}`)
      return [pin.x, pin.y]
    }
    const left = endpoint(leftPart, '2'), right = endpoint(rightPart, '1')
    assert.equal(left[1], right[1])
    assert.ok(right[0] - left[0] > 40)
    const initialNet = parseProtel2(before.protel)
    assert.equal(initialNet.status, 'ok')
    assert.ok(compareJlcSchematicMembership(initialNet, before.jlc, fixture.project).matched)
    const expectedPair = { SDK_PAIR: reconnectMembership.SDK_PAIR }
    const membership = netlist => Object.fromEntries(netlist.nets.map(net => [net.name, net.members.map(pin => `${pin.designator}.${pin.pinNumber}`).sort()]))
    const seededAlready = initialNet.nets.some(net => net.name === 'SDK_KEEP')
    assert.deepEqual(membership(initialNet), seededAlready ? reconnectMembership : expectedPair)
    const unrelated = async () => {
      const files = await fixtureFiles(root, file(0))
      // The writable project's manifest can update when saving the target page.
      delete files[`${name}.eprj3`]
      return files
    }
    const unrelatedBefore = await unrelated()
    if (!seededAlready) {
      const seeded = await run('place-unrelated-wire', 0, { scriptPath: 'keep_pair.py', expectedConnectivity: reconnectConnectivity, source: `def run(project, sch):
    left, right = project.component('R41').pin(1), project.component('R42').pin(2)
    x1, x2, y = left.x - 20, right.x + 20, left.y - 50
    return sch.trace(left, (x1, left.y), (x1, y), (x2, y), (x2, right.y), right, net='SDK_KEEP').id
` })
      assert.equal(seeded.status, 'applied', JSON.stringify(seeded))
    }
    const seededRevision = savedPageBodyRevision(await readFile(file(0)), target(0).sheetId)
    const beforeReconnect = await get(0, 'get_context')
    const pair = beforeReconnect.wires.find(wire => wire.net === 'SDK_PAIR')
    const keep = beforeReconnect.wires.find(wire => wire.net === 'SDK_KEEP')
    assert.ok(pair?.id && keep?.id && pair.id !== keep.id)
    assert.deepEqual(edges(pair.paths), edges([[...left, ...right]]), 'The target must still have its original straight route')
    assert.equal(beforeReconnect.wires.length, 2)
    console.log('Reconnect preflight:', JSON.stringify({ originalWireId: pair.id, unrelatedWireId: keep.id, seededRevision }))
    const edit = reconnectEdit(target(0), pair.id, leftPart.id, rightPart.id, left, right)
    const { via } = edit.operations[1]
    const expectedPath = [left, ...via.map(({ x, y }) => [x, y]), right].flat()
    const writer = createSchematicWriteTool(workspace)
    reconnectStage = 'product_write'
    const rewrite = await traced(() => writer.execute('local-reconnect', edit))
    await writeFile(join(workspace, 'reconnect-receipt.json'), JSON.stringify(rewrite.details, null, 2))
    assert.ok(!rewrite.isError && rewrite.details.status === 'applied' && rewrite.details.result.saved, JSON.stringify(rewrite.details))
    reconnectStage = 'independent_readback'
    const afterReconnect = await get(0, 'get_context')
    assert.equal(afterReconnect.wires.length, beforeReconnect.wires.length)
    assert.ok(afterReconnect.wires.every(wire => wire.id !== pair.id))
    assert.deepEqual(afterReconnect.wires.find(wire => wire.id === keep.id), keep)
    const replacement = afterReconnect.wires.find(wire => wire.net === 'SDK_PAIR')
    assert.ok(replacement, 'The replacement must be a native wire on the requested net')
    assert.deepEqual(edges(replacement.paths), edges([expectedPath]))
    const rewired = observe(0, true)
    const verified = parseProtel2(rewired.protel)
    assert.equal(verified.status, 'ok')
    assert.deepEqual(membership(verified), reconnectMembership)
    assert.ok(compareJlcSchematicMembership(verified, rewired.jlc, fixture.project).matched)
    const byId = items => Object.fromEntries(items.map(item => [item.id, item]))
    assert.deepEqual(byId(rewired.items), byId(before.items))
    const saved = await readFile(file(0))
    const savedRevision = savedPageBodyRevision(saved, target(0).sheetId)
    assert.notEqual(savedRevision, seededRevision)
    const differences = compareSavedSheetToCanvas(saved, rewired.source, target(0).sheetId)
    assert.deepEqual(differences, [])
    assert.deepEqual(await unrelated(), unrelatedBefore)
    const evidence = { removedId: pair.id, keptId: keep.id, replacementId: replacement.id, route: expectedPath, savedRevision,
      savedSha256: hash(saved), verifiedNetworks: membership(verified), diskCanvasDifferences: differences.length }
    await writeFile(join(workspace, 'reconnect-after.json'), JSON.stringify({ ...evidence, items: rewired.items,
      wires: afterReconnect.wires, protel: rewired.protel, jlc: rewired.jlc }, null, 2))
    reconnectStage = 'passed'
    pass('SDK-LIVE-07', 'local wire replacement preserves unrelated wire, components and other saved files', evidence)
  }
}

try {
  await executeSuite()
} catch (error) {
  failure = error instanceof Error ? error.message : String(error)
  console.error(error)
  process.exitCode = 1
} finally {
  if (captureMode !== 'off' && !compareCapture) {
    const expected = template ? ['eda.cli', 'sheet.state'] : ['sdk.native', 'sdk.python', 'sheet.state']
    const kinds = Object.fromEntries([...observationCounts])
    console.log('SDK diagnostic evidence:', JSON.stringify(kinds))
    const required = draftOnly ? [] : copiedSuite ? ['sdk.native', 'sheet.state'] : expected
    if (!failure && cases.length > 0 && required.some(kind => (captureMode === 'detail' || kind !== 'sdk.python') && !kinds[kind])) process.exitCode = 1
  }
  try {
    if (session) {
      if (template && failure && ['product_write', 'independent_readback', 'transaction', 'background', 'undo', 'draft'].includes(reconnectStage)) {
        console.error('The copied trial session remains open for read-only reconciliation:', session)
      } else command(['session', 'close', '--session', session, '--destroy', 'true'])
    }
    if (fixture && !template) {
      const root = join(fixture.root, name)
      const manifest = JSON.parse(await readFile(join(root, `${name}.eprj3`), 'utf8'))
      assert.equal(manifest.name, name)
      await rename(root, join(workspace, name)).catch(error => console.log(`Test project remains at ${root}: ${error.code}`))
    }
  } catch (error) {
    console.error('Could not close or archive the test project:', error)
    process.exitCode = 1
  }
  if (originalTemplate) assert.deepEqual(await fixtureFiles(dirname(template)), originalTemplate)
  await writeFile(join(workspace, 'results.json'), JSON.stringify({ project: name, captureMode, reconnectStage, cases, failure, toolTimings }, null, 2))
  const count = draftOnly ? 1 : copiedSuite ? runTransaction ? 4 : 3 : template ? 1 : 6
  console.log(`Passed ${cases.length}/${count}. Evidence: ${workspace}`)
}
