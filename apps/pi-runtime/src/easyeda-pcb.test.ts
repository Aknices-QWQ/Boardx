import assert from 'node:assert/strict'
import test from 'node:test'
import { createPcbTool } from './easyeda-pcb.js'

const target = { projectUuid: 'project', pcbUuid: 'board-id' }
const place = { type: 'placeComponent', deviceUuid: 'device', libraryUuid: 'lib', layer: 1, x: 3, y: 4 } as const
const route = { type: 'route' as const, net: 'VIN', layer: 1 as const, width: 8, points: [{x:0,y:0}, {x:10,y:0}, {x:20,y:10}] }

function fixture() {
  const pcb = { uuid: target.pcbUuid, parentProjectUuid: target.projectUuid, name: 'original', parentBoardName: 'Board1', itemType: 'PCB' }
  const state = { active: 'other', deleted: false, saves: 0, lines: 0, rename: 0, modules: [] as {libraryUuid:string;name:string}[] }
  const component = {
    getState_PrimitiveId: () => 'cap', getState_X: () => 3, getState_Y: () => 4, getState_Rotation: () => 0,
    getState_Layer: () => 1, getState_Designator: () => 'C1', getState_Name: () => 'Cap', getState_Footprint: () => ({name:'0402'}),
  }
  const line = {
    getState_PrimitiveId: () => 'line', getState_Net: () => 'VIN', getState_Layer: () => 1, getState_LineWidth: () => 8,
    getState_StartX: () => 10, getState_StartY: () => 0, getState_EndX: () => 0, getState_EndY: () => 0,
  }
  const eda = {
    dmt_Project: { getCurrentProjectInfo: async () => ({uuid:target.projectUuid}), waitForReady: async () => true },
    dmt_Pcb: {
      getPcbInfo: async (uuid: string) => !state.deleted && uuid === pcb.uuid ? {...pcb} : undefined,
      getAllPcbsInfo: async () => state.deleted ? [] : [pcb],
      createPcb: async () => pcb.uuid,
      modifyPcbName: async (uuid: string, name: string) => {
        assert.equal(uuid, pcb.uuid)
        assert.equal(state.active, uuid)
        state.rename++
        pcb.name = name
        return true
      },
      deletePcb: async (uuid: string) => (state.deleted = uuid === pcb.uuid),
    },
    dmt_Schematic: { getAllSchematicsInfo: async () => [] },
    lib_LibrariesList: { getProjectLibraryUuid: async () => 'local' },
    lib_Cbb: { search: async (_key: string, _library: string, _classification: undefined, _limit: number, page: number) => page === 1 ? state.modules : [] },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({uuid:state.active, tabId:state.active, parentProjectUuid:target.projectUuid}) },
    dmt_EditorControl: {
      openDocument: async (uuid: string) => uuid, waitForDocumentReady: async () => true,
      activateDocument: async (tab: string) => { state.active = tab; return true },
    },
    pcb_Document: { save: async () => { state.saves++; return true } },
    pcb_PrimitiveComponent: { create: async () => component, modify: async () => component, get: async () => component },
    pcb_PrimitiveLine: { create: async () => ++state.lines === 1 ? line : undefined, get: async () => line },
  }
  // Exercise the actual CLI payload, including interpolation and read-back, without a desktop session.
  const tool = createPcbTool(async code => new Function('eda', `return (async()=>{${code}})()`)(eda))
  async function run(input: Parameters<typeof tool.execute>[1]) {
    const result = await tool.execute('test', input, undefined, undefined, undefined as never)
    return { ...JSON.parse(result.content[0].type === 'text' ? result.content[0].text : '{}'), isError:result.isError }
  }
  return { run, pcb, state, eda, line, component }
}

test('create with project only, rename literally, and delete an ordinary Board PCB', async () => {
  const {run, pcb, state} = fixture()
  const created = await run({action:'create_pcb', target:{projectUuid:target.projectUuid}})
  assert.equal(created.verified, true)
  assert.equal(created.saved, null)
  assert.equal(created.target.pcbUuid, pcb.uuid)
  const newName = 'A "B" \\ ${name} 中文'
  const renamed = await run({action:'rename_pcb', target, newName})
  assert.equal(renamed.verified, true)
  assert.equal(pcb.name, newName)
  assert.equal(state.active, 'other')
  const deleted = await run({action:'delete_pcb', target})
  assert.equal(deleted.verified, true)
  assert.match(deleted.pcbNotice, /Board1/)
  assert.equal(state.deleted, true)
})

test('CBB type, same-name module and unavailable or unrelated library each prevent side effects', async () => {
  const {run, pcb, state, eda} = fixture()
  pcb.itemType = 'CBB PCB'
  assert.equal((await run({action:'delete_pcb',target})).isError, true)
  pcb.itemType = 'PCB'
  state.modules.push({libraryUuid:target.projectUuid,name:'ORIGINAL'})
  assert.equal((await run({action:'rename_pcb',target,newName:'after'})).isError, true)
  assert.equal((await run({action:'delete_pcb',target})).isError, true)
  state.modules[0] = {libraryUuid:'other-project',name:'other'}
  assert.equal((await run({action:'delete_pcb',target})).isError, true)
  eda.lib_Cbb.search = async () => { throw Error('offline') }
  assert.equal((await run({action:'delete_pcb',target})).isError, true)
  assert.equal(state.rename, 0)
  assert.equal(state.deleted, false)
})

test('missing details are not proof of deletion while the directory still lists the PCB', async () => {
  const {run, pcb, eda} = fixture()
  eda.dmt_Pcb.getAllPcbsInfo = async () => [pcb]
  const result = await run({action:'delete_pcb',target})
  assert.equal(result.verified, false)
  assert.equal(result.isError, true)
})

test('same component ID at the wrong pose fails verification and restores the original tab', async () => {
  const {run, state, component} = fixture()
  component.getState_X = () => 999
  const result = await run({action:'write',target,operation:place})
  assert.equal(result.isError, true)
  assert.equal(result.verified, false)
  assert.match(result.pcbNotice, /999/)
  const move = await run({action:'write',target,operation:{type:'moveComponent',primitiveId:'cap',layer:2}})
  assert.equal(move.verified, false)
  assert.equal(state.saves, 0)
  assert.equal(state.active, 'other')
})

test('save failure is distinct from successful read-back', async () => {
  const {run, eda} = fixture()
  eda.pcb_Document.save = async () => false
  const result = await run({action:'write',target,operation:place})
  assert.equal(result.verified, true)
  assert.equal(result.saved, false)
  assert.equal(result.isError, true)
  assert.match(result.pcbNotice, /回读通过 · 保存失败/)
})

test('same line ID with mismatched geometry, width, layer or net stops the route before saving', async () => {
  for (const mismatch of [{getState_EndY:()=>2}, {getState_LineWidth:()=>7}, {getState_Layer:()=>2}, {getState_Net:()=>'VOUT'}]) {
    const {run, state, line} = fixture()
    Object.assign(line, mismatch)
    const result = await run({action:'write',target,operation:route})
    assert.equal(result.isError, true)
    assert.equal(result.verified, false)
    assert.equal(state.lines, 1)
    assert.equal(state.saves, 0)
  }
})

test('reversed endpoints verify; later failure identifies the confirmed segment and skipped work', async () => {
  const {run, state} = fixture()
  const result = await run({action:'write',target,operation:{...route,points:[...route.points,{x:30,y:10}]}})
  assert.equal(result.partialWrite, true)
  assert.equal(result.isError, true)
  assert.match(result.pcbNotice, /第 1 段 line/)
  assert.match(result.pcbNotice, /第 2 段失败.*后续 1 段未执行/)
  assert.equal(state.lines, 2)
  assert.equal(state.saves, 0)
})

test('a later route write can invalidate a previously verified segment', async () => {
  const {run, state, eda, line} = fixture()
  const next = {...line, getState_PrimitiveId: () => 'next', getState_StartX: () => 10, getState_EndX: () => 20, getState_EndY: () => 10}
  eda.pcb_PrimitiveLine.create = async () => ++state.lines === 1 ? line : next
  eda.pcb_PrimitiveLine.get = async (id?: string) => id === 'next' ? next : state.lines > 1 ? {...line, getState_StartX: () => 5} : line
  const result = await run({action:'write',target,operation:route})
  assert.equal(result.isError, true)
  assert.equal(result.partialWrite, true)
  assert.match(result.pcbNotice, /第 1 段 .*未通过核验/)
  assert.match(result.pcbNotice, /第 2 段 .*已核验/)
  assert.equal(state.saves, 0)
})

test('conflicting targets and non-copper routing are rejected before accessing EDA', async () => {
  const {run, state} = fixture()
  for (const result of [await run({action:'delete_pcb',target,pcbUuid:'other'}), await run({action:'write',target,operation:{...route,layer:11}})]) {
    assert.equal(result.isError,true)
    assert.equal(result.attempted,false)
  }
  assert.equal(state.deleted,false)
  assert.equal(state.lines,0)
})
