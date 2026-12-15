import assert from 'node:assert/strict'
import test from 'node:test'
import { decode } from '@toon-format/toon'
import { schematicImageScript } from './easyeda-schematic-image.js'
import { createSchematicTool, planSchematicGroupMove, wireCoversPath, wirePaths } from './easyeda-schematic.js'
import { placementIsSettled, placementSettlingScript, placementState } from './schematic-history.js'
import { parseProtel2 } from './schematic-netlist.js'
import { buildQueryGraph } from './schematic-query-graph.js'
import { createGraphQuery, graphToolResult } from './schematic-query.js'
import type { GraphRequest, Selector } from './schematic-query-schema.js'
import { querySourceScript, type QuerySource, type SourcePlan } from './schematic-query-source.js'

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

test('incomplete schematic targets return actionable errors before accessing EDA', async () => {
  const tool = createSchematicTool()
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
      openDocument: (id: string) => { opened.push(id); return id },
      activateDocument: (id: string) => { active = id; return true },
    },
    sch_PrimitiveComponent: { getAll: () => { scanned.push(active); return [] } },
  }
  const run = (plan: SourcePlan) => new Function('eda', `return (async () => {${querySourceScript({ ...plan, components: true })}})()`)(eda)

  assert.deepEqual((await run({})).sheets.map((page: { uuid: string }) => page.uuid), ['main'])
  assert.deepEqual(scanned.splice(0), ['main'])
  assert.deepEqual(opened, [])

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

test('schematic PNG capture uses the current-page exporter and restores the tab on failure', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXC8AAAAASUVORK5CYII=', 'base64')
  let active = 'main'
  let exportPage: string | undefined
  let exportMode: 'native' | 'legacy' | 'oversized' = 'native'
  const eda = {
    dmt_Project: { getCurrentProjectInfo: () => ({ uuid: 'project' }) },
    dmt_Schematic: {
      getSchematicPageInfo: () => ({ uuid: 'other', name: 'Other', parentSchematicUuid: 'schematic' }),
      getAllSchematicPagesInfo: () => { throw Error('legacy export') },
    },
    dmt_SelectControl: { getCurrentDocumentInfo: () => ({ uuid: active, tabId: active }) },
    dmt_EditorControl: {
      openDocument: (id: string) => id,
      activateDocument: (id: string) => { active = id; return true },
    },
    ...Object.fromEntries(['Component', 'Wire', 'Rectangle', 'Text', 'Circle', 'Arc', 'Polygon', 'Bus', 'Object'].map(kind => [
      `sch_Primitive${kind}`, { getAll: () => [], getAllPrimitiveId: () => [] },
    ])),
    sch_Primitive: { getPrimitivesBBox: () => ({ minX: 0, minY: 0, maxX: 1, maxY: 1 }) },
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
  const run = new Function('eda', `return (async () => {${schematicImageScript({ projectUuid: 'project', sheetId: 'other' })}})()`)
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
