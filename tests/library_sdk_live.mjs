// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Operator-only fixture runner. It refuses any path outside the explicitly named test copies.
const [path, draftPath, designator = 'U77', mode, publicationPath] = process.argv.slice(2)
const footprintModes = ['--footprint-canvas', '--footprint-verify', '--footprint-source-save', '--footprint-source-verify']
const publishedModes = ['--published-device', '--published-device-reopen']
if (mode !== undefined && !['--reopen-only', '--library-source', '--net-transfer', ...publishedModes, ...footprintModes, '--symbol-preview', '--gerber', '--stencil-only'].includes(mode)) throw new Error('unsupported trial mode')
const manifest = await realpath(resolve(path))
const temp = await realpath(join(process.env.LOCALAPPDATA, 'Temp', 'opencode'))
const copy = relative(temp, manifest).split(/[\\/]/)
if (!/^boardx-lib-live-[a-z0-9]+$/.test(copy[0]) || copy.length !== 3 || !manifest.endsWith('.eprj3')) {
  throw new Error('Use a fresh Temp/opencode/boardx-lib-live-*/<project>/<project>.eprj3 trial copy.')
}
const projectUuid = createHash('sha256').update(dirname(manifest)).digest('hex')
const draft = JSON.parse(await readFile(draftPath, 'utf8'))
const publication = publishedModes.includes(mode) ? JSON.parse(await readFile(publicationPath, 'utf8')) : undefined
const libraryDigest = async () => createHash('sha256').update(await readFile(publication.libraryPath)).digest('hex')
if (publication) {
  assert.equal(publication.status, 'persisted_on_library_copy')
  assert.equal(publication.nativeSymbolGeometryVerified, true, 'published symbol must pass native coordinate verification')
  assert.match(publication.libraryUuid, /^Boardx-Library-[a-f0-9]{16}$/)
  assert.ok(['device', 'symbol', 'footprint'].every(kind => /^[a-f0-9]{32}$/.test(publication.ids[kind])))
  assert.equal(await libraryDigest(), publication.libraryRevision, 'published library differs from the accepted receipt')
  assert.equal(draft.symbol.units.length, 1, 'published-device trial uses a single-unit fixture')
}
const executable = process.env.BOARDX_JLCEDA_CLI ?? join(process.env.ProgramFiles, 'lceda-pro', 'lceda-pro.exe')
const headless = process.env.BOARDX_LIBRARY_VISIBLE !== '1'
const evidenceName = { '--reopen-only': 'reopen-evidence.json', '--library-source': 'library-source-evidence.json',
  '--net-transfer': 'net-transfer-evidence.json', '--published-device': 'published-device-evidence.json',
  '--published-device-reopen': `published-device-reopen-${randomUUID().slice(0, 8)}.json`,
  '--footprint-canvas': 'footprint-canvas-evidence.json', '--symbol-preview': 'symbol-preview-evidence.json',
  '--gerber': 'gerber-evidence.json', '--stencil-only': 'stencil-evidence.json',
  '--footprint-verify': `footprint-verify-${randomUUID().slice(0, 8)}.json`,
  '--footprint-source-save': 'footprint-source-save-evidence.json',
  '--footprint-source-verify': `footprint-source-verify-${randomUUID().slice(0, 8)}.json` }
const evidencePath = join(temp, copy[0], evidenceName[mode] ?? 'live-evidence.json')
const evidence = { projectUuid, manifest, designator, expectedDevice: draft.device.id, steps: [] }
if (publication) evidence.published = { libraryUuid: publication.libraryUuid, sourceIds: publication.ids }
await writeFile(evidencePath, JSON.stringify(evidence, null, 2), { flag: 'wx' })

function command(args, source, timeout = 38_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    let done = false
    const timer = setTimeout(() => { child.kill(); finish(Error(stderr || `CLI process timed out (${args[0]})`)) }, timeout)
    function finish(error, value) {
      if (done) return
      done = true
      clearTimeout(timer)
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
      if (error) reject(error)
      else resolve(value)
    }
    child.on('error', finish)
    child.on('close', () => finish(Error(stderr || 'CLI produced no envelope')))
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk
      const start = stdout.indexOf('{')
      if (start === -1) return
      let value
      try { value = JSON.parse(stdout.slice(start)) } catch { return }
      finish(null, value)
    })
    child.stdin.on('error', finish)
    child.stdin.end(source)
  })
}

async function record(name, call, required = true) {
  const start = performance.now()
  const out = await call.catch(error => ({ ok: false, error: String(error) }))
  const binary = /:native-(?:png|gerber|stencil)$/.test(name)
  const observed = binary && out.ok ? { ...out, value: { base64Chars: out.value.length } } : out
  evidence.steps.push({ name, ms: Math.round(performance.now() - start), ...observed })
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2))
  console.log(name, JSON.stringify(observed).slice(0, 2500))
  if (required && !out.ok) throw new Error(`${name}: ${JSON.stringify(out.error)}`)
  return out
}

const guard = `const project=await eda.dmt_Project.getCurrentProjectInfo(); if(project?.uuid!==${JSON.stringify(projectUuid)})throw Error('unexpected project');`
const chooseSch = `const pages=await eda.dmt_Schematic.getAllSchematicPagesInfo();
const page=pages.find(p=>p.name==='P1'); if(!page)throw Error('no P1');`
const choosePcb = `const pcbs=await eda.dmt_Pcb.getAllPcbsInfo(); if(pcbs.length!==1)throw Error('expected one PCB'); const pcb=pcbs[0];`
const active = name => `if((await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==${name}.uuid)throw Error('target selected incorrectly');`
const target = JSON.stringify(designator)
const requiredNets = { '2': 'BX_LIB_A', '3': 'BX_LIB_GND', '4': 'BX_LIB_Y', '5': 'BX_LIB_VCC' }
const schRead = `${guard}${chooseSch}${active('page')}
const parts=(await eda.sch_PrimitiveComponent.getAll()).filter(p=>p.getState_Designator()===${target}||p.getState_Designator()?.startsWith(${target}+'.'));
if(!parts.length)throw Error('generated symbol was not displayed');
const units=[];
for(const part of parts){
  const pins=(await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(part.getState_PrimitiveId())).map(p=>({number:p.getState_PinNumber(),name:p.getState_PinName(),x:p.getState_X(),y:p.getState_Y()}));
  units.push({anchor:[part.getState_X(),part.getState_Y()],pins,designator:part.getState_Designator(),subPart:part.getState_SubPartName(),uniqueId:part.getState_UniqueId(),
    device:part.getState_Component(),symbol:part.getState_Symbol(),footprint:part.getState_Footprint()});
}
return {page:page.uuid,units};`
const pcbRead = `${guard}${choosePcb}${active('pcb')}
const parts=(await eda.pcb_PrimitiveComponent.getAll()).filter(p=>p.getState_Designator()===${target});
if(parts.length!==1)return {present:false,count:parts.length};
const [part]=parts;
const netlist=JSON.parse(await eda.pcb_Net.getNetlist());
return {present:true,footprint:part.getState_Footprint(),anchor:[part.getState_X(),part.getState_Y()],rotation:part.getState_Rotation(),
  netlist:Object.values(netlist.components??{}).find(item=>item.props?.Designator===${target})?.pinInfoMap,
  pads:(await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(part.getState_PrimitiveId())).map(p=>({number:p.getState_PadNumber(),x:p.getState_X(),y:p.getState_Y(),net:p.getState_Net()}))};`

async function withTrial(name, fn) {
  const open = ['open', '--path', manifest, '--mode', publication ? 'half_offline' : 'offline', headless ? '--headless' : '--no-headless']
  let result
  for (let attempt = 0; attempt < (publication ? 3 : 1); attempt++) {
    result = await record(`${name}:open`, command(open), false)
    if (result.ok || result.error?.code !== 'BRIDGE_NOT_READY') break
  }
  assert.ok(result?.ok, `could not open trial: ${JSON.stringify(result?.error)}`)
  const id = result.value.sessionId
  const call = (step, script, timeout = 20_000, required = true) => record(`${name}:${step}`,
    command(['invoke', '--session', id, '--timeout', String(timeout), '--code-file', '-'], script, timeout + 10_000), required)
  try {
    const list = await command(['session', 'list'])
    const session = list.value?.find(item => item.sessionId === id)
    assert.ok(session?.origin === 'cli' && session.mode === (publication ? 'HALF_OFFLINE' : 'OFFLINE') && session.headless === headless && resolve(session.path) === manifest)
    let ready = false
    for (let i = 0; i < 9 && !ready; i += 1) {
      if (i) await delay(850)
      const probe = await call('ready', `return (await eda.dmt_Project.getCurrentProjectInfo())?.uuid??null;`, 8000, false)
      if (probe.ok && probe.value) {
        assert.equal(probe.value, projectUuid)
        ready = true
      }
    }
    assert.ok(ready, 'Trial session never provided target project identity')
    await fn(call)
  } finally {
    await record(`${name}:close`, command(['session', 'close', '--session', id, '--destroy']))
  }
}

let embeddedIds
function assertSymbol(value) {
  assert.equal(value.units.length, draft.symbol.units.length)
  assert.equal(new Set(value.units.map(unit => unit.uniqueId)).size, 1)
  const units = new Set(draft.symbol.units)
  for (const unit of value.units) {
    if (publication) {
      const referenced = Object.fromEntries(['device', 'symbol', 'footprint'].map(kind => {
        assert.equal(unit[kind]?.name, draft[kind].name)
        assert.match(unit[kind].uuid, /^[a-f0-9]{16}$/)
        return [kind, unit[kind].uuid]
      }))
      if (embeddedIds) assert.deepEqual(referenced, embeddedIds)
      embeddedIds = referenced
    } else {
      assert.equal(unit.device?.uuid, draft.device.id)
      assert.equal(unit.symbol?.uuid, draft.symbol.id)
      assert.equal(unit.footprint?.uuid, draft.footprint.id)
    }
    const members = new Set(unit.pins.map(p => p.number))
    const group = draft.symbol.pins.find(p => members.has(p.number))?.unit
    assert.ok(units.delete(group), 'native unit members must map to one unique draft unit')
    const expected = draft.symbol.pins.filter(p => p.unit === group).map(p => [p.number, p.name, p.at[0] + unit.anchor[0], p.at[1] + unit.anchor[1]])
    const actual = unit.pins.map(p => [p.number, p.name ?? '', p.x, p.y])
    assert.deepEqual(actual.sort(), expected.sort())
  }
}

function assertFootprint(value) {
  assert.equal(value.present, true)
  assert.equal(value.footprint?.uuid, embeddedIds?.footprint ?? draft.footprint.id)
  assert.equal(value.pads.length, draft.footprint.pads.length)
  const electricalNumbers = new Set(draft.footprint.pads.filter(p => p.role !== 'mechanical').map(p => p.number))
  assert.deepEqual(Object.keys(value.netlist ?? {}).filter(Boolean).sort(), [...electricalNumbers].sort())
  const radians = value.rotation * Math.PI / 180
  const [ax, ay] = value.anchor
  const unmatched = [...value.pads]
  for (const pad of draft.footprint.pads) {
    const [x, y] = pad.at.map(nm => nm / 25400)
    const cx = ax + x * Math.cos(radians) - y * Math.sin(radians)
    const cy = ay + x * Math.sin(radians) + y * Math.cos(radians)
    const index = unmatched.findIndex(observed => (observed.number ?? '') === pad.number &&
      Math.abs(observed.x - cx) < 0.11 && Math.abs(observed.y - cy) < 0.11)
    assert.notEqual(index, -1, `pad ${pad.number || '(mechanical)'} at (${cx}, ${cy})`)
    unmatched.splice(index, 1)
  }
}

async function placePublishedDevice(call) {
  const json = JSON.stringify({ libraryUuid: publication.libraryUuid, ids: publication.ids, name: draft.device.name, designator })
  const place = await call('place-published-device', `${guard}${chooseSch}${active('page')}
const input=${json};
if((await eda.sch_PrimitiveComponent.getAll()).some(x=>x.getState_ComponentType()==='part'))throw Error('expected a blank trial page');
const rows=(await eda.lib_Device.search(input.name,input.libraryUuid,undefined,undefined,30,1)).filter(x=>x.name===input.name&&x.uuid===input.ids.device);
const [item]=rows;
if(rows.length!==1||item.libraryUuid!==input.libraryUuid||item.symbol?.uuid!==input.ids.symbol||item.footprint?.uuid!==input.ids.footprint||
   item.symbol.libraryUuid!==input.libraryUuid||item.footprint.libraryUuid!==input.libraryUuid)throw Error('unexpected published device references');
const instance=await eda.sch_PrimitiveComponent.create(item,300,-250,undefined,0,false,true,true);
const id=instance?.getState_PrimitiveId();
if(!id||!await eda.sch_PrimitiveComponent.modify(id,{designator:input.designator,uniqueId:id}))throw Error('could not place and annotate published device');
return id;`, 46_000)
  assert.equal(typeof place.value, 'string')
  assert.equal((await call('save-published-instance', `${guard}${chooseSch}${active('page')}return await eda.sch_Document.save();`)).value, true)
}

function assertPublishedSource(source) {
  let doc = null
  const persisted = new Set()
  for (const line of source.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const bar = line.indexOf('||')
    if (bar < 0) continue
    const header = JSON.parse(line.slice(0, bar))
    const data = line.slice(bar + 2).replace(/\|$/, '')
    if (!data) continue
    if (header.type === 'DOCHEAD') doc = JSON.parse(data)
    const kind = doc?.docType?.toLowerCase()
    if (header.type !== 'META' || !kind || doc.uuid !== embeddedIds[kind]) continue
    const meta = JSON.parse(data)
    assert.equal(meta.source, `${publication.ids[kind]}|${publication.libraryUuid}`)
    if (kind === 'device') {
      assert.equal(meta.attributes.Symbol, embeddedIds.symbol)
      assert.equal(meta.attributes.Footprint, embeddedIds.footprint)
    }
    persisted.add(kind)
  }
  assert.deepEqual([...persisted].sort(), ['device', 'footprint', 'symbol'])
}

async function verifyPublishedFiles() {
  for (const parts of [['sch', 'Schematic1', 'P1.esch2'], ['pcb', 'PCB1.epcb2']]) {
    assertPublishedSource(await readFile(join(dirname(manifest), ...parts), 'utf8'))
  }
  evidence.published.embeddedIds = embeddedIds
  evidence.published.persistedSourceReferences = true
  evidence.published.libraryUnchanged = await libraryDigest() === publication.libraryRevision
  assert.ok(evidence.published.libraryUnchanged)
}

function assertNetworks(value) {
  assertFootprint(value)
  for (const pad of value.pads) {
    const expected = requiredNets[pad.number] ?? ''
    assert.equal(pad.net, expected, `canvas pad ${pad.number}`)
    if (pad.number || value.netlist[pad.number]) assert.equal(value.netlist[pad.number]?.net, expected, `native netlist pad ${pad.number}`)
  }
}

async function openDocument(call, name, select) {
  const declaration = `${guard}${select}`
  let found
  for (let attempt = 0; attempt < (publication ? 3 : 1); attempt++) {
    found = await call(`identify-${name}`, `${declaration}return {uuid:${name}.uuid};`, publication ? 36_000 : 20_000, false)
    if (found.ok || found.error?.code !== 'REQUEST_TIMEOUT') break
  }
  assert.ok(found?.ok, `could not identify ${name}: ${JSON.stringify(found?.error)}`)
  const expected = found.value.uuid
  const activeDoc = async () => (await call(`active-${name}`, `${guard}return (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid??null;`, 8000, false)).value
  if ((await activeDoc()) === expected) return
  const opened = await call(`open-${name}`, `${declaration}return await eda.dmt_EditorControl.openDocument(${name}.uuid);`, 45_000, false)
  if ((await activeDoc()) === expected) return
  if (typeof opened.value === 'string') {
    await call(`activate-${name}`, `${guard}return await eda.dmt_EditorControl.activateDocument(${JSON.stringify(opened.value)});`, 18000, false)
  }
  for (let i = 0; i < 3; i += 1) {
    if ((await activeDoc()) === expected) return
    await delay(700)
  }
  throw new Error(`Could not establish active ${name}; no operation was retried`)
}

async function captureSymbol(call, observed, cleanPlacement = false) {
  if (!publication && mode !== '--symbol-preview' && process.env.BOARDX_LIBRARY_CAPTURE !== '1') return
  const points = observed.units.flatMap(unit => unit.pins)
  const region = { minX: Math.min(...points.map(p => p.x)) - (cleanPlacement ? 22 : 10),
    minY: Math.min(...points.map(p => p.y)) - (cleanPlacement ? 24 : 10),
    maxX: Math.max(...points.map(p => p.x)) + (cleanPlacement ? 60 : 10), maxY: Math.max(...points.map(p => p.y)) + 22 }
  const result = await call('native-png', `${guard}${chooseSch}${active('page')}
const schematic=(await eda.dmt_Schematic.getAllSchematicsInfo()).find(s=>s.uuid===page.parentSchematicUuid);
const image=await eda.sch_Document.renderRegion({projectId:project.uuid,schematicName:schematic.name,
  pageName:page.name,region:${JSON.stringify(region)},format:'png',width:1000});
if(!image?.ok||!image.value?.size||image.value.size>1600000)throw Error('native PNG unavailable');
return await new Promise((accept,reject)=>{const reader=new FileReader();
  reader.onerror=()=>reject(Error('PNG read failed'));reader.onload=()=>accept(String(reader.result).split(',')[1]);
  reader.readAsDataURL(image.value);});`, 25000, false)
  if (!result.ok) return
  const png = Buffer.from(result.value, 'base64')
  assert.equal(png.readUInt32BE(0), 0x89504e47)
  const path = join(temp, copy[0], cleanPlacement ? 'native-symbol-before-wiring.png' : 'native-symbol.png')
  await writeFile(path, png, { flag: 'wx' })
  evidence[cleanPlacement ? 'nativeCleanPlacementPng' : 'nativePng'] = { path, bytes: png.length, sha256: createHash('sha256').update(png).digest('hex') }
}

async function captureGerber(call, onlyStencil = false) {
  const kind = onlyStencil ? 'stencil' : 'gerber'
  const options = onlyStencil ? `,false,'mm',{integerNumber:4,decimalNumber:5},undefined,[{layerId:7,isMirror:false}],['CopperFilled','SolidRegion']` : ''
  const result = await call(`native-${kind}`, `${guard}${choosePcb}${active('pcb')}
const file=await eda.pcb_ManufactureData.getGerberFile('Boardx-LibraryLab'${options});
if(!file?.size||file.size>2000000)throw Error('Missing or oversized manufacturing archive');
const data=new Uint8Array(await file.arrayBuffer());
${active('pcb')}
let bytes='';for(let i=0;i<data.length;i+=8192)bytes+=String.fromCharCode(...data.subarray(i,i+8192));
return btoa(bytes);`, 65000)
  const archive = Buffer.from(result.value, 'base64')
  assert.equal(archive.readUInt32LE(0), 0x04034b50)
  const path = join(temp, copy[0], `native-${kind}.zip`)
  await writeFile(path, archive, { flag: 'wx' })
  evidence[onlyStencil ? 'nativeStencil' : 'nativeGerber'] = { path, bytes: archive.length, sha256: createHash('sha256').update(archive).digest('hex') }
}

async function probeLibrarySource() {
  const prefix = `BoardxSourceProbe_${copy[0].split('-').at(-1)}`
  const names = { symbol: `${prefix}_S`, footprint: `${prefix}_F`, device: `${prefix}_D` }
  const ids = {}
  const accepted = []
  const library = `${guard}const lib=await eda.lib_LibrariesList.getProjectLibraryUuid();
if(lib!=='project'&&lib!==project.uuid)throw Error('project library not identified in isolated trial: '+String(lib));`
  await withTrial('library-source', async call => {
    for (const [kind, api] of [['symbol', 'lib_Symbol'], ['footprint', 'lib_Footprint']]) {
      const name = JSON.stringify(names[kind])
      const created = await call(`create-${kind}`, `${library}
const id=await eda.${api}.create(lib,${name},[]${kind === 'symbol' ? ',2' : ''});
if(typeof id!=='string'||!id)throw Error('create returned no UUID'); return id;`)
      const id = created.value
      ids[kind] = id
      const input = await readFile(join(dirname(draftPath), kind === 'symbol' ? 'symbol.esym' : 'footprint.efoo'), 'utf8')
      const lines = input.trimEnd().split('\n')
      const [, header] = lines[0].split('||')
      const head = JSON.parse(header.slice(0, -1))
      lines[0] = '{"type":"DOCHEAD"}||' + JSON.stringify({ ...head, uuid: id }) + '|'
      const written = await call(`write-${kind}-without-tab`, `${library}
const uuid=${JSON.stringify(id)};
const document=await eda.${api}.getDocumentSource(uuid,lib);
const before=document?.length??0;
const updated=await eda.${api}.updateDocumentSource(uuid,lib,${JSON.stringify(lines.join('\n') + '\n')});
const after=await eda.${api}.getDocumentSource(uuid,lib);
const geometry=await eda.${api}.getGeometry(uuid,lib);
return {updated,before,after:after?.length??0,draftSource:document,count:${kind === 'symbol' ? 'geometry?.pins?.length' : 'geometry?.pads?.length'}};`, 26000)
      let verified = written.value
      if (!written.value.updated) {
        const control = await call(`same-source-${kind}-without-tab`, `${library}
const id=${JSON.stringify(id)};
const current=await eda.${api}.getDocumentSource(id,lib);
return {available:typeof current==='string',exactBaseline:current===${JSON.stringify(written.value.draftSource)},
  unchanged:current?await eda.${api}.updateDocumentSource(id,lib,current):null};`, 18000, false)
        const append = (editor = false) => `${library}
 const id=${JSON.stringify(id)};
 const current=await eda.${api}.getDocumentSource(id,lib);
 if(!current || ${editor ? 'false' : `current!==${JSON.stringify(written.value.draftSource)}`})throw Error('baseline changed; refusing a second write');
 const lf=String.fromCharCode(10), pipe=String.fromCharCode(124);
 const strip=line=>line.endsWith(pipe)?line.slice(0,-1):line;
 const lines=current.trimEnd().split(lf);
 const header=line=>JSON.parse(line.slice(0,line.indexOf('||')));
 const key=meta=>JSON.stringify([meta.type,meta.id]);
 const baseline=lines.map(header);
 const allowed=['DOCHEAD','META','CANVAS','LAYER','ACTIVE_LAYER'];
 if(baseline.some(meta=>!allowed.includes(meta.type)))throw Error('baseline is not an empty native library item');
 const present=new Set(baseline.map(key));
 const atoms=${JSON.stringify(lines.slice(2))};
 let ticket=Math.max(...baseline.map(meta=>meta.ticket??0));
 const added=atoms.filter(line=>!present.has(key(header(line)))).map(line=>{const cut=line.indexOf('||');const meta=header(line);
   return JSON.stringify({...meta,ticket:++ticket})+strip(line.slice(cut));});
const source=[...lines.map(strip),...added].join(pipe+lf);
 const updated=await eda.${api}.updateDocumentSource(id,lib,source);
 const after=await eda.${api}.getDocumentSource(id,lib);
 const g=await eda.${api}.getGeometry(id,lib);
 return {updated,unchanged:current===after,count:${kind === 'symbol' ? 'g?.pins?.length' : 'g?.pads?.length'},previousBytes:current.length,afterBytes:after?.length};`
        if (control.ok && control.value.exactBaseline) {
          const delta = await call(`append-${kind}-to-native-baseline`, append(), 27000, false)
          if (delta.ok) {
            verified = delta.value
            if (!delta.value.updated && delta.value.unchanged) {
              let opened = await call(`open-${kind}`, `${library}return await eda.${api}.openInEditor(${JSON.stringify(id)},lib);`, 24000, false)
              if (opened.ok && opened.value == null) {
                opened = await call(`open-${kind}-via-editor`, `${library}return await eda.dmt_EditorControl.openLibraryDocument(lib,${JSON.stringify(kind === 'symbol' ? '2' : '4')},${JSON.stringify(id)});`, 24000, false)
              }
              if (typeof opened.value === 'string') {
                await call(`activate-${kind}`, `${library}return await eda.dmt_EditorControl.activateDocument(${JSON.stringify(opened.value)});`, 18000, false)
              }
              const activeGuard = `${guard}if((await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==${JSON.stringify(id)})throw Error('library document is not active');`
              const active = await call(`active-${kind}`, `${activeGuard}return true;`, 12000, false)
              if (active.ok) {
                const editor = await call(`append-${kind}-in-editor`, activeGuard + `\n{\n${append(true)}\n}`, 27000, false)
                if (editor.ok) verified = editor.value
              }
            }
          }
        }
      }
      accepted.push(verified.updated === true && verified.count === (kind === 'symbol' ? draft.symbol.pins.length : draft.footprint.pads.length))
    }
    if (!accepted.every(Boolean)) throw Error('At least one native library source update or geometry verification failed; no device created')
    const created = await call('create-device', `${library}
const ids=${JSON.stringify(ids)};
const id=await eda.lib_Device.create(lib,${JSON.stringify(names.device)},[],{symbol:{uuid:ids.symbol,libraryUuid:lib},footprint:{uuid:ids.footprint,libraryUuid:lib}},'Boardx isolated trial');
if(typeof id!=='string'||!id)throw Error('create returned no UUID'); return id;`)
    ids.device = created.value
  })
  await withTrial('library-reopened', async call => {
    const found = await call('inspect', `${library}const ids=${JSON.stringify(ids)};
const [s,f,d]=await Promise.all([eda.lib_Symbol.getGeometry(ids.symbol,lib),eda.lib_Footprint.getGeometry(ids.footprint,lib),eda.lib_Device.get(ids.device,lib)]);
return {pins:s?.pins?.length,pads:f?.pads?.length,association:d?.association};`)
    assert.equal(found.value.pins, draft.symbol.pins.length, 'empty symbols must never be accepted as saved')
    assert.equal(found.value.pads, draft.footprint.pads.length, 'empty footprints must never be accepted as saved')
    assert.equal(found.value.association?.symbol?.uuid, ids.symbol)
    assert.equal(found.value.association?.footprint?.uuid, ids.footprint)
  })
}

async function probeFootprintCanvas() {
  const library = `${guard}const lib=await eda.lib_LibrariesList.getProjectLibraryUuid();
if(lib!=='project'&&lib!==project.uuid)throw Error('not the isolated project library');`
  const name = `BoardxFootprintCanvas_${copy[0].split('-').at(-1)}`
  const sourceSave = mode === '--footprint-source-save' || mode === '--footprint-source-verify'
  const initial = sourceSave ? 'footprint-source-save' : 'footprint-canvas'
  let uuid
  const pads = [{ number: '1', x: -31, y: 19, shape: ['RECT', 42, 24, 0] },
    { number: '2', x: 37, y: -7, shape: ['ELLIPSE', 30, 30] }]
  evidence.libraryFootprint = { name, expectedPads: pads, saveMethod: sourceSave ? 'LIB_Footprint.updateDocumentSource' : 'PCB_Document.save' }
  const assertPads = observed => {
    assert.equal(observed.length, pads.length)
    for (const expected of pads) {
      const [actual] = observed.filter(p => p.number === expected.number)
      assert.ok(actual, `missing pad ${expected.number}`)
      assert.equal(actual.shape, expected.shape[0], `pad ${expected.number} shape`)
      assert.ok(Math.abs(actual.x - expected.x) < 0.01 && Math.abs(actual.y - expected.y) < 0.01, `pad ${expected.number} center`)
      assert.ok(Math.abs(actual.width - expected.shape[1]) < 0.01 && Math.abs(actual.height - expected.shape[2]) < 0.01,
        `pad ${expected.number} size`)
    }
  }
  const assertSource = (source, documentTypes = ['FOOTPRINT']) => {
    assert.equal(typeof source, 'string')
    const rows = sourceAtoms(source)
    const heads = rows.filter(row => row.header.type === 'DOCHEAD')
    assert.equal(heads.length, 1)
    assert.equal(heads[0].values.uuid, uuid)
    assert.ok(documentTypes.includes(heads[0].values.docType), `unexpected source type ${heads[0].values.docType}`)
    assertPads(rows.filter(row => row.header.type === 'PAD').map(({ values }) => ({ number: values.num,
      x: values.centerX, y: values.centerY, shape: values.defaultPad.padType,
      width: values.defaultPad.width, height: values.defaultPad.height })))
    return heads[0].values.docType
  }
  const sourceAtoms = source => source.trimEnd().split('\n').map(line => {
    const boundary = line.indexOf('||')
    return { header: JSON.parse(line.slice(0, boundary)), values: JSON.parse(line.slice(boundary + 2).replace(/\|$/, '')) }
  })
  if (mode.endsWith('-verify')) {
    const previous = JSON.parse(await readFile(join(temp, copy[0], `${initial}-evidence.json`), 'utf8'))
    assert.equal(previous.manifest, manifest)
    assert.equal(previous.projectUuid, projectUuid)
    assert.equal(previous.libraryFootprint?.name, name)
    assert.ok(previous.steps.some(s => s.name === `${initial}:close` && s.ok))
    uuid = previous.libraryFootprint.uuid
    assert.match(uuid, /^[a-f0-9]{16}$/)
    evidence.libraryFootprint.uuid = uuid
    evidence.libraryFootprint.saveReturnedTrue = previous.libraryFootprint.saveReturnedTrue === true
  } else await withTrial(initial, async call => {
    const issued = await call('create', `${library}return await eda.lib_Footprint.create(lib,${JSON.stringify(name)},[]);`)
    uuid = issued.value
    assert.match(uuid, /^[a-f0-9]{16}$/)
    evidence.libraryFootprint.uuid = uuid
    let opened = await call('open-editor', `${library}return await eda.lib_Footprint.openInEditor(${JSON.stringify(uuid)},lib);`, 45000, false)
    if (opened.ok && opened.value == null) {
      opened = await call('open-editor-via-dmt', `${library}return await eda.dmt_EditorControl.openLibraryDocument(lib,'4',${JSON.stringify(uuid)});`, 45000, false)
    }
    const test = `${library}const doc=await eda.dmt_SelectControl.getCurrentDocumentInfo(); return doc?{uuid:doc.uuid,tabId:doc.tabId}:null;`
    let active = await call('target', test, 10000, false)
    if (active.value?.uuid !== uuid && typeof opened.value === 'string') {
      await call('activate', `${library}return await eda.dmt_EditorControl.activateDocument(${JSON.stringify(opened.value)});`, 30000, false)
    }
    for (let i = 0; i < 3 && active.value?.uuid !== uuid; i += 1) {
      active = await call('target-after-activation', test, 12000, false)
    }
    assert.equal(active.value?.uuid, uuid)
    const documentGuard = `if((await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==${JSON.stringify(uuid)})throw Error('not the target footprint editor');`
    const target = library + documentGuard
    if (sourceSave) {
      assert.equal(typeof active.value.tabId, 'string')
      const ready = await call('editor-ready', `${target}return await eda.dmt_EditorControl.waitForDocumentReady(${JSON.stringify(active.value.tabId)},20000);`, 30000)
      assert.equal(ready.value, true)
    }
    await call('create-pads', `${target}
const pads=${JSON.stringify(pads)};const before=await eda.pcb_PrimitivePad.getAll();
if(!Array.isArray(before)||before.length)throw Error('could not confirm a blank footprint canvas');
const created=[];
for(const p of pads){
  ${documentGuard}
  const a=await eda.pcb_PrimitivePad.create(1,p.number,p.x,p.y,0,p.shape,'',null,0,0,0,false,0);
  if(!a?.getState_PrimitiveId())throw Error('native pad create returned no id for '+p.number);
  created.push(a.getState_PrimitiveId());
}
return created;`, 32000)
    const read = await call('read-pads', `${target}return (await eda.pcb_PrimitivePad.getAll()).map(p=>{
      const [shape,width,height]=p.getState_Pad();return {number:p.getState_PadNumber(),x:p.getState_X(),y:p.getState_Y(),shape,width,height};});`)
    assertPads(read.value)
    let saved
    if (sourceSave) {
      const librarySource = await call('library-source-before-write', `${target}return await eda.lib_Footprint.getDocumentSource(${JSON.stringify(uuid)},lib);`, 24000, false)
      const source = await call('active-document-source', `${target}return await eda.sys_FileManager.getDocumentSource();`, 30000)
      evidence.libraryFootprint.editorSourceType = assertSource(source.value, ['PCB', 'FOOTPRINT'])
      let input = source.value
      if (process.env.BOARDX_LIBRARY_FOOTPRINT_SOURCE === 'validated') {
        assert.ok(librarySource.ok && typeof librarySource.value === 'string')
        const [first, ...atoms] = sourceAtoms(librarySource.value)
        assert.equal(first.header.type, 'DOCHEAD')
        assert.ok(atoms.filter(row => row.header.type === 'DOCHEAD')
          .every(row => row.values.uuid === uuid && row.values.docType === 'FOOTPRINT'))
        // This fixture owns only footprint metadata, canvas, layers, and two pads. Strip editor-only PCB settings.
        const retained = [first, ...atoms.filter(row => ['META', 'CANVAS', 'LAYER', 'ACTIVE_LAYER', 'PAD'].includes(row.header.type))]
        input = retained.map(({ header, values }) => `${JSON.stringify(header)}||${JSON.stringify(header.type === 'META' ? { description: '', ...values } : values)}|\n`).join('')
        assertSource(input)
        const file = join(temp, copy[0], 'validated-footprint.efoo')
        await writeFile(file, input, { flag: 'wx' })
        const checked = await record(`${initial}:validate-input`, command(['format', 'validate', '--file', file, '--max-problems', '12']))
        assert.ok(checked.value?.ok === true && checked.value.summary?.warning === 0, 'write input must pass strict native format checks')
      }
      evidence.libraryFootprint.writeSourceType = assertSource(input, ['PCB', 'FOOTPRINT'])
      saved = await call('write-back-to-library', `${target}
return await eda.lib_Footprint.updateDocumentSource(${JSON.stringify(uuid)},lib,${JSON.stringify(input)});`, 45000, false)
      if (saved.ok) await call('close-editor', `${target}return await eda.dmt_EditorControl.closeDocument(${JSON.stringify(active.value.tabId)});`, 40000, false)
    } else {
      saved = await call('save', `${target}return await eda.pcb_Document.save();`, 45000, false)
    }
    evidence.libraryFootprint.saveReturnedTrue = saved.ok && saved.value === true
  })
  await withTrial(`${initial}-reopened`, async call => {
    const id = JSON.stringify(uuid)
    const actual = await call('geometry', `${library}return await eda.lib_Footprint.getGeometry(${id},lib);`, 35000, false)
    const search = await call('search', `${library}const rows=await eda.lib_Footprint.search(${JSON.stringify(name)},lib,undefined,10,1);
return Array.isArray(rows)?rows.map(row=>({name:row.name,uuid:row.uuid,libraryUuid:row.libraryUuid})):null;`, 25000, false)
    evidence.libraryFootprint.foundBySearch = search.ok && search.value?.some(row => row.uuid === uuid && row.name === name) === true
    const source = await call('saved-source', `${library}return await eda.lib_Footprint.getDocumentSource(${id},lib);`, 25000, false)
    assert.ok(actual.ok && Array.isArray(actual.value?.pads), 'new session could not read geometry by UUID')
    assert.ok(source.ok && typeof source.value === 'string', 'new session could not read source by UUID')
    assertSource(source.value)
    assert.deepEqual(actual.value.pads.map(p => p.padNumber).sort(), pads.map(p => p.number).sort())
    evidence.libraryFootprint.reopenedGeometryVerified = true
    assert.ok(evidence.libraryFootprint.foundBySearch, 'new session did not find the same library UUID by exact test name')
  })
}

try {
  if (mode === '--library-source') {
    await probeLibrarySource()
  } else if (footprintModes.includes(mode)) {
    await probeFootprintCanvas()
  } else if (mode === '--symbol-preview') {
    await withTrial('symbol-preview', async call => {
      await openDocument(call, 'page', chooseSch)
      const symbol = (await call('symbol-instance', schRead)).value
      assertSymbol(symbol)
      await captureSymbol(call, symbol)
      assert.ok(evidence.nativePng)
    })
  } else if (mode === '--gerber' || mode === '--stencil-only') {
    await withTrial(mode.slice(2), async call => {
      await openDocument(call, 'page', chooseSch)
      assertSymbol((await call('symbol-instance', schRead)).value)
      await openDocument(call, 'pcb', choosePcb)
      assertFootprint((await call('footprint-instance', pcbRead)).value)
      await captureGerber(call, mode === '--stencil-only')
    })
  } else if (mode === '--published-device-reopen') {
    await withTrial('published-readback', async call => {
      await openDocument(call, 'page', chooseSch)
      const observed = (await call('symbol-instance', schRead)).value
      assertSymbol(observed)
      await captureSymbol(call, observed)
      await openDocument(call, 'pcb', choosePcb)
      assertNetworks((await call('footprint-netlist', pcbRead)).value)
      if (process.env.BOARDX_LIBRARY_GERBER === '1') await captureGerber(call)
    })
    await verifyPublishedFiles()
  } else if (mode === '--net-transfer' || publication) {
    await withTrial('net-transfer', async call => {
      await openDocument(call, 'page', chooseSch)
      if (publication) await placePublishedDevice(call)
      const observed = (await call('symbol-instance', schRead)).value
      assertSymbol(observed)
      if (publication) await captureSymbol(call, observed, true)
      const endpoints = observed.units.flatMap(unit => unit.pins).filter(p => requiredNets[p.number]).map(p => {
        const pin = draft.symbol.pins.find(z => z.number === p.number)
        const delta = { 0: [-10, 0], 90: [0, -10], 180: [10, 0], 270: [0, 10] }[pin.inward]
        return { net: requiredNets[p.number], line: [[p.x, p.y], [p.x + delta[0], p.y + delta[1]]] }
      })
      await call('add-net-test-wires', `${guard}${chooseSch}${active('page')}
const plans=${JSON.stringify(endpoints)};
const native=await eda.sch_Netlist.getNetlist('JLCEDA');
if(plans.some(p=>JSON.stringify(native).includes(p.net)))throw Error('Trial nets already exist. Start from a fresh copy.');
const schematic=(await eda.dmt_Schematic.getAllSchematicsInfo()).find(s=>s.uuid===page.parentSchematicUuid);
if(!schematic)throw Error('Cannot identify the parent schematic');
const results=[];
for(const p of plans){
  const answer=await eda.sch_SourcePrimitiveWire.add({projectId:project.uuid,schematicName:schematic.name,pageName:page.name,...p});
  if(!answer?.ok)throw Error(JSON.stringify(answer?.error)); results.push(answer.value);
}
return results;`, 35_000)
      const persisted = await call('wait-source-persistence', `${guard}return await eda.sch_SourceDocument.waitForPersistReady({projectId:project.uuid,timeoutMs:25000});`, 32_000)
      const consistent = await call('wait-schematic-canvas', `${guard}return await eda.sch_Document.waitForAllDocsConsistent({timeoutMs:25000});`, 32_000)
      assert.equal(persisted.value?.ok, true)
      assert.equal(consistent.value?.ok, true)
      await openDocument(call, 'pcb', choosePcb)
      await call('import-schematic', `${guard}${choosePcb}${active('pcb')}
if(!await eda.pcb_Document.importChanges(undefined,true))throw Error('importChanges returned false'); return true;`, 50_000)
      assertNetworks((await call('footprint-netlist', pcbRead)).value)
      const saved = await call('save-pcb', `${guard}return await eda.pcb_Document.save();`, 35_000, false)
      evidence.explicitPcbSave = saved.ok && saved.value === true
    })
    await withTrial('nets-reopened', async call => {
      if (publication) {
        await openDocument(call, 'page', chooseSch)
        const symbol = (await call('symbol-instance', schRead)).value
        assertSymbol(symbol)
        await captureSymbol(call, symbol)
      }
      await openDocument(call, 'pcb', choosePcb)
      assertNetworks((await call('footprint-netlist', pcbRead)).value)
      if (publication && process.env.BOARDX_LIBRARY_GERBER === '1') await captureGerber(call)
    })
    if (publication) {
      assert.ok(evidence.explicitPcbSave)
      await verifyPublishedFiles()
    }
  } else {
    if (mode !== '--reopen-only') await withTrial('initial', async call => {
    await openDocument(call, 'page', chooseSch)
    const beforeSch = (await call('symbol-instance', schRead)).value
    assertSymbol(beforeSch)
    await call('save-schematic', `${guard}return await eda.sch_Document.save();`)
    await openDocument(call, 'pcb', choosePcb)
    await call('import-schematic', `${guard}${choosePcb}${active('pcb')}
    if(!await eda.pcb_Document.importChanges(undefined,true))throw Error('importChanges returned false'); return true;`, 50_000)
    const beforePcb = (await call('footprint-instance', pcbRead)).value
    assertFootprint(beforePcb)
    const saved = await call('save-pcb', `${guard}return await eda.pcb_Document.save();`, 35_000, false)
    evidence.explicitPcbSave = saved.ok && saved.value === true
    })
    await withTrial('reopened', async call => {
      await openDocument(call, 'page', chooseSch)
      const symbol = (await call('symbol-instance', schRead)).value
      assertSymbol(symbol)
      await captureSymbol(call, symbol)
      await openDocument(call, 'pcb', choosePcb)
      assertFootprint((await call('footprint-instance', pcbRead)).value)
      if (process.env.BOARDX_LIBRARY_GERBER === '1') await captureGerber(call)
      if (process.env.BOARDX_LIBRARY_STENCIL === '1') await captureGerber(call, true)
    })
  }
  evidence.passed = true
} catch (error) {
  evidence.passed = false
  evidence.failure = String(error)
  process.exitCode = 1
} finally {
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2))
  console.log(evidencePath, evidence.passed)
}
