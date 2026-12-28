// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { runInNewContext } from 'node:vm'
import { compareJlcSchematicMembership, parseProtel2, verifyExactSchematicNetworks } from '../apps/pi-runtime/src/schematic-netlist.ts'
import { createSimulationExperimentTool } from '../apps/pi-runtime/src/simulation-experiment.ts'
import { savedSchematicComponentSymbols } from '../apps/pi-runtime/src/schematic-source-diff.ts'
import { mapArchivedSchematicInstances } from '../apps/pi-runtime/src/simulation-hierarchy-mapping.ts'
import { buildDeck } from '../apps/pi-runtime/src/spice-circuit.ts'
import { DesignStore } from '../apps/pi-runtime/src/design-store.ts'
import { validateWaveformDeck } from '../apps/pi-runtime/src/ngspice-engine.ts'
import { readSimulationSnapshot } from '../apps/pi-runtime/src/simulation-schematic-snapshot.ts'
import { instanceCanvasReadScript, verifyInstanceCanvasReceipts } from '../apps/pi-runtime/src/simulation-instance-receipt.ts'

// This replays one fixture with two instances of Divider, each containing R1 and R2.
const directory = await realpath(process.argv[2] ?? '')
const mappingOnly = process.argv.includes('--mapping-only')
const snapshotOnly = process.argv.includes('--snapshot-only')
const receiptOnly = process.argv.includes('--receipt-only')
assert.ok([mappingOnly, snapshotOnly, receiptOnly].filter(Boolean).length <= 1, 'Choose a single offline check')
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
const exports = { protel2: hash(protel2), jlceda: hash(jlcText), templateProtel2: hash(templateProtel), templateJlceda: hash(templateJlcText) }

if (mappingOnly || snapshotOnly || receiptOnly) {
  const archiveBytes = await read('hierarchy-solve-report.json')
  const archived = JSON.parse(archiveBytes)
  assert.equal(archived.project, fixture.project)
  assert.deepEqual(archived.exports, exports)
  assert.deepEqual(archived.verifiedFiles, verifiedFiles)
  const manifest = JSON.parse(await readFile(fixture.manifestPath, 'utf8'))
  const profile = manifest.profile
  assert.equal(profile.sheets[fixture.rootPage]?.schematic_uuid, fixture.rootSch)
  assert.equal(profile.sheets[fixture.childPage]?.schematic_uuid, fixture.childSch)
  const templateSymbol = profile.blockSymbols[fixture.block]
  assert.equal(templateSymbol?.docType, 17)
  assert.equal(templateSymbol.uuid, fixture.block)
  assert.equal(templateSymbol.title, profile.schematics[fixture.childSch]?.name)
  const source = await readFile(join(projectRoot, 'sch/Schematic1/Root.esch2'))
  assert.equal(hash(source), verifiedFiles[join('sch/Schematic1/Root.esch2')])
  const symbols = savedSchematicComponentSymbols(source, fixture.rootPage)
  assert.equal(root.every(item => item.type === 'block_symbol'), true)
  const evidence = {
    projectUuid: fixture.project,
    root: { schematicId: fixture.rootSch, sheetId: fixture.rootPage, protel2, jlceda: jlc,
      blocks: root.map(item => ({ ...item, symbolId: symbols.get(item.id) })) },
    template: { sheetId: fixture.childPage, symbolId: fixture.block, name: templateSymbol.title, protel2: templateProtel,
      jlceda: templateJlc, parts: expectedTemplate, ports: template.filter(item => item.type === 'netport').map(item => item.net) },
  }
  if (snapshotOnly) await checkSnapshot(evidence, manifest.name, hash(archiveBytes))
  else if (receiptOnly) await checkCanvasReceipts(evidence)
  else checkMapping(evidence, archived.result.runId)
} else await replayOperatingPoints()

async function checkCanvasReceipts(evidence) {
  const mapping = mapArchivedSchematicInstances(evidence)
  const project = mapping.projectUuid
  const [x1, x2] = mapping.instances
  function probe(instance, options = {}) {
    let active = options.active ?? instance.expectedPath
    const doc = () => ({ uuid: active, tabId: `${active}@${project}`, parentProjectUuid: project })
    const eda = {
      dmt_Project: { getCurrentProjectInfo: () => ({ uuid: options.project ?? project }) },
      dmt_SelectControl: { getCurrentDocumentInfo: doc },
      dmt_EditorControl: { getSplitScreenTree: () => ({ tabs: [{ tabId: doc().tabId, isUnSaved: options.dirty ?? false }] }) },
      sch_Document: { waitForAllDocsConsistent: () => ({ ok: !options.unsynced }) },
      sch_SourceDocument: { getPersistState: () => ({ ok: true, value: { isFolder: true, pendingManifest: false, pendingDocs: options.pending ? ['pending'] : [] } }) },
      sch_PrimitiveComponent: {
        getAll: () => instance.parts.map(part => ({ getState_ComponentType: () => 'part', getState_PrimitiveId: () => part.templatePartId,
          getState_Designator: () => part.nativeRef, getState_UniqueId: () => part.nativeUniqueId })),
        getAllPinsByPrimitiveId: id => {
          if (options.switchPage) active = x2.expectedPath
          return instance.parts.find(part => part.templatePartId === id).pins.map(pin => ({ getState_PinNumber: () => pin.number, getState_PinName: () => pin.name }))
        },
      },
    }
    return runInNewContext(`(async () => { ${instanceCanvasReadScript(project, instance.expectedPath)} })()`, { eda })
  }
  const receipts = structuredClone(await Promise.all([probe(x1), probe(x2)]))
  const verified = verifyInstanceCanvasReceipts(mapping, receipts.toReversed())
  assert.deepEqual(verified.map(({ path }) => path), mapping.instances.map(instance => instance.expectedPath))
  assert.deepEqual(verified.map(({ parts }) => parts.map(part => part.pins.length)), [[2, 2], [2, 2]])
  for (const [options, error] of [
    [{ active: fixture.childPage }, /活动实例路径/], [{ project: 'foreign' }, /路径或工程/], [{ switchPage: true }, /活动实例路径/],
    [{ dirty: true }, /草稿/], [{ pending: true }, /持久化/], [{ unsynced: true }, /未同步/],
  ]) await assert.rejects(probe(x1, options), error)
  assert.throws(() => verifyInstanceCanvasReceipts(mapping, [receipts[0], receipts[0]]), /缺失或重复/)
  const crossed = structuredClone(receipts)
  crossed[0].parts = crossed[1].parts
  assert.throws(() => verifyInstanceCanvasReceipts(mapping, crossed), /器件身份/)
  const wrongPin = structuredClone(receipts)
  wrongPin[0].parts[0].pins[0].name = 'other'
  assert.throws(() => verifyInstanceCanvasReceipts(mapping, wrongPin), /引脚/)
  const unobserved = structuredClone(receipts)
  unobserved[0].after.tabId = `${fixture.childPage}@${project}`
  assert.throws(() => verifyInstanceCanvasReceipts(mapping, unobserved), /活动实例路径/)
  console.log(JSON.stringify({ mode: 'synthetic_instance_canvas_against_archived_exports', engineStarts: 0, solves: 0, liveReceipts: 0,
    negativeCases: 10, instances: verified.map(({ blockRef, path, parts }) => ({ blockRef, path, refs: parts.map(part => part.ref), pins: parts.flatMap(part => part.pins).length })) }, null, 2))
}

function checkMapping(evidence, archivedRunId) {
  const mapping = mapArchivedSchematicInstances(evidence)
  assert.deepEqual(mapping.instances.map(instance => instance.expectedPath), fixture.blockIds.map(id => `${fixture.rootSch}_$${fixture.rootPage}~${id}_$${fixture.childPage}`))
  for (const [i, instance] of mapping.instances.entries()) {
    const branch = branches[i]
    assert.equal(instance.blockId, branch.blockId)
    assert.equal(instance.group, branch.group)
    assert.deepEqual(instance.ports.map(({ name, nativeNet }) => [name, nativeNet]), [['IN', branch.networks.supply], ['RET', branch.networks.return]])
    assert.deepEqual(instance.parts.map(part => [part.templatePartId, part.nativeRef, part.nativeUniqueId]),
      branch.parts.map(part => [part.templatePartId, part.designator, part.uniqueId]))
    assert.deepEqual(instance.parts.map(part => part.pins.map(pin => pin.nativeNet).sort()),
      [[branch.networks.supply, branch.networks.mid].sort(), [branch.networks.mid, branch.networks.return].sort()])
  }
  const reordered = { ...evidence.root.jlceda, components: Object.fromEntries(Object.entries(jlc.components).reverse()) }
  assert.deepEqual(mapArchivedSchematicInstances({ ...evidence, root: { ...evidence.root, jlceda: reordered } }), mapping)

  const negatives = [
    ['wrongTemplateSymbol', /模板或父块身份不符/, input => { input.root.blocks[1].symbolId = '0000000000000000' }],
    ['duplicateBlockId', /父块 ID/, input => { input.root.blocks[1].id = input.root.blocks[0].id }],
    ['missingCanvasPin', /脚号不符/, input => { input.template.parts[0].pins.pop() }],
    ['duplicateGroup', /实例分组不唯一/, input => {
      for (const { props } of Object.values(input.root.jlceda.components)) props['Group ID'] = branches[0].group
    }],
    ['mergedByBothExporters', /局部网络成员不符/, input => {
      const first = branches[0].networks.mid, second = branches[1].networks.mid
      for (const { pinInfoMap } of Object.values(input.root.jlceda.components)) {
        for (const pin of Object.values(pinInfoMap)) if (pin.net === second) pin.net = first
      }
      const groups = input.root.protel2.split(/(?=^\($)/m)
      const a = groups.findIndex(text => text.split(/\r?\n/)[1]?.trim() === first)
      const b = groups.findIndex(text => text.split(/\r?\n/)[1]?.trim() === second)
      assert.ok(a > 0 && b > 0)
      const members = groups[b].split(/\r?\n/).slice(2, -2)
      groups[a] = groups[a].replace(/^\)/m, `${members.join('\n')}\n)`)
      groups.splice(b, 1)
      input.root.protel2 = groups.join('')
      assert.equal(compareJlcSchematicMembership(parseProtel2(input.root.protel2), input.root.jlceda, input.projectUuid).matched, true)
    }],
  ]
  for (const [, error, tamper] of negatives) {
    const changed = structuredClone(evidence)
    tamper(changed)
    assert.throws(() => mapArchivedSchematicInstances(changed), error)
  }
  console.log(JSON.stringify({ ...mapping, checks: { exportOrderIndependent: true, rejected: negatives.map(([label]) => label) },
    verifiedFiles, exports, archivedRunId, engineStarts: 0, solves: 0 }, null, 2))
}

async function checkSnapshot(evidence, projectName, archiveReportHash) {
  const toPins = pins => pins.map(({ name, number }) => ({ name, number }))
  const snapshot = {
    schema: 2, source: 'archived_hierarchy', archiveReportHash, projectUuid: evidence.projectUuid, projectName,
    root: { ...evidence.root, name: 'Root', blocks: evidence.root.blocks.map(({ id, ref, symbolId, pins }) => ({ id, ref, symbolId, pins: toPins(pins) })) },
    template: { ...evidence.template, parts: evidence.template.parts.map(({ id, ref, value, pins }) => ({ id, ref, value, pins: toPins(pins) })) },
  }
  const bytes = Buffer.from(JSON.stringify(snapshot))
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'boardx-hierarchy-snapshot-test-')))
  const target = { projectUuid: fixture.project, sheetId: fixture.rootPage }
  try {
    const call = async (input, capture) => createSimulationExperimentTool(workspace, fixture.project, { capture }).execute('archive-fixture', input)
    let calls = 0
    const capture = async input => {
      assert.deepEqual(input, target)
      calls++
      return bytes
    }
    const operation = { action: 'capture_snapshot', target }
    const first = await call(operation, capture)
    assert.equal(first.isError, false, JSON.stringify(first.details))
    const { snapshotPath, snapshotHash, netlistHash, hierarchy } = first.details
    assert.equal(first.details.status, 'captured')
    assert.equal(snapshotHash, hash(bytes))
    assert.equal(hierarchy.archiveReportHash, archiveReportHash)
    assert.equal(hierarchy.pathEvidence, 'derived_from_saved_ids')
    assert.equal(hierarchy.pinEvidence, 'template_canvas_and_native_netlists')
    assert.equal((await call(operation, capture)).details.snapshotPath, snapshotPath)
    assert.equal(calls, 2)
    const inspected = await call({ action: 'inspect_snapshot', snapshotPath })
    assert.equal(inspected.isError, false, JSON.stringify(inspected.details))
    assert.equal(inspected.details.netlistHash, netlistHash)
    assert.deepEqual(inspected.details.hierarchy, hierarchy)
    const circuit = await readSimulationSnapshot(workspace, snapshotPath)
    assert.ok(circuit.snapshotBytes.equals(bytes))
    assert.deepEqual(circuit.parts.map(({ ref, nativeRef }) => [ref, nativeRef]),
      [['R1_X1', 'R1$X1'], ['R2_X1', 'R2$X1'], ['R1_X2', 'R1$X2'], ['R2_X2', 'R2$X2']])
    for (const part of circuit.parts) {
      assert.equal(part.sheetId, hierarchy.instances[part.ref.endsWith('X1') ? 0 : 1].expectedPath)
      assert.equal(part.pins.length, 2)
      assert.ok(part.pins.every(pin => pin.origin === 'template_canvas'))
    }
    const [a, b, c, d] = circuit.parts
    const pin = (part, number) => part.pins.find(p => p.pin === number)
    assert.equal(pin(a, '2').node, pin(b, '1').node)
    assert.equal(pin(c, '2').node, pin(d, '1').node)
    assert.notEqual(pin(a, '2').netId, pin(c, '2').netId)
    const ground = pin(b, '2').node
    const bench = { ground, sources: [`V1 ${pin(a, '1').node} 0 5`, `V2 ${pin(c, '1').node} ${pin(d, '2').node} 2`, `VRET ${pin(d, '2').node} 0 0`], analysis: ['.op'] }
    const store = new DesignStore(workspace, fixture.project)
    const base = await buildDeck(store, circuit, bench, {})
    const changed = await buildDeck(store, circuit, bench, { R1_X2: '20k' })
    validateWaveformDeck(base.netlist)
    validateWaveformDeck(changed.netlist)
    const resistanceCards = deck => deck.netlist.split('\n').filter(line => /^R[12]_X[12] /.test(line))
    assert.equal(resistanceCards(base).length, 4)
    assert.deepEqual(resistanceCards(changed), resistanceCards(base).map(line => line.startsWith('R1_X2 ') ? line.replace(/10k$/, '20k') : line))
    assert.equal(changed.mappings.find(part => part.ref === 'R1_X2').nativeRef, 'R1$X2')
    for (const [label, mutate, error] of [
      ['foreignProject', copy => { copy.projectUuid = copy.root.jlceda.projectId = copy.template.jlceda.projectId = 'foreign' }, /工程或根图页/],
      ['unexpectedRootPage', copy => { copy.root.sheetId = '0000000000000001' }, /工程或根图页/],
      ['wrongInstanceValue', copy => { copy.root.jlceda.components[branches[1].parts[0].uniqueId].props.Value = '20kΩ' }, /器件值不符/],
      ['missingInstancePin', copy => { copy.template.parts[0].pins.pop() }, /脚号不符/],
    ]) {
      const corrupted = structuredClone(snapshot)
      mutate(corrupted)
      const result = await call(operation, async () => Buffer.from(JSON.stringify(corrupted)))
      assert.equal(result.isError, true, label)
      assert.match(result.details.error, error, label)
    }
    assert.deepEqual((await call({ action: 'history' })).details.entries, [])
    assert.deepEqual(await readdir(dirname(join(workspace, snapshotPath))), [snapshotPath.split(/[\\/]/).at(-1)])
    console.log(JSON.stringify({ status: first.details.status, snapshotHash, partCount: circuit.parts.length, hierarchy,
      baselineDeck: resistanceCards(base), isolatedCandidateDeck: resistanceCards(changed), rejectedCases: 4, engineStarts: 0, solves: 0 }, null, 2))
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
}

async function replayOperatingPoints() {
  // Assign one SPICE node per verified native network; add the testbench.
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
    exports, runWorkspace, signals, expected, measurements, result }
  await writeFile(join(directory, 'hierarchy-solve-report.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ directory, runId: result.runId, parity, engineStarts: result.engineInvocations, solves: result.simulations, measurements }, null, 2))
}
