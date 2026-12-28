// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { decode } from '@toon-format/toon'
import { Value } from '@sinclair/typebox/value'
import { getCurrentEasyedaProjectViaCli, invokeEasyedaCli, withEasyedaSdkProject, withEasyedaTaskContext } from './easyeda-cli.js'
import { edaDocumentTabStateScript } from './easyeda-document-state.js'
import { createSchematicImageResult, schematicImageScript } from './easyeda-schematic-image.js'
import { applyBatchEnd, createSchematicTool, createSchematicWriteTool, getOperationScript, makeApplyBatchScript, makeApplyScript, MAX_APPLY_BATCH_OPERATIONS, planSchematicGroupMove, recoveryHash, validateBatchResponse, verifyAppliedOperations, wireCoversPath, wirePaths } from './easyeda-schematic.js'
import { placementIsSettled, placementSettlingScript, placementState } from './schematic-history.js'
import { compareJlcSchematicMembership, parseProtel2, verifyExactSchematicNetworks } from './schematic-netlist.js'
import { addedSchematicPrimitives, compareSavedSheetToCanvas, savedPageBodyRevision } from './schematic-source-diff.js'
import { createSheetReviews } from './schematic-review-group.js'
import { TraceRun, type TraceEvent } from './sch-dev/capture.js'
import { buildQueryGraph } from './schematic-query-graph.js'
import { createGraphQuery, graphToolResult } from './schematic-query.js'
import type { GraphRequest, Selector } from './schematic-query-schema.js'
import { querySourceScript, type QuerySource, type SourcePlan } from './schematic-query-source.js'

test('EDA offline chat blocks CLI access before resolving a session', async () => {
  await withEasyedaTaskContext({ offline: true }, async () => {
    await assert.rejects(getCurrentEasyedaProjectViaCli, /EDA 离线模式/)
    await assert.rejects(() => invokeEasyedaCli('throw Error("unexpected invocation")'), /EDA 离线模式/)
    await assert.rejects(() => withEasyedaSdkProject({ projectUuid: 'p', sheetId: 's' }, async () => assert.fail('unexpected SDK invocation')), /EDA 离线模式/)
  })
})

test('get_target resolves an active or explicit page without querying canvas or switching tabs', async () => {
  const tool = createSchematicTool()
  assert.ok(Value.Check(tool.parameters, { action: 'get_target' }))
  const pages = [{ uuid: 'p1', name: 'P1', parentSchematicUuid: 's1' }, { uuid: 'p2', name: 'P1', parentSchematicUuid: 's2' }]
  let active = 'p1'
  let directoryReads = 0
  // The native script has no canvas APIs available: a geometry, netlist or tab action would fail.
  const eda = {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: 'project', friendlyName: 'Fixture' }) },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: active }) },
    dmt_Schematic: {
      getSchematicPageInfo: async (id: string) => pages.find(page => page.uuid === id),
      getAllSchematicPagesInfo: async () => { directoryReads++; return pages },
    },
  }
  const run = (target = {}) => new Function('eda', `return (async () => { ${getOperationScript('resolve-page', target)} })()`)(eda)
  assert.deepEqual(await run(), { target: { projectUuid: 'project', sheetId: 'p1' }, targetSource: 'active-schematic-page',
    projectName: 'Fixture', sheetName: 'P1', schematicUuid: 's1', selectionRequired: false })
  assert.equal((await run({ projectUuid: 'project', sheetId: 'p2' })).targetSource, 'explicit-page')
  await assert.rejects(run({ projectUuid: 'other', sheetId: 'p2' }), /目标工程不一致/)
  await assert.rejects(run({ projectUuid: 'project', sheetId: 'missing' }), /目标原理图页不存在/)
  assert.equal(directoryReads, 0)
  active = 'pcb'
  const ambiguous = await run()
  assert.equal(ambiguous.selectionRequired, true)
  assert.equal(ambiguous.target, null)
  assert.deepEqual(ambiguous.pages.map((page: { schematicUuid: string }) => page.schematicUuid), ['s1', 's2'])
  pages.pop()
  assert.equal((await run()).targetSource, 'single-page-fallback')
})

test('combined context matches explicit readback, without guessing or switching across drafts', async () => {
  const pages = [{ uuid: 'p1', name: 'P1', parentSchematicUuid: 's1' }, { uuid: 'p2', name: 'P1', parentSchematicUuid: 's2' }]
  let active = 'p1'
  let projectUuid = 'project'
  let draft = false
  let canvasReads = 0
  let changedProject = false
  const activations: string[] = []
  const eda = {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: projectUuid, friendlyName: 'Fixture' }) },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: active, tabId: active, parentProjectUuid: projectUuid }) },
    dmt_Schematic: {
      getSchematicPageInfo: async (id: string) => pages.find(page => page.uuid === id),
      getAllSchematicPagesInfo: async () => pages,
    },
    dmt_EditorControl: {
      getSplitScreenTree: async () => ({ tabs: [{ tabId: active, isUnSaved: draft }] }),
      openDocument: async (id: string) => id,
      activateDocument: async (id: string) => { activations.push(id); active = id; return true },
    },
    sch_PrimitiveWire: { getAll: async () => {
      canvasReads++
      if (changedProject) projectUuid = 'a-different-copy-with-the-same-page-uuid'
      return []
    } },
  }
  const run = (options = {}) => new Function('eda', `return (async () => {
    ${getOperationScript('context', { fields: ['wires'], includeCanvasState: true, ...options })}
  })()`)(eda)
  assert.deepEqual(await run(), await run({ projectUuid, sheetId: 'p1' }))
  assert.equal(canvasReads, 2)
  assert.deepEqual(activations, [])
  active = 'pcb'
  assert.equal((await run()).selectionRequired, true)
  assert.equal(canvasReads, 2)
  pages.pop()
  await assert.rejects(run({ activeOnly: true }), /未打开其他图页/)
  draft = true
  await assert.rejects(run(), /未保存草稿/)
  assert.deepEqual(activations, [])
  draft = false
  assert.equal((await run()).sheetId, 'p1')
  assert.deepEqual(activations, ['p1', 'pcb'])
  active = 'p1'
  changedProject = true
  await assert.rejects(run({ includeCanvasState: false }), /读取期间工程发生变化/)
})

test('combined context and batched device searches minimize CLI discovery and record only timing metadata', async t => {
  const childProcess = createRequire(import.meta.url)('node:child_process')
  const configured = process.env.BOARDX_JLCEDA_CLI
  process.env.BOARDX_JLCEDA_CLI = process.execPath
  const sessionId = 'fixture-session'
  const page = { uuid: 'sheet', name: 'P1', parentSchematicUuid: 'schematic' }
  let currentProject = 'project'
  let bridgeReady = true
  const searchCalls: Array<[string, number]> = []
  const eda = {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: currentProject, friendlyName: 'Fixture' }) },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: page.uuid }) },
    dmt_Schematic: { getSchematicPageInfo: async () => page },
    dmt_EditorControl: { getSplitScreenTree: async () => ({ tabs: [{ tabId: 'sheet@project', isUnSaved: false }] }) },
    sys_FileManager: { getDocumentSource: async () => '{"type":"DOCHEAD"}||{"docType":"SCH_PAGE","uuid":"sheet"}|\n' +
      '{"type":"ATTR","id":"a1"}||{"key":"Page Name","value":"P1"}|\n' },
    sch_PrimitiveAttribute: { getAll: async () => [] },
    sch_PrimitiveComponent: { getAll: async () => [] },
    sch_PrimitiveWire: { getAll: async () => [] },
    lib_Device: { search: async (query: string, _library: unknown, _category: unknown, _classification: unknown, limit: number) => {
      searchCalls.push([query, limit])
      if (query === 'unavailable') throw new Error('fixture search error')
      if (query === 'switch-project') currentProject = 'a different project'
      return [{ uuid: query, libraryUuid: 'lib', name: query }]
    } },
  }
  const spawn = t.mock.method(childProcess, 'spawn', (_executable: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    let source = ''
    child.stdin.setEncoding('utf8').on('data', chunk => { source += chunk })
    child.stdin.once('end', async () => {
      try {
        if (!bridgeReady && args[0] === 'invoke') {
          child.stdout.end(JSON.stringify({ ok: false, durationMs: 17,
            error: { code: 'BRIDGE_NOT_READY', message: 'fixture native renderer unavailable' } }))
          child.emit('close', 1)
          return
        }
        const value = args[0] === 'session' ? [{ sessionId, status: 'alive' }]
          : await new Function('eda', `return (async () => { ${source} })()`)(eda)
        child.stdout.end(JSON.stringify({ ok: true, value, durationMs: 5 }))
        child.emit('close', 0)
      } catch (error) {
        child.stderr.end(String(error))
        child.emit('close', 1)
      }
    })
    return child
  })
  syncBuiltinESMExports()
  try {
    const tool = createSchematicTool()
    const call = (input: Parameters<typeof tool.execute>[1]) => tool.execute('fixture', input, undefined, undefined, undefined as never)
    const events: TraceEvent[] = []
    const trace = new TraceRun('fixture', false, event => { events.push(event); return true })
    await trace.within(() => withEasyedaTaskContext({ offline: false, projectUuid: 'project' }, async () => {
      const combined = await call({ action: 'get_context' })
      assert.ok(!combined.isError, JSON.stringify(combined.details))
      assert.equal((combined.details as { canvasState: string }).canvasState, 'clean')
      assert.match((combined.details as { canvasRevision: string }).canvasRevision, /^[a-f0-9]{64}$/)
      assert.equal(spawn.mock.callCount(), 2)
      assert.equal(events.filter(event => event.kind === 'eda.queue').length, 1)
      const timings = events.filter(event => event.kind === 'eda.cli')
      assert.deepEqual(timings.map(({ meta }) => [meta.phase, meta.state]), [
        ['session_list', 'started'], ['session_list', 'finished'], ['invoke', 'started'], ['invoke', 'finished'],
      ])
      for (const timing of timings) {
        assert.equal(timing.body, undefined)
        assert.doesNotMatch(JSON.stringify(timing.meta), /fixture-session|getDocumentSource|capabilities|projectUuid/)
        if (timing.meta.state === 'finished') assert.equal(timing.meta.cliDurationMs, 5)
      }
      const target = (await call({ action: 'get_target' })).details as { target: { projectUuid: string; sheetId: string } }
      const separate = await call({ action: 'get_context', target: target.target })
      assert.equal(spawn.mock.callCount(), 6)
      assert.deepEqual(combined, separate)

      const deviceSearch = { action: 'search_devices' as const, queries: ['  resistor  ', 'unavailable', 'capacitor'], limit: 2 }
      assert.ok(Value.Check(tool.parameters, deviceSearch))
      const batched = await call(deviceSearch)
      assert.equal(spawn.mock.callCount(), 8)
      assert.deepEqual(searchCalls, [['resistor', 2], ['unavailable', 2], ['capacitor', 2]])
      assert.deepEqual(batched.details, [
        { query: 'resistor', devices: [{ uuid: 'resistor', libraryUuid: 'lib', name: 'resistor' }] },
        { query: 'unavailable', error: 'fixture search error' },
        { query: 'capacitor', devices: [{ uuid: 'capacitor', libraryUuid: 'lib', name: 'capacitor' }] },
      ])
      const single = await call({ action: 'search_devices', query: 'resistor', limit: 2 })
      assert.deepEqual(single.details, (batched.details as Array<{ devices: unknown }>)[0].devices)
      assert.equal((await call({ ...deviceSearch, query: 'both' })).isError, true)
      assert.equal((await call({ ...deviceSearch, queries: ['  '] })).isError, true)
      assert.equal(spawn.mock.callCount(), 10)
      const switched = await call({ ...deviceSearch, queries: ['switch-project', 'should-not-run'] })
      assert.equal(switched.isError, true)
      assert.match(JSON.stringify(switched.details), /与目标工程不一致/)
      assert.deepEqual(searchCalls.at(-1), ['switch-project', 2])

      bridgeReady = false
      await assert.rejects(invokeEasyedaCli('return true;', target.target, { verifiesProject: true, phase: 'render' }), /native renderer unavailable/)
      const nativeTiming = events.filter(event => event.kind === 'eda.cli' && event.meta.state === 'finished').at(-1)
      assert.equal(nativeTiming?.meta.phase, 'render')
      assert.equal(nativeTiming?.meta.outcome, 'error')
      assert.equal(nativeTiming?.meta.reason, 'bridge_not_ready')
      assert.equal(nativeTiming?.meta.cliDurationMs, 17)
      assert.doesNotMatch(JSON.stringify(nativeTiming), /fixture native renderer unavailable/)
    }))
  } finally {
    spawn.mock.restore()
    syncBuiltinESMExports()
    if (configured === undefined) delete process.env.BOARDX_JLCEDA_CLI
    else process.env.BOARDX_JLCEDA_CLI = configured
  }
})

test('schematic recovery source crosses the native CLI as lossless ASCII', async () => {
  const source = '{"type":"DOCHEAD"}||{"docType":"SCH_PAGE","uuid":"s"}|\n' +
    '{"type":"ATTR","id":"a1"}||{"key":"LCSC Part Name","value":"防水金属头 🔧 \\u6c34"}|\n'
  let currentSource = source
  const eda = {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: 'p' }) },
    dmt_Schematic: { getSchematicPageInfo: async () => ({ uuid: 's' }) },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: 's' }) },
    sys_FileManager: { getDocumentSource: async () => currentSource, setDocumentSource: async () => true },
  }
  const script = getOperationScript('context', { projectUuid: 'p', sheetId: 's', capture: true, fields: [] })
  const run = new Function('eda', `return (async () => { ${script} })()`)
  const captured = await run(eda)
  assert.doesNotMatch(captured.encodedSource, /[^\x00-\x7f]/)
  assert.equal(JSON.parse(captured.encodedSource), source)
  const read = eda.sys_FileManager.getDocumentSource
  eda.sys_FileManager.getDocumentSource = async () => {
    const previous = await read()
    currentSource = source.replace('防水金属头', '人工修改')
    return previous
  }
  await assert.rejects(run(eda), /读取期间原理图内容发生变化/)
})

test('document state detects dirty inactive tabs without treating an unknown tab as saved', async () => {
  let tree: unknown = { children: [{ tabs: [
    { tabId: 'active@p', isUnSaved: false }, { tabId: 'other@p', isUnSaved: true }, { tabId: 'unknown@p' },
  ] }] }
  const eda = {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: 'p' }) },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: 'active', tabId: 'active@p' }) },
    dmt_EditorControl: { getSplitScreenTree: async () => tree },
    sys_Environment: { getEditorCurrentVersion: () => 'another-version' },
  }
  const readState = new Function('eda', `${edaDocumentTabStateScript}; return edaDocumentTabState;`)(eda)
  const hasDraftsOrUnknown = new Function('eda', `${edaDocumentTabStateScript}; return edaHasDraftsOrUnknownTabs;`)(eda)
  const status = (documentId: string) => readState({ projectUuid: 'p', documentId })
  assert.deepEqual(await status('active'), { state: 'clean', active: true })
  assert.deepEqual(await status('other'), { state: 'dirty', active: false })
  assert.deepEqual(await status('unknown'), { state: 'unknown', active: false })
  assert.deepEqual(await status('closed'), { state: 'closed', active: false })
  assert.equal(await hasDraftsOrUnknown(), true)
  eda.sys_Environment.getEditorCurrentVersion = () => '4.1.140'
  assert.deepEqual(await status('unknown'), { state: 'unmarked', active: false })
  assert.deepEqual(await status('other'), { state: 'dirty', active: false })
  assert.equal(await hasDraftsOrUnknown(), true)
  tree = { tabs: [{ tabId: 'active@p' }] }
  assert.equal(await hasDraftsOrUnknown(), false)
  tree = undefined
  assert.deepEqual(await status('closed'), { state: 'unknown', active: false })
  assert.equal(await hasDraftsOrUnknown(), true)
})

test('explicit Review groups select real changes across writes and reject invalid selections atomically', async () => {
  const session = createSheetReviews('p')
  const call = (action: 'create' | 'publish', selections?: { receiptId: string; indices: number[] }[]) =>
    session.tool.execute('test', { action, title: '输入保护', selections }, undefined, undefined, undefined as never)
  const bounds = { minX: 0, minY: 0, maxX: 1, maxY: 1 }
  for (const id of ['a', 'b', 'other']) session.record({
    id, sheetName: 'P1', target: { projectUuid: 'p', sheetId: id === 'other' ? '2' : '1' },
    createdAt: '', mode: 'normal', written: 'all', saved: true, verified: true, recoveryHash: '',
    marks: [{ kind: 'added', label: 'skip', bounds }, { kind: 'changed', label: id, bounds }],
  })
  const a = { receiptId: 'a', indices: [1] }
  const b = { receiptId: 'b', indices: [1] }
  assert.ok((await call('publish', [a])).isError)
  assert.deepEqual((await call('create')).details, { title: '输入保护', status: 'created' })
  for (const bad of [a, { ...b, indices: [5] }, { ...b, receiptId: 'other' }, { ...b, receiptId: 'unknown' }]) {
    assert.ok((await call('publish', [a, bad])).isError)
  }
  assert.deepEqual((await call('publish', [a, b])).details, { sheetReview: { title: '输入保护', sheetName: 'P1',
    items: ['a', 'b'].map(id => ({ receiptId: id, index: 1, kind: 'changed', label: id })) } })
  await call('create')
  assert.ok((await call('publish', [b])).isError)
})

const netlist = `PROTEL NETLIST 2.0
(
RAIL
C1-1 cap-1 1
R1-1 res-1 1
)
(
RAIL
C1-2 cap-2 2
)`

function source(text = netlist): QuerySource {
  return {
    project: { uuid: 'project', name: 'fixture' }, schematicUuid: 'schematic', coverageIssues: [], edaApiCalls: 9,
    capturesNetlist: true,
    sheets: [{ uuid: 'main', name: 'Main', parentSchematicUuid: 'schematic', netlist: text, components: [
      { id: 'c', designator: 'C1', name: 'cap', componentType: 'part', x: 0, y: 0, rotation: 0,
        pins: ['1', '2', '3'].map(number => ({ number, name: number, x: 0, y: 0 })) },
    ] }, { uuid: 'other', name: 'Other', parentSchematicUuid: 'schematic', components: [
      { id: 'r', designator: 'R1', name: 'res', componentType: 'part', x: 0, y: 0, rotation: 0,
        pins: [{ number: '1', name: '1', x: 0, y: 0 }] },
    ] }],
  }
}

const cap = (number: string): Selector => ({ kind: 'pin', unique: true, where: [
  { field: 'designator', op: 'eq', value: 'C1' }, { field: 'number', op: 'eq', value: number },
] })

test('saved geometry snapshots can prove pin positions but cannot answer later network queries', async () => {
  let captures = 0
  const query = createGraphQuery(async plan => {
    captures++
    assert.equal(plan.savedGeometry, true)
    return { ...source(''), source: 'saved_file', sourceRevision: 'disk-1', capturesNetlist: false,
      sheets: source('').sheets.slice(0, 1) }
  })
  const steps: GraphRequest['steps'] = [{ id: 'pin', start: cap('1'), select: [{ from: 'start', as: 'pin', fields: ['x', 'y'] }] }]
  const saved = await query.execute({ version: 1, source: 'saved_file', target: { projectUuid: 'project', sheetIds: ['main'] }, steps })
  assert.ok('snapshot' in saved)
  assert.equal(saved.snapshot.source, 'saved_file')
  const snapshotId = saved.snapshot.id
  assert.ok(snapshotId)
  assert.equal((await query.execute({ version: 1, snapshotId, steps })).status, 'ok')
  const nets = await query.execute({ version: 1, snapshotId, steps: [
    { id: 'nets', start: cap('1'), walk: [{ edge: 'on_net', to: { kind: 'net' }, as: 'net' }] },
  ] })
  assert.equal(nets.status, 'stale')
  assert.equal(captures, 1)
})

test('sheet-scoped invalidation retains independent geometry but removes project-wide netlist evidence', async () => {
  const query = createGraphQuery(async plan => ({ ...source(), sheets: source().sheets.filter(sheet => plan.sheetIds?.includes(sheet.uuid)) }))
  const capture = async (sheet: string, kind: 'component' | 'net') => {
    const result = await query.execute({ version: 1, target: { projectUuid: 'project', sheetIds: [sheet] }, steps: [{ id: 'result', start: { kind } }] })
    assert.ok('snapshot' in result)
    return result.snapshot.id!
  }
  const [main, other, electrical] = await Promise.all([capture('main', 'component'), capture('other', 'component'), capture('main', 'net')])
  query.invalidate({ projectUuid: 'project', sheetId: 'other' })
  const read = (snapshotId: string) => query.execute({ version: 1, snapshotId, evidenceRefs: ['sheet:main'] })
  assert.ok('snapshot' in await read(main))
  assert.equal((await read(other)).status, 'stale')
  assert.equal((await read(electrical)).status, 'stale')
})

test('saved-to-canvas comparison normalizes unmarked canvas axes and reports actual model and text edits', () => {
  const doc = (y: number, text: string, model: string) => [
    [{ type: 'DOCHEAD' }, { docType: 'SCH_PAGE', uuid: 'p' }],
    [{ type: 'COMPONENT', id: 'a' }, { x: 10, y, partId: model }],
    [{ type: 'TEXT', id: 'b' }, { x: 20, y, value: text }],
  ].map(([header, body]) => `${JSON.stringify(header)}||${JSON.stringify(body)}`).join('|\n')
  const saved = Buffer.from(doc(30, 'saved', '1'))
  assert.deepEqual(compareSavedSheetToCanvas(saved, doc(-30, 'saved', '1'), 'p'), [])
  const changes = compareSavedSheetToCanvas(saved, doc(-30, 'draft', '2'), 'p')
  assert.deepEqual(changes.map(change => change.after?.type), ['COMPONENT', 'TEXT'])
})

test('get_context drops unused model arguments but preserves requested fields and explicit targets', () => {
  const { prepareArguments } = createSchematicTool()
  assert.ok(prepareArguments)
  const request = { action: 'get_context', contextFields: ['components', 'wires', 'netlist'] }
  const extras = { graph: { snapshotId: 'unused' }, hotspot: { label: 'unused' }, pins: [], query: '', limit: 1, reviewFilter: {} }
  for (const id of ['unused', ' UNUSED ', 'x', ' X ', '', ' ']) {
    const target = { projectUuid: id, sheetId: id }
    assert.deepEqual(prepareArguments({ ...request, ...extras, target }), request)
  }
  const target = { projectUuid: 'OtherProject', sheetId: 'OtherSheet' }
  assert.deepEqual(prepareArguments({ ...request, ...extras, target }), { ...request, target })
  const graph = { action: 'query_graph', graph: { version: 1, target: { sheetIds: ['main'] } } }
  assert.deepEqual(prepareArguments(graph), graph)
})

test('get_context recognizes repeated filler across graph and hotspot without dropping other explicit targets', () => {
  const { prepareArguments } = createSchematicTool()
  assert.ok(prepareArguments)
  const request = { action: 'get_context', contextFields: ['components', 'wires', 'netlist'] }
  for (const id of ['x', 'dummy']) {
    const target = { projectUuid: id, sheetId: id }
    const graph = { version: 1, snapshotId: id, target: { projectUuid: id, schematicUuid: id, sheetIds: [id], sheetNames: [id] } }
    const extras = { graph, hotspot: { label: id }, pins: [], reviewFilter: {}, query: '', limit: 1 }
    assert.deepEqual(prepareArguments({ ...request, ...extras, target }), request)
    const explicit = { projectUuid: 'WrongProject', sheetId: 'OtherSheet' }
    assert.deepEqual(prepareArguments({ ...request, ...extras, target: explicit }), { ...request, target: explicit })
  }
  const sameIds = { ...request, target: { projectUuid: 'same', sheetId: 'same' } }
  assert.deepEqual(prepareArguments(sameIds), sameIds)
})

test('schematic layout write schema accepts explicit mirror and label placement operations', () => {
  const write = createSchematicWriteTool()
  assert.equal(write.name, 'schematic_write')
  assert.equal(Value.Check(write.parameters, { target: { projectUuid: 'p', sheetId: 's' }, operations: [
    { type: 'placeComponent', deviceUuid: 'd', libraryUuid: 'l', x: 1, y: 2, tempId: 'u1', mirror: true },
    { type: 'modifyObject', objectType: 'component', objectId: 'u1', patch: { nameX: 8, nameY: 9, designatorX: 10, designatorY: 11 } },
  ] }), true)
})

test('incomplete schematic targets return actionable errors before accessing EDA', async () => {
  const tool = createSchematicTool()
  const revision = await tool.execute('missing-target', { action: 'get_saved_revision' }, undefined, undefined, undefined as never)
  assert.equal(revision.isError, true)
  assert.match(JSON.stringify(revision.details), /指定保存版版本对应的工程 ID 和图页 ID/)
  for (const target of [{ projectUuid: 'project', sheetId: '' }, { projectUuid: ' ', sheetId: 'sheet' },
    { projectUuid: 'project', sheetId: 'x' }, { projectUuid: 'x', sheetId: 'sheet' },
    { projectUuid: 'project', sheetId: 'unused' }, { projectUuid: 'unused', sheetId: 'sheet' }]) {
    const result = await tool.execute('invalid-target', { action: 'get_context', target }, new AbortController().signal, undefined, undefined as never)
    assert.match(JSON.stringify(result.details), /target 不完整/)
    assert.match(JSON.stringify(result.details), /省略 target/)
  }
})

test('Protel2 keeps identical network names separate and reports invalid exports', () => {
  const result = parseProtel2(netlist)
  assert.equal(result.status, 'ok')
  assert.equal(result.nets[0].name, result.nets[1].name)
  assert.notEqual(result.nets[0].id, result.nets[1].id)
  assert.equal(result.nets[1].members[0].line, 9)
  assert.equal(parseProtel2('').status, 'unavailable')
  assert.equal(parseProtel2(netlist.slice(0, -1)).status, 'parse_error')
})

test('exact network checks reject extra members and match unnamed expectations by pin set', () => {
  const index = parseProtel2(netlist)
  const c1 = { designator: 'C1', pinNumber: '1' }, r1 = { designator: 'R1', pinNumber: '1' }
  assert.equal(verifyExactSchematicNetworks(index, [{ name: 'RAIL', pins: [c1] }], false).status, 'failed')
  assert.equal(verifyExactSchematicNetworks(index, [{ pins: [r1, c1] }], false).status, 'passed')
  assert.equal(verifyExactSchematicNetworks(index, [{ pins: [r1, c1] }], true).status, 'failed')
  assert.equal(verifyExactSchematicNetworks(index, [{ pins: [r1, c1] }, { pins: [{ ...c1, pinNumber: '2' }] }], true).status, 'passed')
  assert.equal(verifyExactSchematicNetworks(parseProtel2(''), [], true).status, 'unavailable')
})

test('the second EDA exporter must agree on pin groups regardless of anonymous aliases', () => {
  const index = parseProtel2(netlist)
  const raw = { projectId: 'p', components: {
    c: { props: { Designator: 'C1' }, pinInfoMap: { 1: { net: '$first' }, 2: { net: '$second' } } },
    r: { props: { Designator: 'R1' }, pinInfoMap: { 1: { net: '$first' } } },
  } }
  assert.deepEqual(compareJlcSchematicMembership(index, raw, 'p'), { matched: true, protelNetworks: 2, jlcNetworks: 2 })
  assert.throws(() => compareJlcSchematicMembership(index, raw, 'other'), /目标工程/)
  raw.components.r.pinInfoMap[1].net = '$second'
  assert.equal(compareJlcSchematicMembership(index, raw, 'p').matched, false)
})

test('background source deltas contain only new parents and their own child records', () => {
  const record = (type: string, id: string, data: object) => `${JSON.stringify({ type, id })}||${JSON.stringify(data)}`
  const doc = (records: string[]) => Buffer.from([record('DOCHEAD', '', { docType: 'SCH_PAGE', uuid: 'p' }), ...records].join('|\n'))
  const existing = record('COMPONENT', 'first', { x: 10, y: 20 })
  const before = doc([existing])
  const after = doc([existing, record('WIRE', 'new', {}), record('LINE', 'segment', { lineGroup: 'new' })])
  assert.deepEqual(addedSchematicPrimitives(before, after, 'p'), [{ type: 'WIRE', id: 'new' }])
  assert.notEqual(savedPageBodyRevision(before, 'p'), savedPageBodyRevision(after, 'p'))
  assert.throws(() => addedSchematicPrimitives(before, doc([record('COMPONENT', 'first', { x: 11, y: 20 })]), 'p'), /原有图元/)
  assert.throws(() => addedSchematicPrimitives(before, doc([existing, record('ATTR', 'attribute', { parentId: 'first' })]), 'p'), /无法安全撤回/)
})

test('a mixed batch retains each pin status and uses one source capture', async () => {
  let captures = 0
  const query = createGraphQuery(async (_plan, command) => { captures++; command(); return source() })
  const request = { version: 1, format: 'toon', steps: [
    { id: 'pins', start: ['1', '2', '3', '99'].map(cap), select: [{ from: 'start', as: 'pin', fields: ['status', 'nets'] }], emit: [{ from: 'start', name: 'pins' }] },
    { id: 'dependent', start: { from: 'pins', output: 'pins', kind: 'pin' } },
    { id: 'compare', start: cap('1'), walk: [{ edge: 'match', as: 'other', to: cap('2') }], where: [{ op: 'different_net', left: 'start', right: 'other' }] },
    { id: 'peer', start: cap('1'), walk: [{ edge: 'on_net', direction: 'both', as: 'peer', to: { kind: 'pin' }, repeat: { min: 2, max: 2 } }] },
  ] } satisfies GraphRequest
  const result = await query.execute(request)
  assert.equal(captures, 1)
  assert.ok('steps' in result)
  assert.deepEqual(result.steps.map(step => step.status), ['partial', 'skipped', 'ok', 'ok'])
  assert.deepEqual(result.steps[0].items.map(item => item.status), ['ok', 'ok', 'ok', 'not_found'])
  assert.match(JSON.stringify(result.steps[0].rows[2]), /disconnected/)
  assert.match(JSON.stringify(result.steps[3].rows[0]), /R1/)
  assert.deepEqual(result.stats, { toolCalls: 1, cacheHits: 0, cliCalls: 1, edaApiCalls: 9 })
  const encoded = await graphToolResult(result, request)
  const { metrics, ...machine } = encoded.details
  assert.deepEqual(decode(encoded.content[0].text), machine)
  assert.ok(metrics.bytes > 0)
})

test('typed paths retain their origin and evidence across a chain and cached proof lookup', async () => {
  const query = createGraphQuery(async () => source())
  const walk = [{ edge: 'on_net', as: 'rail', to: { kind: 'net' } }] as const
  const steps: NonNullable<GraphRequest['steps']> = [
    { id: 'rail', start: cap('1'), walk: [...walk], emit: [{ from: 'rail', name: 'path', type: 'paths' }] },
    { id: 'members', start: { from: 'rail', output: 'path', kind: 'net', type: 'paths' },
      walk: [{ edge: 'on_net', direction: 'in', as: 'other', to: { kind: 'pin' } }],
      includePath: true },
  ]
  const result = await query.execute({ version: 1, steps })
  assert.equal(result.status, 'ok')
  assert.ok('steps' in result)
  assert.equal(result.steps[1].matched, 2)
  assert.match(JSON.stringify(result.steps[1].rows), /C1/)
  assert.match(JSON.stringify(result.steps[1].rows), /R1/)
  const snapshotId = result.snapshot.id
  assert.ok(snapshotId)
  const proof = await query.execute({ version: 1, snapshotId, evidenceRefs: ['netlist:4'] })
  assert.deepEqual(proof.stats, { toolCalls: 1, cacheHits: 1, cliCalls: 0, edaApiCalls: 0 })
  assert.ok('evidence' in proof)
  assert.match(JSON.stringify(proof.evidence), /C1-1/)
  await assert.rejects(query.execute({ version: 1, steps: [steps[0], { ...steps[1], start: { from: 'rail', output: 'path', kind: 'net' } }] }), /同类型/)
  query.invalidate()
  assert.equal((await query.execute({ version: 1, snapshotId, evidenceRefs: ['netlist:4'] })).status, 'stale')
})

test('documented internal functions have cited edges without creating electrical nets', async () => {
  const fixture = source('')
  fixture.sheets = [{ uuid: 'main', name: 'Main', parentSchematicUuid: 'schematic', components: [{
    id: 'q1', designator: 'Q1', name: 'MOSFET', componentType: 'part', x: 0, y: 0, rotation: 0,
    device: { uuid: 'device', libraryUuid: 'library', name: 'MOSFET-X' },
    pins: [{ number: 'D', name: 'Drain', x: 0, y: 0 }, { number: 'S', name: 'Source', x: 0, y: 0 }],
  }] }]
  const query = createGraphQuery(async () => fixture)
  const relation = { sheetId: 'main', componentId: 'q1', model: 'MOSFET-X', fromPin: 'D', toPin: 'S',
    description: 'Internal channel conduction when the device is on', source: { url: 'https://example.com/mosfet.pdf', locator: 'Figure 4' } }
  const result = await query.execute({ version: 1, documentedRelations: [relation], steps: [{
    id: 'function', start: { kind: 'pin', where: [{ field: 'designator', op: 'eq', value: 'Q1' }, { field: 'number', op: 'eq', value: 'D' }] },
    walk: [{ edge: 'documented_function', as: 'terminal', to: { kind: 'pin', where: [{ field: 'number', op: 'eq', value: 'S' }] } }], includePath: true,
  }] })
  assert.equal(result.status, 'ok')
  assert.ok('steps' in result)
  assert.equal(result.steps[0].rows.length, 1)
  const path = result.steps[0].rows[0].path
  assert.ok(path)
  assert.ok('edge' in path[1])
  assert.equal(path[1].edge, 'documented_function')
  assert.equal(result.snapshot.netlistStatus, undefined)
  const refs = result.steps[0].rows[0].evidence as string[]
  const proof = await query.execute({ version: 1, snapshotId: result.snapshot.id, evidenceRefs: refs })
  assert.ok('evidence' in proof)
  assert.match(JSON.stringify(proof.evidence), /example.com\/mosfet\.pdf|Internal channel conduction/)
  const compare = await query.execute({ version: 1, snapshotId: result.snapshot.id, steps: [{
    id: 'electrical', start: { kind: 'pin', where: [{ field: 'designator', op: 'eq', value: 'Q1' }, { field: 'number', op: 'eq', value: 'D' }] },
    walk: [{ edge: 'on_net', as: 'net', to: { kind: 'net' } }],
  }] })
  assert.equal(compare.status, 'stale')
})

test('nearby pin queries do not return their owning component as a neighbor', () => {
  const fixture = source('')
  fixture.sheets[0].components![0].bounds = { minX: -5, minY: -5, maxX: 5, maxY: 5 }
  const graph = buildQueryGraph(fixture)
  const pin = graph.byKind.get('pin')!.find(node => node.data.designator === 'C1' && node.data.number === '1')!
  const nearby = graph.neighbors(pin, { edge: 'nearby', as: 'nearby', to: { kind: 'component' } })
  assert.ok(!nearby.some(hop => hop.node.data.id === 'c'))
})

test('local acquisition is planned only when every query step is covered by nearby anchors', async () => {
  const plans: Array<Parameters<Parameters<typeof createGraphQuery>[0]>[0]> = []
  const query = createGraphQuery(async (plan) => { plans.push(plan); return source() })
  const nearby: NonNullable<GraphRequest['steps']>[number] = {
    id: 'nearby', start: cap('1'), walk: [{ edge: 'nearby', as: 'component', to: { kind: 'component' } }],
  }
  const target = { projectUuid: 'project', sheetIds: ['main'] }

  await query.execute({ version: 1, target, steps: [nearby] })
  assert.deepEqual(plans[0].nearbyAnchors, [{ sheetId: 'main', designator: 'C1', pinNumber: '1', radius: 100 }])

  await query.execute({ version: 1, target, steps: [nearby, { id: 'elsewhere', start: { kind: 'component', where: [{ field: 'designator', op: 'eq', value: 'R1' }] } }] })
  assert.equal(plans[1].nearbyAnchors, undefined)
})

test('failed netlist capture and parse failure propagate to individual batch items', async () => {
  for (const [text, status] of [['', 'unavailable'], ['invalid', 'parse_error']]) {
    const query = createGraphQuery(async () => source(text))
    const result = await query.execute({ version: 1, steps: [{ id: 'pins', start: [cap('1'), cap('2')], walk: [{ edge: 'on_net', as: 'net', to: { kind: 'net' } }] }] })
    assert.equal(result.status, status)
    assert.ok('steps' in result)
    assert.deepEqual(result.steps[0].items.map(item => item.status), [status, status])
  }
})

test('an expired snapshot cannot trigger a fresh capture', async t => {
  t.mock.method(Date, 'now', () => 1_000)
  let captures = 0
  const query = createGraphQuery(async () => {
    captures++
    return source()
  })
  const result = await query.execute({ version: 1, steps: [{ id: 'main', start: { kind: 'sheet' } }] })
  assert.ok('snapshot' in result && result.snapshot.id)
  t.mock.method(Date, 'now', () => 121_000)
  const expired = await query.execute({ version: 1, snapshotId: result.snapshot.id, evidenceRefs: ['sheet:main'] })
  assert.equal(expired.status, 'stale')
  assert.equal(captures, 1)
})

test('fresh graph queries open only requested pages, and restore the original tab', async () => {
  const main = { uuid: 'main', name: 'Main', parentSchematicUuid: 'schematic' }
  const other = { uuid: 'other', name: 'Other', parentSchematicUuid: 'schematic' }
  const pages = [main, other]
  let active = main.uuid
  let directoryReads = 0
  const opened: string[] = []
  const scanned: string[] = []
  const eda = {
    dmt_Project: { getCurrentProjectInfo: () => ({ uuid: 'project' }) },
    dmt_SelectControl: { getCurrentDocumentInfo: () => ({ uuid: active, tabId: active }) },
    dmt_Schematic: {
      getSchematicPageInfo: (id: string) => pages.find(page => page.uuid === id),
      getSchematicInfo: () => ({ parentProjectUuid: 'project', page: pages }),
      getAllSchematicPagesInfo: () => { directoryReads++; return pages },
    },
    dmt_EditorControl: {
      getSplitScreenTree: () => ({ tabs: [] }),
      openDocument: (id: string) => { opened.push(id); return id },
      activateDocument: (id: string) => { active = id; return true },
    },
    sch_PrimitiveComponent: { getAll: () => { scanned.push(active); return [] } },
  }
  const run = (plan: SourcePlan) => new Function('eda', `return (async () => {${querySourceScript({ ...plan, components: true })}})()`)(eda)

  assert.deepEqual((await run({})).sheets.map((page: { uuid: string }) => page.uuid), ['main'])
  assert.deepEqual(scanned.splice(0), ['main'])
  assert.deepEqual(opened, [])

  await assert.rejects(run({ sheetIds: ['other'], preserveActiveSheet: true }), /没有切换/)
  assert.deepEqual(opened, [])
  assert.equal(active, 'main')

  await run({ sheetIds: ['other'] })
  assert.deepEqual(scanned.splice(0), ['other'])
  assert.deepEqual(opened.splice(0), ['other'])
  assert.equal(active, 'main')

  await run({ allPages: true })
  assert.deepEqual(scanned.splice(0), ['main', 'other'])
  assert.deepEqual(opened.splice(0), ['other'])
  assert.equal(active, 'main')
  assert.equal(directoryReads, 0)

  active = 'pcb'
  assert.equal((await run({})).status, 'ambiguous')
  assert.equal(directoryReads, 1)
  assert.deepEqual(scanned, [])
  assert.deepEqual(opened, [])
})

test('a non-schematic active document falls back to page discovery', async () => {
  let directoryReads = 0
  const pages = [
    { uuid: 'main', name: 'Main', parentSchematicUuid: 'schematic' },
    { uuid: 'other', name: 'Other', parentSchematicUuid: 'schematic' },
  ]
  const eda = {
    dmt_Project: { getCurrentProjectInfo: () => ({ uuid: 'project' }) },
    dmt_SelectControl: { getCurrentDocumentInfo: () => ({ uuid: 'pcb', tabId: 'pcb' }) },
    dmt_Schematic: {
      getSchematicPageInfo: () => { throw Error('document is not a schematic page') },
      getAllSchematicPagesInfo: () => { directoryReads++; return pages },
      getSchematicInfo: () => ({ parentProjectUuid: 'project', page: pages }),
    },
  }
  const result = await new Function('eda', `return (async () => {${querySourceScript({ components: true })}})()`)(eda)
  assert.equal(result.status, 'ambiguous')
  assert.equal(directoryReads, 1)
  assert.deepEqual(result.candidates.map((page: { uuid: string }) => page.uuid), ['main', 'other'])
})

test('an implicit single-page snapshot cannot be reused for a cross-page query', async () => {
  const fixture = source()
  fixture.sheets = fixture.sheets.slice(0, 1)
  const query = createGraphQuery(async () => fixture)
  const steps = [{ id: 'pages', start: { kind: 'sheet' } }] satisfies GraphRequest['steps']
  const first = await query.execute({ version: 1, steps })
  assert.ok('snapshot' in first && first.snapshot.id)
  const reused = await query.execute({ version: 1, steps, snapshotId: first.snapshot.id, crossSheet: true })
  assert.ok('reason' in reused)
  assert.equal(reused.reason, 'snapshot_scope_mismatch')

  const crossSheet = await query.execute({ version: 1, steps, crossSheet: true })
  assert.ok('snapshot' in crossSheet && crossSheet.snapshot.id)
  const narrowed = await query.execute({ version: 1, steps, snapshotId: crossSheet.snapshot.id })
  assert.ok('reason' in narrowed)
  assert.equal(narrowed.reason, 'snapshot_scope_mismatch')
})

test('merged EDA wires cover the requested bends and split branches but never jump gaps', () => {
  const paths = [[840, 650, 750, 650], [840, 650, 840, 590], [990, 650, 840, 650], [990, 650, 990, 590]]
  assert.deepEqual(wirePaths(paths.flat()), wirePaths(paths))
  assert.ok(wireCoversPath(wirePaths(paths.flat()), [750, 650, 990, 650, 990, 590]))
  assert.ok(wireCoversPath(paths, [840, 590, 840, 650]))
  assert.ok(!wireCoversPath(paths, [840, 590, 990, 590]))
  assert.ok(!wireCoversPath(paths, [840, 590, 990, 650]))
  assert.ok(!wireCoversPath([[0, 0, 20, 0], [30, 0, 40, 0]], [0, 0, 40, 0]))
  assert.ok(wireCoversPath([[0, 0, 20, 0], [20, 0, 30, 0]], [0, 0, 30, 0]))
})

function groupMoveSnapshot(wires: Array<{ id: string; net: string; line: number[]; paths: number[][] }>, components: Array<{
  id: string; designator: string; x: number; y: number; pins: Array<{ number: string; x: number; y: number }>
}>, netlist: string) {
  return {
    projectUuid: 'project', projectName: 'fixture', sheetId: 'main', sheetName: 'Main', coordinateUnit: '10mil', gridSpacing: null,
    components: components.map(component => ({ ...component, componentType: 'part', uniqueId: component.id, name: component.designator, rotation: 0,
      pins: component.pins.map(pin => ({ ...pin, name: pin.number, rotation: 0 })) })),
    wires: wires.map(wire => ({ ...wire, width: 10, color: null, lineType: null, bounds: { minX: 0, minY: 0, maxX: 100, maxY: 100 } })),
    obstacles: [], netlist, hash: 'fixture',
  }
}

test('group movement shifts selected components and simple internal wires as one plan', () => {
  const snapshot = groupMoveSnapshot([
    { id: 'wire-internal', net: 'RAIL', line: [0, 0, 50, 0, 100, 0], paths: [[0, 0, 50, 0, 100, 0]] },
  ], [
    { id: 'c1', designator: 'C1', x: 0, y: 0, pins: [{ number: '1', x: 0, y: 0 }] },
    { id: 'r1', designator: 'R1', x: 100, y: 0, pins: [{ number: '1', x: 100, y: 0 }] },
  ], `PROTEL NETLIST 2.0
(
RAIL
C1-1 cap-1 1
R1-1 res-1 1
)`)
  const plan = planSchematicGroupMove(snapshot, { type: 'moveComponentGroup', componentIds: ['c1', 'r1'], dx: 10, dy: 20 })
  assert.deepEqual(plan.components.map(component => component.after), [{ x: 10, y: 20 }, { x: 110, y: 20 }])
  assert.deepEqual(plan.internalWires[0].afterRoute, [10, 20, 60, 20, 110, 20])
  assert.deepEqual(plan.disconnected, [])
  assert.deepEqual(plan.unprocessed, [])
})

test('group movement plans a simple selected-to-unselected wire for disconnection', () => {
  const snapshot = groupMoveSnapshot([
    { id: 'wire-boundary', net: 'BOUNDARY', line: [0, 0, 50, 0, 100, 0], paths: [[0, 0, 50, 0, 100, 0]] },
  ], [
    { id: 'c1', designator: 'C1', x: 0, y: 0, pins: [{ number: '1', x: 0, y: 0 }] },
    { id: 'c2', designator: 'C2', x: 300, y: 0, pins: [{ number: '1', x: 300, y: 0 }] },
    { id: 'r1', designator: 'R1', x: 100, y: 0, pins: [{ number: '1', x: 100, y: 0 }] },
  ], `PROTEL NETLIST 2.0
(
BOUNDARY
C1-1 cap-1 1
R1-1 res-1 1
)`)
  const plan = planSchematicGroupMove(snapshot, { type: 'moveComponentGroup', componentIds: ['c1', 'c2'], dx: 10, dy: 0 })
  assert.equal(plan.internalWires.length, 0)
  assert.equal(plan.disconnected.length, 1)
  assert.equal(plan.disconnected[0].id, 'wire-boundary')
  assert.deepEqual(plan.unprocessed, [])
})

test('group movement refuses shared or branched connections during preflight', () => {
  const shared = groupMoveSnapshot([
    { id: 'wire-shared', net: 'SHARED', line: [0, 0, 50, 0, 100, 0], paths: [[0, 0, 50, 0, 100, 0]] },
  ], [
    { id: 'c1', designator: 'C1', x: 0, y: 0, pins: [{ number: '1', x: 0, y: 0 }] },
    { id: 'c2', designator: 'C2', x: 300, y: 0, pins: [{ number: '1', x: 300, y: 0 }] },
    { id: 'r1', designator: 'R1', x: 100, y: 0, pins: [{ number: '1', x: 100, y: 0 }] },
  ], `PROTEL NETLIST 2.0
(
SHARED
C1-1 cap-1 1
R1-1 res-1 1
C2-1 cap-2 1
)`)
  const sharedPlan = planSchematicGroupMove(shared, { type: 'moveComponentGroup', componentIds: ['c1', 'c2'], dx: 10, dy: 0 })
  assert.match(sharedPlan.unprocessed[0].reason, /其他成员/)

  const branched = groupMoveSnapshot([
    { id: 'wire-branch', net: 'BRANCH', line: [0, 0, 50, 0, 100, 0, 50, 50], paths: [[0, 0, 50, 0], [50, 0, 100, 0], [50, 0, 50, 50]] },
  ], [
    { id: 'c1', designator: 'C1', x: 0, y: 0, pins: [{ number: '1', x: 0, y: 0 }] },
    { id: 'c2', designator: 'C2', x: 300, y: 0, pins: [{ number: '1', x: 300, y: 0 }] },
    { id: 'r1', designator: 'R1', x: 100, y: 0, pins: [{ number: '1', x: 100, y: 0 }] },
  ], `PROTEL NETLIST 2.0
(
BRANCH
C1-1 cap-1 1
R1-1 res-1 1
)`)
  const branchedPlan = planSchematicGroupMove(branched, { type: 'moveComponentGroup', componentIds: ['c1', 'c2'], dx: 10, dy: 0 })
  assert.match(branchedPlan.unprocessed[0].reason, /分叉/)
})

test('group movement resolves unnamed wires from endpoint pins in the netlist', () => {
  const snapshot = groupMoveSnapshot([
    { id: 'wire-internal', net: '', line: [940, 620, 925, 620, 925, 620, 925, 585], paths: [[940, 620, 925, 620], [925, 620, 925, 585]] },
    { id: 'wire-boundary', net: '', line: [990, 590, 990, 620, 990, 620, 980, 620], paths: [[990, 590, 990, 620], [990, 620, 980, 620]] },
  ], [
    { id: 'r1', designator: 'R1', x: 960, y: 620, pins: [{ number: '1', x: 940, y: 620 }, { number: '2', x: 980, y: 620 }] },
    { id: 'r2', designator: 'R2', x: 925, y: 565, pins: [{ number: '1', x: 925, y: 585 }, { number: '2', x: 925, y: 545 }] },
    { id: 'c1', designator: 'C1', x: 990, y: 570, pins: [{ number: '1', x: 990, y: 590 }, { number: '2', x: 990, y: 550 }] },
  ], `PROTEL NETLIST 2.0
(
$1N25
R1-1 res-1 1
R2-1 res-2 1
)
(
$1N26
R1-2 res-1 2
C1-1 cap-1 1
)`)
  const plan = planSchematicGroupMove(snapshot, { type: 'moveComponentGroup', componentIds: ['r1', 'r2'], dx: -3, dy: 0 })
  assert.equal(plan.internalWires.length, 1)
  assert.equal(plan.internalWires[0].id, 'wire-internal')
  assert.equal(plan.internalWires[0].net, '$1N25')
  assert.deepEqual(plan.internalWires[0].afterRoute, [937, 620, 922, 620, 922, 585])
  assert.equal(plan.disconnected.length, 1)
  assert.equal(plan.disconnected[0].id, 'wire-boundary')
  assert.equal(plan.disconnected[0].net, '$1N26')
  assert.deepEqual(plan.unprocessed, [])
})

test('group movement refuses unnamed wires whose endpoint pins have no unique netlist network', () => {
  const snapshot = groupMoveSnapshot([
    { id: 'wire-unknown', net: '', line: [0, 0, 100, 0], paths: [[0, 0, 100, 0]] },
  ], [
    { id: 'c1', designator: 'C1', x: 0, y: 0, pins: [{ number: '1', x: 0, y: 0 }] },
    { id: 'r1', designator: 'R1', x: 100, y: 0, pins: [{ number: '1', x: 100, y: 0 }] },
  ], `PROTEL NETLIST 2.0
(
$1N1
C1-1 cap-1 1
)`)
  const plan = planSchematicGroupMove(snapshot, { type: 'moveComponentGroup', componentIds: ['c1', 'r1'], dx: 10, dy: 0 })
  assert.equal(plan.internalWires.length, 0)
  assert.equal(plan.disconnected.length, 0)
  assert.equal(plan.unprocessed.length, 1)
  assert.match(plan.unprocessed[0].reason, /无法唯一对应网表/)
})

function placementBody(designator: string | null, uniqueId: string, zIndex = 2, x = 210) {
  return [
    `{"type":"COMPONENT","id":"cap"}||{"x":${x},"y":-360}`,
    '{"type":"ATTR","id":"uid"}||' + JSON.stringify({ parentId: 'cap', key: 'Unique ID', value: uniqueId, zIndex: -5 }),
    '{"type":"ATTR","id":"ref"}||' + JSON.stringify({ parentId: 'cap', key: 'Designator', value: designator, zIndex }),
    '{"type":"ATTR","id":"other"}||{"parentId":"old","key":"Designator","value":"U1"}',
  ].join('|\n')
}

test('placement waits through repeated empty reads and separately assigned number and ID', () => {
  const baseline = placementState('cap', placementBody(null, ''))
  const empty = placementState('cap', placementBody(null, ''))
  const numbered = placementState('cap', placementBody('C?', 'gge7'))
  const final = placementState('cap', placementBody('C3', 'gge7', 10))
  assert.equal(placementIsSettled(undefined, empty, baseline), false)
  assert.equal(placementIsSettled(empty, empty, baseline), false)
  assert.equal(placementIsSettled(empty, numbered, baseline), false)
  assert.equal(placementIsSettled(numbered, final, baseline), false)
  assert.equal(placementIsSettled(final, final, baseline), true)
})

test('generated EDA placement script waits for delayed auto-numbering', async () => {
  const target = { projectUuid: 'project', sheetId: 'main' }
  const header = '{"type":"DOCHEAD"}||' + JSON.stringify({ docType: 'SCH_PAGE', uuid: target.sheetId }) + '|\n'
  const body = (designator: string | null, uniqueId: string) => header + placementBody(designator, uniqueId)
  const reads = [body(null, ''), body(null, ''), body('C?', 'gge7'), body('C3', 'gge7'), body('C3', 'gge7')]
  const eda = {
    dmt_Project: { getCurrentProjectInfo: () => ({ uuid: target.projectUuid }) },
    dmt_Schematic: { getSchematicPageInfo: () => ({ uuid: target.sheetId }) },
    dmt_SelectControl: { getCurrentDocumentInfo: () => ({ uuid: target.sheetId, tabId: 'tab' }) },
    sys_FileManager: { getDocumentSource: async () => reads.shift() },
    sch_ManufactureData: { getNetlistFile: async () => ({ text: async () => '' }) },
  }
  const script = placementSettlingScript(target, 'cap', body('C?', ''))
  const result = await new Function('eda', `return (async () => {${script}})()`)(eda)
  assert.equal(result, body('C3', 'gge7'))
  assert.equal(reads.length, 0)
})

test('placement stops on unrelated edits and on changes to assigned numbering', () => {
  const baseline = placementState('cap', placementBody(null, ''))
  const final = placementState('cap', placementBody('C3', 'gge7'))
  const movedOther = placementState('cap', placementBody('C3', 'gge7', 2, 240))
  assert.throws(() => placementIsSettled(undefined, movedOther, baseline), /其他图页变动/)
  assert.throws(() => placementIsSettled(final, placementState('cap', placementBody('C4', 'gge7')), baseline), /已分配的位号发生变化/)
  assert.throws(() => placementIsSettled(final, placementState('cap', placementBody('C3', 'gge8')), baseline), /已分配的唯一 ID 发生变化/)
})

test('schematic PNG capture prefers native region rendering, falls back and restores the tab on failure', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXC8AAAAASUVORK5CYII=', 'base64')
  let active = 'main'
  let opened = 0
  let exportPage: string | undefined
  let exportMode: 'region' | 'native' | 'legacy' | 'oversized' = 'region'
  const eda = {
    dmt_Project: { getCurrentProjectInfo: () => ({ uuid: 'project' }) },
    dmt_Schematic: {
      getSchematicPageInfo: () => ({ uuid: 'other', name: 'Other', parentSchematicUuid: 'schematic' }),
      getSchematicInfo: () => ({ name: 'TestSchematic' }),
      getAllSchematicPagesInfo: () => { throw Error('legacy export') },
    },
    dmt_SelectControl: { getCurrentDocumentInfo: () => ({ uuid: active, tabId: active }) },
    dmt_EditorControl: {
      getSplitScreenTree: () => ({ tabs: [] }),
      openDocument: (id: string) => { opened++; return id },
      activateDocument: (id: string) => { active = id; return true },
    },
    ...Object.fromEntries(['Component', 'Wire', 'Rectangle', 'Text', 'Circle', 'Arc', 'Polygon', 'Bus', 'Object'].map(kind => [
      `sch_Primitive${kind}`, { getAll: () => [], getAllPrimitiveId: () => [] },
    ])),
    sch_Primitive: { getPrimitivesBBox: () => ({ minX: 0, minY: 0, maxX: 1, maxY: 1 }) },
    sch_Document: {
      renderRegion: (options: unknown) => {
        if (exportMode !== 'region') return { ok: false }
        assert.equal(active, 'other')
        assert.deepEqual(options, { projectId: 'project', schematicName: 'TestSchematic', pageName: 'Other',
          region: { minX: -10, minY: -10, maxX: 11, maxY: 11 }, format: 'png', width: 3072 })
        return { ok: true, value: new Blob([png]) }
      },
    },
    sch_ManufactureData: {
      getExportDocumentFile: (_name: string, format: string, _options: unknown, scope: string) => {
        assert.equal(format, 'PNG')
        assert.equal(scope, 'Current Schematic Page')
        exportPage = active
        if (exportMode === 'legacy') return undefined
        if (exportMode === 'oversized') return { size: 1, arrayBuffer: async () => new ArrayBuffer(4_000_001) }
        return new Blob([png])
      },
    },
  }
  const activeOnly = new Function('eda', `return (async () => {${schematicImageScript({ projectUuid: 'project', sheetId: 'other' }, true)}})()`)
  await assert.rejects(activeOnly(eda), /活动图页已切换/)
  assert.equal(opened, 0)
  assert.equal(active, 'main')
  const run = new Function('eda', `return (async () => {${schematicImageScript({ projectUuid: 'project', sheetId: 'other' })}})()`)
  const regionImage = await run(eda)
  assert.equal(exportPage, undefined)
  assert.deepEqual(regionImage.bounds, { minX: -10, minY: -10, maxX: 11, maxY: 11 })
  assert.equal(regionImage.png.data, png.toString('base64'))
  assert.equal(active, 'main')

  exportMode = 'native'
  const image = await run(eda)
  assert.equal(exportPage, 'other')
  assert.equal(image.png.data, png.toString('base64'))
  assert.equal(active, 'main')

  exportMode = 'oversized'
  await assert.rejects(run(eda), /legacy export/)
  assert.equal(active, 'main')

  exportMode = 'legacy'
  await assert.rejects(run(eda), /legacy export/)
  assert.equal(active, 'main')
})

test('schematic hotspot keeps source-pixel offsets even when the overview was scaled', async () => {
  const source = createCanvas(1600, 800)
  const draw = source.getContext('2d')
  draw.fillStyle = '#ff0000'
  draw.fillRect(0, 0, 1600, 800)
  // Page coordinates x [-25, 25], y [5, 55] in a Y-up page with negative origin.
  draw.fillStyle = '#0000ff'
  draw.fillRect(200, 200, 400, 400)
  const sheet = {
    sheetName: 'Fixture', bounds: { minX: -50, minY: -20, maxX: 150, maxY: 80 },
    components: [], labels: [], frames: [], png: { method: 0 as const, data: source.toBuffer('image/png').toString('base64') },
  }
  const target = { projectUuid: 'project', sheetId: 'sheet' }
  const overview = createSchematicImageResult(sheet, target)
  assert.deepEqual([overview.details.width, overview.details.height], [1400, 700])
  const rectangle = { x: 0.125, y: 0.25, width: 0.25, height: 0.5 }
  const crop = createSchematicImageResult(sheet, target, { rectangle })
  assert.deepEqual(crop.details.hotspot?.rectangle, rectangle)
  assert.deepEqual([crop.details.sourceWidth, crop.details.sourceHeight, crop.details.width, crop.details.height], [1600, 800, 400, 400])
  const image = crop.content.find(part => part.type === 'image')
  assert.ok(image)
  const bitmap = await loadImage(Buffer.from(image.data, 'base64'))
  const captured = createCanvas(400, 400).getContext('2d')
  captured.drawImage(bitmap, 0, 0)
  assert.deepEqual([...captured.getImageData(0, 0, 1, 1).data], [0, 0, 255, 255])
  assert.deepEqual([...captured.getImageData(399, 399, 1, 1).data], [0, 0, 255, 255])
})

const applyTarget = { projectUuid: 'project', sheetId: 'main' }

function applyEda(extra: Record<string, unknown>) {
  return {
    dmt_Project: { getCurrentProjectInfo: () => ({ uuid: 'project' }) },
    dmt_Schematic: { getSchematicPageInfo: () => ({ uuid: 'main' }) },
    dmt_SelectControl: { getCurrentDocumentInfo: () => ({ uuid: 'main' }) },
    ...extra,
  }
}

function runApply(operation: Parameters<typeof makeApplyScript>[0], line?: number[], resolvedNet?: string, baseline?: string) {
  const script = makeApplyScript(operation, applyTarget, line, resolvedNet, baseline)
  return { script, run: (eda: unknown) => new Function('eda', `return (async () => {${script}})()`)(eda) }
}

test('generated apply script omits derived net names and passes explicit names for wires', async () => {
  const calls: unknown[][] = []
  const eda = applyEda({
    sch_PrimitiveWire: {
      create: (...args: unknown[]) => {
        calls.push(args)
        return {
          getState_PrimitiveId: () => 'wire-1', getState_Net: () => args[1] ?? '',
          getState_Line: () => args[0], getState_LineWidth: () => args[3],
        }
      },
    },
  })
  const operation = {
    type: 'connect' as const, from: { designator: 'C1', pinNumber: '1' }, to: { designator: 'R1', pinNumber: '1' },
  }
  const line = [0, 0, 100, 0]
  const derived = await runApply(operation, line, '$1N1').run(eda)
  assert.deepEqual(calls[0], [line, undefined, null, null, null])
  assert.deepEqual(derived, { id: 'wire-1', net: '', line, lineWidth: null })

  const explicit = await runApply({ ...operation, netName: 'RAIL', lineWidth: 4 }, line, '$1N1').run(eda)
  assert.deepEqual(calls[1], [line, 'RAIL', null, 4, null])
  assert.deepEqual(explicit, { id: 'wire-1', net: 'RAIL', line, lineWidth: 4 })
})

const batchTarget = { projectUuid: 'project', sheetId: 'main' }

test('batch planner preserves isolation and limits while validating continuous CLI receipts', () => {
  const connect = { operation: { type: 'connect' as const, from: {}, to: {} } }
  const label = { operation: { type: 'modifyObject' as const, objectType: 'component' as const, objectId: 'u1', patch: { nameX: 10 } } }
  const place = { operation: { type: 'placeComponent' as const, tempId: 'p', deviceUuid: 'd', libraryUuid: 'l', x: 1, y: 1 } }
  const steps = [label, label, place, ...Array(7).fill(connect)]
  const ends = []
  for (let i = 0; i < steps.length;) ends.push(i = applyBatchEnd(steps, i))
  assert.deepEqual(ends, [1, 2, 3, 8, 10])
  assert.throws(() => applyBatchEnd([], 0), /起始索引无效/)
  assert.throws(() => applyBatchEnd([connect], 1), /起始索引无效/)
  const first = { index: 0, result: { id: 'a' } }
  const second = { index: 1, result: { id: 'b' } }
  for (const completed of [[first, first], [second, first], [first], []]) {
    assert.throws(() => validateBatchResponse({ completed, source: 's' }, 2))
  }
  validateBatchResponse({ completed: [first], source: 's', failedAt: 1, phase: 'apply', error: 'failed' }, 2)
})

test('failed post-write readback reports the applied operation without attempting the next step', async () => {
  let reads = 0, writes = 0
  const eda = batchEda(() => {
    if (++reads === 2) throw Error('timeout')
    return batchDoc('base')
  }, { sch_PrimitiveComponent: { modify: () => { writes++; return true } } })
  const steps = ['a', 'b'].map(objectId => ({ operation: { type: 'modifyObject' as const, objectType: 'component' as const, objectId, patch: { name: 'X' } } }))
  const result = await runApplyBatch(steps, 'base', eda).run()
  assert.equal(writes, 1)
  assert.equal(result.phase, 'readback')
  assert.equal(result.failedAt, 0)
  assert.equal(result.completed.length, 1)
  assert.equal(result.source, undefined)
  validateBatchResponse(result, 2)
})
const batchBody = (state: string) => `{"type":"TEXT","id":"a"}||${JSON.stringify({ state })}`
const batchDoc = (body: string) => `{"type":"DOCHEAD"}||{"docType":"SCH_PAGE","uuid":"main"}|\n${batchBody(body)}`

function batchEda(source: () => string, extra: Record<string, unknown>) {
  return {
    dmt_Project: { getCurrentProjectInfo: () => ({ uuid: batchTarget.projectUuid }) },
    dmt_Schematic: { getSchematicPageInfo: () => ({ uuid: batchTarget.sheetId }) },
    dmt_SelectControl: { getCurrentDocumentInfo: () => ({ uuid: batchTarget.sheetId }) },
    sys_FileManager: { getDocumentSource: source },
    ...extra,
  }
}

function runApplyBatch(steps: Parameters<typeof makeApplyBatchScript>[0], initialBody: string, eda: unknown) {
  const script = makeApplyBatchScript(steps, batchTarget, batchBody(initialBody))
  return { script, run: () => new Function('eda', `return (async()=>{${script}})()`)(eda) }
}

test('generated CLI batch executes operations in order and refreshes its baseline after every operation', async () => {
  const calls: string[] = []
  const wireArgs: unknown[][] = []
  let body = 'base'
  const eda = batchEda(() => batchDoc(body), {
    sch_PrimitiveWire: {
      create: (...args: unknown[]) => {
        calls.push('connect')
        wireArgs.push(args)
        body = `wire-created-${wireArgs.length}`
        return { getState_PrimitiveId: () => `w${wireArgs.length}`, getState_Net: () => args[1] ?? '', getState_Line: () => args[0], getState_LineWidth: () => args[3] }
      },
      delete: () => { calls.push('delete'); body = 'wire-deleted'; return true },
    },
    sch_PrimitiveComponent: {
      modify: () => { calls.push('modify'); body = 'component-modified'; return true },
    },
  })
  const steps = [
    { operation: { type: 'connect' as const, from: {}, to: {}, netName: 'RAIL' }, line: [0, 0, 10, 0], resolvedNet: '$1N9' },
    { operation: { type: 'connect' as const, from: {}, to: {} }, line: [0, 10, 10, 10], resolvedNet: '$1N9' },
    { operation: { type: 'modifyObject' as const, objectType: 'component' as const, objectId: 'c1', patch: { designator: 'C1' } } },
    { operation: { type: 'removeObject' as const, objectType: 'wire' as const, objectId: 'w0' } },
  ]
  const { run } = runApplyBatch(steps, 'base', eda)
  const result = await run() as { completed: Array<{ index: number; result: Record<string, unknown> }>; failedAt?: number; error?: string; source: string }
  assert.deepEqual(calls, ['connect', 'connect', 'modify', 'delete'])
  assert.equal(wireArgs[0][1], 'RAIL')
  assert.equal(wireArgs[1][1], undefined)
  assert.deepEqual(result.completed.map(item => item.index), [0, 1, 2, 3])
  assert.equal(result.completed[0].result.net, 'RAIL')
  assert.equal(result.error, undefined)
  assert.equal(result.source, batchDoc('wire-deleted'))
})

test('generated CLI batch stops before the next operation and reports external edits without accepting them as a baseline', async () => {
  let body = 'base'
  let reads = 0
  let writes = 0
  const eda = batchEda(() => {
    reads += 1
    if (reads === 3) body = 'external-edit'
    return batchDoc(body)
  }, {
    sch_PrimitiveWire: { create: (...args: unknown[]) => { writes += 1; body = 'ours'; return { getState_PrimitiveId: () => 'w1', getState_Net: () => args[1] ?? '', getState_Line: () => args[0], getState_LineWidth: () => args[3] } } },
    sch_PrimitiveComponent: { modify: () => { writes += 1; return true } },
  })
  const steps = [
    { operation: { type: 'connect' as const, from: {}, to: {} }, line: [0, 0, 10, 0] },
    { operation: { type: 'modifyObject' as const, objectType: 'component' as const, objectId: 'c1', patch: { designator: 'C1' } } },
  ]
  const result = await runApplyBatch(steps, 'base', eda).run() as { completed: unknown[]; failedAt?: number; error?: string }
  assert.equal(writes, 1)
  assert.equal(result.completed.length, 1, JSON.stringify(result))
  assert.equal(result.failedAt, 1)
  assert.match(result.error ?? '', /快照后图页发生变化/)
  assert.equal((result as { source?: string }).source, batchDoc('external-edit'))
  validateBatchResponse(result as never, steps.length)
})

test('generated CLI batch reports an operation failure and does not execute subsequent operations', async () => {
  let body = 'base'
  const calls: string[] = []
  const eda = batchEda(() => batchDoc(body), {
    sch_PrimitiveWire: { create: (...args: unknown[]) => { calls.push('connect'); body = 'wire'; return { getState_PrimitiveId: () => 'w1', getState_Net: () => args[1] ?? '', getState_Line: () => args[0], getState_LineWidth: () => args[3] } } },
    sch_PrimitiveComponent: { modify: () => { calls.push('modify'); throw Error('mock API failure') } },
  })
  const steps = [
    { operation: { type: 'connect' as const, from: {}, to: {} }, line: [0, 0, 10, 0] },
    { operation: { type: 'modifyObject' as const, objectType: 'component' as const, objectId: 'c1', patch: { designator: 'C1' } } },
    { operation: { type: 'removeObject' as const, objectType: 'wire' as const, objectId: 'w0' } },
  ]
  const result = await runApplyBatch(steps, 'base', eda).run() as { completed: unknown[]; failedAt?: number; error?: string; source?: string }
  assert.deepEqual(calls, ['connect', 'modify'], JSON.stringify(result))
  assert.equal(result.completed.length, 1)
  assert.equal(result.failedAt, 1)
  assert.match(result.error ?? '', /mock API failure/)
  assert.equal(result.source, batchDoc('wire'))
})

test('CLI batch generator enforces a bounded non-empty batch and isolates component placement', () => {
  const step = { operation: { type: 'connect' as const, from: {}, to: {} }, line: [0, 0, 10, 0] }
  assert.equal(MAX_APPLY_BATCH_OPERATIONS, 5)
  assert.throws(() => makeApplyBatchScript([], batchTarget, 'body'), /不能为空/)
  assert.throws(() => makeApplyBatchScript(Array.from({ length: 6 }, () => step), batchTarget, 'body'), /最多 5 项/)
  assert.throws(() => makeApplyBatchScript([{ operation: { type: 'placeComponent', deviceUuid: 'd', libraryUuid: 'l', x: 0, y: 0, tempId: 'u1' } }], batchTarget, 'body'), /单独执行/)
  assert.match(makeApplyBatchScript([{ ...step, resolvedNet: '$1N9' }], batchTarget, 'body'), /sch_PrimitiveWire\.create\(input\.line,op\.netName\|\|undefined/)
})

test('generated apply script forwards mirror placement to the component API and returns its identity', async () => {
  const created: unknown[][] = []
  const device = { name: 'LDO-3.3' }
  const eda = applyEda({
    lib_Device: { get: () => device },
    sch_PrimitiveComponent: {
      create: (...args: unknown[]) => {
        created.push(args)
        return { getState_PrimitiveId: () => 'u1', getState_Designator: () => 'U1' }
      },
    },
  })
  const result = await runApply({
    type: 'placeComponent', deviceUuid: 'device', libraryUuid: 'lib', x: 30, y: 40, rotation: 90,
    mirror: true, tempId: 'u1', addIntoBom: false, addIntoPcb: false,
  }).run(eda)
  assert.equal(created.length, 1)
  assert.deepEqual(created[0], [device, 30, 40, undefined, 90, true, false, false])
  assert.deepEqual(result, { id: 'u1', designator: 'U1', tempId: 'u1', deviceName: 'LDO-3.3' })
})

test('generated apply script moves visible label attributes and persists later component changes', async () => {
  const attrs = [
    { id: 'name', parent: 'u1', key: 'Name', visible: true, value: 'LDO', x: 1, y: 2, rotation: 0 },
    { id: 'name-hidden', parent: 'u1', key: 'Name', visible: false, value: 'hidden', x: 5, y: 6, rotation: 0 },
    { id: 'ref', parent: 'u1', key: 'Designator', visible: true, value: 'U1', x: 3, y: 4, rotation: 0 },
    { id: 'other', parent: 'u2', key: 'Name', visible: true, value: 'other', x: 7, y: 8, rotation: 0 },
  ]
  const modified: unknown[][] = []
  const eda = applyEda({
    sch_PrimitiveAttribute: {
      getAll: () => attrs.map(attr => ({
        getState_PrimitiveId: () => attr.id, getState_ParentPrimitiveId: () => attr.parent,
        getState_Key: () => attr.key, getState_ValueVisible: () => attr.visible,
        getState_Value: () => attr.value, getState_X: () => attr.x, getState_Y: () => attr.y,
        getState_Rotation: () => attr.rotation,
      })),
      modify: (id: string, patch: { x?: number; y?: number }) => {
        modified.push([id, patch])
        const attr = attrs.find(item => item.id === id)
        if (!attr) throw Error('missing attribute')
        attr.x = patch.x ?? attr.x
        attr.y = patch.y ?? attr.y
        return true
      },
    },
    sch_PrimitiveComponent: {
      modify: (...args: unknown[]) => { modified.push(args); return true },
    },
  })
  const result = await runApply({
    type: 'modifyObject', objectType: 'component', objectId: 'u1',
    patch: { nameX: 8, nameY: 9, designatorX: 10, designatorY: 11 },
  }).run(eda)
  assert.deepEqual(result, { id: 'u1', modified: true })
  assert.deepEqual(modified, [['name', { x: 8, y: 9 }], ['ref', { x: 10, y: 11 }]])
  assert.deepEqual([attrs[0].x, attrs[0].y], [8, 9])
  assert.deepEqual([attrs[1].x, attrs[1].y], [5, 6])
  assert.deepEqual([attrs[2].x, attrs[2].y], [10, 11])

  modified.splice(0)
  await runApply({
    type: 'modifyObject', objectType: 'component', objectId: 'u1',
    patch: { nameX: 12, y: 20 },
  }).run(eda)
  assert.deepEqual(modified, [['name', { x: 12, y: 9 }], ['u1', { y: 20 }]])

  attrs[0].visible = false
  await assert.rejects(runApply({
    type: 'modifyObject', objectType: 'component', objectId: 'u1',
    patch: { nameX: 1 },
  }).run(eda), /可见属性缺失或不唯一/)
})

type VerifySnapshot = Parameters<typeof verifyAppliedOperations>[2]
type VerifyResolved = Parameters<typeof verifyAppliedOperations>[0]

function applyPart(id: string, designator: string, pins: Array<{ number: string; x: number; y: number }>,
  patch: Partial<VerifySnapshot['components'][number]> = {}): VerifySnapshot['components'][number] {
  return {
    id, componentType: 'part', uniqueId: id, designator, name: designator, x: 0, y: 0, rotation: 0, mirror: false,
    bounds: { minX: -5, minY: -5, maxX: 5, maxY: 5 }, labels: [],
    pins: pins.map(pin => ({ ...pin, name: pin.number, rotation: 0 })), ...patch,
  }
}

function applyWire(id: string, line: number[], patch: Partial<VerifySnapshot['wires'][number]> = {}): VerifySnapshot['wires'][number] {
  const xs = line.filter((_, index) => index % 2 === 0)
  const ys = line.filter((_, index) => index % 2 === 1)
  return {
    id, net: '', width: 10, color: null, lineType: null, line: [...line], paths: [[...line]],
    bounds: { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) }, ...patch,
  }
}

function verifySnapshot(components: VerifySnapshot['components'], wires: VerifySnapshot['wires'], netlist: string): VerifySnapshot {
  return {
    projectUuid: 'project', projectName: 'fixture', sheetId: 'main', sheetName: 'Main', coordinateUnit: '10mil',
    gridSpacing: null, components, wires, obstacles: [], netlist, hash: 'fixture',
  }
}

const anonymousNetlist = `PROTEL NETLIST 2.0
(
$1N1
C1-1 cap-1 1
R1-1 res-1 1
)`

test('readback accepts a two-pin anonymous wire and rejects missing, conflicting, or duplicate networks', () => {
  const parts = [
    applyPart('c1', 'C1', [{ number: '1', x: 0, y: 0 }]),
    applyPart('r1', 'R1', [{ number: '1', x: 100, y: 0 }]),
  ]
  const resolved: VerifyResolved = [{
    operation: { type: 'connect', from: { designator: 'C1', pinNumber: '1' }, to: { designator: 'R1', pinNumber: '1' } },
    line: [0, 0, 100, 0], resolvedNet: '$1N1',
  }]
  const wire = applyWire('w1', [0, 0, 100, 0], { net: '' })
  const pass = verifyAppliedOperations(resolved, [{ index: 0, id: 'w1' }], verifySnapshot(parts, [wire], anonymousNetlist))
  assert.equal(pass[0].verified, true)
  assert.equal(pass[0].net, '$1N1')
  assert.equal(pass[0].status, 'passed')

  const missing = verifyAppliedOperations(resolved, [{ index: 0, id: 'missing' }], verifySnapshot(parts, [wire], anonymousNetlist))
  assert.equal(missing[0].verified, false)
  assert.equal(missing[0].status, 'failed')

  const disconnected = verifyAppliedOperations(resolved, [{ index: 0, id: 'w1' }], verifySnapshot(parts, [wire],
    'PROTEL NETLIST 2.0\n(\n$1N1\nC1-1 cap-1 1\n)'))
  assert.equal(disconnected[0].verified, false)

  const conflictNet = verifyAppliedOperations(resolved, [{ index: 0, id: 'w1' }],
    verifySnapshot(parts, [applyWire('w1', [0, 0, 100, 0], { net: 'OTHER' })], anonymousNetlist))
  assert.equal(conflictNet[0].verified, false)

  const conflictResolved = verifyAppliedOperations([{ ...resolved[0], resolvedNet: 'VCC' }], [{ index: 0, id: 'w1' }],
    verifySnapshot(parts, [wire], anonymousNetlist))
  assert.equal(conflictResolved[0].verified, false)

  const duplicate = verifyAppliedOperations(resolved, [{ index: 0, id: 'w1' }], verifySnapshot(parts, [wire],
    `${anonymousNetlist}\n(\n$1N1\nC1-1 cap-1 2\nR1-1 res-1 2\n)`))
  assert.equal(duplicate[0].verified, false)
})

test('readback accepts a power symbol anchored on an unlabelled wire with one net', () => {
  const parts = [
    applyPart('c1', 'C1', [{ number: '1', x: 0, y: 0 }]),
    applyPart('r1', 'R1', [{ number: '1', x: 100, y: 0 }]),
    { ...applyPart('gnd', 'GND', [], { componentType: 'netflag', name: 'GND' }), x: 50, y: 0 },
  ]
  const netlist = 'PROTEL NETLIST 2.0\n(\nGND\nC1-1 cap-1 1\nR1-1 res-1 1\n)'
  const resolved: VerifyResolved = [{
    operation: { type: 'placeNetSymbol', kind: 'Ground', netName: 'GND', x: 50, y: 0, rotation: 0 },
  }]
  const pass = verifyAppliedOperations(resolved, [{ index: 0, id: 'gnd' }],
    verifySnapshot(parts, [applyWire('w1', [0, 0, 100, 0])], netlist))
  assert.equal(pass[0].verified, true)
  assert.equal(pass[0].anchorNet, 'GND')

  const missingSymbol = verifyAppliedOperations(resolved, [{ index: 0, id: 'gnd' }],
    verifySnapshot(parts.slice(0, 2), [applyWire('w1', [0, 0, 100, 0])], netlist))
  assert.equal(missingSymbol[0].verified, false)
  assert.equal(missingSymbol[0].found, false)
  assert.equal(missingSymbol[0].anchorFound, true)

  const wrongAnchor = verifyAppliedOperations(resolved, [{ index: 0, id: 'gnd' }],
    verifySnapshot(parts, [], netlist))
  assert.equal(wrongAnchor[0].verified, false)
  assert.equal(wrongAnchor[0].anchorFound, false)

  const wrongNet = verifyAppliedOperations(resolved, [{ index: 0, id: 'gnd' }],
    verifySnapshot(parts, [applyWire('w1', [0, 0, 100, 0])],
      'PROTEL NETLIST 2.0\n(\nGND\nC1-1 cap-1 1\n)\n(\nOTHER\nR1-1 res-1 1\n)'))
  assert.equal(wrongNet[0].verified, false)
})

test('readback rejects mirror mismatches for placement and component modification', () => {
  const placed: VerifyResolved = [{
    operation: { type: 'placeComponent', deviceUuid: 'd', libraryUuid: 'l', x: 10, y: 20, rotation: 180, mirror: true, tempId: 'u1' },
  }]
  const mirrored = applyPart('u1', 'U1', [], {
    x: 10, y: 20, rotation: 180, mirror: true, device: { uuid: 'd', libraryUuid: 'l', name: 'LDO' },
  })
  const pass = verifyAppliedOperations(placed, [{ index: 0, id: 'u1', deviceName: 'LDO' }], verifySnapshot([mirrored], [], ''))
  assert.equal(pass[0].verified, true)
  assert.equal(pass[0].mirror, true)

  const unmirrored = verifyAppliedOperations(placed, [{ index: 0, id: 'u1', deviceName: 'LDO' }],
    verifySnapshot([{ ...mirrored, mirror: false }], [], ''))
  assert.equal(unmirrored[0].verified, false)

  const modified: VerifyResolved = [{
    operation: { type: 'modifyObject', objectType: 'component', objectId: 'u1', patch: { mirror: false } },
  }]
  assert.equal(verifyAppliedOperations(modified, [{ index: 0, id: 'u1' }],
    verifySnapshot([{ ...mirrored, mirror: false }], [], ''))[0].verified, true)
  assert.equal(verifyAppliedOperations(modified, [{ index: 0, id: 'u1' }],
    verifySnapshot([mirrored], [], ''))[0].verified, false)
})

test('readback verifies label coordinates against the original label identity', () => {
  const labels = [
    { id: 'ref', key: 'Designator', value: 'U1', x: 1, y: 2, rotation: 0 },
    { id: 'name', key: 'Name', value: 'LDO', x: 3, y: 4, rotation: 0 },
  ]
  const before = verifySnapshot([applyPart('u1', 'U1', [], { labels })], [], '')
  const moved = labels.map(label => label.id === 'ref' ? { ...label, x: 10, y: 20 } : label)
  const resolved: VerifyResolved = [{
    operation: { type: 'modifyObject', objectType: 'component', objectId: 'u1', patch: { designatorX: 10, designatorY: 20 } },
  }]
  const pass = verifyAppliedOperations(resolved, [{ index: 0, id: 'u1' }],
    verifySnapshot([applyPart('u1', 'U1', [], { labels: moved })], [], ''), before)
  assert.equal(pass[0].verified, true)

  const unchanged = verifyAppliedOperations(resolved, [{ index: 0, id: 'u1' }],
    verifySnapshot([applyPart('u1', 'U1', [], { labels })], [], ''), before)
  assert.equal(unchanged[0].verified, false)

  const replaced = moved.map(label => label.id === 'ref' ? { ...label, id: 'new-ref' } : label)
  const replacedResult = verifyAppliedOperations(resolved, [{ index: 0, id: 'u1' }],
    verifySnapshot([applyPart('u1', 'U1', [], { labels: replaced })], [], ''), before)
  assert.equal(replacedResult[0].verified, false)
})

test('recovery hash covers labels and mirror while ignoring non-semantic ordering and sheet frames', () => {
  const labels = [
    { id: 'ref', key: 'Designator', value: 'U1', x: 1, y: 2, rotation: 0 },
    { id: 'name', key: 'Name', value: 'LDO', x: 3, y: 4, rotation: 0 },
  ]
  const base = verifySnapshot([
    applyPart('u1', 'U1', [{ number: '1', x: 0, y: 0 }], { labels, mirror: true }),
    { ...applyPart('sheet', '', []), componentType: 'sheet' },
  ], [applyWire('w1', [0, 0, 100, 0], { net: '$1N1' })], anonymousNetlist)
  const hash = recoveryHash(base)
  assert.match(hash, /^[0-9a-f]{64}$/)

  const reordered = verifySnapshot([
    { ...applyPart('sheet', '', []), componentType: 'sheet', x: 99 },
    base.components[0],
  ], base.wires, `${anonymousNetlist}\n` )
  assert.equal(recoveryHash(reordered), hash)
  const reversedNetlist = anonymousNetlist.replace('C1-1 cap-1 1\nR1-1 res-1 1', 'R1-1 res-1 1\nC1-1 cap-1 1')
  assert.equal(recoveryHash(verifySnapshot(base.components, base.wires, reversedNetlist)), hash)

  const movedLabel = labels.map(label => label.id === 'ref' ? { ...label, x: 9 } : label)
  assert.notEqual(recoveryHash(verifySnapshot([
    applyPart('u1', 'U1', [{ number: '1', x: 0, y: 0 }], { labels: movedLabel, mirror: true }),
  ], base.wires, anonymousNetlist)), hash)
  assert.notEqual(recoveryHash(verifySnapshot([
    applyPart('u1', 'U1', [{ number: '1', x: 0, y: 0 }], { labels, mirror: false }),
  ], base.wires, anonymousNetlist)), hash)
  assert.notEqual(recoveryHash(verifySnapshot([
    applyPart('u1', 'U1', [{ number: '1', x: 0, y: 0 }], { labels, mirror: true }),
  ], [applyWire('w1', [0, 0, 100, 0], { net: '$1N1', color: 'red' })], anonymousNetlist)), hash)
  assert.throws(() => recoveryHash(verifySnapshot([], [], 'invalid')), /无法核对原理图网表/)
})
