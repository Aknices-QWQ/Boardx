// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createPcbInspectTool, readPcbObservation, summarizeDrc } from './pcb-inspect.js'
import { inspectPcbConnection } from './pcb-connectivity.js'

const target = { projectUuid: 'project', pcbUuid: 'board' }

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'boardx-pcb-inspect-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const state = { active: target.pcbUuid, changeGeometry: false, switchMidway: false, lineReads: 0, calls: 0, schematicNet: 'VDD',
    drc: undefined as { state: string; totalCount: number; failedItems: number; violations: unknown[] } | undefined }
  const pad = {
    getState_PrimitiveId: () => 'pad', getState_ParentComponentPrimitiveId: () => 'component', getState_PadNumber: () => '1',
    getState_X: () => 10, getState_Y: () => 12, getState_Layer: () => 1, getState_Rotation: () => 0,
    getState_Pad: () => ['RECT', 10, 12, 0], getState_SpecialPad: () => [], getState_Net: () => 'VDD',
  }
  const eda = {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: target.projectUuid }) },
    dmt_Pcb: { getPcbInfo: async () => ({ uuid: target.pcbUuid, parentProjectUuid: target.projectUuid, name: 'PCB1' }) },
    dmt_Board: { getAllBoardsInfo: async () => [{ pcb: { uuid: target.pcbUuid }, schematic: { uuid: 'schematic' } }] },
    dmt_Schematic: { getAllSchematicPagesInfo: async () => [{ uuid: 'page', parentSchematicUuid: 'schematic' }] },
    sch_Netlist: { getNetlist: async () => JSON.stringify({ projectId: target.projectUuid,
      components: { c1: { props: { Designator: 'C1' }, pinInfoMap: { '1': { net: state.schematicNet } } } } }) },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: state.active, parentProjectUuid: target.projectUuid, tabId: 'native-board' }) },
    dmt_EditorControl: {
      getSplitScreenTree: async () => ({ tabs: [{ tabId: 'native-board', isUnSaved: true }] }),
      openDocument: async () => assert.fail('must not open tabs'),
      activateDocument: async () => assert.fail('must not change the active tab'),
    },
    pcb_Document: { save: async () => assert.fail('must not save') },
    pcb_PrimitiveComponent: {
      getAll: async () => [{ getState_PrimitiveId: () => 'component', getState_Designator: () => 'C1' }],
      getAllPinsByPrimitiveId: async () => [pad],
    },
    pcb_PrimitivePad: { getAll: async () => [pad] },
    pcb_PrimitiveLine: { getAll: async () => {
      const read = ++state.lineReads
      if (state.switchMidway) state.active = 'other'
      return [{ getState_PrimitiveId: () => 'line', getState_StartX: () => state.changeGeometry ? read : 1 }]
    } },
    pcb_PrimitivePoured: { getAll: async () => [{
      getState_PrimitiveId: () => 'poured', getState_PourFills: () => [{ id: 'island', fill: true, lineWidth: 0, path: { getSource: () => ['R', 0, 0, 10, 10, 0, 0] } }],
    }] },
    pcb_Layer: { getStackup: async () => ({ layers: [{ layerId: 1 }] }) },
    pcb_Net: { getNetlist: async () => JSON.stringify({ components: {} }) },
    pcb_Drc: {
      getCurrentRuleConfiguration: async () => ({ config: { default: true } }),
      checkDetailed: async () => {
        if (!state.drc) assert.fail('must not run DRC unless requested')
        return state.drc
      },
    },
    sys_Environment: { getEditorCurrentVersion: () => '4.1.140' },
  }
  const tool = createPcbInspectTool(root, target.projectUuid, async (code, selection, options) => {
    state.calls++
    assert.deepEqual(selection, code.includes('eda.sch_Netlist.') ? { projectUuid: target.projectUuid }
      : { projectUuid: target.projectUuid, documentId: target.pcbUuid })
    assert.equal(options?.uniqueProjectSession, true)
    return new Function('eda', `return (async()=>{${code}})()`)(eda)
  })
  const run = (requested = target, snapshotId?: string, compareSchematic = false, drc?: { checkDrc?: boolean; compareDrcTo?: string }) => tool.execute('test', {
    target: requested, ...(snapshotId === undefined ? {} : { snapshotId }), compareSchematic, ...drc,
  }, undefined, undefined, undefined as never)
  return { root, state, run }
}

test('DRC comparisons identify different violations at the same count and keep incomplete checks unknown', async t => {
  const { run, state } = await fixture(t)
  const violation = { ruleName: 'spacing', errorType: 'clearance', layerIds: [1], obj1: 'a', obj2: 'b' }
  state.drc = { state: 'failed', totalCount: 1, failedItems: 0, violations: [violation] }
  const original = await run(target, undefined, false, { checkDrc: true })
  const { snapshotId, nativeDrc } = original.details as { snapshotId: string; nativeDrc: { status: string } }
  assert.equal(nativeDrc.status, 'violations')
  state.drc.violations = [{ ...violation, obj2: 'c' }]
  const newer = await run(target, undefined, false, { compareDrcTo: snapshotId })
  assert.match(JSON.stringify(newer.details), /"difference":"new_violations","baselineCount":1,"addedCount":1,"removedCount":1/)
  state.drc.failedItems = 1
  const incomplete = await run(target, undefined, false, { compareDrcTo: snapshotId })
  assert.match(JSON.stringify(incomplete.details), /"nativeDrc":\{"status":"unknown"/)
  assert.match(JSON.stringify(incomplete.details), /"difference":"unknown"/)
})

test('repour DRC only reconciles a matching isolated-island finding at the same position', async t => {
  const { root, run, state } = await fixture(t)
  const violation = { ruleName: 'Common', errorType: 'No Connection', layerIds: [1], obj1: 'old',
    obj1Type: 'Copper Region(Filled)', position: { x: 10, y: 20 } }
  state.drc = { state: 'failed', totalCount: 1, failedItems: 0, violations: [violation] }
  const read = async () => {
    const result = await run(target, undefined, false, { checkDrc: true })
    return readPcbObservation(root, target, (result.details as { snapshotId: string }).snapshotId)
  }
  const base = await read()
  state.drc.violations = [{ ...violation, obj1: 'new' }]
  const current = await read()
  const ids = new Map([['new', 'old']])
  assert.match(JSON.stringify(summarizeDrc(current, base)), /"addedCount":1/)
  assert.match(JSON.stringify(summarizeDrc(current, base, undefined, ids)), /"addedCount":0,"removedCount":0/)
  state.drc.violations = [{ ...violation, obj1: 'new', position: { x: 11, y: 20 } }]
  assert.match(JSON.stringify(summarizeDrc(await read(), base, undefined, ids)), /"addedCount":1/)
})

test('native connectivity requires supported contacts and a continuous same-net path', async t => {
  const root = await mkdtemp(join(tmpdir(), 'boardx-pcb-connectivity-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const connection: [{ partId: string; padNumber: string }, { partId: string; padNumber: string }] = [
    { partId: 'c1', padNumber: '1' }, { partId: 'c2', padNumber: '1' },
  ]
  let mutual = true
  let rightLayer = 1
  let bridge = false
  let usePad = false
  let plated = true
  let insideDrill = false
  let omitPadFromLine = false
  let pinOwnerMatches = true
  let useSlot = false
  let usePolygon = false
  const header = 'f8d13093542ed775', headerPin = `${header}e10`
  let viaType = 0
  let copperLayers = [1, 2]
  const objects = (key: string, x: number, layer: () => number) => ({ getState_PrimitiveId: () => key, getState_Net: () => 'VDD', getState_Layer: layer,
    getState_StartX: () => x, getState_EndX: () => x + 10, getState_StartY: () => 0, getState_EndY: () => 0,
    getState_LineWidth: () => 8, getState_PrimitiveType: () => 'Line' })
  const through = () => usePad ? pad : via
  const left = { ...objects('l1', 0, () => 1), getState_StartX: () => insideDrill ? 9 : 0,
    getAdjacentPrimitives: async (): Promise<unknown[]> => omitPadFromLine ? [] : [bridge ? through() : right] }
  const right = { ...objects('l2', 10, () => rightLayer),
    getAdjacentPrimitives: async (): Promise<unknown[]> => mutual && !omitPadFromLine ? [bridge ? through() : left] : [] }
  const via = { getState_PrimitiveId: () => 'via', getState_PrimitiveType: () => 'Via', getState_Net: () => 'VDD',
    getState_ViaType: () => viaType, getState_DesignRuleBlindViaName: () => '', getState_X: () => 10, getState_Y: () => 0,
    getState_HoleDiameter: () => 6, getState_Diameter: () => 10, getAdjacentPrimitives: async () => [left, right] }
  const pad = { getState_PrimitiveId: () => headerPin, getState_PrimitiveType: () => 'ComponentPad', getState_Net: () => 'VDD',
    getState_ParentComponentPrimitiveId: () => pinOwnerMatches ? header : 'another-component',
    getState_Layer: () => 12, getState_Hole: () => useSlot ? ['SLOT', 12, 24] : ['ROUND', 12], getState_Metallization: () => plated,
    getState_HoleOffsetX: () => useSlot ? -0.5 : 0, getState_HoleOffsetY: () => 0, getState_HoleRotation: () => useSlot ? 90 : 0,
    getState_SpecialPad: () => [], getState_X: () => 10, getState_Y: () => 0, getState_Rotation: () => 0,
    getState_Pad: () => usePolygon ? ['POLYGON', [0, -10, 'L', 20, -10, 20, 10, 0, 10, 0, -10]] :
      useSlot ? ['OVAL', 20, 32] : ['ELLIPSE', 20, 20],
    getConnectedPrimitives: async () => [left, right] }
  const eda = {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: target.projectUuid }) },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: target.pcbUuid, parentProjectUuid: target.projectUuid }) },
    dmt_Pcb: { getPcbInfo: async () => ({ uuid: target.pcbUuid, parentProjectUuid: target.projectUuid }) },
    pcb_Layer: { getStackup: async () => ({ layers: copperLayers.map(layerId => ({ layerId, kind: 'copper' })) }) },
    pcb_PrimitivePad: { getAll: async () => usePad ? [{ ...pad, getState_PrimitiveType: () => 'Pad',
      getState_ParentComponentPrimitiveId: () => null, getConnectedPrimitives: undefined }] : [] },
    pcb_PrimitiveComponent: { getAll: async () => [{ getState_PrimitiveId: () => header }],
      getAllPinsByPrimitiveId: async (id: string) => id === header ? [pad] : [{ getState_PadNumber: () => '1',
      getState_ParentComponentPrimitiveId: () => id, getState_PrimitiveId: () => `${id}.1`, getState_Hole: () => null,
      getState_Net: () => 'VDD', getState_Layer: () => id === 'c1' ? 1 : rightLayer, getState_X: () => 0, getState_Y: () => 0, getState_Rotation: () => 0,
      getState_Pad: () => ['ELLIPSE', 10, 10], getConnectedPrimitives: async () => id === 'c1' ? [left] : [right] }] },
  }
  const tool = createPcbInspectTool(root, target.projectUuid, async code => new Function('eda', `return (async()=>{${code}})()`)(eda))
  const run = async () => {
    const result = await tool.execute('read', { target, connection }, undefined, undefined, undefined as never)
    assert.equal(result.isError, false)
    return result.details as { status: string; path?: unknown; lineIds?: string[]; viaIds?: string[]; throughPadIds?: string[] }
  }
  assert.deepEqual((await run()).lineIds, ['l1', 'l2'])
  mutual = false
  assert.equal((await run()).status, 'unknown')
  mutual = true
  rightLayer = 2
  assert.equal((await run()).status, 'unknown')
  bridge = true
  const crossLayer = await run()
  assert.equal(crossLayer.status, 'connected')
  assert.deepEqual(crossLayer.path, [
    { id: 'l1', kind: 'line', layer: 1 }, { id: 'via', kind: 'throughVia' }, { id: 'l2', kind: 'line', layer: 2 },
  ])
  assert.deepEqual(crossLayer.viaIds, ['via'])
  mutual = false
  assert.equal((await run()).status, 'unknown')
  mutual = true
  viaType = 1
  assert.equal((await run()).status, 'unknown')
  viaType = 0
  copperLayers = [1, 3, 2]
  assert.equal((await run()).status, 'unknown')
  copperLayers = [1, 2]
  usePad = true
  assert.deepEqual((await run()).throughPadIds, [headerPin])
  omitPadFromLine = true
  assert.deepEqual((await run()).throughPadIds, [headerPin])
  pinOwnerMatches = false
  assert.equal((await run()).status, 'unknown')
  pinOwnerMatches = true
  insideDrill = true
  assert.equal((await run()).status, 'unknown')
  useSlot = true
  assert.equal((await run()).status, 'unknown')
  insideDrill = false
  assert.deepEqual((await run()).throughPadIds, [headerPin])
  useSlot = false
  usePolygon = true
  assert.deepEqual((await run()).throughPadIds, [headerPin])
  insideDrill = true
  assert.equal((await run()).status, 'unknown')
  insideDrill = false
  plated = false
  assert.equal((await run()).status, 'unknown')
  rightLayer = 1
  const island = { id: 'pour-fill', ownerId: 'pour', net: 'VDD', layer: 1, edgeWidthNm: 50_800,
    contourNm: [[8, -8], [12, -8], [12, 8], [8, 8]].map(p => p.map(x => x * 25_400)) }
  const fromPour = (candidate = island) => inspectPcbConnection(target, connection, undefined,
    async code => new Function('eda', `return (async()=>{${code}})()`)(eda), [], [candidate])
  const connected = await fromPour()
  assert.equal(connected.status, 'connected')
  assert.deepEqual(connected.path?.map(node => node.id), ['l1', 'pour-fill', 'l2'])
  assert.equal((await fromPour({ ...island, layer: 2 })).status, 'unknown')
  assert.equal((await fromPour({ ...island, net: 'OTHER' })).status, 'unknown')
  assert.equal((await fromPour({ ...island, contourNm: island.contourNm.map(([x, y]) => [x!, y! + 20 * 25_400]) })).status, 'unknown')
})

test('cached PCB pads compare to an independently exported active schematic without switching tabs', async t => {
  const { run, state } = await fixture(t)
  const cached = await run()
  const { snapshotId } = cached.details as { snapshotId: string }
  assert.equal((await run(target, snapshotId, true)).isError, true)
  state.active = 'page'
  const same = await run(target, snapshotId, true)
  assert.equal(same.isError, false)
  assert.equal((same.details as { matched: number }).matched, 1)
  state.schematicNet = 'VSS'
  const changed = await run(target, snapshotId, true)
  assert.deepEqual((changed.details as { differences: unknown }).differences,
    [{ ref: 'C1', number: '1', schematic: 'VSS', pcb: 'VDD' }])
  assert.equal(state.lineReads, 2)
  assert.equal(state.active, 'page')
})

test('active PCB snapshot records actual copper observations and preserves an unsaved draft', async t => {
  const { root, run, state } = await fixture(t)
  const result = await run()
  assert.equal(result.isError, false)
  const details = result.details as { snapshotId: string; snapshotPath: string; draftState: string; readyForWrite: boolean; counts: Record<string, unknown> }
  assert.equal(details.draftState, 'dirty')
  assert.equal(details.readyForWrite, false)
  assert.deepEqual(details.counts.pads, { status: 'observed', count: 1 })
  assert.equal((details.counts.vias as { status: string }).status, 'unavailable')
  const content = await readFile(join(root, details.snapshotPath), 'utf8')
  assert.equal(createHash('sha256').update(content).digest('hex'), details.snapshotId)
  const raw = JSON.parse(content)
  assert.deepEqual(raw.objects.components.value[0].pads[0].Pad, ['RECT', 10, 12, 0])
  assert.deepEqual(raw.objects.poured.value[0].paths[0], { id: 'island', fill: true, lineWidth: 0, path: ['R', 0, 0, 10, 10, 0, 0] })
  assert.equal(state.lineReads, 2)
  assert.deepEqual((await run()).details, result.details)
  assert.deepEqual(await readdir(join(root, '.boardx', 'pcb', 'snapshots')), [`${details.snapshotId}.json`])
})

test('cached snapshot replay needs no EDA and rejects a different PCB or altered bytes', async t => {
  const { root, run, state } = await fixture(t)
  const result = await run()
  const { snapshotId, snapshotPath } = result.details as { snapshotId: string; snapshotPath: string }
  state.active = 'other'
  const cached = await run(target, snapshotId)
  assert.equal(cached.isError, false)
  assert.equal((cached.details as { cached: boolean }).cached, true)
  assert.equal((await run({ ...target, pcbUuid: 'other' }, snapshotId)).isError, true)
  await writeFile(join(root, snapshotPath), '{}')
  const altered = await run(target, snapshotId)
  assert.equal(altered.isError, true)
  assert.match(JSON.stringify(altered.details), /内容摘要/)
  assert.equal(state.calls, 1)
})

test('wrong project and nonactive targets cannot collect or cache PCB objects', async t => {
  const { root, run, state } = await fixture(t)
  const foreign = await run({ ...target, projectUuid: 'foreign' })
  assert.equal(foreign.isError, true)
  assert.equal(state.calls, 0)
  state.active = 'other'
  const inactive = await run()
  assert.equal(inactive.isError, true)
  assert.match(JSON.stringify(inactive.details), /不会切页/)
  assert.equal(state.lineReads, 0)
  assert.deepEqual(await readdir(root), [])
})

test('changing geometry or target during capture is rejected before caching', async t => {
  const { root, run, state } = await fixture(t)
  state.changeGeometry = true
  const changed = await run()
  assert.equal(changed.isError, true)
  assert.match(JSON.stringify(changed.details), /两次读取之间/)
  state.switchMidway = true
  const switched = await run()
  assert.equal(switched.isError, true)
  assert.match(JSON.stringify(switched.details), /不会切页/)
  assert.deepEqual(await readdir(root), [])
})

test('a redirected snapshot directory is rejected without writing outside the workspace', async t => {
  const { root, run } = await fixture(t)
  const redirect = await mkdtemp(join(tmpdir(), 'boardx-pcb-inspect-redirect-'))
  t.after(() => rm(redirect, { force: true, recursive: true }))
  await mkdir(join(root, '.boardx'))
  await symlink(redirect, join(root, '.boardx', 'pcb'), process.platform === 'win32' ? 'junction' : 'dir')
  const result = await run()
  assert.equal(result.isError, true)
  assert.deepEqual(await readdir(redirect), [])
})
