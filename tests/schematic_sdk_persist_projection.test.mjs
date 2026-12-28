// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { edaDocumentTabStateScript } from '../apps/pi-runtime/src/easyeda-document-state.ts'
import { applySchematicSdkScript } from '../apps/pi-runtime/src/easyeda-schematic.ts'
import { documentBody, SheetHistory, stableBody } from '../apps/pi-runtime/src/schematic-history.ts'
import { compareSavedSheetToCanvas } from '../apps/pi-runtime/src/schematic-source-diff.ts'

// Prototype only. Stage one wire with the real Boardx tab-state probe, wait for
// the Source write to persist, then read the project inside the same command.
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const readProject = `
const project=await eda.dmt_Project.getCurrentProjectInfo();
if (project?.uuid!==target.projectUuid) throw Error('Project changed');
if (!await eda.dmt_Project.waitForReady(target.projectUuid)) throw Error('Project not ready');
const schematics=await eda.dmt_Schematic.getAllSchematicsInfo();
const pages=await eda.dmt_Schematic.getAllSchematicPagesInfo();
const page=pages.find(item=>item.uuid===target.documentId);
if (page?.name!==input.pageName || !schematics.some(item=>item.uuid===page.parentSchematicUuid && item.name===input.schematicName)) throw Error('Address changed');
const componentReads=[];
for (const primitiveId of input.componentIds) {
  const where={...identity,primitiveId};
  const part=check(await eda.sch_SourcePrimitiveComponent.get(where));
  if (part.primitiveId!==primitiveId) throw Error('Component identity changed');
  componentReads.push({...part,pinGeometry:check(await eda.sch_SourcePin.getGeometry(where))});
}
const tail=await eda.sys_FileManager.getDocumentSource();
await verifyPersistState();
await guard();
if (pageBody(tail)!==pageBody(source)) throw Error('Canvas changed during project read');
return { project, schematics, pages, componentReads, source };`

const preamble = `${edaDocumentTabStateScript}
const target=input.target;
const identity={projectId:target.projectUuid,schematicName:input.schematicName,pageName:input.pageName};
const pageBody=source=>(${stableBody.toString()})((${documentBody.toString()})(source,{sheetId:target.documentId}));
const check=value=>{
  if (value?.ok!==true) throw Error(value?.error?.message ?? 'Source operation failed');
  return value.value;
};
async function guard() {
  const tab=await edaDocumentTabState(target);
  if(!tab.active || !['clean','unmarked'].includes(tab.state)) throw Error('Draft or inactive sheet');
}
async function verifyPersistState() {
  const state=check(await eda.sch_SourceDocument.getPersistState({projectId:target.projectUuid}));
  if (state?.isFolder!==true || state.pendingManifest!==false || !Array.isArray(state.pendingDocs) || state.pendingDocs.length || state.lastError) {
    throw Error('Unsettled Source persistence');
  }
}
async function waitForPersistence() {
  const persisted=check(await eda.sch_SourceDocument.waitForPersistReady({projectId:target.projectUuid}));
  if (!persisted || persisted.notApplicable) throw Error('Source persistence not applicable');
  await verifyPersistState();
  await guard();
}
async function addWire() {
  await guard();
  await verifyPersistState();
  if (pageBody(await eda.sys_FileManager.getDocumentSource())!==pageBody(input.before)) throw Error('Canvas changed before dispatch');
  await guard();
  const wire=check(await eda.sch_SourcePrimitiveWire.add({...identity,line:input.line}));
  await waitForPersistence();
  return wire;
}`
const originalWrite = new AsyncFunction('eda', 'input', `${preamble}\nreturn await addWire();`)
const originalRead = new AsyncFunction('eda', 'input', `${preamble}\nawait waitForPersistence();
const source=await eda.sys_FileManager.getDocumentSource();\n${readProject}`)
const combined = new AsyncFunction('eda', 'input', `${preamble}\nconst wire=await addWire();
const source=await eda.sys_FileManager.getDocumentSource();
const projection=await (async()=>{${readProject}})();
return {wire,projection};`)

async function fixture(t, { late = false, dirtyDuringRead = false } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'boardx-projection-fixture-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const target = { projectUuid: `project-${workspace.split(/[\\/]/).at(-1)}`, sheetId: 'p1' }
  const sheet = { uuid: target.sheetId, name: 'P1', parentSchematicUuid: 'sch' }
  const schematic = { uuid: 'sch', name: 'Schematic' }
  const projectPath = join(workspace, 'Fixture.eprj3')
  const folder = join(workspace, 'sch', schematic.name)
  const pagePath = join(folder, 'P1.esch2')
  await mkdir(folder, { recursive: true })
  await writeFile(projectPath, '{}')
  const before = '{"type":"DOCHEAD"}||{"docType":"SCH_PAGE","uuid":"p1"}|\n' +
    '{"type":"TEXT","id":"original"}||{"value":"before","x":0,"y":0,"yAxisDirection":"up"}|\n'
  const after = before + '{"type":"WIRE","id":"w"}||{}|\n' +
    '{"type":"LINE","id":"w-line"}||{"lineGroup":"w","startX":10,"startY":20,"endX":30,"endY":20,"yAxisDirection":"up"}|\n'
  await writeFile(pagePath, before)
  const input = { target: { projectUuid: target.projectUuid, documentId: target.sheetId }, schematicName: schematic.name,
    pageName: sheet.name, line: [10, 20, 30, 20], componentIds: ['c1'], before }
  const savedSheet = { projectPath, sheet, schematicName: schematic.name }
  const events = []
  const waiting = Promise.withResolvers()
  const release = Promise.withResolvers()
  const ok = value => ({ ok: true, value })
  let dirty = false
  let pending = false
  let canvas = before
  let sourceRead = 0
  const eda = {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: target.projectUuid, name: 'Fixture' }),
      waitForReady: async () => { events.push('project-ready'); return true } },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: sheet.uuid, tabId: sheet.uuid }) },
    dmt_EditorControl: { getSplitScreenTree: async () => ({ tabs: [{ tabId: sheet.uuid, isUnSaved: dirty }] }) },
    dmt_Schematic: { getSchematicPageInfo: async () => sheet, getSchematicInfo: async () => schematic,
      getAllSchematicsInfo: async () => { events.push('project-tree'); return [schematic] },
      getAllSchematicPagesInfo: async () => [sheet] },
    sch_SourceDocument: {
      getPersistState: async () => ok({ isFolder: true, pendingDocs: pending ? [sheet.uuid] : [], pendingManifest: false }),
      waitForPersistReady: async () => {
        events.push('persist-barrier')
        if (late) { waiting.resolve(); await release.promise }
        if (pending) {
          await writeFile(pagePath, after)
          canvas = after
          pending = false
        }
        return ok({ persisted: true })
      },
    },
    sch_SourcePrimitiveWire: { add: async ({ line }) => {
      assert.deepEqual(line, input.line)
      events.push('native-write')
      pending = true
      return ok({ primitiveId: 'w' })
    } },
    sch_SourcePrimitiveComponent: { get: async ({ primitiveId }) => ok({ primitiveId }) },
    sch_SourcePin: { getGeometry: async () => {
      events.push('project-pins')
      if (dirtyDuringRead) dirty = true
      return ok([{ pinNumber: '1', x: 10, y: 20 }])
    } },
    sys_FileManager: { getDocumentSource: async () => canvas.replace('"uuid":"p1"', `"uuid":"p1","updateTime":${++sourceRead}`),
      setDocumentSource: async () => assert.fail('Recovery or write replay is prohibited') },
    sch_PrimitiveAttribute: { getAll: async () => [] },
    sch_PrimitiveComponent: { getAll: async () => [] },
    sch_PrimitiveWire: { getAll: async () => canvas === before ? [] : [{ getState_PrimitiveId: () => 'w',
      getState_Net: () => '', getState_LineWidth: () => 1, getState_Color: () => '', getState_LineType: () => '',
      getState_Line: () => input.line }] },
    sch_ManufactureData: { getNetlistFile: async () => {
      events.push('independent-netlist')
      return { text: async () => 'PROTEL NETLIST 2.0\n' }
    } },
    sch_Document: { save: async () => {
      events.push('independent-save')
      assert.equal(dirty, false)
      await writeFile(pagePath, canvas)
      return true
    } },
  }
  const invoke = (script, label) => { events.push(label); return script(eda, input) }
  return { workspace, target, savedSheet, pagePath, before, after, events, eda, invoke, waiting, release,
    markDraft: () => { dirty = true } }
}

function mockRuntimeCli(t, eda) {
  const processModule = createRequire(import.meta.url)('node:child_process')
  const previous = process.env.BOARDX_JLCEDA_CLI
  process.env.BOARDX_JLCEDA_CLI = process.execPath
  const spawn = t.mock.method(processModule, 'spawn', (executable, args) => {
    assert.equal(executable, process.execPath)
    assert.ok(args[0] === 'session' || args[0] === 'invoke')
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    let source = ''
    child.stdin.setEncoding('utf8').on('data', chunk => { source += chunk })
    child.stdin.once('end', async () => {
      try {
        const value = args[0] === 'session' ? [{ sessionId: 'fixture-session', status: 'alive' }]
          : await new AsyncFunction('eda', source)(eda)
        child.stdout.end(JSON.stringify({ ok: true, value }))
        child.emit('close', 0)
      } catch (error) {
        child.stderr.end(String(error))
        child.emit('close', 1)
      }
    })
    return child
  })
  syncBuiltinESMExports()
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
    if (previous === undefined) delete process.env.BOARDX_JLCEDA_CLI
    else process.env.BOARDX_JLCEDA_CLI = previous
  })
}

const options = f => ({ workspace: f.workspace, target: f.target, mode: 'normal', savedSheet: f.savedSheet })

test('offline prototype combines one write, one persistence barrier and one project read; Runtime verifies independently', async t => {
  const baseline = await fixture(t)
  const baselineWire = await baseline.invoke(originalWrite, 'invoke-write')
  const baselineProjection = await baseline.invoke(originalRead, 'invoke-project')
  const candidate = await fixture(t)
  mockRuntimeCli(t, candidate.eda)
  const result = await applySchematicSdkScript(options(candidate), async () => {
    const value = await candidate.invoke(combined, 'invoke-combined')
    assert.deepEqual(value.wire, baselineWire)
    const { project, source, ...observed } = value.projection
    const { project: oldProject, source: oldSource, ...expected } = baselineProjection
    assert.equal(project.uuid, candidate.target.projectUuid)
    assert.equal(oldProject.uuid, baseline.target.projectUuid)
    assert.deepEqual(observed, expected)
    assert.equal(documentBody(source, candidate.target), documentBody(oldSource, baseline.target))
    assert.deepEqual(compareSavedSheetToCanvas(await readFile(candidate.pagePath), value.projection.source, candidate.target.sheetId), [])
    assert.ok(!Object.hasOwn(value, 'saved'), 'A native projection is not a Runtime save receipt')
    return { ok: true, value, sourceWriteDispatched: true }
  })
  assert.deepEqual(baseline.events, ['invoke-write', 'native-write', 'persist-barrier', 'invoke-project', 'persist-barrier', 'project-ready', 'project-tree', 'project-pins'])
  assert.deepEqual(candidate.events, ['independent-netlist', 'invoke-combined', 'native-write', 'persist-barrier',
    'project-ready', 'project-tree', 'project-pins', 'independent-netlist', 'independent-save'])
  assert.equal(result.status, 'applied', result.error)
  assert.deepEqual([result.receipt.written, result.receipt.saved, result.receipt.verified], ['all', true, true])
  assert.equal(await readFile(candidate.pagePath, 'utf8'), candidate.after)
})

test('a draft before dispatch changes no disk bytes and never enters the persistence barrier', async t => {
  const f = await fixture(t)
  f.markDraft()
  await assert.rejects(f.invoke(combined, 'invoke-combined'), /Draft or inactive sheet/)
  assert.deepEqual(f.events, ['invoke-combined'])
  assert.equal(await readFile(f.pagePath, 'utf8'), f.before)
})

test('a draft appearing during project read cannot turn a persisted wire into a verified save', async t => {
  const f = await fixture(t, { dirtyDuringRead: true })
  mockRuntimeCli(t, f.eda)
  const result = await applySchematicSdkScript(options(f), async () => ({ ok: true,
    value: await f.invoke(combined, 'invoke-combined'), sourceWriteDispatched: true }))
  assert.equal(result.status, 'needsReconcile')
  assert.match(result.error, /Draft or inactive sheet/)
  assert.deepEqual([result.receipt.written, result.receipt.saved, result.receipt.verified], ['partial', false, false])
  assert.ok(!f.events.includes('independent-save'))
  assert.equal(await readFile(f.pagePath, 'utf8'), f.after)
})

test('a successful projection cannot substitute for independent electrical verification', async t => {
  const f = await fixture(t)
  mockRuntimeCli(t, f.eda)
  const expectedConnectivity = { exactNetworks: { scope: 'schematic', networks: [{ name: 'REQUIRED',
    pins: [{ designator: 'J1', pinNumber: '1' }, { designator: 'J2', pinNumber: '1' }] }] } }
  const result = await applySchematicSdkScript({ ...options(f), expectedConnectivity }, async () => ({ ok: true,
    value: await f.invoke(combined, 'invoke-combined'), sourceWriteDispatched: true }))
  assert.equal(result.status, 'needsReconcile')
  assert.equal(result.connectivity.exactNetworks.status, 'failed')
  assert.equal(f.events.filter(event => event === 'project-pins').length, 1)
  assert.equal(f.events.filter(event => event === 'independent-netlist').length, 2)
  assert.ok(!f.events.includes('independent-save'))
  assert.deepEqual([result.receipt.saved, result.receipt.verified], [false, false])
})

test('cancelled after native dispatch: a late projection and matching disk cannot upgrade or replay the unknown write', async t => {
  const f = await fixture(t, { late: true })
  mockRuntimeCli(t, f.eda)
  const controller = new AbortController()
  let inFlight
  const run = applySchematicSdkScript({ ...options(f), signal: controller.signal }, async () => {
    inFlight = f.invoke(combined, 'invoke-combined')
    const cancelled = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }))
    return { ok: true, value: await Promise.race([inFlight, cancelled]), sourceWriteDispatched: true }
  })
  await f.waiting.promise
  controller.abort(new Error('Fixture: cancelled after dispatch'))
  const result = await run
  assert.equal(result.status, 'needsReconcile')
  assert.match(result.error, /cancelled after dispatch/)
  assert.deepEqual([result.receipt.written, result.receipt.saved, result.receipt.verified], ['unknown', false, false])
  assert.equal(await readFile(f.pagePath, 'utf8'), f.before)

  f.release.resolve()
  const late = await inFlight
  assert.equal(await readFile(f.pagePath, 'utf8'), f.after)
  assert.deepEqual(compareSavedSheetToCanvas(await readFile(f.pagePath), late.projection.source, f.target.sheetId), [])
  const [entry] = await new SheetHistory(f.workspace, f.target.projectUuid).entries()
  assert.equal(entry.receipt.id, result.receipt.id)
  assert.deepEqual([entry.receipt.written, entry.receipt.saved, entry.receipt.verified], ['unknown', false, false])
  await assert.rejects(applySchematicSdkScript(options(f), async () => assert.fail('Must not dispatch a second write')), /上次写入尚未核对/)
  assert.equal(f.events.filter(event => event === 'native-write').length, 1)
  assert.ok(!f.events.includes('independent-save'))
})
