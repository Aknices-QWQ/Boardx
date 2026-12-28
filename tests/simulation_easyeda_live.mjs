// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createSimulationExperimentTool } from '../apps/pi-runtime/src/simulation-experiment.ts'
import { compareJlcSchematicMembership, parseProtel2, verifyExactSchematicNetworks } from '../apps/pi-runtime/src/schematic-netlist.ts'

assert.equal(process.platform, 'win32', '嘉立创 EDA integration needs Windows')
const template = await realpath(process.argv[2] ?? '')
const name = basename(template, '.eprj3')
const multipage = /^DrawingLab-C-reconcile-[a-z0-9]+$/i.test(name)
const productCapture = process.argv.includes('--product')
assert.ok(multipage || /^BoardxSDKCases-[a-f0-9]{8}$/.test(name), 'Pass a disposable SDK or reconciled two-page drawing fixture')
assert.equal(basename(dirname(template)), name)
const templateManifest = JSON.parse(await readFile(template, 'utf8'))
assert.equal(templateManifest.name, name)
assert.equal(templateManifest.content, multipage ? 'Disposable Boardx LLM acceptance' : 'Isolated Schematic SDK cases')
const mainSchematic = Object.values(templateManifest.profile.schematics).find(schematic => schematic.name === 'Schematic1')
const mainSheet = Object.values(templateManifest.profile.sheets).find(sheet => sheet.title === 'P1' && sheet.schematic_uuid === mainSchematic?.uuid)
assert.ok(mainSheet?.uuid, 'Fixture manifest must identify Schematic1/P1')
const expectedPages = Object.values(templateManifest.profile.sheets).filter(sheet => sheet.schematic_uuid === mainSchematic.uuid)
if (multipage) assert.deepEqual(expectedPages.map(page => page.title).sort(), ['P1', 'P2'])
const [upperRef, lowerRef] = multipage ? ['R31', 'R32'] : ['R41', 'R42']
const expectedNets = Object.entries(multipage ? {
  LINK_IN: [['J31', '1'], [upperRef, '1']], LINK_SIG: [[upperRef, '2'], [lowerRef, '1']],
  LINK_OUT: [[lowerRef, '2'], ['J32', '1']], LINK_RET: [['J31', '2'], ['J32', '2']],
} : { SDK_PAIR: [[upperRef, '2'], [lowerRef, '1']] }).map(([name, pins]) => ({
  name, pins: pins.map(([designator, pinNumber]) => ({ designator, pinNumber })),
}))
const directory = await mkdtemp(join(tmpdir(), 'boardx-simulation-easyeda-'))
const copy = join(directory, name)
const workspace = join(directory, 'results')
const hash = value => createHash('sha256').update(value).digest('hex')
const files = async root => {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  assert.ok(entries.every(entry => !entry.isSymbolicLink()), 'Do not open fixtures containing linked files')
  return Object.fromEntries(await Promise.all(entries.filter(entry => entry.isFile() && /\.(eprj3|esch2|ecfg|epcb2|epan2)$/i.test(entry.name)).map(async entry => {
    const path = join(entry.parentPath, entry.name)
    return [relative(root, path), hash(await readFile(path))]
  })))
}
const original = await files(dirname(template))
await cp(dirname(template), copy, { recursive: true, errorOnExist: true, filter: path => !basename(path).startsWith('.schematic-sdk') })
assert.deepEqual(await files(copy), original)
await mkdir(workspace)
const manifest = join(copy, basename(template))
const projectUuid = hash(await realpath(copy))
await writeFile(join(directory, 'initial-file-hashes.json'), JSON.stringify({ source: original, preparedCopy: original }, null, 2))
console.log(`Fixture and results: ${directory}`)

const cli = process.env.BOARDX_JLCEDA_CLI || join(process.env.ProgramFiles, 'lceda-pro', 'lceda-pro.exe')
const stages = []
function stageRecord(entry) {
  stages.push(entry)
  appendFileSync(join(directory, 'cli-stages.jsonl'), JSON.stringify(entry) + '\n')
}
class CliError extends Error {
  constructor(error) {
    super(JSON.stringify(error))
    this.code = error?.code
    this.cause = error?.cause
  }
}

function command(args, input, stage) {
  const started = performance.now()
  const result = spawnSync(cli, args, { input, encoding: 'utf8', windowsHide: true, timeout: 55_000, maxBuffer: 12_000_000 })
  try {
    const output = result.stdout ?? ''
    const opening = output.indexOf('{')
    let envelope
    try { if (opening >= 0) envelope = JSON.parse(output.slice(opening)) } catch { /* Incomplete CLI envelope. */ }
    if (!envelope || typeof envelope.ok !== 'boolean') throw result.error ?? Error(result.stderr || `CLI exit ${result.status} without an envelope`)
    if (!envelope.ok) throw new CliError(envelope.error)
    if (stage) stageRecord({ stage, status: 'ok', ms: Math.round(performance.now() - started), nativeMs: envelope.durationMs, processError: result.error?.code })
    return envelope.value
  } catch (error) {
    if (stage) stageRecord({ stage, status: 'failed', ms: Math.round(performance.now() - started), error: String(error.message).slice(0, 1000) })
    throw error
  }
}

let session
let captured, report, product
const tool = createSimulationExperimentTool(workspace, projectUuid)
const call = async operation => {
  const result = await tool.execute('live-experiment', operation, AbortSignal.timeout(150_000), undefined, { cwd: workspace })
  assert.equal(result.isError, false, JSON.stringify(result.details))
  return result.details
}
const uncertain = error => ['REQUEST_TIMEOUT', 'ETIMEDOUT'].includes(error.code)
const busyLogs = error => error.code === 'FS_ERROR' && error.cause?.errno === 'EBUSY' && basename(error.cause?.path ?? '') === 'logs'
const record = (file, data) => writeFile(join(directory, file), JSON.stringify(data, null, 2))
const listOwnedSessions = () => command(['session', 'list']).filter(entry => entry.origin === 'cli' && entry.mode === 'OFFLINE' &&
  entry.path && resolve(entry.path).toLowerCase() === manifest.toLowerCase() && entry.status === 'alive')
try {
  const diagnostic = process.argv.includes('--diagnose')
  const doctor = command(['doctor'], undefined, 'doctor')
  assert.ok(doctor.connected && doctor.versionMatch && doctor.resultChannel, 'The official local bridge did not report ready')
  stageRecord({ stage: 'bridge_identity', connected: doctor.connected, version: doctor.bridgeVersion, resultChannel: doctor.resultChannel })
  const renderer = process.argv.includes('--visible') ? '--no-headless' : '--headless'
  try { session = command(['open', '--path', manifest.replaceAll('\\', '/'), renderer, '--mode', 'offline'], undefined, 'open')?.sessionId }
  catch (error) {
    if (!uncertain(error) && error.code !== 'BRIDGE_NOT_READY') throw error
    const owned = listOwnedSessions()
    if (owned.length !== 1) throw error
    session = owned[0].sessionId
    stageRecord({ stage: 'open_receipt_readback', status: 'ok' })
  }
  assert.ok(session)
  assert.equal(command(['mode', 'query', '--session', session], undefined, 'mode').mode, 'OFFLINE')
  assert.ok(listOwnedSessions().some(entry => entry.sessionId === session), 'Could not prove ownership of the CLI session')
  const invoke = (input, stage, timeout = '35000') => command(['invoke', '--session', session, '--code', input, '--timeout', timeout], undefined, stage)
  async function readUntil(input, stage, attempts, timeout, accepts = Boolean) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt) await delay(1000 * attempt)
      try {
        const value = invoke(input, stage, timeout)
        stageRecord({ probe: stage, value: stage.startsWith('export_') && value ? { bytes: Buffer.byteLength(value), hash: hash(value) } : value })
        if (accepts(value)) return value
      } catch (error) {
        if (!uncertain(error) && !busyLogs(error)) throw error
        if (attempt + 1 === attempts) throw error
      }
    }
  }
  assert.equal(await readUntil('return 1;', 'bridge_roundtrip', 3, '18000'), 1, 'The isolated renderer did not prove command-space readiness')
  if (diagnostic) {
    for (const [label, script] of [
      ['minimal_js', 'return 1;'],
      ['project_context', 'return (await eda.dmt_Project.getCurrentProjectInfo())?.uuid??null;'],
      ['active_document', 'return (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid??null;'],
    ]) {
      try { stageRecord({ probe: label, value: await invoke(script, label, '9000') }) }
      catch { /* Continue independent read-only probes for a separate boundary. */ }
    }
    console.log(JSON.stringify({ diagnostic: stages }, null, 2))
  }
  // getCurrentProjectInfo follows the last-focused document; a newly opened
  // session can own the copy before it has any focused page.
  const context = `const currentProject = async () => (await eda.dmt_Project.getCurrentProjectInfo())?.uuid;
    const currentDoc = () => eda.dmt_SelectControl.getCurrentDocumentInfo();
    const expectedProject = ${JSON.stringify(projectUuid)};
    const observedProject = await currentProject();
    if (observedProject && observedProject !== expectedProject) throw Error('Unexpected fixture session');\n`
  const guard = context + `if (observedProject !== expectedProject) throw Error('The expected project is not active');\n`
  const projectState = await readUntil(context + `return { active: observedProject ?? null,
    state: await eda.dmt_Project.getReadyState(expectedProject) };`, 'project_state', 2, '16000')
  if (projectState && !projectState.active && ['notLoaded', 'failed'].includes(projectState.state)) {
    try { invoke(context + `return await eda.dmt_Project.openProject(expectedProject);`, 'open_expected_project', '25000') }
    catch (error) { if (!uncertain(error)) throw error }
  }
  async function activate(sheetId) {
    const sheet = JSON.stringify(sheetId)
    const state = context + `const doc = await currentDoc();
      return { project: observedProject ?? null, active: doc?.uuid ?? null, state: await eda.dmt_EditorControl.getDocumentReadyState(${sheet}) };`
    const before = await readUntil(state, `document_state:${sheetId}`, 3, '15000')
    if (before?.active !== sheetId) {
      let tab
      try { tab = invoke(context + `return await eda.dmt_EditorControl.openDocument(${sheet});`, `open_page:${sheetId}`, '28000') }
      catch (error) { if (!uncertain(error)) throw error }
      if (!tab) tab = await readUntil(context + `
        const tree = await eda.dmt_EditorControl.getSplitScreenTree();
        const tabs = [];
        function walk(node) { if (!node) return; tabs.push(...(node.tabs ?? [])); for (const child of node.children ?? []) walk(child); }
        walk(tree);
        const id = ${sheet} + '@' + expectedProject;
        return tabs.find(tab => tab.tabId === id)?.tabId ?? null;`, `tab_readback:${sheetId}`, 2, '15000')
      if (tab) {
        try { invoke(context + `return await eda.dmt_EditorControl.activateDocument(${JSON.stringify(tab)});`, `activate_page:${sheetId}`, '25000') }
        catch (error) { if (!uncertain(error)) throw error }
      }
    }
    const ready = await readUntil(state, `ready_page:${sheetId}`, 4, '15000', value => value.project === projectUuid && value.active === sheetId && value.state === 'ready')
    assert.ok(ready, `Could not verify the requested active canvas ${sheetId}`)
  }
  const pageGuard = sheetId => guard + `const sheetId = ${JSON.stringify(sheetId)};
    const checkTarget = async () => {
      const doc = await currentDoc();
      if (doc?.uuid !== sheetId || (doc.parentProjectUuid && doc.parentProjectUuid !== ${JSON.stringify(projectUuid)}) || await currentProject() !== ${JSON.stringify(projectUuid)}) throw Error('Project or active page changed');
    };
    await checkTarget();\n`
  const exportNetlist = (sheetId, format) => readUntil(pageGuard(sheetId) + `
    const file = await eda.sch_ManufactureData.getNetlistFile('Boardx-Readonly-Experiment', ${JSON.stringify(format)});
    const text = await file?.text();
    await checkTarget();
    return text || null;`, `export_${format}:${sheetId}`, 2, '37000', text => typeof text === 'string' && text.length > 0)
  const readParts = sheetId => readUntil(pageGuard(sheetId) + `
    const items = await eda.sch_PrimitiveComponent.getAll();
    if (!Array.isArray(items)) return null;
    const parts = [];
    for (const item of items.filter(item => item.getState_ComponentType() === 'part')) {
      const id = item.getState_PrimitiveId();
      const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id);
      if (!pins?.length) throw Error('Missing canvas pin inventory: ' + id);
      parts.push({ id, ref: item.getState_Designator(), uniqueId: item.getState_UniqueId() || undefined,
        manufacturerPart: item.getState_ManufacturerId() || undefined, value: String(item.getState_OtherProperty()?.Value ?? ''),
        pins: pins.map(pin => ({ number: String(pin.getState_PinNumber()), name: pin.getState_PinName() || '' })) });
    }
    await checkTarget();
    return parts;`, `parts:${sheetId}`, 2, '37000')
  const pagesToRead = multipage || process.argv.includes('--all-pages') ? [mainSheet, ...expectedPages.filter(sheet => sheet.uuid !== mainSheet.uuid)] : [mainSheet]
  const sheets = []
  const exports = []
  if (productCapture) {
    await activate(mainSheet.uuid)
    const target = { projectUuid, sheetId: mainSheet.uuid }
    product = await call({ action: 'capture_snapshot', target })
    assert.equal(product.status, 'captured')
    assert.deepEqual(product.sheetIds, pagesToRead.map(page => page.uuid))
    assert.equal(product.native.manifestHash, original[basename(template)])
    for (const page of pagesToRead) assert.equal(product.native.pages.find(item => item.sheetId === page.uuid)?.savedHash,
      original[join('sch', mainSchematic.name, `${page.title}.esch2`)])
    const snapshot = JSON.parse(await readFile(join(workspace, product.snapshotPath), 'utf8'))
    assert.equal(verifyExactSchematicNetworks(parseProtel2(snapshot.protel2), expectedNets, multipage).status, 'passed')
    await record('product-capture.json', product)
  }
  for (const sheet of productCapture ? [] : pagesToRead) {
    const sheetId = sheet.uuid
    await activate(sheetId)
    if (sheet === mainSheet) {
      const inventory = await readUntil(pageGuard(sheetId) + `return (await eda.dmt_Schematic.getAllSchematicPagesInfo())?.map(({ uuid, name, parentSchematicUuid }) => ({ uuid, name, parentSchematicUuid })) ?? [];`,
        'live_page_inventory', 3, '20000', pages => expectedPages.every(expected => pages.some(page => page.uuid === expected.uuid &&
          page.name === expected.title && page.parentSchematicUuid === mainSchematic.uuid)))
      assert.ok(inventory, 'Live page directory did not match the saved project')
    }
    if (sheet === mainSheet || multipage) {
      const protel2 = await exportNetlist(sheetId, 'Protel2')
      assert.ok(protel2, 'No Protel2 returned by the official API')
      await writeFile(join(directory, `${sheet.title}-protel2.net`), protel2)
      const jlcText = await exportNetlist(sheetId, 'JLCEDA')
      assert.ok(jlcText, 'No JLCEDA returned by the official API')
      await writeFile(join(directory, `${sheet.title}-jlceda.json`), jlcText)
      const jlceda = JSON.parse(jlcText)
      assert.equal(jlceda.projectId, projectUuid, 'JLCEDA must name the active copy')
      const indexed = parseProtel2(protel2)
      const parity = compareJlcSchematicMembership(indexed, jlceda, projectUuid)
      const exact = verifyExactSchematicNetworks(indexed, expectedNets, multipage)
      exports.push({ projectUuid, schematicUuid: mainSchematic.uuid, sheetId, parity, exact,
        hashes: { protel2: hash(protel2), jlceda: hash(jlcText) }, networks: indexed.nets,
        jlcComponents: Object.values(jlceda.components).map(component => ({ ref: component.props?.Designator, pins: component.pinInfoMap })) })
      await record('native-netlist-evidence.json', exports)
      assert.ok(parity.matched && exact.status === 'passed', JSON.stringify({ parity, exact }))
      if (sheet === mainSheet) captured = { protel2, jlceda, parity }
    }
    const parts = await readParts(sheetId)
    assert.ok(parts, `No canvas part inventory returned for ${sheetId}`)
    sheets.push({ id: sheetId, name: sheet.title, parts })
    await record('inventory.json', sheets)
  }
  if (captured) Object.assign(captured, { sheets, exports })
} finally {
  try {
    try { if (session && listOwnedSessions().some(entry => entry.sessionId === session)) command(['session', 'close', '--session', session, '--destroy', 'true'], undefined, 'close') }
    finally {
      const source = await files(dirname(template)), savedCopy = await files(copy)
      await record('final-file-hashes.json', { source, savedCopy })
      assert.deepEqual(source, original)
      assert.deepEqual(savedCopy, original)
      stageRecord({ stage: 'source_and_copy_hashes', status: 'ok', files: Object.keys(original).length })
    }
  } finally { await record('cli-stages.json', stages) }
}

{
  const snapshotPath = product?.snapshotPath ?? 'native-snapshot.json'
  if (captured) {
    const { protel2, jlceda, sheets } = captured
    await writeFile(join(workspace, snapshotPath), JSON.stringify({ schema: 1, projectUuid, projectName: name, schematicUuid: mainSchematic.uuid,
      rootSheetId: mainSheet.uuid, sheets, protel2, jlceda, hiddenPower: [] }, null, 2))
  }
  const bytes = await readFile(join(workspace, snapshotPath), 'utf8')
  const circuit = await call({ action: 'inspect_snapshot', snapshotPath })
  assert.equal(circuit.status, 'inspected', JSON.stringify(circuit))
  if (product) assert.equal(circuit.netlistHash, product.netlistHash)
  const a = circuit.parts.find(part => part.ref === upperRef)
  const b = circuit.parts.find(part => part.ref === lowerRef)
  assert.ok(a && b, circuit.parts.map(part => part.ref).join(', '))
  if (multipage) {
    assert.equal(a.sheetId, mainSheet.uuid)
    assert.equal(b.sheetId, expectedPages.find(page => page.title === 'P2').uuid)
  }
  const pin = (part, n) => part.pins.find(point => point.pin === String(n)).node
  assert.equal(pin(a, 2), pin(b, 1))
  const out = pin(a, 2)
  const ground = pin(b, 2), supply = pin(a, 1)
  const parallel = supply === ground
  assert.notEqual(out, ground)
  const expected = parallel ? [-.002, -(1 / 3000 + 1 / 1000)] : [2.5, 1.25]
  const signal = parallel ? 'i(vtest)' : `v(${out})`
  const submitted = await call({ action: 'submit', waitMs: 8000, source: { kind: 'schematic_snapshot', snapshotPath, baseNetlistHash: circuit.netlistHash,
    bench: { refs: [a.ref, b.ref], ground, sources: [parallel ? `VTEST ${out} 0 1` : `VTEST ${supply} 0 5`], analysis: ['.op'] },
    cases: [{ label: 'balanced', changes: { [a.ref]: '1k', [b.ref]: '1k' } }, { label: 'ratio 3:1', changes: { [a.ref]: '3k', [b.ref]: '1k' } }],
  }, expect: { signal, metric: 'maximum', min: expected[0] - (parallel ? 1e-6 : .001), max: expected[0] + (parallel ? 1e-6 : .001) } })
  let completed = submitted
  for (let attempt = 0; attempt < 5 && ['submitted', 'queued', 'running'].includes(completed.status); attempt++) {
    completed = await call({ action: 'status', runId: submitted.runId, waitMs: 8000 })
  }
  assert.equal(completed.status, 'completed', JSON.stringify(completed))
  assert.equal(completed.simulations, 2)
  assert.equal(completed.engineInvocations, 2)
  for (const [i, item] of completed.cases.entries()) {
    assert.ok(Math.abs(item.check.value - expected[i]) < 1e-10)
    assert.equal(hash(await readFile(join(workspace, item.artifacts.raw))), item.rawHash)
    const waveform = await call({ action: 'waveform', runId: completed.runId, caseIndex: i, signal })
    assert.equal(waveform.first[1], item.check.value)
  }
  assert.deepEqual(completed.cases.map(item => item.check.status), ['passed', 'not_met'])
  assert.equal(completed.snapshot.hash, hash(bytes))
  assert.equal(await readFile(join(workspace, completed.snapshot.path), 'utf8'), bytes)
  assert.equal(await readFile(join(workspace, snapshotPath), 'utf8'), bytes)
  assert.deepEqual(await files(dirname(template)), original)
  assert.deepEqual(await files(copy), original)
  report = { completed, parity: circuit.parity, signal, expected, exports: captured?.exports, product, sheets: circuit.sheetIds,
    circuitRevision: circuit.netlistHash, sourceFixture: name, sourceAndPreparedCopyUnchanged: true }
}
await record('report.json', report)
console.log(JSON.stringify({ directory, runId: report.completed.runId, values: report.completed.cases.map(item => item.check.value), parity: report.parity,
  sheets: report.sheets, sourceAndPreparedCopyUnchanged: true }, null, 2))
