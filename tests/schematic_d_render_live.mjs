// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdtemp, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { edaDocumentTabStateScript } from '../apps/pi-runtime/src/easyeda-document-state.ts'
import { compareSavedSheetToCanvas } from '../apps/pi-runtime/src/schematic-source-diff.ts'

const methods = ['region-png', 'region-svg', 'white-png', 'white-svg', 'legacy-png']
const [input, expectedSha, ...selected] = process.argv.slice(2)
const exports = selected.length ? selected : methods
assert.ok(exports.every(method => methods.includes(method)) && new Set(exports).size === exports.length)
assert.match(expectedSha, /^[a-f\d]{64}$/)
const temp = await realpath(join(process.env.LOCALAPPDATA, 'Temp', 'opencode'))
const source = await realpath(input)
assert.match(relative(temp, source), /^boardx-(?:sdk|source|drawing)-D-[^\\/]+[\\/]Drawing(?:Replay-|Lab-)D-[a-f\d]+[\\/]Drawing(?:Replay-|Lab-)D-[a-f\d]+\.eprj3$/)
assert.equal(basename(source, '.eprj3'), basename(dirname(source)))
const manifest = JSON.parse(await readFile(source, 'utf8'))
assert.equal(manifest.content, 'Disposable Boardx LLM acceptance')
const pages = Object.values(manifest.profile.sheets)
assert.equal(pages.length, 1)
const [page] = pages
assert.equal(page.title, 'P1')
assert.equal(manifest.profile.schematics[page.schematic_uuid].name, 'Schematic1')
const pagePath = join('sch', 'Schematic1', 'P1.esch2')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

async function designHashes(root) {
  const entries = await readdir(root, { withFileTypes: true, recursive: true })
  assert.ok(!entries.some(entry => entry.isSymbolicLink()), 'Linked fixture files are prohibited')
  return Object.fromEntries(await Promise.all(entries.filter(entry => entry.isFile() && /\.(eprj3|esch2|epcb2|epan2|ecfg)$/i.test(entry.name))
    .map(async entry => {
      const file = join(entry.parentPath, entry.name)
      return [relative(root, file), sha(await readFile(file))]
    })))
}

const originalHashes = await designHashes(dirname(source))
assert.equal(originalHashes[pagePath], expectedSha)
const root = await mkdtemp(join(temp, 'boardx-render-D-'))
const name = `DrawingReview-D-${basename(root).slice(-6)}`
const copy = join(root, name)
await cp(dirname(source), copy, { recursive: true, errorOnExist: true, force: false })
assert.deepEqual(await designHashes(copy), originalHashes)
const file = join(copy, `${name}.eprj3`)
await rename(join(copy, basename(source)), file)
await writeFile(file, JSON.stringify({ ...manifest, name, default_sheet: page.uuid,
  config: { ...manifest.config, defaultSheet: page.uuid } }, null, 2))
const copiedDesignSha256 = await designHashes(copy)
const projectUuid = sha(await realpath(copy))
const target = { projectUuid, documentId: page.uuid }
const cli = process.env.BOARDX_JLCEDA_CLI || join(process.env.ProgramFiles, 'lceda-pro', 'lceda-pro.exe')
const evidence = { input: source, originalHashes, copiedDesignSha256, target, exports: [], failures: [], startup: [] }
let session
console.log('Evidence directory:', root)

function command(args, code, timeout = 40_000) {
  const result = spawnSync(cli, args, { input: code, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 })
  if (result.error || result.status !== 0) throw result.error ?? Error(result.stderr || result.stdout)
  const reply = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')))
  if (!reply.ok) throw Error(JSON.stringify(reply.error))
  return reply.value
}

const invoke = code => command(['invoke', '--session', session, '--code-file', '-', '--timeout', '35000'], code, 43_000)
const setup = `${edaDocumentTabStateScript}
const target=${JSON.stringify(target)};
const current=()=>eda.dmt_Project.getCurrentProjectInfo();
const assertReady=async()=>{
  if ((await current())?.uuid!==target.projectUuid) throw Error('Wrong renderer project');
  const tab=await edaDocumentTabState(target);
  if (!tab.active || !['clean','unmarked'].includes(tab.state)) throw Error('Target is not clean and active');
  const state=await eda.sch_SourceDocument.getPersistState({projectId:target.projectUuid});
  if (!state.ok || !state.value.isFolder || state.value.pendingManifest || state.value.lastError || state.value.pendingDocs.length) throw Error('Target has pending edits');
};`
try {
  session = command(['open', '--path', file, '--headless', '--mode', 'offline']).sessionId
  assert.ok(session)
  const matching = command(['session', 'list']).filter(item => item.status === 'alive' && item.path && resolve(item.path) === file)
  assert.deepEqual(matching.map(item => [item.sessionId, item.origin, item.headless, item.mode]), [[session, 'cli', true, 'OFFLINE']])
  assert.equal(command(['mode', 'query', '--session', session]).mode, 'OFFLINE')
  for (let i = 0; i < 3; i++) {
    let current
    try {
      current = invoke('return (await eda.dmt_Project.getCurrentProjectInfo())?.uuid ?? null;')
    } catch (error) {
      if (!/ETIMEDOUT|REQUEST_TIMEOUT|BRIDGE_NOT_READY/.test(`${error.code} ${error.message}`)) throw error
      evidence.startup.push(error.code ?? error.message)
      continue
    }
    evidence.startup.push(current)
    if (current) {
      assert.equal(current, target.projectUuid)
      break
    }
  }
  const ready = invoke(`${setup}
const initial=(await current())?.uuid;
if (initial && initial!==target.projectUuid) throw Error('Unexpected project');
if (!initial) {
  const state=await eda.dmt_Project.getReadyState(target.projectUuid);
  try {
    if (!await eda.dmt_Project.openProject(target.projectUuid)) return {error:'Project could not load',state};
  } catch (error) { return {error:String(error),state}; }
}
if (!await eda.dmt_Project.waitForReady(target.projectUuid,15000)) return {error:'Project not ready'};
const page=await eda.dmt_Schematic.getSchematicPageInfo(target.documentId);
if (page?.name!=='P1' || (await eda.dmt_Schematic.getSchematicInfo(page.parentSchematicUuid))?.name!=='Schematic1') throw Error('Page identity differs');
if ((await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==target.documentId) {
  await assertEdaMaySwitchTabs();
  const tab=await eda.dmt_EditorControl.openDocument(target.documentId);
  if (!tab || !await eda.dmt_EditorControl.activateDocument(tab) || !await eda.dmt_EditorControl.waitForDocumentReady(tab,8000)) throw Error('Page not ready');
}
await assertReady();
const texts=(await eda.sch_PrimitiveText.getAll()).map(item=>item.getState_Content());
return { version:eda.sys_Environment.getEditorCurrentVersion(true), source:await eda.sys_FileManager.getDocumentSource(), texts,
  theme:await eda.sys_Window.getCurrentTheme() };`)
  assert.ok(!ready.error, JSON.stringify(ready))
  const saved = await readFile(join(copy, pagePath))
  assert.equal(sha(saved), expectedSha)
  assert.deepEqual(compareSavedSheetToCanvas(saved, ready.source, page.uuid), [])
  assert.ok(ready.texts.includes('INPUT') && ready.texts.includes('OUTPUT'))
  const { version, texts, theme } = ready
  Object.assign(evidence, { version, texts, theme })

  for (const method of exports) {
    try {
      const result = invoke(`${setup}
await assertReady();
const method=${JSON.stringify(method)};
let file;
if (method.startsWith('region-')) {
  const format=method.split('-')[1];
  const rendered=await eda.sch_Document.renderRegion({projectId:target.projectUuid,schematicName:'Schematic1',pageName:'P1',
    region:{minX:375,maxX:800,minY:380,maxY:565},width:1700,format});
  if (!rendered?.ok) throw Error(JSON.stringify(rendered?.error));
  file=rendered.value;
} else if (method==='legacy-png') {
  file=await eda.sch_ManufactureData.getPngFile('drawing',{width:2048});
} else {
  file=await eda.sch_ManufactureData.getExportDocumentFile('drawing',method.endsWith('svg')?'SVG':'PNG',
    {theme:'Black on White',lineWidth:'Always 1px'},'Current Schematic Page');
}
await assertReady();
if (!file?.size || file.size>2700000) throw Error('Missing or oversized export');
const bytes=new Uint8Array(await file.arrayBuffer());
const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
let base64='';
for(let i=0;i<bytes.length;i+=3){
 const word=(bytes[i]<<16)|((bytes[i+1]||0)<<8)|(bytes[i+2]||0);
 base64+=alphabet[word>>>18]+alphabet[(word>>>12)&63]+(i+1<bytes.length?alphabet[(word>>>6)&63]:'=')+(i+2<bytes.length?alphabet[word&63]:'=');
}
return {name:file.name,type:file.type,base64};`)
      const bytes = Buffer.from(result.base64, 'base64')
      const format = bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'png'
        : bytes.subarray(0, 2).toString() === 'PK' ? 'zip' : 'svg'
      if (format === 'svg') assert.match(bytes.toString('utf8').slice(0, 4000), /<svg\b/)
      const output = `${method}.${format}`
      await writeFile(join(root, output), bytes)
      evidence.exports.push({ method, file: output, format, size: bytes.length, sha256: sha(bytes),
        dimensions: format === 'png' ? [bytes.readUInt32BE(16), bytes.readUInt32BE(20)] : undefined })
    } catch (error) {
      evidence.failures.push({ method, error: error.message })
    }
  }
  const after = invoke(`${setup}\nawait assertReady();return await eda.sys_FileManager.getDocumentSource();`)
  assert.deepEqual(compareSavedSheetToCanvas(saved, after, page.uuid), [])
  assert.ok(evidence.exports.length, 'No usable export')
} finally {
  try {
    if (session) command(['session', 'close', '--session', session, '--destroy', 'true'])
    assert.deepEqual(await designHashes(copy), copiedDesignSha256, 'Render changed a copied design file')
    assert.deepEqual(await designHashes(dirname(source)), originalHashes, 'Original design file changed')
    evidence.unchanged = true
  } finally {
    await writeFile(join(root, 'render-audit.json'), JSON.stringify(evidence, null, 2))
    console.log(JSON.stringify({ root, version: evidence.version, theme: evidence.theme, exports: evidence.exports,
      failures: evidence.failures, startup: evidence.startup, unchanged: evidence.unchanged }))
  }
}
