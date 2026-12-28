// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { compareJlcSchematicMembership, parseProtel2, verifyExactSchematicNetworks } from '../apps/pi-runtime/src/schematic-netlist.ts'
import { createSimulationExperimentTool } from '../apps/pi-runtime/src/simulation-experiment.ts'

// This replays one fixture with two instances of Divider, each containing R1 and R2.
const directory = await realpath(process.argv[2] ?? '')
const read = name => readFile(join(directory, name), 'utf8')
const json = async name => JSON.parse(await read(name))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const fixture = await json('fixture.json')
const saved = await json('saved-hashes.json')
const projectRoot = await realpath(join(directory, 'HierarchyFixture'))
assert.equal(fixture.project, hash(projectRoot))
assert.equal(fixture.manifestPath, join(projectRoot, 'HierarchyFixture.eprj3'))
assert.equal(saved.unchanged, true)
assert.deepEqual(saved.files, fixture.files)
const verifiedFiles = {}
for (const name of ['HierarchyFixture.eprj3', 'sch/Schematic1/Schematic1.ecfg', 'sch/Schematic1/Root.esch2',
  'sch/Divider/Divider.ecfg', 'sch/Divider/Cell.esch2']) {
  const path = await realpath(join(projectRoot, name))
  assert.equal(path, join(projectRoot, name))
  assert.equal(hash(await readFile(path)), fixture.files[path])
  verifiedFiles[relative(projectRoot, path)] = fixture.files[path]
}
assert.equal(Object.keys(verifiedFiles).length, Object.keys(fixture.files).length)

const [protel2, jlcText, root, template, templateProtel, templateJlcText] = await Promise.all([
  read('root-Protel2.txt'), read('root-JLCEDA.txt'), json('root-inventory.json'), json('template-inventory.json'),
  read('template-Protel2.txt'), read('template-JLCEDA.txt'),
])
const index = parseProtel2(protel2)
const jlc = JSON.parse(jlcText)
assert.equal(jlc.projectId, fixture.project)
const parity = compareJlcSchematicMembership(index, jlc, fixture.project)
assert.deepEqual(parity, { matched: true, protelNetworks: 6, jlcNetworks: 6 })
const expectedTemplate = template.filter(item => item.type === 'part').sort((a, b) => a.ref.localeCompare(b.ref))
assert.deepEqual(expectedTemplate.map(item => item.ref), ['R1', 'R2'])
assert.deepEqual(expectedTemplate.map(item => item.pins.map(pin => pin.number).sort()), [['1', '2'], ['1', '2']])
assert.equal(new Set(expectedTemplate.map(item => item.id)).size, 2)
assert.deepEqual(template.filter(item => item.type === 'netport').map(item => item.net).sort(), ['IN', 'RET'])
const pin = (designator, pinNumber) => ({ designator, pinNumber })
const templateIndex = parseProtel2(templateProtel)
const templateJlc = JSON.parse(templateJlcText)
assert.equal(templateJlc.projectId, fixture.project)
const templateParity = compareJlcSchematicMembership(templateIndex, templateJlc, fixture.project)
assert.deepEqual(templateParity, { matched: true, protelNetworks: 3, jlcNetworks: 3 })
assert.equal(verifyExactSchematicNetworks(templateIndex, [
  { name: 'IN', pins: [pin('R1', '1')] }, { name: 'LOCAL_MID', pins: [pin('R1', '2'), pin('R2', '1')] },
  { name: 'RET', pins: [pin('R2', '2')] },
], true).status, 'passed')

const specs = []
const branches = []
for (const n of [1, 2]) {
  const ref = `X${n}`
  const block = root.find(item => item.ref === ref)
  assert.equal(block?.type, 'block_symbol')
  assert.equal(block.id, fixture.blockIds[n - 1])
  assert.deepEqual(block.pins.map(({ name, number }) => [name, number]).sort(), [['IN', '1'], ['RET', '2']])
  const parts = expectedTemplate.map(local => {
    const designator = `${local.ref}$${ref}`
    const matches = Object.entries(jlc.components).filter(([, component]) => component.props.Designator === designator)
    assert.equal(matches.length, 1)
    const [uniqueId, { props, pinInfoMap }] = matches[0]
    assert.equal(props['Reuse Block'], 'Divider')
    assert.equal(uniqueId, props['Unique ID'])
    assert.equal(uniqueId, index.components.get(designator)?.properties['Unique ID'])
    assert.deepEqual(Object.keys(pinInfoMap).sort(), ['1', '2'])
    assert.equal(props.Value, local.value)
    const ohms = Number(/^([0-9]+)kΩ$/.exec(props.Value)?.[1]) * 1000
    assert.equal(ohms, 10_000)
    return { designator, uniqueId, templatePartId: local.id, group: props['Group ID'], ohms }
  })
  const [upper, lower] = parts
  const group = upper.group
  assert.match(group, /^\$\d+I\d+$/)
  assert.equal(lower.group, group)
  const networks = { supply: `SUPPLY_${n}`, mid: `${group}\\LOCAL_MID`, return: `RETURN_${n}` }
  specs.push({ name: networks.supply, pins: [pin(upper.designator, '1')] },
    { name: networks.mid, pins: [pin(upper.designator, '2'), pin(lower.designator, '1')] },
    { name: networks.return, pins: [pin(lower.designator, '2')] })
  branches.push({ ref, blockId: block.id, group, networks, parts })
}
assert.equal(new Set(branches.map(branch => branch.group)).size, 2)
assert.deepEqual([...index.components.keys()].sort(), ['R1$X1', 'R1$X2', 'R2$X1', 'R2$X2'])
assert.equal(Object.keys(jlc.components).length, 4)
const membership = verifyExactSchematicNetworks(index, specs, true)
assert.equal(membership.status, 'passed', JSON.stringify(membership))

// Map each verified native network to a distinct SPICE node. Only the four
// independent testbench voltages and SPICE-safe aliases are added here.
const node = new Map(index.nets.map((network, i) => [network.name, `n${i + 1}`]))
assert.equal(node.size, 6)
const signals = branches.map(branch => `v(${node.get(branch.networks.mid)})`)
const pinNode = (part, pinNumber) => node.get(index.byPin.get(`${part.designator}\0${pinNumber}`)[0].name)
const deck = ['Divider hierarchy from verified native output', ...branches.flatMap((branch, i) => [
  ...branch.parts.map(part => `${part.designator.replace('$', '_')} ${pinNode(part, '1')} ${pinNode(part, '2')} ${part.ohms}`),
  `VINPUT${i + 1} ${node.get(branch.networks.supply)} ${node.get(branch.networks.return)} {{VIN${i + 1}}}`,
  `VREF${i + 1} ${node.get(branch.networks.return)} 0 0`,
]), '.op', '.end'].join('\n')
const runWorkspace = join(directory, 'hierarchy-results')
await mkdir(runWorkspace, { recursive: true })
const tool = createSimulationExperimentTool(runWorkspace)
const call = async input => {
  const reply = await tool.execute('verified-hierarchy', input)
  assert.equal(reply.isError, false, JSON.stringify(reply.details))
  return reply.details
}
const cases = [{ label: '5 V and 2 V', values: { VIN1: 5, VIN2: 2 } }, { label: '5 V and 8 V', values: { VIN1: 5, VIN2: 8 } }]
const expected = cases.map(({ values }) => [values.VIN1 / 2, values.VIN2 / 2])
const run = await call({ action: 'submit', waitMs: 8_000, source: { kind: 'spice', deck, cases } })
let result = run
for (let attempt = 0; attempt < 3 && ['submitted', 'queued', 'running'].includes(result.status); attempt++) {
  result = await call({ action: 'status', runId: run.runId, waitMs: 8000 })
}
assert.equal(result.status, 'completed', JSON.stringify(result))
assert.equal(result.engineInvocations, 2)
assert.equal(result.simulations, 2)
const measurements = []
for (const [i, item] of result.cases.entries()) {
  assert.equal(hash(await readFile(join(runWorkspace, item.artifacts.raw))), item.rawHash)
  const values = []
  for (const [j, signal] of signals.entries()) {
    const waveform = await call({ action: 'waveform', runId: run.runId, caseIndex: i, signal })
    const value = waveform.first[1]
    assert.ok(Math.abs(value - expected[i][j]) < 1e-10)
    values.push(value)
  }
  measurements.push(values)
}
const report = { mode: 'verified_native_hierarchy_to_standalone_spice', project: fixture.project, branches, parity, templateParity, membership, verifiedFiles,
  exports: { protel2: hash(protel2), jlceda: hash(jlcText), templateProtel2: hash(templateProtel), templateJlceda: hash(templateJlcText) },
  runWorkspace, signals, expected, measurements, result }
await writeFile(join(directory, 'hierarchy-solve-report.json'), JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify({ directory, runId: result.runId, parity, engineStarts: result.engineInvocations, solves: result.simulations, measurements }, null, 2))
