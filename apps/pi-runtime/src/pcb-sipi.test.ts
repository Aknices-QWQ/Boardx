// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createSipiTool, runSipi } from './pcb-sipi.js'
import { createPcbSdkTool } from './pcb-sdk.js'
import { simulate, simulateWaveform } from './ngspice-engine.js'
import { describeWaveform } from './simulation-waveform.js'

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'boardx-sipi-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('through-via execution budget is bounded and does not apply to other methods', async t => {
  const root = await workspace(t)
  for (const timeoutSeconds of [0, 1.5, 901]) {
    await assert.rejects(runSipi(root, { method: 'openems_through_via', model: {}, timeoutSeconds }), /不符合工具契约/)
  }
  await assert.rejects(runSipi(root, { method: 'pdn', model: {}, timeoutSeconds: 300 }), /只有 openems_through_via/)
  assert.deepEqual(await readdir(root), [])
})

test('real openEMS through-via timeout and cancellation retain separate diagnostic attempts', {
  skip: !process.env.BOARDX_OPENEMS_PYTHON,
}, async t => {
  const root = await workspace(t)
  const fixture = new URL('../../../docs/examples/sipi/openems_multilayer_bends.json', import.meta.url)
  const request = JSON.parse(await readFile(fixture, 'utf8'))
  const tool = createSipiTool(root)
  const timeout = await tool.execute('timeout', { ...request, timeoutSeconds: 1 }, undefined, undefined, undefined as never)
  assert.equal(timeout.isError, true)
  assert.match(JSON.stringify(timeout.details), /超过 1 秒/)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 25_000)
  const running = tool.execute('cancelled', { ...request, timeoutSeconds: 600 }, controller.signal, undefined, undefined as never)
  try {
    await delay(1000)
    await assert.rejects(runSipi(root, { ...request, timeoutSeconds: 650 }), /已有一个长时通孔求解/)
    const cancelled = await running
    assert.equal(cancelled.isError, true)
    assert.match(JSON.stringify(cancelled.details), /求解已取消/)
  } finally {
    clearTimeout(timer)
    controller.abort()
    await running
  }

  const directory = join(root, '.boardx', 'sipi')
  const names = await readdir(directory)
  assert.equal(names.length, 2)
  assert.ok(names.every(name => name.includes('.attempt-')))
  const visits = await Promise.all(names.map(async name => {
    const { contentDigest, ...attempt } = JSON.parse(await readFile(join(directory, name), 'utf8'))
    assert.equal(contentDigest, createHash('sha256').update(JSON.stringify(attempt)).digest('hex'))
    assert.equal(attempt.energyDecayRuns, 0)
    assert.equal(typeof attempt.log, 'string')
    return attempt
  }))
  assert.equal(visits[0].resultId, visits[1].resultId)
  assert.deepEqual(visits.map(x => x.status).sort(), ['cancelled', 'timed_out'])
  assert.ok(visits.find(x => x.status === 'cancelled').rawFiles['coarse/geometry.xml']?.bytes > 0)
})

test('native snapshot IDs bind DC extraction, queries, cache, and new revisions', async t => {
  const root = await workspace(t)
  const path = join(root, '.boardx', 'pcb', 'snapshots')
  await mkdir(path, { recursive: true })
  const target = { projectUuid: 'project', pcbUuid: 'pcb' }
  const observed = <T>(value: T) => ({ status: 'observed', value })
  const tracks = [{ PrimitiveId: 'wire', Layer: 1, Net: 'V', StartX: 0, StartY: 2, EndX: 100, EndY: 2, LineWidth: 10 },
    { PrimitiveId: 'ret', Layer: 2, Net: 'GND', StartX: 0, StartY: 2, EndX: 100, EndY: 2, LineWidth: 10 }]
  const observation = { source: 'live', units: 'mil', schemaVersion: 1, target,
    objects: { components: observed([]), pads: observed([]), lines: observed(tracks),
      polylines: observed([{ PrimitiveId: 'outline', Layer: 11, path: [-10, -10, 'L', 400, -10, 400, 400, -10, 400, -10, -10] }]), arcs: observed([]),
      vias: observed([]), regions: observed([]), fills: observed([]), pours: observed([]), poured: observed([]) },
    stackup: observed({ unit: 'mil', layers: [{ kind: 'copper', layerId: 1, zIndex: 1, thickness: 1.4 },
      { kind: 'dielectric', layerId: 361, zIndex: 2, thickness: 60 }, { kind: 'copper', layerId: 2, zIndex: 3, thickness: 1.4 }] }),
    netlist: observed({}), rules: observed({}), limits: [] }
  async function save() {
    const json = JSON.stringify(observation)
    const snapshotId = createHash('sha256').update(json).digest('hex')
    await writeFile(join(path, `${snapshotId}.json`), json)
    return { target, snapshotId }
  }
  const board = await save()
  const args = { method: 'dc_trace', board, model: { objectIds: ['wire', 'ret'], copper: { source: 'test', temperatureC: 20, conductivitySm: 58e6 },
    fixed: { 'V|1|0|50800': 3.3, 'GND|2|0|50800': 0 },
    loads: [{ id: 'load', nodes: ['V|1|2540000|50800', 'GND|2|2540000|50800'], amps: 1 }] } } as const
  await assert.rejects(runSipi(root, args, 'other'), /当前绑定工程/)
  const tool = createSipiTool(root, 'project')
  const response = await tool.execute('run', args as never, undefined, undefined, undefined as never)
  assert.notEqual(response.isError, true, JSON.stringify(response.details))
  assert.doesNotMatch(JSON.stringify(response.content), /segments|voltage distribution/)
  const first = await runSipi(root, args, 'project')
  assert.equal('cacheHit' in first && first.cacheHit, true)
  const full = JSON.parse(await readFile(join(root, first.artifactPath), 'utf8'))
  const expected = 3.3 - 2 * .00254 / (58e6 * .000254 * .00003556)
  assert.ok(Math.abs(full.data.loads[0].voltageV - expected) < 1e-12)
  const spice = await simulate(`Independent DC reference\nV1 a 0 3.3\nR1 a p ${(3.3 - expected) / 2}\nR2 g 0 ${(3.3 - expected) / 2}\nI1 p g 1\n.op\n.end\n`)
  assert.equal(spice.status, 'completed', spice.error)
  assert.ok(Math.abs(spice.metrics['v(p)'] - spice.metrics['v(g)'] - expected) < 1e-6)
  const lookup = await runSipi(root, { resultId: first.resultId, objectId: 'wire' }, 'project')
  assert.ok('object' in lookup && lookup.object?.matchCount === 1)
  const local = await runSipi(root, { resultId: first.resultId, region: { layer: 1, boundsM: [-.001, -.001, .001, .001] } }, 'project')
  assert.ok('region' in local && local.region?.nodeCount === 1)
  assert.ok('region' in local && local.region?.hottestBranches[0]?.id === 'wire')
  await assert.rejects(runSipi(root, { resultId: first.resultId }, 'different'), /不是当前绑定工程/)
  tracks[0].LineWidth = 20
  const secondBoard = await save()
  const second = await runSipi(root, { ...args, board: { ...secondBoard, target: { pcbUuid: 'pcb', projectUuid: 'project' } } }, 'project')
  assert.notEqual(second.resultId, first.resultId)
  const comparison = await runSipi(root, { resultId: second.resultId, compareTo: first.resultId }, 'project')
  assert.ok('comparison' in comparison && comparison.comparison?.resultId === first.resultId)
  await writeFile(join(root, first.artifactPath), JSON.stringify({ ...full, status: 'changed-by-fixture' }))
  await assert.rejects(runSipi(root, { resultId: first.resultId }, 'project'), /完整性检查失败/)
  await writeFile(join(path, `${board.snapshotId}.json`), JSON.stringify({ ...observation, pcbName: 'mismatched fixture' }))
  await assert.rejects(runSipi(root, args, 'project'), /与内容摘要不一致/)
})

test('candidate overlays connect multiple segments without creating an EDA observation', async t => {
  const root = await workspace(t)
  const target = { projectUuid: 'project', pcbUuid: 'pcb' }
  const observed = <T>(value: T) => ({ status: 'observed', value })
  const objects = Object.fromEntries(['components', 'pads', 'lines', 'polylines', 'arcs', 'vias', 'regions', 'fills', 'pours', 'poured']
    .map(kind => [kind, observed([])])) as Record<string, { status: string; value: unknown[] }>
  objects.polylines = observed([{ PrimitiveId: 'border', Layer: 11, path: [0, 0, 'L', 400, 0, 400, 400, 0, 400, 0, 0] }])
  objects.lines = observed([{ PrimitiveId: 'baseline-line', Layer: 1, Net: 'V', StartX: 40, StartY: 40, EndX: 60, EndY: 40, LineWidth: 10 }])
  const snapshot = JSON.stringify({ schemaVersion: 1, source: 'live', units: 'mil', target, objects,
    stackup: observed({ unit: 'mil', layers: [{ kind: 'copper', layerId: 1, zIndex: 1, thickness: 1.4 },
      { kind: 'dielectric', layerId: 361, zIndex: 2, thickness: 60 }, { kind: 'copper', layerId: 2, zIndex: 3, thickness: 1.4 }] }),
    netlist: observed({ components: {} }), rules: observed({ config: {} }) })
  const snapshotId = createHash('sha256').update(snapshot).digest('hex')
  const folder = join(root, '.boardx', 'pcb', 'snapshots')
  await mkdir(folder, { recursive: true })
  const file = join(folder, `${snapshotId}.json`)
  await writeFile(file, snapshot)
  const tool = createPcbSdkTool(root, 'project')
  const plan = await tool.execute('plan', { target, snapshotId, scope: { id: 'fixture', layers: ['Top'], nets: ['V'], movableParts: [],
    areaNm: [[0, 0], [8e6, 0], [8e6, 8e6], [0, 8e6]] }, source: `from pcb import mm, point
def run(project, pcb):
    draft = pcb.fork("sipi")
    draft.trace(net="V", layer=pcb.layers.top, width=mm("0.2"), points=[point(mm(2),mm(2)),point(mm(4),mm(2)),point(mm(4),mm(3))])
    return propose(draft,"sipi",1)
` }, undefined, undefined, undefined as never)
  assert.notEqual(plan.isError, true, JSON.stringify(plan.details))
  const details = plan.details as { candidates: { planId: string }[]; rejected: { planId: string }[] }
  const stored = details.candidates[0] ?? details.rejected[0]
  assert.ok(stored)
  const analysis = await runSipi(root, { method: 'route', board: { target, snapshotId }, planId: stored.planId,
    model: { paths: [['draft-trace-1#1', 'draft-trace-1#2']] } }, 'project')
  assert.equal(analysis.provenance.planId, stored.planId)
  assert.ok(Math.abs((analysis.summary.paths as { lengthM: number }[])[0]!.lengthM - .003) < 1e-12)
  assert.equal((analysis.summary.planEvidence as { readyForWrite: boolean }).readyForWrite, false)
  assert.equal(await readFile(file, 'utf8'), snapshot)
})

test('saved folder extraction hashes source revisions without using or modifying an editor tab', async t => {
  const root = await workspace(t)
  await mkdir(join(root, 'pcb'))
  const manifest = { format: 'folder', profile: { boards: { group: { title: 'Board', uuid: 'group' } },
    pcbs: { pcb: { uuid: 'pcb', title: 'Board', board: 'group' } } } }
  const rec = (type: string, value: unknown, id?: string) => `${JSON.stringify({ type, id })}||${JSON.stringify(value)}|`
  const source = (length: number) => [rec('DOCHEAD', { docType: 'PCB', uuid: 'pcb' }), rec('META', { title: 'Board', board: 'group' }),
    ...[[1, 'TOP', 1.4], [361, 'SUBSTRATE', 60], [2, 'BOTTOM', 1.4]].flatMap(([layerId, layerType, thickness], i) => [
      rec('LAYER', { layerId, layerType, layerName: layerType, use: layerType !== 'SUBSTRATE' }, JSON.stringify(['LAYER', layerId])),
      rec('LAYER_PHYS', { zIndex: i, thickness }, JSON.stringify(['LAYER_PHYS', layerId])),
    ]), rec('LINE', { layerId: 1, netName: 'GND', width: 10, startX: 0, startY: 0, endX: length, endY: 0 }, 'wire')].join('\n')
  await writeFile(join(root, 'test.eprj3'), JSON.stringify(manifest))
  const pcb = join(root, 'pcb', 'Board.epcb2')
  await writeFile(pcb, source(100))
  const args = { method: 'route', model: { paths: [['wire']] }, savedBoard: { manifestPath: 'test.eprj3', pcbUuid: 'pcb' } }
  const first = await runSipi(root, args)
  assert.equal(first.provenance.savedBoard?.boardRevision, createHash('sha256').update(source(100)).digest('hex'))
  assert.match(first.limitations.join(' '), /saved-file only/)
  assert.equal(await readFile(pcb, 'utf8'), source(100))
  await writeFile(pcb, source(200))
  const next = await runSipi(root, args)
  assert.notEqual(next.resultId, first.resultId)
  assert.equal((next.summary.paths as { lengthM: number }[])[0]!.lengthM, .00508)
  await assert.rejects(runSipi(root, args, 'different-bound-project'), /不属于当前绑定/)
})

test('PDN transient uses bundled ngspice and agrees with an RC load step', async t => {
  const root = await workspace(t)
  const result = await runSipi(root, { method: 'pdn_step', model: {
    source: 'analytic RC load step', referenceNode: 'g', supplyNode: 's', loadNodes: ['p', 'g'], supplyV: 3.3,
    idleA: .1, activeA: 1.1, delayS: 10e-6, riseS: 1e-6, stopS: 150e-6, maxStepS: 50e-9,
    branches: [{ nodes: ['s', 'p'], rOhm: .1, lH: 0, cF: null }, { nodes: ['p', 'g'], rOhm: 0, lH: 0, cF: 100e-6 }],
  } })
  assert.equal(result.status, 'computed')
  assert.equal(result.solver, 'ngspice 47')
  assert.ok(Math.abs(Number(result.summary.before_step) - 3.29) < 1e-5)
  assert.ok(Math.abs(Number(result.summary.final_v) - 3.19) < 1e-5)
  assert.ok(Math.abs(Number(result.summary.droopV) - .1) < 1e-5)
  const full = JSON.parse(await readFile(join(root, result.artifactPath), 'utf8'))
  assert.equal(full.data.raw.format, 'ngspice-binary-raw')
  assert.ok(full.data.waveform.points > 300)
  assert.equal(full.preview.xUnit, 's')
})

test('Touchstone chart is out of model context; edits invalidate the artifact', async t => {
  const root = await workspace(t)
  const tool = createSipiTool(root)
  const path = join(root, 'example.s1p')
  await writeFile(path, '# MHz S RI R 50\n1 .1 0\n2 .2 0\n')
  const args = { method: 'touchstone', touchstonePath: 'example.s1p', model: { source: 'test', deembedding: 'none',
    ports: [{ name: 'input', positive: 'signal', reference: 'ground' }] } } as const
  const first = await tool.execute('network', args as never, undefined, undefined, undefined as never)
  assert.notEqual(first.isError, true)
  assert.doesNotMatch(JSON.stringify(first.content), /series|preview|sReal/)
  assert.match(JSON.stringify(first.details), /series/)
  await writeFile(path, '# MHz S RI R 50\n1 .2 0\n2 .3 0\n')
  const second = await runSipi(root, args)
  assert.notEqual(second.resultId, (first.details as { resultId: string }).resultId)
  await assert.rejects(runSipi(root, { ...args, touchstonePath: '../example.s1p' }), /工作区内/)
})

test('finite-edge line reflection agrees with ngspice ideal transmission-line element', async t => {
  const root = await workspace(t)
  const result = await runSipi(root, { method: 'line_step', model: { source: 'analytic/SPICE comparison',
    lineOhm: 50, sourceOhm: 50, loadOhm: 75, stepV: 1, delayS: 1e-9, riseS: 1e-10, stopS: 4e-9, points: 401 } })
  const reference = await simulate(`Independent lossless line
VDRV drv 0 PWL(0 0 0.1n 1 4n 1)
RDRV drv near 50
T1 near 0 far 0 Z0=50 TD=1n
RLOAD far 0 75
.tran 10p 4n 0 10p
.meas tran nv1 FIND v(near) AT=1.5n
.meas tran nv2 FIND v(near) AT=2.5n
.meas tran fv1 FIND v(far) AT=1.5n
.end
`)
  assert.equal(reference.status, 'completed', reference.error)
  const raw = JSON.parse(await readFile(join(root, result.artifactPath), 'utf8')).data
  assert.ok(Math.abs(raw.nearV[150] - reference.metrics.nv1) < 1e-6)
  assert.ok(Math.abs(raw.nearV[250] - reference.metrics.nv2) < 1e-6)
  assert.ok(Math.abs(raw.farV[150] - reference.metrics.fv1) < 1e-6)
})

test('eye preview folds an actual ngspice receiver waveform at the declared sampling phase', async t => {
  const root = await workspace(t)
  const bits = '0100110101'
  const period = 1e-9, rise = .1e-9
  const points = ['0', '0']
  for (let i = 1; i < bits.length; i++) {
    if (bits[i] !== bits[i - 1]) points.push(String(i * period), bits[i - 1]!, String(i * period + rise), bits[i]!)
  }
  const deck = `Boardx isolated eye validation
VDRV drv 0 PWL(${points.join(' ')})
RDRV drv far 50
CCHAN far 0 1p
RLOAD far 0 50
.tran 10p 12n 0 10p
.save v(far)
.end
`
  const status = await simulateWaveform(deck, root, new AbortController().signal)
  assert.equal(status.error, undefined)
  const rawPath = join(root, 'waveform.raw')
  const description = await describeWaveform(rawPath)
  assert.equal(description.signals.length, 2)
  const raw = await readFile(rawPath)
  const csv = ['time_s,voltage_v']
  for (let i = 0; i < description.points; i++) {
    const offset = description.headerBytes + i * 16
    csv.push(`${raw.readDoubleLE(offset)},${raw.readDoubleLE(offset + 8)}`)
  }
  await writeFile(join(root, 'receiver.csv'), csv.join('\n'))
  const request = { method: 'eye', waveformPath: 'receiver.csv', model: { source: 'ngspice v(far)', driver: '1 V PWL, 50-ohm Thevenin',
    receiver: '50-ohm resistive termination', channel: 'explicit 1 pF channel shunt capacitance', excitation: 'fixed 10-bit pattern, 100 ps edges',
    bits, bitRate: 1 / period, firstBitCenterS: period / 2, lowMaximumV: .1, highMinimumV: .4 } }
  const result = await runSipi(root, request)
  assert.equal(result.summary.thresholdMisses, 0)
  assert.ok(Math.abs(Number(result.summary.centerOpeningV) - .5) < 1e-6)
  assert.equal((result.preview as { kind: string }).kind, 'eye')
  await assert.rejects(runSipi(root, { ...request, model: { ...request.model, driver: '' } }), /driver evidence/)
})
