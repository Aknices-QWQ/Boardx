// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createSchematicTool, sheetHistoryAction } from '../apps/pi-runtime/src/easyeda-schematic.ts'
import { compareJlcSchematicMembership, parseProtel2 } from '../apps/pi-runtime/src/schematic-netlist.ts'
import { createSchematicSdkTool } from '../apps/pi-runtime/src/schematic-sdk.ts'
import { savedPageBodyRevision } from '../apps/pi-runtime/src/schematic-source-diff.ts'

// Opt-in on Windows with EDA Pro installed. All writes go to a new offline project.
const cli = process.env.BOARDX_JLCEDA_CLI || join(process.env.ProgramFiles, 'lceda-pro', 'lceda-pro.exe')
const workspace = await mkdtemp(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'boardx-sdk-cases-'))
const name = `BoardxSDKCases-${randomUUID().slice(0, 8)}`
const cases = []
let session, fixture, failure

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

try {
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
  console.log('Fixture:', name, fixture.pages.map(page => page.name).join(', '))

  const root = join(fixture.root, name)
  const file = i => join(root, 'sch', fixture.schematic, `${fixture.pages[i].name}.esch2`)
  const target = i => ({ projectUuid: fixture.project, sheetId: fixture.pages[i].id })
  const sdk = createSchematicSdkTool(workspace, fixture.project)
  const readTool = createSchematicTool()
  const history = (action, id) => sheetHistoryAction(workspace, fixture.project, action, id)
  const guard = i => `if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==${JSON.stringify(fixture.project)}||
    (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==${JSON.stringify(fixture.pages[i].id)})throw Error('Wrong SDK test canvas');`
  const activate = (from, to) => invoke(guard(from) + `const tab=await eda.dmt_EditorControl.openDocument(${JSON.stringify(fixture.pages[to].id)});
    return Boolean(tab&&await eda.dmt_EditorControl.activateDocument(tab)&&await eda.dmt_EditorControl.waitForDocumentReady(tab,8000));`)
  const run = async (id, i, args) => (await sdk.execute(id, { target: target(i), ...args })).details
  const get = async (i, action, extra = {}) => {
    const result = await readTool.execute(action, { action, target: target(i), ...extra })
    assert.ok(!result.isError, JSON.stringify(result.details))
    return result.details
  }
  const observe = i => invoke(guard(i) + `
const items=[];
for(const part of await eda.sch_PrimitiveComponent.getAll()){
  if(part.getState_ComponentType()!=='part')continue;
  const id=part.getState_PrimitiveId();
  items.push({id,ref:part.getState_Designator(),x:part.getState_X(),y:part.getState_Y(),rotation:part.getState_Rotation(),
    pins:(await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id)).map(pin=>({number:pin.getState_PinNumber(),x:pin.getState_X(),y:pin.getState_Y()}))});
}
const protel=await eda.sch_ManufactureData.getNetlistFile('Boardx-SDK-test','Protel2');
const jlc=await eda.sch_Netlist.getNetlist('JLCEDA');
return {items,jlc,protel:await protel.text()};`)
  const byRef = (readback, ref) => {
    const component = readback.items.find(item => item.ref === ref)
    assert.ok(component, `Missing actual EDA component ${ref}`)
    return component
  }
  const secondBefore = await readFile(file(1))

  const activeMembers = pins(['R41', 2], ['R42', 1])
  const activeContract = expected('SDK_PAIR', activeMembers)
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
  const first = observe(0)
  const placement = drawn.execution.value
  assert.deepEqual(placement.collisions, [])
  for (const [ref, position] of Object.entries(placement.positions)) {
    const part = byRef(first, ref)
    assert.deepEqual([part.x, part.y], position)
    assert.equal(part.id, placement.nativeIds[ref])
  }
  const worldPins = activeMembers.map(({ designator, pinNumber }) => {
    const pin = byRef(first, designator).pins.find(pin => String(pin.number) === pinNumber)
    return [pin.x, pin.y]
  })
  assert.deepEqual(worldPins, placement.endpoints)
  assert.ok(placement.positions.R42[0] > placement.positions.R41[0])
  assert.equal(worldPins[0][1], worldPins[1][1])
  const index = parseProtel2(first.protel)
  assert.equal(index.status, 'ok')
  assert.deepEqual(index.nets.map(net => [net.name, net.members.map(({ designator, pinNumber }) => `${designator}.${pinNumber}`).sort()]), [['SDK_PAIR', ['R41.2', 'R42.1']]])
  assert.ok(compareJlcSchematicMembership(index, first.jlc, fixture.project).matched)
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

  const change = await run('active-transaction', 0, { scriptPath: 'move_rename.py', expectedConnectivity: activeContract, source: `def run(project, sch):
    part = project.component('R43')
    with sch.transaction() as patch:
        patch.move(part.id, x=460, y=590, rotation=90)
        patch.rename(part.id, 'R44')
    return {'ref': part.ref, 'id': part.native_uuid}
` })
  assert.equal(change.status, 'applied', JSON.stringify(change))
  assert.ok(change.receipt.saved && change.receipt.verified)
  const moved = observe(0)
  const r44 = byRef(moved, 'R44')
  assert.equal(r44.id, byRef(first, 'R43').id)
  assert.deepEqual([r44.x, r44.y, r44.rotation], [460, 590, 90])
  assert.ok(!moved.items.some(item => item.ref === 'R43'))
  assert.deepEqual(await readFile(file(1)), secondBefore)
  pass('SDK-LIVE-03', 'move, rotate and rename in one transaction', { receipt: change.receipt.id, before: 'R43', after: r44.ref, id: r44.id, rotation: r44.rotation })

  const firstBeforeBatch = await readFile(file(0))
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
} catch (error) {
  failure = error instanceof Error ? error.message : String(error)
  console.error(error)
  process.exitCode = 1
} finally {
  try {
    if (session) command(['session', 'close', '--session', session, '--destroy', 'true'])
    if (fixture) {
      const root = join(fixture.root, name)
      const manifest = JSON.parse(await readFile(join(root, `${name}.eprj3`), 'utf8'))
      assert.equal(manifest.name, name)
      await rename(root, join(workspace, name)).catch(error => console.log(`Test project remains at ${root}: ${error.code}`))
    }
  } catch (error) {
    console.error('Could not close or archive the test project:', error)
    process.exitCode = 1
  }
  await writeFile(join(workspace, 'results.json'), JSON.stringify({ project: name, cases, failure }, null, 2))
  console.log(`Passed ${cases.length}/6. Evidence: ${workspace}`)
}
