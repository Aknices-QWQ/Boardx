// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { EasyedaOriginalSessionUnavailable } from './easyeda-cli.js'
import { createPcbHistoryTool, createPcbTool } from './easyeda-pcb.js'
import { PcbWriteJournal } from './pcb-write-journal.js'
import type { UserQuestion } from '../../../shared/user-question.js'

const target = { projectUuid: 'project', pcbUuid: 'board-id' }
const place = { type: 'placeComponent', deviceUuid: 'device', libraryUuid: 'lib', layer: 1, x: 3, y: 4 } as const
const route = { type: 'route' as const, net: 'VIN', layer: 1 as const, width: 8, points: [{x:0,y:0}, {x:10,y:0}, {x:20,y:10}] }

test('PCB journal prevents duplicate sends and rejects reusing an ID for a different request', async () => {
  const { eda, state } = fixture()
  state.active = target.pcbUuid
  const journal = new PcbWriteJournal(':memory:')
  try {
    const tool = createPcbTool(async (code, _target, options) => {
      assert.equal(journal.get(target.projectUuid, 'idempotent')?.status, 'reserved')
      options?.beforeInvoke?.('test-session')
      assert.equal(journal.get(target.projectUuid, 'idempotent')?.status, 'invoking')
      return JSON.parse(JSON.stringify(await new Function('eda', `return (async()=>{${code}})()`)(eda)))
    }, journal, target.projectUuid)
    const run = (x: number = place.x) => tool.execute('test', { action: 'write', target, operationId: 'idempotent', operation: { ...place, x } },
      undefined, undefined, undefined as never)
    const first = await run()
    assert.equal(first.isError, false)
    assert.equal((first.details as { status: string }).status, 'completed')
    assert.deepEqual((await run()).details, first.details)
    assert.equal((await run(10)).isError, true)
    assert.equal(state.saves, 1)
  } finally { journal.close() }
})

test('unknown PCB writes keep the project blocked after restart until the original renderer reports completion', async t => {
  const root = await mkdtemp(join(tmpdir(), 'boardx-pcb-journal-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const path = join(root, 'ledger.sqlite')
  const { eda, state } = fixture()
  state.active = target.pcbUuid
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  eda.pcb_PrimitiveComponent.create = async () => { await waiting; return fixture().component }
  let nativeCall: Promise<unknown> | undefined
  const firstJournal = new PcbWriteJournal(path)
  const writer = createPcbTool(async (code, _target, options) => {
    options?.beforeInvoke?.('original-session')
    nativeCall = new Function('eda', `return (async()=>{${code}})()`)(eda)
    throw new Error('native invocation timed out; result may be pending')
  }, firstJournal, target.projectUuid)
  const input = { action: 'write' as const, target, operationId: 'late-completion', operation: place }
  try {
    const uncertain = await writer.execute('test', input, undefined, undefined, undefined as never)
    assert.equal((uncertain.details as { status: string }).status, 'reconcile_required')
  } finally { firstJournal.close() }
  const reopened = new PcbWriteJournal(path)
  try {
    const writerAfterRestart = createPcbTool(async () => assert.fail('must not dispatch while pending'), reopened, target.projectUuid)
    const blocked = await writerAfterRestart.execute('test', { ...input, operationId: 'another-write' }, undefined, undefined, undefined as never)
    assert.equal(blocked.isError, true)
    assert.match(JSON.stringify(blocked.details), /late-completion/)
    let originalSessionListed = true
    const history = createPcbHistoryTool(reopened, target.projectUuid, async (code, _target, options) => {
      assert.equal(options?.sessionId, 'original-session')
      if (!originalSessionListed) throw new EasyedaOriginalSessionUnavailable()
      return JSON.parse(JSON.stringify(await new Function('eda', `return (async()=>{${code}})()`)(eda)))
    }, async () => {
      assert.equal(state.saves, 1)
      return { sourceRevision: 'independent-file-evidence' }
    })
    const reconcile = () => history.execute('test', { action: 'reconcile', operationId: input.operationId }, undefined, undefined, undefined as never)
    assert.equal((await reconcile()).isError, true)
    assert.equal(state.saves, 0)
    originalSessionListed = false
    const unavailable = await reconcile()
    assert.equal(unavailable.isError, true)
    assert.match(JSON.stringify(unavailable.details), /original_session_unavailable/)
    assert.equal(reopened.get(target.projectUuid, input.operationId)?.status, 'reconcile_required')
    assert.equal((await writerAfterRestart.execute('test', { ...input, operationId: 'blocked-without-session' }, undefined, undefined, undefined as never)).isError, true)
    originalSessionListed = true
    release()
    await nativeCall
    const complete = await reconcile()
    assert.equal(complete.isError, false)
    assert.equal((complete.details as { status: string }).status, 'completed')
    assert.equal(state.saves, 1)
    const reused = await writerAfterRestart.execute('test', input, undefined, undefined, undefined as never)
    assert.deepEqual(reused.details, complete.details)
  } finally { release(); reopened.close() }
})

function fixture() {
  const pcb = { uuid: target.pcbUuid, parentProjectUuid: target.projectUuid, name: 'original', parentBoardName: 'Board1', itemType: 'PCB' }
  const state = { active: 'other', dirty: false, deleted: false, saves: 0, lines: 0, rename: 0, modules: [] as {libraryUuid:string;name:string}[] }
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
      getSplitScreenTree: async () => ({ tabs: [{ tabId: state.active, isUnSaved: state.dirty }] }),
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

test('journaled PCB edits reject inactive targets and dirty drafts before mutating or saving', async () => {
  const { eda, state } = fixture()
  const journal = new PcbWriteJournal(':memory:')
  try {
    const tool = createPcbTool(async (code, _target, options) => {
      options?.beforeInvoke?.('test-session')
      return new Function('eda', `return (async()=>{${code}})()`)(eda)
    }, journal, target.projectUuid)
    const write = (operationId: string) => tool.execute('test', { action: 'write', target, operationId, operation: route },
      undefined, undefined, undefined as never)
    const inactive = await write('inactive')
    assert.match(JSON.stringify(inactive.details), /不切页/)
    assert.equal(state.active, 'other')
    state.active = target.pcbUuid
    state.dirty = true
    const dirty = await write('dirty')
    assert.match(JSON.stringify(dirty.details), /未保存草稿/)
    assert.equal(journal.get(target.projectUuid, 'dirty')?.status, 'rejected')
    eda.dmt_EditorControl.getSplitScreenTree = async () => {
      state.active = 'other'
      return { tabs: [{ tabId: target.pcbUuid, isUnSaved: false }] }
    }
    eda.dmt_EditorControl.openDocument = async () => assert.fail('must not switch back after the draft check')
    const switched = await write('switched')
    assert.match(JSON.stringify(switched.details), /不切页/)
    assert.equal(state.lines, 0)
    assert.equal(state.saves, 0)
  } finally { journal.close() }
})

test('lost-session recovery requires repeated read-only evidence and explicit user confirmation', async () => {
  const journal = new PcbWriteJournal(':memory:')
  const recoveryTarget = { projectUuid: 'recovery-project', pcbUuid: 'recovery-board' }
  const input = { action: 'write' as const, target: recoveryTarget, operationId: 'closed-session',
    operation: { type: 'moveComponent' as const, primitiveId: 'cap', x: 4 } }
  try {
    const revision = journal.reserve(recoveryTarget.projectUuid, recoveryTarget.pcbUuid, input.operationId, input).revision
    journal.invoking(recoveryTarget.projectUuid, input.operationId, 'closed-native-session')
    journal.settle(recoveryTarget.projectUuid, input.operationId, 'reconcile_required', { details: { status: 'reconcile_required' }, isError: true })
    let x = 4
    let parity = 'matched'
    let closed = true
    const question: UserQuestion = { type: 'single', title: '恢复', options: ['接受当前状态并解除暂停', '保持写入暂停'] }
    const inspectSaved = async (_target: unknown, _signal: unknown, invoke: typeof import('./easyeda-cli.js').invokeEasyedaCli,
      _folder: unknown, capture: (data: unknown) => void) => {
      await invoke('read-only')
      capture({ target: recoveryTarget, objects: { components: { status: 'observed', value: [{ PrimitiveId: 'cap', Designator: 'C1', X: x, Y: 8, Rotation: 0, Layer: 1 }] },
        pads: { status: 'observed', value: [] }, lines: { status: 'observed', value: [] }, polylines: { status: 'observed', value: [] },
        vias: { status: 'observed', value: [] }, arcs: { status: 'observed', value: [] }, regions: { status: 'observed', value: [] },
        fills: { status: 'observed', value: [] }, pours: { status: 'observed', value: [] }, poured: { status: 'observed', value: [] },
      }, netlist: { status: 'observed' }, rules: { status: 'observed' }, stackup: { status: 'observed' } })
      return { parity, draftState: 'clean', sourceRevision: 'saved-revision', pcbName: 'PCB1' }
    }
    let choice = '保持写入暂停'
    let changeWhileConfirming = false
    const tool = createPcbHistoryTool(journal, recoveryTarget.projectUuid, async () => assert.fail('closed session must not be queried'), undefined, {
      assertSessionClosed: async id => { assert.equal(id, 'closed-native-session'); if (!closed) throw new Error('原会话仍在') },
      inspectSaved: inspectSaved as never,
      invoke: async (_code, _target, options) => { options?.beforeInvoke?.('current-native-session'); return undefined as never },
      ask: async () => {
        if (changeWhileConfirming) x++
        return { answers: [{ question, answer: { selected: [choice] } }], supplement: '' }
      },
    })
    const inspect = () => tool.execute('history', { action: 'inspect_recovery', operationId: input.operationId }, undefined, undefined, undefined as never)
    const resolve = (evidenceId: string) => tool.execute('history', { action: 'resolve_recovery', operationId: input.operationId, evidenceId }, undefined, undefined, undefined as never)
    const initial = await inspect()
    const evidenceId = (initial.details as any).recoveryEvidence.evidenceId
    assert.match(evidenceId, /^[a-f0-9]{64}$/)
    assert.equal(journal.get(recoveryTarget.projectUuid, input.operationId)?.status, 'reconcile_required')
    parity = 'unknown'
    assert.match(JSON.stringify((await inspect()).details), /未匹配/)
    parity = 'matched'
    closed = false
    assert.match(JSON.stringify((await resolve(evidenceId)).details), /原会话仍在/)
    closed = true
    const stale = await resolve('0'.repeat(64))
    assert.equal(stale.isError, true)
    assert.equal((await resolve(evidenceId)).isError, true)
    choice = '接受当前状态并解除暂停'
    changeWhileConfirming = true
    const changed = await resolve(evidenceId)
    assert.equal(changed.isError, true)
    assert.match(JSON.stringify(changed.details), /确认期间/)
    assert.equal(journal.get(recoveryTarget.projectUuid, input.operationId)?.status, 'reconcile_required')
    changeWhileConfirming = false
    const fresh = await inspect()
    const freshId = (fresh.details as any).recoveryEvidence.evidenceId
    const approved = await tool.execute('history', { action: 'resolve_recovery', operationId: input.operationId, evidenceId: freshId }, undefined, undefined, undefined as never)
    assert.equal(approved.isError, false, JSON.stringify(approved.details))
    assert.equal((approved.details as any).status, 'resolved_by_user')
    assert.equal((approved.details as any).originalOutcome, 'unknown')
    assert.equal((approved.details as any).edaWriteAttempted, false)
    assert.equal(journal.get(recoveryTarget.projectUuid, input.operationId)?.status, 'resolved_by_user')
    assert.equal(journal.reserve(recoveryTarget.projectUuid, recoveryTarget.pcbUuid, input.operationId, input).replay?.isError, true)
    assert.equal(journal.reserve(recoveryTarget.projectUuid, recoveryTarget.pcbUuid, 'new-write', {}).revision.length, 64)
    assert.equal(journal.get(recoveryTarget.projectUuid, input.operationId)?.revision, revision)
  } finally { journal.close() }
})

test('lost route receipt reports exact current segment matches and does not complete or resend the route', async () => {
  const journal = new PcbWriteJournal(':memory:')
  const input = { action: 'write' as const, target, operationId: 'partial-route', operation: { type: 'route' as const,
    net: 'GND', layer: 1, width: 10, points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 10 }] } }
  try {
    journal.reserve(target.projectUuid, target.pcbUuid, input.operationId, input)
    journal.invoking(target.projectUuid, input.operationId, 'closed-native-session')
    journal.settle(target.projectUuid, input.operationId, 'reconcile_required', { details: { status: 'reconcile_required', saved: null }, isError: true })
    const line = { PrimitiveId: 'first', Net: 'GND', Layer: 1, LineWidth: 10, StartX: 10, StartY: 0, EndX: 0, EndY: 0 }
    let rows = [line, { ...line, PrimitiveId: 'wrong-width', LineWidth: 11, StartX: 10, StartY: 0, EndX: 10, EndY: 10 }]
    let changeDuringConfirmation = false
    const noDispatch = async () => assert.fail('recovery must never dispatch the original request')
    const tool = createPcbHistoryTool(journal, target.projectUuid, noDispatch, undefined, {
      assertSessionClosed: async id => assert.equal(id, 'closed-native-session'),
      inspectSaved: async (requested, _signal, invoke, _folder, read) => {
        assert.deepEqual(requested, target)
        await invoke!('read-only')
        read!({ objects: { lines: { status: 'observed', value: rows } }, netlist: { status: 'observed' },
          rules: { status: 'observed' }, stackup: { status: 'observed' } } as never)
        return { parity: 'matched', draftState: 'unmarked', pcbName: 'PCB1', sourceRevision: 'saved-revision' } as never
      },
      invoke: async (_code, _target, options) => { options?.beforeInvoke?.('different-session'); return undefined as never },
      ask: async ([question]) => {
        assert.match(question!.title, /1\/3/)
        if (changeDuringConfirmation) rows = [{ ...line, EndX: 1 }]
        return { answers: [{ question: question!, answer: { selected: ['接受当前状态并解除暂停'] } }], supplement: '' }
      },
    })
    const read = () => tool.execute('route', { action: 'inspect_recovery', operationId: input.operationId }, undefined, undefined, undefined as never)
    const accept = (evidenceId: string) => tool.execute('route', { action: 'resolve_recovery', operationId: input.operationId, evidenceId }, undefined, undefined, undefined as never)
    const initial = (await read()).details as any
    assert.deepEqual(initial.recoveryEvidence.current.segments.map((segment: any) => segment.matchingLineId), ['first', null, null])
    rows.push({ ...line, PrimitiveId: 'duplicate' })
    assert.match(JSON.stringify((await read()).details), /歧义/)
    rows.pop()
    changeDuringConfirmation = true
    assert.match(JSON.stringify((await accept(initial.recoveryEvidence.evidenceId)).details), /确认期间/)
    assert.equal(journal.get(target.projectUuid, input.operationId)?.status, 'reconcile_required')
    changeDuringConfirmation = false
    rows = [line]
    const fresh = (await read()).details as any
    const accepted = await accept(fresh.recoveryEvidence.evidenceId)
    assert.equal(accepted.isError, false)
    assert.equal((accepted.details as any).originalOutcome, 'unknown')
    const replayed = await createPcbTool(noDispatch, journal, target.projectUuid).execute('retry', input, undefined, undefined, undefined as never)
    assert.equal(replayed.isError, true)
    assert.deepEqual(replayed.details, accepted.details)
  } finally { journal.close() }
})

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
