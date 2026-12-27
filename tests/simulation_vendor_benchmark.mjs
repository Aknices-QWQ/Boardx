// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNgspiceTool } from '../apps/pi-runtime/src/ngspice.ts'
import { createSimulationExperimentTool } from '../apps/pi-runtime/src/simulation-experiment.ts'

// Run from apps/pi-runtime: node --import tsx ../../tests/simulation_vendor_benchmark.mjs <download-directory>
assert.equal(process.argv.length, 3, 'Pass the directory containing 2n7002k.lib and 2n7002k-d.pdf')
const download = await realpath(process.argv[2])
const workspace = await mkdtemp(join(tmpdir(), 'boardx-simulation-vendor-'))
const model = {
  file: '2n7002k.lib', url: 'https://www.onsemi.com/download/models/txt/2n7002k.sp3.txt',
  sha256: '3cf75559db3fe02b4d8809af102e09933f31869d0ffae3dd0dfb42244cfd8548',
  version: 'MODPEX 2012-07-17 (SPICE3)',
}
const datasheet = {
  file: '2n7002k-d.pdf', url: 'https://www.onsemi.com/download/data-sheet/pdf/2n7002k-d.pdf',
  sha256: 'dcbe00f269e95a72dd6b45bea6254c11e82cf8b5a22045e280c0903c238e72a4',
  revision: '2N7002K/D Rev. 21', pages: { pinout: 1, electrical: 2 },
}
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
for (const artifact of [model, datasheet]) {
  assert.equal(sha256(await readFile(join(download, artifact.file))), artifact.sha256, `Unexpected revision of ${artifact.file}`)
}
await mkdir(join(workspace, 'vendor'))
await copyFile(join(download, model.file), join(workspace, 'vendor', model.file))
const modelPath = `vendor/${model.file}`
const snapshotPath = 'bench.json'
const projectUuid = 'vendor-2n7002k-fixture'
const target = { projectUuid, sheetId: 'bench' }
const snapshot = {
  schema: 1, projectUuid, projectName: 'onsemi 2N7002K pulse bench', schematicUuid: 'rdson', rootSheetId: 'bench',
  sheets: [{ id: 'bench', name: 'Pulse bench', parts: [
    { id: 'mosfet', ref: 'Q1', manufacturerPart: '2N7002K', value: '2N7002K',
      pins: [{ number: '1', name: 'GATE' }, { number: '2', name: 'SOURCE' }, { number: '3', name: 'DRAIN' }] },
    { id: 'sense', ref: 'R1', value: '1', pins: [{ number: '1', name: '1' }, { number: '2', name: '2' }] },
  ] }],
  protel2: 'PROTEL NETLIST 2.0\n(\nDRAIN\nQ1-3 mosfet\nR1-2 sense\n)\n',
  jlceda: { projectId: projectUuid, components: {
    mosfet: { props: { Designator: 'Q1' }, pinInfoMap: { 1: { net: '' }, 2: { net: '' }, 3: { net: 'D' } } },
    sense: { props: { Designator: 'R1' }, pinInfoMap: { 1: { net: '' }, 2: { net: 'D' } } },
  } }, hiddenPower: [],
}
const sourceBytes = JSON.stringify(snapshot, null, 2)
await writeFile(join(workspace, snapshotPath), sourceBytes)
console.log(`Evidence: ${workspace}`)

async function call(tool, operation) {
  const result = await tool.execute('vendor-benchmark', operation, AbortSignal.timeout(30_000), undefined, { cwd: workspace })
  assert.equal(result.isError, false, JSON.stringify(result.details))
  return result.details
}

const discovery = createNgspiceTool({ project: projectUuid })
const found = await call(discovery, { action: 'find_models', target, source: modelPath, query: '2n7002k' })
assert.equal(found.matches[0].hash, model.sha256)
assert.deepEqual(found.matches[0].models.filter(entry => entry.type === 'SUBCKT'), [{ name: '2n7002k', type: 'SUBCKT', pins: ['1', '2', '3'] }])
const registration = await call(discovery, { action: 'register_model', target, source: modelPath, registration: {
  hash: model.sha256, manufacturer: 'onsemi', part: '2N7002K', version: model.version, kind: 'vendor',
  reference: model.url, license: 'Vendor header: commercial use or resale restricted. Verify rights before redistribution.',
  limitations: 'Tested here only for pulsed RDS(on) at 25 C; no hardware measurement or self-heating validation.',
} })
assert.equal(registration.contentHash, model.sha256)
const registry = await call(discovery, { action: 'find_models', target, query: '2N7002K' })
assert.deepEqual(registry.registered[0].binding, registration.binding)

const tool = createSimulationExperimentTool(workspace, projectUuid)
const baseline = await call(tool, { action: 'inspect_snapshot', snapshotPath })
const transistor = baseline.parts.find(part => part.ref === 'Q1')
const [gate, source, drain] = ['1', '2', '3'].map(number => transistor.pins.find(pin => pin.pin === number).node)
const feed = baseline.parts.find(part => part.ref === 'R1').pins[0].node
const pinOrder = ['3', '1', '2']
const at = 90e-6
const conditions = [
  { gateV: 10, drainA: .5, typicalOhm: 1.19, maximumOhm: 1.6 },
  { gateV: 4.5, drainA: .2, typicalOhm: 1.33, maximumOhm: 2.5 },
]
const rows = []
for (const condition of conditions) {
  const { gateV, drainA, typicalOhm, maximumOhm } = condition
  const job = await call(tool, { action: 'submit', source: { kind: 'schematic_snapshot', snapshotPath, baseNetlistHash: baseline.netlistHash,
    bench: { ground: source, sources: [`Vgate ${gate} 0 ${gateV}`, `Iload 0 ${feed} PULSE(0 ${drainA} 1u 100n 100n 100u 10m)`],
      analysis: ['.temp 25', '.tran 0.5u 120u 0 0.5u'], models: [{ ref: 'Q1', name: '2n7002k', part: '2N7002K', ...registration.binding,
        pins: pinOrder, evidence: 'onsemi model header: D,G,S; 2N7002K/D Rev. 21 p. 1: device pins G=1, S=2, D=3.' }] } },
  expect: { signal: `v(${drain})`, metric: 'at', at, min: 0, max: drainA * maximumOhm }, waitMs: 8000 })
  let result = job
  for (let i = 0; i < 6 && ['submitted', 'queued', 'running'].includes(result.status); i++) {
    result = await call(tool, { action: 'status', runId: job.runId, waitMs: 8000 })
  }
  assert.equal(result.status, 'completed', JSON.stringify(result))
  assert.equal(result.simulations, 1)
  assert.equal(result.engineInvocations, 1)
  const candidate = result.cases[0]
  const { provenance } = JSON.parse(await readFile(join(workspace, candidate.artifacts.input), 'utf8'))
  const mapping = provenance.mappings.find(entry => entry.ref === 'Q1')
  assert.equal(mapping.registeredReference, model.url)
  assert.equal(mapping.hash, registration.id)
  assert.deepEqual(mapping.pins.map(pin => [pin.terminal, pin.pin, pin.spiceNode]), [['1', '3', drain], ['2', '1', gate], ['3', '2', '0']])
  const deck = await readFile(join(workspace, candidate.artifacts.deck), 'utf8')
  assert.ok(deck.includes(`X_Q1 ${drain} ${gate} 0 2n7002k`))
  assert.ok(deck.includes((await readFile(join(workspace, modelPath), 'utf8')).trim()))
  const wave = (node, interval = {}) => call(tool, { action: 'waveform', runId: job.runId, caseIndex: 0, signal: `v(${node})`, at, ...interval })
  const plateau = await wave(drain, { start: 85e-6, end: 95e-6 })
  const vds = plateau.interpolated.point[1]
  const currentA = (await wave(feed)).interpolated.point[1] - vds // 1 Ω series sense element, positive from feed to drain.
  const observedGateV = (await wave(gate)).interpolated.point[1]
  const measuredOhm = vds / currentA
  assert.equal(vds, candidate.check.value)
  assert.ok(Math.abs(currentA - drainA) < 1e-8)
  assert.ok(Math.abs(observedGateV - gateV) < 1e-8)
  assert.equal(sha256(await readFile(join(workspace, candidate.artifacts.raw))), candidate.rawHash)
  assert.equal(sha256(await readFile(join(workspace, result.snapshot.path))), result.snapshot.hash)
  rows.push({ ...condition, currentA, observedGateV, vds, measuredOhm, typicalDeltaPercent: 100 * (measuredOhm / typicalOhm - 1),
    agreesWithMaximum: candidate.check.status === 'passed' && measuredOhm <= maximumOhm, runId: job.runId,
    rawHash: candidate.rawHash, artifacts: candidate.artifacts, snapshot: result.snapshot, points: candidate.waveform.points,
    plateau: { startS: 85e-6, endS: 95e-6, peakToPeakV: plateau.peakToPeak },
    engine: candidate.waveform.engine, engineInvocations: result.engineInvocations, simulations: result.simulations })
}
assert.equal(await readFile(join(workspace, snapshotPath), 'utf8'), sourceBytes)
assert.equal(sha256(await readFile(join(workspace, modelPath))), model.sha256)
await writeFile(join(workspace, 'report.json'), JSON.stringify({ model, datasheet, registrationId: registration.id, pinOrder,
  fixture: 'offline synthetic snapshot', temperatureC: 25, pulseWidthS: 100e-6, dutyFraction: .01, sampledAtS: at, rows }, null, 2))
console.log(JSON.stringify({ workspace, registrationId: registration.id, rows }, null, 2))
assert.ok(rows.every(row => row.agreesWithMaximum), 'At least one simulated RDS(on) exceeded its datasheet maximum')
