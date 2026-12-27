// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { createSimulationExperimentTool } from '../apps/pi-runtime/src/simulation-experiment.ts'
import { compareJlcSchematicMembership, parseProtel2, verifyExactSchematicNetworks } from '../apps/pi-runtime/src/schematic-netlist.ts'

// Run from apps/pi-runtime with a completed native schematic_sdk_live reconnect evidence directory.
assert.equal(process.argv.length, 3, 'Pass the native SDK reconnect evidence directory')
const input = await realpath(process.argv[2])
const readEvidence = file => readFile(join(input, file), 'utf8')
const [afterText, receiptText] = await Promise.all(['reconnect-after.json', 'reconnect-receipt.json'].map(readEvidence))
const capture = JSON.parse(afterText)
const receipt = JSON.parse(receiptText)
const { projectName, target, sheetName } = receipt
assert.match(projectName, /^BoardxSDKCases-[a-f0-9]{8}$/)
assert.equal(sheetName, 'P1')
assert.equal(receipt.status, 'applied')
assert.equal(receipt.result.saved, true)
assert.equal(capture.diskCanvasDifferences, 0)
const hash = value => createHash('sha256').update(value).digest('hex')
const projectPath = await realpath(join(input, projectName))
assert.equal(hash(projectPath), target.projectUuid, 'Evidence belongs to a different isolated native project')
const before = await designHashes()
const manifestFile = join(projectPath, `${projectName}.eprj3`)
const manifest = JSON.parse(await readFile(manifestFile, 'utf8'))
const sheet = manifest.profile.sheets[target.sheetId]
assert.equal(sheet?.title, sheetName)
const schematic = manifest.profile.schematics[sheet.schematic_uuid]
assert.equal(schematic.name, 'Schematic1')
const savedPage = join('sch', schematic.name, `${sheetName}.esch2`)
assert.equal(before[savedPage], capture.savedSha256, 'Saved page has changed since the native capture')

const jlceda = typeof capture.jlc === 'string' ? JSON.parse(capture.jlc) : capture.jlc
assert.equal(jlceda.projectId, target.projectUuid)
const protel2 = capture.protel
const index = parseProtel2(protel2)
const parity = compareJlcSchematicMembership(index, jlceda, target.projectUuid)
assert.ok(parity.matched, JSON.stringify(parity))
const references = [
  { name: 'SDK_PAIR', pins: [{ designator: 'R41', pinNumber: '2' }, { designator: 'R42', pinNumber: '1' }] },
  { name: 'SDK_KEEP', pins: [{ designator: 'R41', pinNumber: '1' }, { designator: 'R42', pinNumber: '2' }] },
]
const exact = verifyExactSchematicNetworks(index, references, true)
assert.equal(exact.status, 'passed', JSON.stringify(exact))
const exported = new Map(Object.values(jlceda.components).map(component => [component.props.Designator, component]))
const parts = capture.items.map(item => {
  const jlc = exported.get(item.ref)
  assert.ok(jlc, `Missing JLCEDA device for canvas instance ${item.ref}`)
  const props = index.components.get(item.ref)?.properties
  const uniqueId = jlc.props['Unique ID']
  assert.ok(props && uniqueId && props['Unique ID'] === uniqueId, `Mismatched native Unique ID for ${item.ref}`)
  assert.deepEqual(item.pins.map(pin => String(pin.number)).sort(), Object.keys(jlc.pinInfoMap).sort())
  return { id: item.id, ref: item.ref, uniqueId, manufacturerPart: jlc.props['Manufacturer Part'],
    value: String(jlc.props.Value ?? props.Value ?? ''), pins: item.pins.map(pin => ({ number: String(pin.number), name: jlc.pinInfoMap[pin.number].name ?? '' })) }
})
const workspace = await mkdtemp(join(tmpdir(), 'boardx-simulation-native-replay-'))
console.log(`Evidence: ${workspace}`)
const snapshotPath = 'native-snapshot.json'
const bytes = JSON.stringify({ schema: 1, projectUuid: target.projectUuid, projectName, rootSheetId: target.sheetId, schematicUuid: schematic.uuid,
  sheets: [{ id: target.sheetId, name: sheetName, parts }], protel2, jlceda, hiddenPower: [] }, null, 2)
try {
  await writeFile(join(workspace, snapshotPath), bytes)
  const tool = createSimulationExperimentTool(workspace, target.projectUuid)
  const inspected = await call(tool, { action: 'inspect_snapshot', snapshotPath })
  assert.deepEqual(inspected.parity, parity)
  const r41 = inspected.parts.find(part => part.ref === 'R41')
  const r42 = inspected.parts.find(part => part.ref === 'R42')
  const ground = r41.pins.find(pin => pin.pin === '1').node
  const driven = r41.pins.find(pin => pin.pin === '2').node
  assert.equal(r42.pins.find(pin => pin.pin === '1').node, driven)
  assert.equal(r42.pins.find(pin => pin.pin === '2').node, ground)
  assert.notEqual(ground, driven)
  let report = await call(tool, { action: 'submit', waitMs: 8000, source: { kind: 'schematic_snapshot', snapshotPath, baseNetlistHash: inspected.netlistHash,
    bench: { ground, refs: ['R41', 'R42'], sources: [`VTEST ${driven} 0 1`], analysis: ['.op'] },
    cases: [{ label: '1k parallel 1k', changes: { R41: '1k', R42: '1k' } }, { label: '3k parallel 1k', changes: { R41: '3k', R42: '1k' } }] },
  expect: { signal: 'i(vtest)', metric: 'maximum', min: -.002001, max: -.001999 } })
  for (let attempt = 0; attempt < 6 && ['submitted', 'queued', 'running'].includes(report.status); attempt++) {
    report = await call(tool, { action: 'status', runId: report.runId, waitMs: 8000 })
  }
  assert.equal(report.status, 'completed', JSON.stringify(report))
  assert.equal(report.engineInvocations, 2)
  assert.equal(report.simulations, 2)
  const expected = [-.002, -(1 / 3000 + 1 / 1000)]
  for (const [i, item] of report.cases.entries()) {
    assert.ok(Math.abs(item.check.value - expected[i]) < 1e-10)
    assert.equal(hash(await readFile(join(workspace, item.artifacts.raw))), item.rawHash)
    const waveform = await call(tool, { action: 'waveform', runId: report.runId, caseIndex: i, signal: 'i(vtest)' })
    assert.equal(waveform.first[1], item.check.value)
  }
  assert.deepEqual(report.cases.map(item => item.check.status), ['passed', 'not_met'])
  assert.equal(report.snapshot.hash, hash(bytes))
  assert.equal(await readFile(join(workspace, report.snapshot.path), 'utf8'), bytes)
  assert.equal(await readFile(join(workspace, snapshotPath), 'utf8'), bytes)
  const result = { evidence: 'archived_native_capture', target, topology: exact.checks, parity, sourceHashes: before,
    nativeCaptureHash: hash(afterText), nativeReceiptHash: hash(receiptText), protelHash: hash(protel2),
    jlcedaHash: hash(typeof capture.jlc === 'string' ? capture.jlc : JSON.stringify(capture.jlc)), expected, report }
  await writeFile(join(workspace, 'report.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify({ workspace, evidence: result.evidence, target, parity, pageSha256: before[savedPage],
    runId: report.runId, engineStarts: report.engineInvocations, solves: report.simulations,
    currentA: report.cases.map(item => item.check.value), checks: report.cases.map(item => item.check.status) }, null, 2))
} finally {
  assert.deepEqual(await designHashes(), before)
  assert.equal(await readEvidence('reconnect-after.json'), afterText)
  assert.equal(await readEvidence('reconnect-receipt.json'), receiptText)
}

async function designHashes() {
  const entries = await readdir(projectPath, { recursive: true, withFileTypes: true })
  assert.ok(entries.every(entry => !entry.isSymbolicLink()), 'Native replay does not follow links in the project tree')
  return Object.fromEntries(await Promise.all(entries.filter(entry => entry.isFile() && /\.(eprj3|esch2|ecfg|epcb2|epan2)$/i.test(entry.name)).map(async entry => {
    const path = join(entry.parentPath, entry.name)
    return [relative(projectPath, path), hash(await readFile(path))]
  })))
}

async function call(tool, operation) {
  const result = await tool.execute('native-capture-replay', operation, AbortSignal.timeout(20_000), undefined, { cwd: workspace })
  assert.equal(result.isError, false, JSON.stringify(result.details))
  return result.details
}
