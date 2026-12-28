// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'
import { createSimulationExperimentTool, type SimulationRequest } from './simulation-experiment.js'
import { nativeSimulationCaptureScript } from './simulation-native-snapshot.js'
import { circuitFromSheet } from './spice-circuit.js'
import { DesignStore, digest } from './design-store.js'

type Tool = ReturnType<typeof createSimulationExperimentTool>
type Input = SimulationRequest
const engine = { skip: process.platform !== 'win32' && !process.env.BOARDX_NGSPICE_PATH }

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'boardx-experiment-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function call(tool: Tool, params: Input, signal?: AbortSignal): Promise<Record<string, any> & { isError?: boolean }> {
  const result = await tool.execute('test', params, signal, undefined, {} as never)
  return { isError: result.isError, ...result.details as Record<string, any> }
}

async function settled(tool: Tool, runId: string) {
  const timeout = AbortSignal.timeout(30_000)
  let current
  do {
    timeout.throwIfAborted()
    current = await call(tool, { action: 'status', runId, waitMs: 8000 }, timeout)
    assert.equal(current.isError, false, current.error)
  } while (current.status === 'queued' || current.status === 'running')
  return current
}

test('standalone divider batch persists evidence, evaluates cases, and reuses exact duplicates', engine, async t => {
  const root = await fixture(t)
  const tool = createSimulationExperimentTool(root)
  const deck = 'Divider batch\nVin in 0 5\nR1 in out {{R}}\nR2 out 0 1k\n.op\n.save v(out)\n.end'
  const result = await call(tool, { action: 'submit', source: { kind: 'spice', deck, cases: [
    { label: 'balanced', values: { R: 1000 } }, { label: 'larger', values: { R: 3000 } }, { label: 'same again', values: { R: 1000 } },
  ] }, expect: { signal: 'v(out)', metric: 'maximum', min: 2.49, max: 2.51 } })
  assert.equal(result.isError, false, result.error)
  const resumed = createSimulationExperimentTool(root)
  const status = await settled(resumed, result.runId)
  assert.equal(status.status, 'completed', JSON.stringify(status))
  assert.equal(status.simulations, 2)
  assert.deepEqual(status.cases.map((entry: any) => [entry.check.value, entry.check.status]), [[2.5, 'passed'], [1.25, 'not_met'], [2.5, 'passed']])
  assert.equal(status.cases[2].reusedCase, 0)
  assert.equal(status.cases[2].artifacts.raw, status.cases[0].artifacts.raw)
  assert.match(await readFile(join(root, status.cases[0].artifacts.deck), 'utf8'), /R1 in out 1000\n.*\n\.op/)
  assert.ok((await lstat(join(root, status.cases[0].artifacts.raw))).size > 0)
  const topology = await call(resumed, { action: 'waveform', runId: result.runId, caseIndex: 2 })
  assert.deepEqual(topology.signals, [{ name: 'v(out)', quantity: 'voltage', unit: 'V' }])
  const read = await call(resumed, { action: 'waveform', runId: result.runId, caseIndex: 2, signal: 'v(OUT)', buckets: 1 })
  assert.deepEqual(read.preview.points, [[0, 2.5]])
  const otherProject = await call(createSimulationExperimentTool(root, 'other-eda-project'), { action: 'status', runId: result.runId })
  assert.equal(otherProject.isError, true)
  const rawPath = join(root, status.cases[0].artifacts.raw)
  const file = await open(rawPath, 'r+')
  try { await file.write(Buffer.from([1]), 0, 1, (await file.stat()).size - 8) } finally { await file.close() }
  const changed = await call(resumed, { action: 'waveform', runId: result.runId, caseIndex: 0, signal: 'v(out)' })
  assert.match(changed.error, /原始波形已变化/)
})

test('multi-constraint experiments stop early, preserve unfinished work and resume only unexecuted cases', engine, async t => {
  const root = await fixture(t)
  const tool = createSimulationExperimentTool(root, undefined, { boardxProjectId: 'fixture-a' })
  const deck = 'Optimization limits\nV1 in 0 5\nR1 in out {{R}}\nR2 out 0 1k\n.op\n.save v(out)\n.end'
  const first = await call(tool, { action: 'submit', source: { kind: 'spice', deck, cases: [500, 1000, 1500].map(R => ({ label: String(R), values: { R } })) },
    checks: { lower: { signal: 'v(out)', metric: 'minimum', min: 2.49 }, upper: { signal: 'v(out)', metric: 'maximum', max: 2.51 } }, stopOnPass: true })
  const stopped = await settled(tool, first.runId)
  assert.equal(stopped.stoppedEarly, true)
  assert.equal(stopped.simulations, 2)
  assert.deepEqual(stopped.cases.map((item: any) => item.checks?.upper.status), ['not_met', 'passed', undefined])
  assert.equal(stopped.cases[2].status, 'skipped_after_pass')
  const next = await call(tool, { action: 'resume', runId: first.runId })
  const resumed = await settled(tool, next.runId)
  assert.equal(resumed.parentRunId, first.runId)
  assert.equal(resumed.simulations, 1)
  assert.equal(resumed.cases[0].label, '1500')
  assert.ok(Math.abs(resumed.cases[0].checks.lower.value - 2) < 1e-10)
  const history = await call(tool, { action: 'history' })
  assert.deepEqual(history.entries.map((item: any) => item.id), [next.runId, first.runId])
  const isolated = await call(createSimulationExperimentTool(root, undefined, { boardxProjectId: 'fixture-b' }), { action: 'history' })
  assert.equal(isolated.total, 0)
})

test('the trusted grouped OP driver preserves distinct circuit outputs and starts only one engine', engine, async t => {
  const root = await fixture(t)
  const tool = createSimulationExperimentTool(root)
  const deck = 'Grouped divider\nVin in 0 5\nR1 in out {{R}}\nR2 out 0 1k\n.op\n.save v(out)\n.end'
  const grouped = await call(tool, { action: 'submit', execution: 'grouped_op', source: { kind: 'spice', deck, cases: [1000, 3000, 1000].map(R => ({ label: String(R), values: { R } })) } })
  const status = await settled(tool, grouped.runId)
  assert.equal(status.status, 'completed', JSON.stringify(status))
  assert.equal(status.engineInvocations, 1)
  assert.equal(status.simulations, 2)
  assert.equal(status.cases[2].reusedCase, 0)
  for (const [caseIndex, expected] of [2.5, 1.25, 2.5].entries()) {
    const read = await call(tool, { action: 'waveform', runId: grouped.runId, caseIndex, signal: 'v(out)' })
    assert.ok(Math.abs(read.max[1] - expected) < 1e-10)
    assert.doesNotMatch(await readFile(join(root, status.cases[caseIndex].artifacts.deck), 'utf8'), /\.control/i)
  }
  const invalid = await call(tool, { action: 'submit', execution: 'grouped_op', stopOnPass: true, source: { kind: 'spice', deck },
    expect: { signal: 'v(out)', metric: 'minimum', min: 0 } })
  assert.match(invalid.error, /提前结束/)
})

test('real AC/DC/transient preserve the raw axes and bounded plots', engine, async t => {
  const root = await fixture(t)
  const tool = createSimulationExperimentTool(root)
  const circuits = [
    { deck: 'AC RC\nV1 in 0 AC 1\nR1 in out 1k\nC1 out 0 100n\n.ac dec 10 100 10000\n.save v(out)\n.end', axis: 'Hz', range: [1000, 2000] },
    { deck: 'Divider DC\nV1 in 0 0\nR1 in out 1k\nR2 out 0 1k\n.dc V1 0 5 0.5\n.save v(out)\n.end', axis: 'V', range: [2, 3] },
    { deck: 'RC tran\nV1 in 0 5\nR1 in out 1k\nC1 out 0 1u IC=0\n.tran 2u 3m uic\n.save v(out)\n.end', axis: 's', range: [0.001, 0.00101] },
  ]
  for (const { deck, axis, range } of circuits) {
    const submitted = await call(tool, { action: 'submit', source: { kind: 'spice', deck } })
    const status = await settled(tool, submitted.runId)
    assert.equal(status.status, 'completed', JSON.stringify(status))
    const read = await call(tool, { action: 'waveform', runId: submitted.runId, caseIndex: 0, signal: 'v(out)', start: range[0], end: range[1], buckets: 8 })
    assert.equal(read.isError, false, read.error)
    assert.equal(read.axis.unit, axis)
    assert.ok(read.preview.points.length > 0 && read.preview.points.length <= 16)
    assert.ok(read.preview.points.every(([x]: number[]) => x >= range[0] && x <= range[1]))
    if (axis === 'Hz') {
      assert.equal(read.view, 'magnitude')
      const phase = await call(tool, { action: 'waveform', runId: submitted.runId, caseIndex: 0, signal: 'v(out)', view: 'phase', start: 1000, end: 2000 })
      assert.equal(phase.unit, 'deg')
      assert.ok(phase.max[1] < -30 && phase.min[1] > -60)
    }
    if (axis === 'V') assert.deepEqual([read.min[1], read.max[1]], [1, 1.5])
    if (axis === 's') {
      assert.ok(Math.abs(read.first[1] - 5 * (1 - Math.exp(-read.first[0] / .001))) < .001)
      const event = await call(tool, { action: 'waveform', runId: submitted.runId, caseIndex: 0, signal: 'v(out)', crossing: { level: 2.5, direction: 'rising' } })
      assert.equal(event.crossings.count, 1)
      assert.equal(event.crossings.unit, 's')
      assert.ok(Math.abs(event.crossings.events[0].position - Math.log(2) * 1e-3) < 1e-6)
    }
  }
})

test('waveform mode refuses control, external dependencies and unresolved template values before execution', async t => {
  const root = await fixture(t)
  const tool = createSimulationExperimentTool(root)
  for (const extra of ['.control\n.endc', '.include other.lib', 'Vbad test 0 PWL file=test.txt', '.measure op foo FIND v(out)',
    'R1 out 0 {{VALUE}}', 'R1 out 0 1MBadUnit', 'R1 out 0 1M', '* comment\r.control\r.endc', '.end']) {
    const deck = `Rejected input\nV1 out 0 5\n${extra}\n.op\n.end`
    assert.equal((await call(tool, { action: 'submit', source: { kind: 'spice', deck } })).isError, true, extra)
  }
})

test('a project with insufficient storage budget rejects a new run before creating a job', async t => {
  const root = await fixture(t)
  const project = new DesignStore(root, 'boardx:offline-simulation')
  const directory = await project.experimentDirectory(randomUUID(), true)
  const asset = await open(join(directory, 'large-existing-artifact.raw'), 'wx')
  try { await asset.truncate(400 * 1024 * 1024) } finally { await asset.close() }
  const result = await call(createSimulationExperimentTool(root), { action: 'submit', source: { kind: 'spice',
    deck: 'Budget fixture\nV1 out 0 5\nR1 out 0 1k\n.op\n.end' } })
  assert.equal(result.isError, true)
  assert.match(result.error, /512 MiB/)
  assert.equal((await project.experimentIds()).length, 1)
})

test('drawn divider snapshot verifies revision and never writes candidate values to the source', engine, async t => {
  const root = await fixture(t)
  const target = { projectUuid: 'fixture', sheetId: 'divider' }
  const components = ['R1', 'R2'].map((designator, i) => ({ id: `part-${i}`, designator, name: '', componentType: 'part', x: 0, y: 0, rotation: 0,
    properties: { Value: '1kΩ' }, pins: ['1', '2'].map(number => ({ number, name: number, x: 0, y: 0 })) }))
  const circuit = circuitFromSheet({ project: { uuid: target.projectUuid, name: 'Fixture' }, schematicUuid: 'S', coverageIssues: [], edaApiCalls: 0,
    sheets: [{ uuid: target.sheetId, name: 'Divider', parentSchematicUuid: 'S', components,
      netlist: 'PROTEL NETLIST 2.0\n(\nOUT\nR1-2 part\nR2-1 part\n)' }] }, target)
  const tool = createSimulationExperimentTool(root, target.projectUuid, { read: async () => circuit })
  const input = { action: 'submit', source: { kind: 'schematic', target, baseNetlistHash: circuit.netlistHash,
    bench: { ground: 'open_R2_2', sources: ['V1 open_R1_1 0 5'], analysis: ['.op'] }, cases: [{ label: 'isolated', changes: { R1: '4k' } }] } } satisfies Input
  const stale = await call(tool, { ...input, source: { ...input.source, baseNetlistHash: 'a'.repeat(64) } })
  assert.match(stale.error, /已变化/)
  const accepted = await call(tool, input)
  const status = await settled(tool, accepted.runId)
  assert.equal(status.status, 'completed', JSON.stringify(status))
  assert.equal(status.baseNetlistHash, circuit.netlistHash)
  assert.equal(circuit.parts[0].value, '1kΩ')
  const read = await call(tool, { action: 'waveform', runId: accepted.runId, caseIndex: 0, signal: 'v(out)' })
  assert.equal(read.max[1], 1)
})

const multipageFixture = new URL('../../../tests/fixtures/simulation-multipage.json', import.meta.url)

test('capture_snapshot checks the bound EDA project and publishes reusable content-addressed evidence', async t => {
  const root = await fixture(t)
  const snapshot = JSON.parse(await readFile(multipageFixture, 'utf8'))
  const target = { projectUuid: snapshot.projectUuid, sheetId: snapshot.rootSheetId }
  const hash = 'a'.repeat(64)
  snapshot.native = { manifestHash: hash, pages: snapshot.sheets.map((sheet: { id: string }) => ({
    sheetId: sheet.id, savedHash: hash, protelHash: hash, jlcHash: hash,
  })) }
  const bytes = Buffer.from(JSON.stringify(snapshot))
  let captures = 0
  const capture = async (input: typeof target) => {
    assert.deepEqual(input, target)
    captures++
    return bytes
  }
  const tool = createSimulationExperimentTool(root, target.projectUuid, { capture })
  const request = { action: 'capture_snapshot', target } as const
  assert.equal((await call(createSimulationExperimentTool(root, undefined, { capture }), request)).isError, true)
  assert.equal((await call(tool, { ...request, target: { ...target, projectUuid: 'foreign' } })).isError, true)
  assert.equal(captures, 0)
  const first = await call(tool, request)
  assert.equal(first.status, 'captured', first.error)
  assert.equal(first.snapshotHash, digest(bytes))
  assert.deepEqual(first.native, snapshot.native)
  assert.equal(first.snapshotBytes, undefined)
  assert.deepEqual(await readFile(join(root, first.snapshotPath)), bytes)
  const second = await call(tool, request)
  assert.equal(second.snapshotPath, first.snapshotPath)
  const restored = await call(createSimulationExperimentTool(root, target.projectUuid), { action: 'inspect_snapshot', snapshotPath: first.snapshotPath })
  assert.equal(restored.netlistHash, first.netlistHash)
  assert.deepEqual(restored.sheetIds, ['root', 'child'])
})

test('native capture refuses drafts and restores the active page on an export failure', async () => {
  let active = 'first', dirty = true, attempts = 0
  const pages = [{ id: 'first', name: 'P1' }, { id: 'second', name: 'P2' }]
  const eda = {
    dmt_Project: { getCurrentProjectInfo: () => ({ uuid: 'project' }) },
    dmt_SelectControl: { getCurrentDocumentInfo: () => ({ uuid: active, tabId: active }) },
    dmt_Schematic: { getAllSchematicPagesInfo: () => pages.map(({ id, name }) => ({ uuid: id, name, parentSchematicUuid: 'sch' })) },
    dmt_EditorControl: {
      getSplitScreenTree: () => ({ tabs: pages.map(page => ({ tabId: page.id, isUnSaved: dirty })) }),
      openDocument: (id: string) => id,
      activateDocument: (id: string) => { active = id; return true },
      getDocumentReadyState: () => 'ready',
    },
    sch_SourceDocument: { getPersistState: () => ({ ok: true, value: { isFolder: true, pendingManifest: false, pendingDocs: [] } }) },
    sch_Document: { waitForAllDocsConsistent: () => ({ ok: true }) },
    sch_ManufactureData: { getNetlistFile: () => {
      attempts++
      if (active === 'second') throw new Error('test export failure')
      return { text: () => 'exported evidence' }
    } },
    sch_PrimitiveComponent: { getAll: () => [] },
    sys_FileManager: { getDocumentSource: () => 'canvas source' },
  }
  const script = nativeSimulationCaptureScript({ projectUuid: 'project', sheetId: 'first' }, 'sch', pages)
  const run = () => runInNewContext(`(async () => { ${script} })()`, { eda }) as Promise<unknown>
  await assert.rejects(run, /未保存/)
  assert.equal(attempts, 0)
  dirty = false
  await assert.rejects(run, /test export failure/)
  assert.equal(attempts, 3)
  assert.equal(active, 'first')
})

test('offline two-sheet ports and hidden power follow independently verified membership, not node names', engine, async t => {
  const root = await fixture(t)
  const snapshotPath = 'fixture.json'
  const original = await readFile(multipageFixture)
  const sourcePath = join(root, snapshotPath)
  const model = '.subckt SYNTH IN OUT VCC GND\nBbuf OUT GND V=V(IN,GND)*V(VCC,GND)/5\n.ends SYNTH\n'
  await Promise.all([writeFile(sourcePath, original), writeFile(join(root, 'buffer.lib'), model)])
  const tool = createSimulationExperimentTool(root)
  const inspected = await call(tool, { action: 'inspect_snapshot', snapshotPath })
  assert.equal(inspected.isError, false, inspected.error)
  assert.deepEqual(inspected.sheetIds, ['root', 'child'])
  assert.deepEqual(inspected.parity, { matched: true, protelNetworks: 6, jlcNetworks: 6 })
  const [send, receive, localA, localB] = inspected.ports
  assert.equal(send.node, receive.node)
  assert.equal(send.netId, receive.netId)
  assert.equal(localA.label, localB.label)
  assert.notEqual(localA.node, localB.node)
  assert.notEqual(localA.netId, localB.netId)
  const amp = inspected.parts.find((part: { ref: string }) => part.ref === 'U1')
  const power = amp.pins.find((pin: { pin: string }) => pin.pin === '8')
  assert.equal(power.origin, 'hidden_power')
  assert.equal(power.node, inspected.parts.find((part: { ref: string }) => part.ref === 'R5').pins[0].node)
  const out = amp.pins.find((pin: { pin: string }) => pin.pin === '2').node
  const ground = amp.pins.find((pin: { pin: string }) => pin.pin === '4').node
  const inputNode = inspected.parts.find((part: { ref: string }) => part.ref === 'R1').pins[0].node
  const submission: Extract<Input, { action: 'submit' }> = { action: 'submit', source: { kind: 'schematic_snapshot', snapshotPath, baseNetlistHash: inspected.netlistHash,
    bench: { ground, analysis: ['.op'], sources: [`Vinput ${inputNode} 0 5`, `Vsupply ${power.node} 0 4`,
      `VlocalA ${localA.node} 0 1`, `VlocalB ${localB.node} 0 3`], models: [{ ref: 'U1', name: 'SYNTH', source: 'buffer.lib',
      hash: digest(model), part: 'SYNTH-BUFFER', pins: ['1', '2', '8', '4'], evidence: 'Synthetic package pin table', applicability: { kind: 'behavioral' } }] },
    cases: [{ label: 'baseline', changes: {} }, { label: '3:1 isolated', changes: { R1: '3k' } }] },
  checks: { divider: { signal: `v(${send.node})`, metric: 'maximum', min: 1, max: 3 },
    buffer: { signal: `v(${out})`, metric: 'maximum', min: .99, max: 2.01 },
    rootLocal: { signal: `v(${localA.node})`, metric: 'maximum', min: .99, max: 1.01 },
    childLocal: { signal: `v(${localB.node})`, metric: 'maximum', min: 2.99, max: 3.01 } } }
  const job = await call(tool, submission)
  assert.equal(job.isError, false, job.error)
  const completed = await settled(tool, job.runId)
  assert.equal(completed.status, 'completed', JSON.stringify(completed))
  assert.equal(completed.simulations, 2)
  assert.equal(completed.snapshot.hash, digest(original))
  assert.deepEqual(await readFile(join(root, completed.snapshot.path)), original)
  for (const [index, [divider, output]] of [[2.5, 2], [1.25, 1]].entries()) {
    const candidate = completed.cases[index]
    assert.ok(Math.abs(candidate.checks.divider.value - divider) < 1e-10)
    assert.ok(Math.abs(candidate.checks.buffer.value - output) < 1e-10)
    assert.equal(candidate.checks.rootLocal.value, 1)
    assert.equal(candidate.checks.childLocal.value, 3)
    const { provenance } = JSON.parse(await readFile(join(root, candidate.artifacts.input), 'utf8'))
    const mapped = provenance.mappings.find((item: { ref: string }) => item.ref === 'U1')
    assert.equal(mapped.sheetId, 'child')
    assert.equal(mapped.instanceId, 'amp')
    assert.equal(mapped.pins[2].spiceNode, power.node)
    assert.equal(mapped.pins[3].spiceNode, '0')
    assert.equal(provenance.snapshot.hash, digest(original))
    const actualDeck = await readFile(join(root, candidate.artifacts.deck), 'utf8')
    assert.ok(actualDeck.includes(`X_U1 ${send.node} ${out} ${power.node} 0 SYNTH`))
  }
  assert.deepEqual(await readFile(sourcePath), original)
  assert.equal((await call(tool, { action: 'inspect_snapshot', snapshotPath })).netlistHash, inspected.netlistHash)
  const early = await call(tool, { ...submission, stopOnPass: true })
  const paused = await settled(tool, early.runId)
  assert.equal(paused.cases[1].status, 'skipped_after_pass')
  await writeFile(sourcePath, '{}')
  const frozenPath = join(root, paused.snapshot.path)
  await writeFile(frozenPath, '{}')
  const tampered = await call(tool, { action: 'resume', runId: early.runId })
  assert.match(tampered.error, /归档|摘要不匹配/)
  await writeFile(frozenPath, original)
  const retry = await call(tool, { action: 'resume', runId: early.runId })
  const resumed = await settled(tool, retry.runId)
  assert.equal(resumed.parentRunId, early.runId)
  assert.equal(resumed.simulations, 1)
  assert.ok(Math.abs(resumed.cases[0].checks.buffer.value - 1) < 1e-10)
  assert.deepEqual(await readFile(join(root, resumed.snapshot.path)), original)
  t.diagnostic('two real ngspice OP runs: divider 2.50/1.25 V, powered buffer 2.00/1.00 V, same-named local ports 1.00/3.00 V; snapshot bytes unchanged')
})

test('offline snapshot rejects missing hidden evidence, wrong-project identity and disagreeing export partitions', async t => {
  const root = await fixture(t)
  const original = JSON.parse(await readFile(multipageFixture, 'utf8'))
  const path = join(root, 'fixture.json')
  const tool = createSimulationExperimentTool(root)
  const inspect = (target: Tool) => call(target, { action: 'inspect_snapshot', snapshotPath: 'fixture.json' })
  await writeFile(path, JSON.stringify({ ...original, hiddenPower: [] }))
  assert.match((await inspect(tool)).error, /未核对的引脚：8/)
  await writeFile(path, JSON.stringify({ ...original, hiddenPower: [{ ...original.hiddenPower[0], sheetId: 'root' }] }))
  assert.match((await inspect(tool)).error, /未核对的引脚：8/)
  await writeFile(path, JSON.stringify({ ...original, ports: [{ ...original.ports[0], sheetId: 'child' }] }))
  assert.match((await inspect(tool)).error, /本页引脚证据/)
  const disagrees = structuredClone(original)
  disagrees.jlceda.components.amp.pinInfoMap['8'].net = 'GND'
  await writeFile(path, JSON.stringify(disagrees))
  assert.match((await inspect(tool)).error, /逐脚连接分组不一致/)
  const unexpectedPin = structuredClone(original)
  unexpectedPin.jlceda.components.amp.pinInfoMap['9'] = { net: '' }
  await writeFile(path, JSON.stringify(unexpectedPin))
  assert.match((await inspect(tool)).error, /引脚清单与快照不符/)
  await writeFile(path, JSON.stringify(original))
  assert.match((await inspect(createSimulationExperimentTool(root, 'other-project'))).error, /工程不符/)
  const baseline = await inspect(tool)
  await writeFile(path, JSON.stringify({ ...original, projectName: 'changed artifact bytes' }))
  const stale = await call(tool, { action: 'submit', source: { kind: 'schematic_snapshot', snapshotPath: 'fixture.json',
    baseNetlistHash: baseline.netlistHash, bench: { ground: 'REF0', analysis: ['.op'], sources: [] } } })
  assert.match(stale.error, /原理图输入已变化/)
})

test('engine diagnostic is distinct from case completion and explicit cancellation terminates a long run', engine, async t => {
  const tool = createSimulationExperimentTool(await fixture(t))
  const broken = await call(tool, { action: 'submit', source: { kind: 'spice', deck: 'Floating\nV1 in 0 5\nR1 x y 1k\n.op\n.end' } })
  const failed = await settled(tool, broken.runId)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.cases[0].exitCode, 0)
  assert.match(failed.cases[0].error, /singular matrix/i)
  assert.equal((await call(tool, { action: 'waveform', runId: broken.runId, caseIndex: 0, signal: 'v(x)' })).isError, true)

  const long = await call(tool, { action: 'submit', source: { kind: 'spice', deck: 'Long transient\nV1 in 0 5\nR1 in out 1k\nC1 out 0 1u IC=0\n.tran 5n 1 uic\n.save v(out)\n.end' } })
  const cancel = await call(tool, { action: 'cancel', runId: long.runId })
  assert.equal(cancel.cancellationRequested, true)
  assert.equal((await settled(tool, long.runId)).status, 'cancelled')
})
