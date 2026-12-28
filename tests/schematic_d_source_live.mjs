// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdtemp, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { inflateRawSync } from 'node:zlib'
import { edaDocumentTabStateScript } from '../apps/pi-runtime/src/easyeda-document-state.ts'
import { wirePaths } from '../apps/pi-runtime/src/easyeda-schematic.ts'
import { createSchematicImageResult, schematicImageScript } from '../apps/pi-runtime/src/easyeda-schematic-image.ts'
import { compareJlcSchematicMembership, parseProtel2, verifyExactSchematicNetworks } from '../apps/pi-runtime/src/schematic-netlist.ts'
import { runSchematicSdkPython } from '../apps/pi-runtime/src/schematic-sdk.ts'
import { compareSavedSheetToCanvas } from '../apps/pi-runtime/src/schematic-source-diff.ts'
import { hasThreeWayJunction } from '../apps/pi-runtime/src/sch-dev/experiment.mjs'

// Replay of the model's accepted D layout. No design decisions are made by this driver.
const parts = [
  { ref: 'J41', lcsc: 'C358684', x: 425, y: 495, rotation: 0, mirror: true, pins: { 1: [445, 500], 2: [445, 490] } },
  { ref: 'R41', lcsc: 'C11702', x: 505, y: 500, rotation: 0, mirror: false, pins: { 1: [485, 500], 2: [525, 500] } },
  { ref: 'R42', lcsc: 'C11702', x: 625, y: 500, rotation: 0, mirror: false, pins: { 1: [605, 500], 2: [645, 500] } },
  { ref: 'J42', lcsc: 'C358684', x: 705, y: 495, rotation: 0, mirror: false, pins: { 1: [685, 500], 2: [685, 490] } },
  { ref: 'R43', lcsc: 'C11702', x: 565, y: 450, rotation: 270, mirror: false, pins: { 1: [565, 470], 2: [565, 430] } },
]
const nets = [
  { name: 'FEED', pins: ['J41.1', 'R41.1'], label: [455, 500], paths: [[445, 500, 455, 500, 485, 500]] },
  { name: 'TAP', pins: ['R41.2', 'R42.1', 'R43.1'], label: [565, 500], paths: [[525, 500, 565, 500], [565, 500, 605, 500], [565, 500, 565, 470]] },
  { name: 'LOAD', pins: ['R42.2', 'J42.1'], label: [655, 500], paths: [[645, 500, 655, 500, 685, 500]] },
  { name: 'RET', pins: ['J41.2', 'J42.2', 'R43.2'], label: [515, 405], paths: [[445, 490, 465, 490, 465, 405, 515, 405, 565, 405], [565, 405, 665, 405, 665, 490, 685, 490], [565, 405, 565, 430]] },
]
const texts = [{ text: 'INPUT', x: 405, y: 535 }, { text: 'OUTPUT', x: 695, y: 535 }]
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function segments(paths) {
  const result = []
  for (const points of paths) {
    for (let i = 0; i + 3 < points.length; i += 2) {
      const start = points.slice(i, i + 2).join(',')
      const end = points.slice(i + 2, i + 4).join(',')
      result.push([start, end].sort().join(':'))
    }
  }
  return result.sort()
}

const pagePath = join('sch', 'Schematic1', 'P1.esch2')
const method = process.argv[3] ?? 'source'
assert.ok(['source', 'sdk'].includes(method), 'Choose the source or sdk fixed-design replay')
const temp = await realpath(join(process.env.LOCALAPPDATA, 'Temp', 'opencode'))
const template = await realpath(process.argv[2])
assert.match(relative(temp, template), /^boardx-drawing-[ABCD]-[^\\/]+[\\/]DrawingLab-[ABCD]-[a-f0-9]+$/)
const manifestName = `${basename(template)}.eprj3`
const manifest = JSON.parse(await readFile(join(template, manifestName), 'utf8'))
assert.equal(manifest.content, 'Disposable Boardx LLM acceptance')
assert.equal(manifest.name, basename(template))
const [profilePage] = Object.values(manifest.profile.sheets)
assert.equal(Object.keys(manifest.profile.sheets).length, 1)
assert.equal(profilePage.title, 'P1')
assert.equal(manifest.profile.schematics[profilePage.schematic_uuid].name, 'Schematic1')

async function designHashes(root, name) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  assert.ok(!entries.some(entry => entry.isSymbolicLink()), 'Linked fixture files are prohibited')
  const files = entries.filter(entry => entry.isFile() && /\.(eprj3|esch2|epcb2|epan2|ecfg)$/i.test(entry.name))
  const values = await Promise.all(files.map(async entry => {
    const file = join(entry.parentPath, entry.name)
    const key = entry.name === name ? 'manifest' : relative(root, file)
    return [key, sha(await readFile(file))]
  }))
  return Object.fromEntries(values)
}

const templateHashes = await designHashes(template, manifestName)
const original = await readFile(join(template, pagePath))
assert.equal(sha(original), '529dfa4ded48c0986a41ee633f9ccac6020c3e9844ebf619e96a7891d93af0c0', 'Use the known blank D template')
const work = await mkdtemp(join(temp, `boardx-${method}-D-`))
const name = `DrawingReplay-D-${randomUUID().slice(0, 7)}`
console.log('Evidence directory:', work)
const copy = join(work, name)
await cp(template, copy, { recursive: true, force: false, errorOnExist: true })
await rename(join(copy, manifestName), join(copy, `${name}.eprj3`))
const file = join(copy, `${name}.eprj3`)
await writeFile(file, JSON.stringify({ ...manifest, name, default_sheet: profilePage.uuid,
  config: { ...manifest.config, defaultSheet: profilePage.uuid } }, null, 2))
const projectUuid = sha(await realpath(copy))
const pageFile = join(copy, pagePath)
const cli = process.env.BOARDX_JLCEDA_CLI || join(process.env.ProgramFiles, 'lceda-pro', 'lceda-pro.exe')
const executableSha256 = sha(await readFile(cli))
const timings = []
let session, rendererVersion, writePending = false

function command(phase, args, source, timeout = 40_000) {
  const started = performance.now()
  const timing = { phase }
  timings.push(timing)
  try {
    const result = spawnSync(cli, args, { input: source, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 })
    if (result.error || result.status !== 0) throw result.error ?? Error(result.stderr || result.stdout)
    const response = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')))
    if (!response.ok) throw Error(JSON.stringify(response.error))
    timing.status = 'ok'
    timing.nativeMs = response.durationMs ?? null
    return response.value
  } catch (error) {
    timing.status = error.code ?? 'error'
    timing.error = error.message
    throw error
  } finally {
    timing.wallMs = Math.round(performance.now() - started)
  }
}

const invoke = (phase, code, ms = 25_000) => command(phase, ['invoke', '--session', session, '--code-file', '-', '--timeout', String(ms)], code, ms + 8000)
const check = `const check = result => { if (result?.ok !== true) throw Error(JSON.stringify(result)); return result.value; };`

async function writePhase(phase, filename, source, sdk, inputs, target) {
  let script
  if (method === 'sdk') {
    script = join(work, `${filename}.py`)
    // Using JSON for the fixture data preserves the same booleans and paths in either method.
    await writeFile(script, `import json\nfixture = json.loads(${JSON.stringify(JSON.stringify(inputs))})\n\n${sdk}`)
  }
  writePending = true
  let result
  if (method === 'source') result = invoke(phase, source, 60_000)
  else {
    const started = performance.now()
    const timing = { phase, status: 'error', nativeMs: null }
    timings.push(timing)
    try {
      const execution = await runSchematicSdkPython(script, work, { ...target, executable: cli, sessionId: session, projectPath: copy })
      if (!execution.ok) throw Error(execution.error)
      assert.ok(execution.sourceWriteDispatched, 'SDK script did not dispatch any native writes')
      timing.status = 'ok'
      result = execution.value
    } catch (error) {
      timing.error = error.message
      throw error
    } finally {
      timing.wallMs = Math.round(performance.now() - started)
    }
  }
  writePending = false
  await writeFile(join(work, `${filename}.json`), JSON.stringify(result, null, 2))
}

try {
  session = command('open', ['open', '--path', file, '--headless', '--mode', 'offline']).sessionId
  assert.ok(session)
  const listed = command('session list', ['session', 'list']).filter(item => item.status === 'alive' && item.path && resolve(item.path) === file)
  assert.deepEqual(listed.map(({ sessionId, origin, headless, mode }) => [sessionId, origin, headless, mode]), [[session, 'cli', true, 'OFFLINE']])
  assert.equal(command('mode', ['mode', 'query', '--session', session]).mode, 'OFFLINE')
  const activeProject = 'return (await eda.dmt_Project.getCurrentProjectInfo())?.uuid ?? null;'
  let openedProject
  for (let attempt = 0; attempt < 3 && !openedProject; attempt++) {
    try {
      openedProject = invoke('read project identity', activeProject)
    } catch (error) {
      if (!/ETIMEDOUT|REQUEST_TIMEOUT|BRIDGE_NOT_READY/.test(`${error.code} ${error.message}`)) throw error
    }
  }
  assert.ok(!openedProject || openedProject === projectUuid, 'The renderer loaded a different project')
  const activation = invoke('activate project and page', `${edaDocumentTabStateScript}
const projectId=${JSON.stringify(projectUuid)};
const pageId=${JSON.stringify(profilePage.uuid)};
const current=()=>eda.dmt_Project.getCurrentProjectInfo();
const initial=(await current())?.uuid;
if (initial && initial!==projectId) throw Error('Wrong project');
if (!initial) {
  try {
    if (!await eda.dmt_Project.openProject(projectId) || !await eda.dmt_Project.waitForReady(projectId,15000)) return { error:'Project not ready' };
  } catch (error) { return { error:String(error) }; }
}
if ((await current())?.uuid!==projectId) throw Error('Project identity not confirmed');
if (!await eda.dmt_Project.waitForReady(projectId,10000)) return {error:'Project tree not ready'};
const pages=await eda.dmt_Schematic.getAllSchematicPagesInfo();
const page=pages?.find(item=>item.uuid===pageId);
const schematic=page && await eda.dmt_Schematic.getSchematicInfo(page.parentSchematicUuid);
if (page?.name!=='P1' || schematic?.name!=='Schematic1') return {error:'Matching page missing',page,schematic,pages};
if ((await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==page.uuid) {
  await assertEdaMaySwitchTabs();
  const tab=await eda.dmt_EditorControl.openDocument(page.uuid);
  if (!tab || !await eda.dmt_EditorControl.activateDocument(tab) || !await eda.dmt_EditorControl.waitForDocumentReady(tab,8000)) throw Error('Page not ready');
}
return {sheetId:page.uuid};`, 40_000)
  const { sheetId } = activation
  assert.ok(sheetId, `Unable to activate the offline fixture: ${JSON.stringify(activation)}`)
  const target = { projectUuid, sheetId }
  const guard = `${edaDocumentTabStateScript}\n${check}
const target=${JSON.stringify({ projectUuid, documentId: sheetId })};
const identity={projectId:target.projectUuid,schematicName:'Schematic1',pageName:'P1'};
const assertTarget=async()=>{
  if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==target.projectUuid || (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==target.documentId) throw Error('Fixture target changed');
};
const clean=async()=>{
  await assertTarget();
  const tab=await edaDocumentTabState(target);
  const state=check(await eda.sch_SourceDocument.getPersistState({projectId:target.projectUuid}));
  if (!tab.active || !['clean','unmarked'].includes(tab.state) || !state.isFolder || state.pendingManifest!==false || state.lastError || !Array.isArray(state.pendingDocs) || state.pendingDocs.length) throw Error('Fixture is dirty or pending persistence');
};`
  const gate = invoke('blank read-only gate', `${guard}
await clean();
const parts=(await eda.sch_PrimitiveComponent.getAll()).filter(part=>part.getState_ComponentType()==='part').length;
const wires=(await eda.sch_PrimitiveWire.getAll()).length;
  return {parts,wires,source:await eda.sys_FileManager.getDocumentSource(),version:eda.sys_Environment.getEditorCurrentVersion(true)};`)
  rendererVersion = gate.version
  assert.ok(rendererVersion, 'Missing renderer version')
  assert.deepEqual([gate.parts, gate.wires, compareSavedSheetToCanvas(original, gate.source, sheetId).length], [0, 0, 0])
  assert.deepEqual(await readFile(pageFile), original)
  await writeFile(join(work, 'read-only-gate.json'), JSON.stringify({ target, parts: gate.parts, wires: gate.wires,
    savedSha256: sha(original), rendererVersion, executableSha256 }, null, 2))

  await writePhase('placement', 'placement', `${guard}
await clean();
const parts=${JSON.stringify(parts)};
const devices={};
for (const code of new Set(parts.map(part=>part.lcsc))) {
  const response=await eda.lib_Device.getByLcscIds(code,undefined,false);
  const item=typeof response?.ok==='boolean'?check(response):response;
  const device=Array.isArray(item)?item[0]:item;
  if (!device?.libraryUuid || !device.name) throw Error('Missing device '+code);
  devices[code]=device;
}
await clean();
const results=[];
for (const {ref,lcsc,x,y,rotation,mirror,pins} of parts) {
  await assertTarget();
  const {libraryUuid,name}=devices[lcsc];
  const {primitiveId}=check(await eda.sch_SourcePrimitiveComponent.add({...identity,libraryUuid,name,x,y,rotation,mirror,designator:ref}));
  const where={...identity,primitiveId};
  const placed=check(await eda.sch_SourcePrimitiveComponent.get(where));
  const actual=placed.pins;
  if (placed.designator!==ref || actual.length!==Object.keys(pins).length || actual.some(pin=>JSON.stringify([pin.x,pin.y])!==JSON.stringify(pins[pin.pinNumber]))) throw Error('Pin geometry differs for '+ref);
  results.push({ref,primitiveId,pins:actual});
}
check(await eda.sch_SourceDocument.waitForPersistReady({projectId:target.projectUuid}));
return results;`, `def run(project, sch):
    resolved = set()
    results = []
    for item in fixture:
        code = item['lcsc']
        if code not in resolved:
            project.resolve_device(code)
            resolved.add(code)
        part = sch.add(code, ref=item['ref'], at=(item['x'], item['y']), rotation=item['rotation'],
                       mirror=item['mirror'], key='replay-' + item['ref'])
        pins = {number: list(part.pin(number, by='number').position) for number in item['pins']}
        if pins != item['pins'] or len(part.pins) != len(pins):
            raise ValueError('Pin geometry differs for ' + item['ref'])
        results.append(dict(ref=item['ref'], primitiveId=part.native_uuid, pins=pins))
    return results
`, parts, target)

  await writePhase('wiring and annotations', 'drawing', `${guard}
await clean();
const nets=${JSON.stringify(nets)}, texts=${JSON.stringify(texts)};
const wires=[], labels=[], notes=[];
for (const { paths } of nets) {
  await assertTarget();
  wires.push(check(await eda.sch_SourcePrimitiveWire.add({...identity,line:paths.length===1?paths[0]:paths})));
}
for (const { name, label:[x,y] } of nets) {
  await assertTarget();
  labels.push(check(await eda.sch_SourcePrimitiveAttribute.addNetLabel({...identity,net:name,x,y,rotation:0,mirror:false})));
}
for (const {text,x,y} of texts) {
  await assertTarget();
  notes.push(check(await eda.sch_SourcePrimitiveText.add({...identity,text,x,y,rotation:0})));
}
check(await eda.sch_SourceDocument.waitForPersistReady({projectId:target.projectUuid}));
return {wires,labels,notes};`, `def run(project, sch):
    wires = []
    for net in fixture['nets']:
        paths = [list(zip(path[::2], path[1::2])) for path in net['paths']]
        wire = sch.trace(*paths[0]) if len(paths) == 1 else sch.trace_connected(*paths)
        wires.append(wire.id)
    for net in fixture['nets']:
        sch.add_net_label(net['name'], at=net['label'])
    for item in fixture['texts']:
        sch.add_text(item['text'], at=(item['x'], item['y']))
    return dict(wires=wires, labels=len(fixture['nets']), notes=len(fixture['texts']))
`, { nets, texts }, target)

  const saved = await readFile(pageFile)
  const data = invoke('independent Canvas audit', `${guard}
await clean();
check(await eda.sch_Document.waitForAllDocsConsistent({timeoutMs:15000}));
const parts=[];
for (const item of (await eda.sch_PrimitiveComponent.getAll()).filter(part=>part.getState_ComponentType()==='part')) {
  const id=item.getState_PrimitiveId();
  const pins=await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id);
  parts.push({ref:item.getState_Designator(),x:item.getState_X(),y:item.getState_Y(),rotation:item.getState_Rotation(),
    pins:Object.fromEntries(pins.map(pin=>[String(pin.getState_PinNumber()),[pin.getState_X(),pin.getState_Y()]]))});
}
const wires=(await eda.sch_PrimitiveWire.getAll()).map(item=>({net:item.getState_Net(),line:item.getState_Line()}));
const texts=(await eda.sch_PrimitiveText.getAll()).map(item=>item.getState_Content());
const drc=await eda.sch_Drc.check(true,false,true);
const protel=await eda.sch_ManufactureData.getNetlistFile('Boardx-D-Source','Protel2');
const jlc=await eda.sch_Netlist.getNetlist('JLCEDA');
const source=await eda.sys_FileManager.getDocumentSource();
await assertTarget();
return {parts,wires,texts,drc,protel:await protel.text(),jlc,source};`, 45_000)
  const expected = nets.map(({ name, pins }) => ({ name, pins: pins.map(pin => {
    const [designator, pinNumber] = pin.split('.')
    return { designator, pinNumber }
  }) }))
  const parsed = parseProtel2(data.protel)
  const electrical = verifyExactSchematicNetworks(parsed, expected, true)
  const dual = compareJlcSchematicMembership(parsed, data.jlc, projectUuid)
  const savedDifferences = compareSavedSheetToCanvas(saved, data.source, sheetId)
  const tap = data.wires.find(wire => wire.net === 'TAP')
  const junction = tap && hasThreeWayJunction(wirePaths(tap.line), [[525, 500], [605, 500], [565, 470]])
  await writeFile(join(work, 'audit.json'), JSON.stringify({ ...data, target, electrical, dual, savedDifferences, junction, savedSha256: sha(saved) }, null, 2))
  assert.equal(electrical.status, 'passed')
  assert.ok(dual.matched && junction)
  assert.deepEqual(data.drc, [])
  assert.deepEqual(savedDifferences, [])
  assert.deepEqual(data.parts.sort((a, b) => a.ref.localeCompare(b.ref)), parts.map(({ ref, x, y, rotation, pins }) => ({ ref, x, y, rotation, pins })).sort((a, b) => a.ref.localeCompare(b.ref)))
  assert.deepEqual(data.texts.sort(), texts.map(item => item.text).sort())
  assert.equal(data.wires.length, nets.length)
  for (const { name, paths } of nets) assert.deepEqual(segments(wirePaths(data.wires.find(wire => wire.net === name).line)), segments(paths), name)
  const image = invoke('native image', schematicImageScript(target, true), 45_000)
  const bytes = Buffer.from(image.png.data, 'base64')
  await writeFile(join(work, 'page.png'), image.png.method === 8 ? inflateRawSync(bytes) : bytes)
  const cropped = createSchematicImageResult(image, target, { designators: parts.map(part => part.ref) })
  await writeFile(join(work, 'page-crop.png'), Buffer.from(cropped.content[1].data, 'base64'))
  command('close', ['session', 'close', '--session', session, '--destroy', 'true'])
  session = undefined
  assert.deepEqual(await readFile(pageFile), saved)
  const finalHashes = await designHashes(copy, basename(file))
  for (const [path, digest] of Object.entries(templateHashes)) {
    if (path !== pagePath && path !== 'manifest') assert.equal(finalHashes[path], digest, path)
  }
  console.log(JSON.stringify({ passed: true, method, rendererVersion, parts: data.parts.length, wires: data.wires.length,
    segments: data.wires.reduce((count, wire) => count + segments(wirePaths(wire.line)).length, 0), nets: expected.length,
    drc: data.drc.length, diskCanvasDifferences: savedDifferences.length, savedSha256: sha(saved), work }))
} finally {
  try {
    if (session && !writePending) command('close', ['session', 'close', '--session', session, '--destroy', 'true'])
    if (writePending) console.error('Write outcome unconfirmed; kept the single owned session for read-only inspection:', session)
  } finally {
    await writeFile(join(work, 'timing.json'), JSON.stringify({ method, rendererVersion, executableSha256, templateHashes,
      timings, writePending, session, onDiskSha256: sha(await readFile(pageFile)) }, null, 2))
    assert.deepEqual(await designHashes(template, manifestName), templateHashes)
    console.log('Timing recorded:', join(work, 'timing.json'))
  }
}
