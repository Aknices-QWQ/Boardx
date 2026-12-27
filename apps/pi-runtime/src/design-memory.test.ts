// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { specSources } from '../../../shared/design-memory.js'
import { associate, compare, type Capture } from './design-eda.js'
import { executeMemory, memorySession } from './design-memory.js'
import { findPart } from './design-model.js'
import { isPdf } from './design-resources.js'
import { digest, DesignStore, VersionConflict } from './design-store.js'
import { createPdfTool } from './pdf-tool.js'

async function fixture(t: TestContext) {
  const path = await mkdtemp(join(process.env.OPENCODE_TEST_TMP ?? tmpdir(), 'boardx-design-'))
  t.after(() => rm(path, { force: true, recursive: true }))
  const store = new DesignStore(path, 'eda-project')
  return { store, write: (input: Parameters<typeof executeMemory>[1], version: number) => executeMemory(store, input, { actor: 'user' }, version) }
}

test('batch prepares and confirms unnamed passives without live EDA or a catalog, with parameter provenance', async t => {
  const { store, write } = await fixture(t)
  await write({ action: 'batch', items: [
    { action: 'set_defaults', defaults: { capacitor: { package: '0603', dielectric: 'X7R' } } },
    { action: 'upsert_modules', items: [{ name: 'filter', defaults: { capacitor: { dielectric: 'C0G' } }, interfaces: ['AIN'], supplies: ['3V3'] }] },
    { action: 'upsert_components', module: 'filter', confirm: 'specification', items: [
      { kind: 'C', role: 'input', value: '100 nf', voltage: '25 V' }, { kind: 'capacitor', role: 'output', value: '1 µF', dielectric: 'X7R' },
    ] },
    { action: 'set_connections', items: [{ name: 'GND', pins: ['input.2', 'output.2'] }] },
  ] }, 0)
  const d = await store.read()
  assert.deepEqual(d.components.map(c => [c.ref, c.status, c.spec.value, c.bindings]), [['', 'confirmed', '100nF', {}], ['', 'confirmed', '1uF', {}]])
  assert.deepEqual(specSources(d, d.components[0]), { value: { value: '100nF', source: '器件' }, voltage: { value: '25 V', source: '器件' }, package: { value: '0603', source: '项目默认' }, dielectric: { value: 'C0G', source: '模块：filter' } })
  assert.equal(specSources(d, d.components[1]).dielectric.source, '器件')
  assert.deepEqual(d.connections[0].pins.map(p => p.id), d.components.map(c => c.id))
  await assert.rejects(write({ action: 'upsert_components', confirm: 'specification', items: [{ ref: 'C3', technology: 'tantalum', value: '10uF' }, { ref: 'C4', value: '1uF' }] }, 1), /单独确认/)
  await assert.rejects(write({ action: 'upsert_components', confirm: 'specification', items: [{ ref: 'C3' }] }, 1), /缺少/)
  assert.equal((await store.read()).version, 1)
})

test('ask_user must explicitly confirm the batch before it becomes a durable user-confirmed specification', async t => {
  const { store } = await fixture(t)
  const action = { action: 'upsert_components', confirm: 'specification', items: [{ ref: 'R1', value: '10kΩ' }, { ref: 'R2', value: '4.7k' }] }
  let asked = 0
  const perform = (accepted: boolean) => executeMemory(store, action, { actor: 'agent', ask: async questions => {
    asked++
    assert.match(questions[0].title, /R1 value:10k\b[\s\S]*R2 value:4.7k/)
    assert.equal((await store.read()).version, 0)
    return { answers: questions.map(question => ({ question, answer: { selected: [accepted ? '确认规格' : '取消'] } })), supplement: '' }
  } }, 0)
  await assert.rejects(perform(false), /未确认/)
  await perform(true)
  assert.equal(asked, 2)
  const d = await store.read()
  assert.ok(d.components.every(c => c.status === 'confirmed' && c.confirmation?.via === 'ask_user'))
})

test('two writers cannot overwrite a version; restart ignores unpublished files and isolates projects', async t => {
  const { store, write } = await fixture(t)
  const history = join(store.workspace, '.boardx', digest(store.project), 'history')
  await mkdir(history, { recursive: true })
  await writeFile(join(history, 'interrupted.tmp'), '{"incomplete":')
  const other = new DesignStore(store.workspace, store.project)
  const results = await Promise.allSettled([write({ action: 'add_note', text: 'session one' }, 0),
    executeMemory(other, { action: 'add_note', text: 'session two' }, { actor: 'agent' }, 0)])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.ok(results.some(r => r.status === 'rejected' && r.reason instanceof VersionConflict))
  assert.equal((await other.read()).notes.length, 1)
  await assert.rejects(write({ action: 'add_note', text: 'stale' }, 0), VersionConflict)
  await write({ action: 'add_note', text: 'version two' }, 1)
  assert.equal((await other.read(1)).notes.length, 1)
  assert.equal((await new DesignStore(store.workspace, 'different-project').read()).version, 0)
})

test('new session remembers a qualitative rule in both directions; rename and replacement preserve links', async t => {
  const { store, write } = await fixture(t)
  await write({ action: 'batch', items: [
    { action: 'upsert_components', items: [{ ref: 'C1', value: '100nF', pcb: { near: 'U1' } }, { ref: 'U1', mpn: 'MODEL-A' }] },
    { action: 'set_connections', items: [{ name: 'VDD', pins: ['U1.4', 'C1.1'] }] },
    { action: 'bind_resource', subject: 'U1', url: 'https://example.org/data.pdf' },
  ] }, 0)
  const d = await store.read(), original = findPart(d, 'U1')
  const session = await memorySession(new DesignStore(store.workspace, store.project), '布局 U1')
  assert.match(session.summary, /C1[\s\S]*Close to U1/)
  assert.equal(d.constraints[0].maxDistanceMm, undefined)
  assert.equal(d.constraints[0].targetPin, undefined)
  const blocked = await session.guard({ target: { projectUuid: store.project, pcbUuid: 'board' }, operation: { type: 'moveComponent', primitiveId: 'unlinked' } }, 'pcb')
  assert.equal(blocked?.constraints?.[0].target, original.id)
  await write({ action: 'upsert_components', items: [{ id: original.id, ref: 'U3' }] }, 1)
  assert.equal((await store.read()).constraints[0].review, undefined)
  await write({ action: 'replace_component', items: [{ id: original.id, mpn: 'MODEL-B' }] }, 2)
  const current = await store.read()
  assert.equal(findPart(current, 'U3').id, original.id)
  assert.equal(current.constraints[0].target, original.id)
  assert.ok(current.constraints[0].review && current.connections[0].review && current.resources[0].review)
  const impact = await write({ action: 'get_impact', refs: ['U3'] }, 3)
  assert.match(JSON.stringify(impact.data), /Close to U1/)
})

test('PCB comparison uses verified pad ids for distance and refuses a proposed move outside a required limit', async t => {
  const { store, write } = await fixture(t)
  await write({ action: 'batch', items: [
    { action: 'upsert_components', items: [{ ref: 'C1', value: '100nF' }, { ref: 'U1', mpn: 'MODEL-A' }] },
    { action: 'set_constraints', items: [{ subject: 'C1.1', target: 'U1.2', type: 'placement.near', maxDistanceMm: 2, priority: 'required' }] },
  ] }, 0)
  const board: Capture = { domain: 'pcb', documentId: 'board', instances: [
    { id: 'cap', ref: 'C1', x: 10, y: 20, layer: 1, spec: {}, pads: [{ number: '1', x: 20, y: 20 }] },
    { id: 'chip', ref: 'U1', x: 100, y: 20, layer: 1, spec: {}, pads: [{ number: '2', x: 70, y: 20 }] },
  ] }
  const d = await store.read()
  associate(d, board, { action: 'bind_eda', items: [{ ref: 'C1', instanceId: 'cap' }, { ref: 'U1', instanceId: 'chip' }] }, new Set())
  await store.commit(d, undefined)
  assert.equal(compare(d, board, d.components).constraints[0].distanceMm, 1.27)
  assert.equal(compare(d, board, d.components).constraints[0].status, '已满足')
  const session = await memorySession(store, '调整 U1', undefined, async (_p, _domain, _id, ids) => {
    assert.deepEqual(ids?.sort(), ['cap', 'chip'])
    return structuredClone(board)
  })
  const move = { target: { projectUuid: store.project, pcbUuid: 'board' }, operation: { type: 'moveComponent', primitiveId: 'chip', x: 300 } }
  assert.equal((await session.guard(move, 'pcb'))?.notWritten, true)
  assert.equal((await session.guard(move, 'pcb'))?.conflicts?.[0].status, '未满足')
  assert.match(JSON.stringify(await session.afterPcb('board', move.operation)), /已满足/)
  board.instances[1].pads = undefined
  assert.equal(compare(d, board, d.components).constraints[0].status, '需核对焊盘位置')
})

test('accept PDF bytes preceded by leading whitespace or a BOM, and reject non-PDF content', () => {
  assert.equal(isPdf(Buffer.from('%PDF-1.4\n')), true)
  assert.equal(isPdf(Buffer.from(' %PDF-1.5\r\n%...', 'latin1')), true)
  assert.equal(isPdf(Buffer.from(' \r\n\t%PDF-1.7')), true)
  assert.equal(isPdf(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('%PDF-1.4\n')])), true)
  assert.equal(isPdf(Buffer.from('<!DOCTYPE html>')), false)
  assert.equal(isPdf(Buffer.from('<html> %PDF-1.4</html>')), false)
  assert.equal(isPdf(Buffer.from('')), false)
})

test('find PDF table evidence, send a cropped page to a vision model, and recheck it on package change', async t => {
  const { store, write } = await fixture(t)
  await write({ action: 'batch', items: [{ action: 'upsert_components', items: [{ ref: 'U1', mpn: 'ABC-33', package: 'SOT-23' }] },
    { action: 'bind_resource', subject: 'U1', url: 'https://example.org/abc.pdf' }] }, 0)
  const d = await store.read()
  const row = (x: number, y: number, value: string) => `BT /F1 10 Tf ${x} ${y} Td (${value}) Tj ET`
  const table = [row(20, 110, 'Table 1. Electrical Characteristics'), row(20, 90, 'Parameter'), row(210, 90, 'Conditions'), row(280, 90, 'Typ'), row(335, 90, 'Unit'),
    row(20, 70, 'Recommended output voltage'), row(210, 70, '25 C'), row(280, 70, '3.3'), row(335, 70, 'V'), row(20, 50, 'Note 1. VIN = 5 V.')].join('\n')
  const stream = (body: string) => `<< /Length ${body.length} >>\nstream\n${body}\nendstream`
  const pageObject = (id: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 160] /Resources << /Font << /F1 4 0 R >> >> /Contents ${id} 0 R >>`
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>',
    pageObject(5), '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', stream(table), pageObject(7), stream('20 20 80 50 re S')]
  let raw = '%PDF-1.4\n'
  const offsets = objects.map((obj, i) => { const at = raw.length; raw += `${i + 1} 0 obj\n${obj}\nendobj\n`; return at })
  const xref = raw.length
  raw += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  const resource = d.resources[0]
  resource.cache = { hash: await store.cache(Buffer.from(raw)), size: raw.length, mime: 'application/pdf', date: new Date().toISOString() }
  await store.commit(d, undefined)
  const conditions = 'VIN 5 V, 25 C'
  const query = 'Recommended output voltage'
  const session = await memorySession(store, '查 U1 的推荐输出电压')
  const tool = (input: Parameters<typeof session.tool.execute>[1]) => session.tool.execute('test', input, undefined, undefined, {} as Parameters<typeof session.tool.execute>[4])
  const search = await tool({ action: 'search_resources', subject: 'U1', query, conditions })
  assert.equal(search.isError, false)
  assert.match(search.content[0].type === 'text' ? search.content[0].text : '', /Parameter \| Conditions \| Typ \| Unit.*Recommended output voltage \| 25 C \| 3\.3 \| V/)
  const { hits, indexed } = (search.details as { data: { hits: { page: number; region: number[]; location: string }[]; indexed: { pagesWithoutText: number[] }[] } }).data
  assert.equal(hits[0].page, 1)
  assert.equal(hits[0].location, 'Table 1')
  assert.deepEqual(indexed[0].pagesWithoutText, [2])
  assert.ok(await store.readPdfIndex(resource.cache.hash, 2))
  const view = { action: 'view_resource' as const, resourceId: resource.id, page: 1, region: hits[0].region }
  assert.equal((await tool(view)).isError, true)
  session.setImageSupport(() => true)
  const picture = (await tool(view)).content.find(part => part.type === 'image')
  assert.ok(picture && Buffer.from(picture.data, 'base64').subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
  assert.ok(Buffer.from(picture.data, 'base64').readUInt32BE(16) < 1600)
  assert.ok((await tool({ action: 'view_resource', resourceId: resource.id, page: 2 })).content.some(part => part.type === 'image'))
  await write({ action: 'record_finding', query, text: '3.3 V', conditions, subject: 'U1',
    evidence: [{ resourceId: resource.id, resourceHash: resource.cache.hash, page: 1, location: 'Table 1', documentVersion: 'Rev A' }] }, 2)
  const restart = new DesignStore(store.workspace, store.project)
  const searchAgain = (at: string) => executeMemory(restart, { action: 'search_resources', subject: 'U1', query, conditions: at }, { actor: 'agent' })
  const reused = await searchAgain(conditions)
  assert.match(JSON.stringify(reused.data), /"reuse":\{.*Rev A/)
  assert.match(JSON.stringify((await searchAgain('VIN 4 V')).data), /核对工况后使用/)
  await write({ action: 'upsert_components', items: [{ ref: 'U1', package: 'SOT-89' }] }, 3)
  const stale = JSON.stringify((await searchAgain(conditions)).data)
  assert.doesNotMatch(stale, /"reuse":/)
  assert.match(stale, /待复核/)
})

test('PDFium tool returns exact matches, rejects out-of-workspace files, and sends a fallback image', async t => {
  const { store } = await fixture(t)
  const body = 'BT /F1 12 Tf 25 100 Td (ECG1 ECG1_LA VOUT+ VOUT- ECG1) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 160] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
  ]
  let raw = '%PDF-1.4\n'
  const offsets = objects.map((obj, i) => { const at = raw.length; raw += `${i + 1} 0 obj\n${obj}\nendobj\n`; return at })
  const start = raw.length
  raw += `xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
  const file = 'fixture.pdf'
  const path = join(store.workspace, file)
  await writeFile(path, raw)
  const tool = createPdfTool(store.workspace)
  const call = (input: Omit<Parameters<typeof tool.execute>[1], 'file'>, images = true) => tool.execute('test', { file, ...input }, undefined, undefined,
    { model: { input: images ? ['text', 'image'] : ['text'] } } as Parameters<typeof tool.execute>[4])
  const request = { action: 'search', queries: ['ECG1', 'VOUT+', 'VOUT-', 'VOUT'], limit: 1 } as const
  const exact = await call({ ...request, queries: [...request.queries] })
  const hits = (exact.details as { results: { count: number; nextOffset?: number; matches: { text: string; region?: number[] }[] }[] }).results
  assert.deepEqual(hits.map(hit => [hit.count, hit.nextOffset, hit.matches[0]?.text]), [[2, 1, 'ECG1'], [1, undefined, 'VOUT+'], [1, undefined, 'VOUT-'], [0, undefined, undefined]])
  assert.equal(hits[0].matches[0].region?.length, 4)
  assert.equal((await tool.execute('test', { action: 'info', file: '../fixture.pdf' }, undefined, undefined, undefined as never)).isError, true)
  const fallback = { action: 'search', queries: ['MUXES'], page: 1, region: [0, 0, .8, .7] } as const
  const rendered = await call({ ...fallback, queries: [...fallback.queries], region: [...fallback.region] })
  const image = rendered.content.find(part => part.type === 'image')
  assert.ok(image && Buffer.from(image.data, 'base64').subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
  assert.equal((await call({ action: 'view', page: 1 }, false)).isError, true)
  await writeFile(path, raw.replace('ECG1 ECG1_LA', 'ABCD ABCD_LA').replace('VOUT- ECG1', 'VOUT- ABCD'))
  const updated = await call({ action: 'search', queries: ['ECG1', 'ABCD'] })
  assert.deepEqual((updated.details as { results: { count: number }[] }).results.map(hit => hit.count), [0, 2])
})
