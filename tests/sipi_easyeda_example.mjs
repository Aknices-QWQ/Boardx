// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, relative } from 'node:path'
import { createPcbInspectTool } from '../apps/pi-runtime/src/pcb-inspect.ts'
import { runSipi } from '../apps/pi-runtime/src/pcb-sipi.ts'

// The supplied project must be a local folder-project manifest. All editor operations target a new copy.
const template = await realpath(process.argv[2] ?? '')
assert.equal(extname(template), '.eprj3')
const source = dirname(template)
const scratch = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : tmpdir()
const temp = await mkdtemp(join(scratch, 'boardx-sipi-live-'))
const copy = join(temp, basename(source))
const workspace = join(temp, 'analysis')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const files = async (folder) => Object.fromEntries(await Promise.all((await readdir(folder, { recursive: true, withFileTypes: true }))
  .filter(entry => entry.isFile() && /\.(eprj3|esch2|ecfg|epcb2|epan2)$/i.test(entry.name)).map(async entry => {
    const file = join(entry.parentPath, entry.name)
    return [relative(folder, file), hash(await readFile(file))]
  })))
const original = await files(source)
await cp(source, copy, { recursive: true, errorOnExist: true, filter: file => basename(file) !== '.boardx' })
await mkdir(workspace)
const cli = process.env.BOARDX_JLCEDA_CLI || join(process.env.ProgramFiles, 'lceda-pro', 'lceda-pro.exe')
function call(args, input) {
  const result = spawnSync(cli, args, { input, encoding: 'utf8', windowsHide: true, timeout: 60_000 })
  if (result.error) throw result.error
  const body = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')))
  if (!body.ok) throw Error(JSON.stringify(body.error))
  return body.value
}
let session
try {
  session = call(['open', '--path', join(copy, basename(template)), '--headless', process.argv.includes('--window') ? 'false' : 'true', '--mode', 'offline']).sessionId
  assert.equal(call(['mode', 'query', '--session', session]).mode, 'OFFLINE')
  const invoke = source => call(['invoke', '--session', session, '--code-file', '-', '--timeout', '45000'], source)
  const active = call(['session', 'list']).find(row => row.sessionId === session)
  assert.equal(await realpath(active.path), await realpath(join(copy, basename(template))))
  const expectedProject = hash(await realpath(copy))
  const projectUuid = invoke(`
  if (!await eda.dmt_Project.waitForReady(${JSON.stringify(expectedProject)},15000)) throw Error('Fixture project not ready');
  return (await eda.dmt_Project.getCurrentProjectInfo())?.uuid ?? null;`)
  assert.equal(projectUuid, expectedProject)
  const selection = invoke(`
  if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid !== ${JSON.stringify(projectUuid)}) throw Error('Unexpected fixture');
  const target = (await eda.dmt_Pcb.getAllPcbsInfo())[0];
  if (!target?.uuid) throw Error('No PCB in fixture');
  const active = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  return { pcbUuid:target.uuid, active:active?.uuid===target.uuid };`)
  const { pcbUuid } = selection
  if (!selection.active) {
    const tab = invoke(`return await eda.dmt_EditorControl.openDocument(${JSON.stringify(pcbUuid)});`)
    assert.ok(tab, 'PCB tab did not open')
    const ready = invoke(`return await eda.dmt_EditorControl.waitForDocumentReady(${JSON.stringify(tab)},12000);`)
    assert.equal(ready, true, 'PCB tab was not ready')
    assert.equal(invoke(`return await eda.dmt_EditorControl.activateDocument(${JSON.stringify(tab)});`), true)
  }
  const target = { projectUuid, pcbUuid }
  const inspect = createPcbInspectTool(workspace, projectUuid)
  const scan = await inspect.execute('live', { target }, undefined, undefined, undefined)
  assert.equal(scan.isError, false, JSON.stringify(scan.details))
  const { snapshotId } = scan.details
  assert.match(snapshotId, /^[a-f0-9]{64}$/)
  const board = { target, snapshotId }
  const extraction = await runSipi(workspace, { method: 'extract', board, model: {} }, projectUuid)
  const track = extraction.summary.trackSample.find(row => row.kind === 'lines' && row.net)
  assert.ok(track, 'example needs at least one routed trace')
  const route = await runSipi(workspace, { method: 'route', board, model: { paths: [[track.id]] } }, projectUuid)
  const walk = await runSipi(workspace, { method: 'dc_trace', board, model: { objectIds: [track.id],
    copper: { source: 'illustrative room-temperature conductivity, not measured', temperatureC: 20, conductivitySm: 58e6 } } }, projectUuid)
  assert.equal(walk.status, 'model_only')
  console.log(JSON.stringify({ workspace, target, snapshotId, extraction: extraction.summary.inventory, route: route.summary,
    extractedModel: walk.artifactPath, resistanceBranch: (await runSipi(workspace, { resultId: walk.resultId, objectId: track.id }, projectUuid)).object }, null, 2))
} finally {
  if (session) call(['session', 'close', '--session', session, '--destroy', 'true'])
  assert.deepEqual(await files(source), original)
  assert.deepEqual(await files(copy), original)
}
