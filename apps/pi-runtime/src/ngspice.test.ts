// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createUserQuestionTool } from './ask-user.js'
import { createSchematicWriteTool } from './easyeda-schematic.js'
import { DesignStore, digest } from './design-store.js'
import { createNgspiceTool, simulationSession } from './ngspice.js'
import { simulate } from './ngspice-engine.js'
import { buildDeck, circuitFromSheet } from './spice-circuit.js'
import { findModels } from './spice-models.js'

const engine = { skip: process.platform !== 'win32' && !process.env.BOARDX_NGSPICE_PATH }
const target = { projectUuid: 'fixture', sheetId: 'page' }
function divider(first = 'R1', value = '4.7kΩ', firstConnectedPin = '2') {
  const components = [first, 'R2'].map((designator, i) => ({ id: `id${i}`, designator, name: '', componentType: 'part', x: 0, y: 0, rotation: 0,
    properties: { Value: i ? '10kΩ' : value }, pins: ['2', '1'].map(number => ({ number, name: number, x: 0, y: 0 })) }))
  return circuitFromSheet({ project: { uuid: target.projectUuid, name: 'test' }, schematicUuid: 's', coverageIssues: [], edaApiCalls: 0,
    sheets: [{ uuid: target.sheetId, name: 'sheet', parentSchematicUuid: 's', components,
      netlist: `PROTEL NETLIST 2.0\n(\nOUT\n${first}-${firstConnectedPin} part\nR2-1 part\n)` }] }, target)
}
const bench = { ground: 'open_R2_2', sources: ['Vin open_R1_1 0 5'], analysis: ['.op'] }
async function workspace(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'boardx-simulation-test-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  return cwd
}
type Tool = ReturnType<typeof createNgspiceTool>
async function invoke(tool: Tool, cwd: string, args: Omit<Parameters<Tool['execute']>[1], 'target'>) {
  const result = await tool.execute('test', { target, ...args }, undefined, undefined, { cwd } as never)
  return { ...result, details: result.details as Record<string, unknown> }
}

test('Protel2 inspection requires explicit test boundaries and preserves SI magnitude', async t => {
  const store = new DesignStore(await workspace(t), target.projectUuid)
  assert.throws(() => divider('R1', '1k', '9'), /未核对的引脚/)
  await assert.rejects(buildDeck(store, divider(), { ...bench, sources: [] }, {}), /边界/)
  await assert.rejects(buildDeck(store, divider(), bench, { R3: '1k' }), /位号/)
  const { netlist } = await buildDeck(store, divider(), bench, { R1: '1MΩ', R2: '1mΩ' })
  assert.match(netlist, /R1 OUT open_R1_1 1Meg/)
  assert.match(netlist, /R2 0 OUT 1m/)
})

test('search and bind subcircuit to real pin numbers; stale files and unsafe directives are rejected', async t => {
  const store = new DesignStore(await workspace(t), target.projectUuid)
  const file = join(store.workspace, 'demo.lib')
  await writeFile(file, '* fixture\n.subckt LOAD IN OUT\nRload IN OUT 10k\n.ends LOAD')
  const { matches } = await findModels(store, 'load')
  assert.deepEqual(matches[0].models[0].pins, ['IN', 'OUT'])
  const model = { ref: 'U1', name: 'LOAD', source: matches[0].source, hash: matches[0].hash, part: 'LOAD', pins: ['1', '2'], evidence: 'fixture: 1 IN, 2 OUT' }
  const circuit = divider('U1', 'LOAD')
  circuit.parts[0].pins[0].name = 'OUT'
  circuit.parts[0].pins[1].name = 'IN'
  const setup = { ...bench, sources: ['Vin open_U1_1 0 5'] }
  await assert.rejects(buildDeck(store, circuit, setup, {}), /需要查找/)
  await assert.rejects(buildDeck(store, circuit, { ...setup, models: [{ ...model, pins: ['1', '3'] }] }, {}), /不存在引脚/)
  await assert.rejects(buildDeck(store, circuit, { ...setup, models: [{ ...model, part: 'unknown' }] }, {}), /型号不匹配/)
  await assert.rejects(buildDeck(store, circuit, { ...setup, models: [{ ...model, pins: ['2', '1'] }] }, {}), /冲突/)
  await assert.rejects(buildDeck(store, circuit, { ...setup, models: [{ ...model, applicability: { kind: 'vendor', analyses: ['ac'] } }] }, {}), /未声明支持/)
  const deck = await buildDeck(store, circuit, { ...setup, models: [model] }, {})
  assert.match(deck.netlist, /X_U1 open_U1_1 OUT LOAD/)
  if (!engine.skip) assert.equal((await simulate(deck.netlist)).metrics['v(out)'], 2.5)
  await writeFile(file, '.model TEST D\n.include other.lib')
  await assert.rejects(buildDeck(store, circuit, { ...setup, models: [model] }, {}), /已变化/)
  assert.match((await findModels(store, 'TEST')).issues[0], /include/)
  assert.equal((await findModels(store, '', '../other.lib')).status, 'unavailable')
})

test('a replacement .model is used only with its checked file, terminal order and explicit candidate flag', async t => {
  const store = new DesignStore(await workspace(t), target.projectUuid)
  const circuit = divider('D1', 'ORIGINAL')
  await writeFile(join(store.workspace, 'diode.mod'), '.model DEMO D (IS=1e-14)')
  const { source, hash } = (await findModels(store, 'demo')).matches[0]
  const model = { ref: 'D1', name: 'DEMO', part: 'DEMO', source, hash, replacement: true, evidence: 'fixture 1=A 2=K', pins: ['1', '2'] }
  const setup = { ...bench, sources: ['Vin open_D1_1 0 5'], models: [model] }
  const deck = await buildDeck(store, circuit, setup, {})
  assert.match(deck.netlist, /D_D1 open_D1_1 OUT DEMO/)
  assert.equal(circuit.parts[0].value, 'ORIGINAL')
  if (!engine.skip) {
    const result = await simulate(deck.netlist)
    assert.equal(result.status, 'completed')
    assert.ok(result.metrics['v(out)'] > 4 && result.metrics['v(out)'] < 5)
  }
})

test('model registration freezes checked bytes across local edits and retains binding provenance', async t => {
  const cwd = await workspace(t)
  const modelPath = join(cwd, 'approximate.lib')
  const original = '.subckt LOAD IN OUT\nRfixture IN OUT 10k\n.ends LOAD\n'
  await writeFile(modelPath, original)
  const tool = createNgspiceTool()
  const added = await invoke(tool, cwd, { action: 'register_model', source: 'approximate.lib',
    registration: { hash: digest(original), manufacturer: 'Fixture', part: 'LOAD', version: '2026.1', kind: 'approximate', limitations: 'lumped resistor only' } })
  assert.equal(added.details.status, 'registered', JSON.stringify(added.details))
  const binding = added.details.binding as { source: string; hash: string }
  const circuits = divider('U1', 'LOAD')
  const setup = { ...bench, sources: ['Vin open_U1_1 0 5'], models: [{ ...binding, ref: 'U1', name: 'LOAD', part: 'LOAD', pins: ['1', '2'], evidence: 'project fixture' }] }
  await writeFile(modelPath, original.replace('10k', '20k'))
  const store = new DesignStore(cwd, target.projectUuid)
  const deck = await buildDeck(store, circuits, setup, {})
  assert.match(deck.netlist, /Rfixture IN OUT 10k/)
  const mapping = deck.mappings[0]
  assert.ok('applicability' in mapping)
  assert.equal(mapping.applicability?.kind, 'approximate')
  await assert.rejects(buildDeck(store, circuits, { ...setup, models: [{ ...setup.models[0], applicability: { kind: 'vendor' } }] }, {}), /模型类别不一致/)
  const other = await invoke(tool, cwd, { action: 'register_model', source: 'approximate.lib',
    registration: { hash: digest(original.replace('10k', '20k')), manufacturer: 'Fixture', part: 'LOAD', version: '2026.2', kind: 'approximate' } })
  assert.notEqual(other.details.id, added.details.id)
  const listed = await invoke(tool, cwd, { action: 'find_models', query: 'LOAD' })
  assert.deepEqual((listed.details.registered as { version: string }[]).map(model => model.version).sort(), ['2026.1', '2026.2'])

  const cachedUrl = 'https://models.example.invalid/fixture.lib'
  const cachedHash = await store.cache(Buffer.from(`${cachedUrl}\n${original}`))
  const cached = await invoke(tool, cwd, { action: 'register_model', source: cachedUrl,
    registration: { hash: cachedHash, manufacturer: 'Fixture', part: 'LOAD', version: 'cached', kind: 'approximate' } })
  assert.equal(cached.details.contentHash, digest(original))
  assert.equal(cached.details.status, 'registered')
})

test('real engine measures baseline and candidate, persists comparable results, and rejects missing metrics', engine, async t => {
  const cwd = await workspace(t)
  const read = async () => divider()
  const tool = createNgspiceTool({ read })
  const args = { baseNetlistHash: divider().netlistHash, bench, metric: { name: 'v(OUT)', min: 2.49, max: 2.51 } }
  const baseline = await invoke(tool, cwd, args)
  assert.equal(baseline.details.met, false)
  const candidate = await invoke(tool, cwd, { ...args, changes: { R1: '10k' } })
  assert.equal(candidate.details.met, true)
  assert.equal(candidate.details.value, 2.5)
  assert.equal(candidate.details.applied, false)
  assert.equal((candidate.details.comparison as { previousRunId: string }).previousRunId, baseline.details.runId)
  const unavailable = await invoke(tool, cwd, { ...args, metric: { ...args.metric, name: 'missing' } })
  assert.equal(unavailable.details.status, 'unavailable')
  assert.equal(unavailable.details.met, undefined)
  assert.equal((await invoke(createNgspiceTool(), cwd, { action: 'history' })).details.total, 3)
  const stored = await invoke(tool, cwd, { action: 'history', runId: candidate.details.runId as string })
  assert.match(String(stored.details.netlist), /R1 OUT open_R1_1 10k/)
  assert.equal((await invoke(tool, cwd, { ...args, baseNetlistHash: digest('old') })).isError, true)
})

test('user must select and confirm a matching, unchanged simulation before the existing writer runs', engine, async t => {
  const cwd = await workspace(t)
  let circuit = divider()
  const read = async () => circuit
  const writes: unknown[] = []
  const write = createSchematicWriteTool()
  write.execute = async (_id, input) => {
    writes.push(input)
    return { content: [], details: { status: 'applied', receipt: { saved: true, verified: true } } }
  }
  let confirm = false
  const api = createUserQuestionTool(event => {
    if (event.type !== 'user_question') return
    const { id, questions } = event.request as { id: string; questions: { options: string[] }[] }
    api.resolve(id, { answers: [{ selected: [questions[0].options[0]] }, { selected: [questions[1].options[confirm ? 0 : 1]] }], supplement: '' })
  })
  const tool = createNgspiceTool({ read, write, ask: api.ask })
  const candidate = await invoke(tool, cwd, { bench, baseNetlistHash: circuit.netlistHash, changes: { R1: '10k' } })
  const apply = { action: 'apply' as const, runId: candidate.details.runId as string }
  assert.equal((await invoke(tool, cwd, apply)).details.status, 'cancelled')
  const unattended = simulationSession(write)
  assert.equal((await invoke(unattended.simulation, cwd, apply)).isError, true)
  assert.equal((await unattended.write.execute('direct', { target, operations: [] }, undefined, undefined, {} as never)).isError, true)
  const sessionManager = { getBranch: () => [{ type: 'message', message: { role: 'toolResult', toolName: tool.name, details: candidate.details } }] }
  const replay = await simulationSession(write).write.execute('replay', { target, operations: [
    { type: 'modifyObject', objectType: 'component', objectId: 'id0', patch: { value: '10k' } },
  ] }, undefined, undefined, { sessionManager } as never)
  assert.equal(replay.isError, true)
  confirm = true
  circuit = divider('R1', '6k')
  assert.match(String((await invoke(tool, cwd, apply)).details.error), /变化/)
  assert.equal(writes.length, 0)
  circuit = divider()
  assert.deepEqual((await invoke(tool, cwd, apply)).details.receipt, { saved: true, verified: true })
  assert.deepEqual(writes, [{ target, operations: [{ type: 'modifyObject', objectType: 'component', objectId: 'id0', patch: { value: '10k' } }] }])
})

test('native export compatibility, measured transients and failed measurement diagnostics', engine, async t => {
  const cwd = await workspace(t)
  const netlist = 'divider\nVin in 0 5\nR1 in out 1k\nR2 out 0 1k\n.tran 1u 10u\n.meas tran vavg AVG v(out)\n.end'
  const exportNetlist = async () => ({ ...target, netlist, netlistHash: digest(netlist), sheetName: 'sheet', projectName: 'test' })
  const tool = createNgspiceTool({ exportNetlist })
  const result = await invoke(tool, cwd, { metric: { name: 'vavg', min: 2 } })
  assert.equal(result.details.value, 2.5)
  const bad = await invoke(tool, cwd, { candidateNetlist: netlist.replace('v(out)', 'v(missing)'), baseNetlistHash: digest(netlist) })
  assert.equal(bad.details.status, 'failed')
  assert.deepEqual(bad.details.metrics, {})
  assert.equal((await invoke(tool, cwd, { candidateNetlist: netlist })).isError, true)
  await assert.rejects(simulate('invalid\n.control\n.endc\n.end'), /control/)
})
