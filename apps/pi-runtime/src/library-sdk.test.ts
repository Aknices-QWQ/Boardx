// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createLibrarySdkTool } from './library-sdk.js'
import { symbolEditorRecords } from './library-publish.js'
import { createPromptSkills } from './prompt-skills.js'
import { resolveBundledPythonPath } from './python-runtime.js'

async function workspace() {
  return mkdtemp(join(tmpdir(), 'boardx-lib-tool-test-'))
}

test('library publishing converts Y-up symbol endpoints and graphics to editor coordinates once', () => {
  const authored = [
    { type: 'PART', id: 'unit', body: { BBOX: [-6, -7, 10, 14], title: 'unit' } },
    { type: 'PIN', id: 'vcc', body: { x: 2, y: 31, rotation: 270, yAxisDirection: 'up' } },
    { type: 'ATTR', id: 'pin-label', body: { x: 2, y: -20, rotation: 90, yAxisDirection: 'up' } },
    { type: 'POLY', id: 'outline', body: { points: [{ x: 1, y: 0 }, { x: 8, y: 20 }] } },
    { type: 'ARC', id: 'arc', body: { startY: 6, referY: -3, endY: -12 } },
  ]
  const converted = symbolEditorRecords(authored)
  assert.deepEqual(converted.map(row => row.body), [
    { BBOX: [-6, -14, 10, 7], title: 'unit' }, { x: 2, y: -31, rotation: 270 }, { x: 2, y: 20, rotation: 90 },
    { points: [{ x: 1, y: 0 }, { x: 8, y: -20 }] }, { startY: -6, referY: 3, endY: 12 },
  ])
  assert.equal(authored[1].body.y, 31)
})

test('script → local checks → preview and native candidate through the Agent tool', async () => {
  const root = await workspace()
  try {
    const example = fileURLToPath(new URL('../../../docs/examples/library/sn74lvc1g04dbvr.py', import.meta.url))
    await promisify(execFile)(resolveBundledPythonPath(), ['-I', '-X', 'utf8', example, join(root, 'draft.json')])
    let checked = 0
    const tool = createLibrarySdkTool(root, undefined, undefined, async artifact => {
      assert.match(await readFile(artifact, 'utf8'), /"docType":"FOOTPRINT"/)
      checked += 1
      return { status: 'format_valid', summary: { error: 0 }, problems: [] }
    })
    const verify = await tool.execute('check', { action: 'validate', inputPath: 'draft.json' }, undefined, undefined, undefined as never)
    assert.equal(verify.isError, false)
    assert.equal((verify.details as { passed: boolean }).passed, true)
    const preview = await tool.execute('preview', { action: 'preview', inputPath: 'draft.json' }, undefined, undefined, undefined as never)
    const svg = join(root, (preview.details as { directory: string }).directory, 'footprint.svg')
    assert.match(await readFile(svg, 'utf8'), /DBV0005A_TI/)
    const generated = await tool.execute('compile', { action: 'compile', inputPath: 'draft.json' }, undefined, undefined, undefined as never)
    assert.equal(generated.isError, false)
    const result = generated.details as { directory: string; nativeVerified: boolean; edaWriteAttempted: boolean }
    assert.equal(result.nativeVerified, false)
    assert.equal(result.edaWriteAttempted, false)
    assert.equal(checked, 1)
    const saved = await tool.execute('catalog-save', { action: 'catalog_save', inputPath: 'draft.json' }, undefined, undefined, undefined as never)
    assert.equal(saved.isError, false)
    const id = (saved.details as { id: string }).id
    const found = await tool.execute('catalog-list', { action: 'catalog_list', query: 'sn74lvc' }, undefined, undefined, undefined as never)
    assert.equal((found.details as { items: { id: string }[] }).items[0]?.id, id)
    const exported = await tool.execute('catalog-get', { action: 'catalog_get', id }, undefined, undefined, undefined as never)
    const retrieved = JSON.parse(await readFile(join(root, (exported.details as { directory: string }).directory, 'draft.json'), 'utf8'))
    assert.equal(retrieved.device.id, id)
    const sourcePath = join(result.directory, 'library.easyeda')
    const parsed = await tool.execute('read', { action: 'inspect', inputPath: sourcePath }, undefined, undefined, undefined as never)
    assert.deepEqual((parsed.details as { documents: { type: string }[] }).documents.map(d => d.type), ['SYMBOL', 'FOOTPRINT', 'DEVICE'])
    const draft = JSON.parse(await readFile(join(root, 'draft.json'), 'utf8'))
    draft.footprint.view = 'bottom'
    await writeFile(join(root, 'mirrored.json'), JSON.stringify(draft))
    const blocked = await tool.execute('compile', { action: 'compile', inputPath: 'mirrored.json' }, undefined, undefined, undefined as never)
    assert.equal(blocked.isError, true)
    assert.equal((blocked.details as { status: string }).status, 'blocked')
    assert.equal(checked, 1)
    // A native-valid candidate still must not start an EDA write from an unstable library snapshot.
    const template = Buffer.alloc(100)
    template.write('SQLite format 3\0', 'ascii')
    template[18] = template[19] = 1
    await writeFile(join(root, 'seed.elib'), template)
    await writeFile(join(root, 'seed.elib-wal'), 'active transaction')
    const publication = await tool.execute('publish-unstable', { action: 'publish_copy', inputPath: 'draft.json', templateLibraryPath: 'seed.elib' }, undefined, undefined, undefined as never)
    assert.equal(publication.isError, true)
    const publicationError = publication.details as { error: string; edaWriteAttempted: boolean }
    assert.equal(publicationError.edaWriteAttempted, false)
    assert.match(publicationError.error, /事务文件/)
    assert.deepEqual(await readFile(join(root, 'seed.elib')), template)
    await writeFile(join(root, 'device.elibz2'), Buffer.of(1))
    const imported = await tool.execute('import-unstable', {
      action: 'import_device_copy', inputPath: 'device.elibz2', templateLibraryPath: 'seed.elib', name: 'SN74LVC1G04DBVR',
    }, undefined, undefined, undefined as never)
    assert.equal(imported.isError, true)
    assert.equal((imported.details as { edaWriteAttempted: boolean }).edaWriteAttempted, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('live library queries bind a project and do not inject agent input as program text', async () => {
  const root = await workspace()
  try {
    let called = 0
    const invoke: NonNullable<Parameters<typeof createLibrarySdkTool>[2]> = async (script, target, options) => {
      called += 1
      assert.equal(target?.projectUuid, 'bound')
      assert.equal(options?.verifiesProject, true)
      assert.match(script, /"query":"\\u9009\\\"\); throw Error\(1\); \/\/"/)
      return { items: [], status: 'no_results_in_this_scope' } as never
    }
    const bound = createLibrarySdkTool(root, 'bound', invoke)
    const input = { action: 'search', kind: 'device', query: '选"); throw Error(1); //' } as const
    assert.equal((await bound.execute('search', input, undefined, undefined, undefined as never)).isError, false)
    const unbound = createLibrarySdkTool(root, undefined, invoke)
    assert.equal((await unbound.execute('search', input, undefined, undefined, undefined as never)).isError, true)
    assert.equal((await bound.execute('path', { action: 'validate', inputPath: '../outside.json' }, undefined, undefined, undefined as never)).isError, true)
    assert.equal(called, 1)
    const skills = createPromptSkills(['library_sdk'])
    const guide = await skills!.tool.execute('skills', { skills: ['library-sdk'] }, undefined, undefined, undefined as never)
    assert.equal(guide.isError, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('elib_dependencies inventories a closed library without EDA and distinguishes ambiguous references', async () => {
  const root = await workspace()
  try {
    const path = join(root, 'fixture.elib')
    const db = new DatabaseSync(path)
    const uuid = '1'.repeat(32)
    const related = '2'.repeat(32)
    try {
      db.exec(`CREATE TABLE components(uuid TEXT PRIMARY KEY, display_title TEXT, docType INTEGER);
        CREATE TABLE devices(uuid TEXT PRIMARY KEY, display_title TEXT);
        CREATE TABLE attributes(device_uuid TEXT, key TEXT, value TEXT);`)
      db.prepare('INSERT INTO components VALUES(?, ?, 4)').run(uuid, 'Footprint')
      const addDevice = db.prepare('INSERT INTO devices VALUES(?, ?)')
      const addAttribute = db.prepare('INSERT INTO attributes VALUES(?, ?, ?)')
      for (const key of ['confirmed-a', 'confirmed-b', 'cross-library', 'legacy', 'broken-other']) addDevice.run(key, key)
      for (const key of ['confirmed-a', 'confirmed-b', 'cross-library', 'legacy']) addAttribute.run(key, 'Footprint', uuid)
      for (const key of ['confirmed-a', 'confirmed-b', 'cross-library']) {
        addAttribute.run(key, 'FootprintName', JSON.stringify({ uuid, source: key === 'cross-library' ? 'other' : '' }))
      }
      addAttribute.run('broken-other', 'Footprint', related)
      addAttribute.run('broken-other', 'FootprintName', 'malformed')
    } finally {
      db.close()
    }
    const baseline = await readFile(path)
    const noEda: NonNullable<Parameters<typeof createLibrarySdkTool>[2]> = async () => { throw new Error('offline operation reached EDA') }
    const sdk = createLibrarySdkTool(root, undefined, noEda)
    const request = { action: 'elib_dependencies', inputPath: 'fixture.elib', kind: 'footprint', uuid, limit: 1 } as const
    const call = (input: Parameters<typeof sdk.execute>[1]) => sdk.execute('offline-elib-dependencies', input, undefined, undefined, undefined as never)
    const result = await call(request)
    assert.equal(result.isError, false)
    assert.deepEqual(result.details, {
      ok: true, edaWriteAttempted: false, status: 'snapshot_dependency_inventory',
      snapshotRevision: createHash('sha256').update(baseline).digest('hex'), target: { kind: 'footprint', uuid, name: 'Footprint' },
      confirmedCount: 2, ambiguousCount: 2, unresolvedDeviceRecords: 3,
      dependencies: [{ uuid: 'confirmed-a', name: 'confirmed-a' }], ambiguous: [{ uuid: 'cross-library', name: 'cross-library' }],
      projectReferencesChecked: false, deletionVerified: false, issues: [], issueCount: 0, directory: undefined, nativeFormat: undefined,
    })
    assert.match(((await call({ ...request, kind: 'symbol' })).details as { error: string }).error, /requested type/)
    assert.deepEqual(await readFile(path), baseline)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('project_usage checks saved placement provenance, including missing and conflicting references', async () => {
  const root = await workspace()
  try {
    const libraryUuid = '本地夹具库'
    const uuid = '1'.repeat(32)
    const device = '2'.repeat(32)
    const other = '3'.repeat(32)
    const db = new DatabaseSync(join(root, 'fixture.elib'))
    try {
      db.exec(`CREATE TABLE components(uuid TEXT PRIMARY KEY, display_title TEXT, docType INTEGER);
        CREATE TABLE devices(uuid TEXT PRIMARY KEY, display_title TEXT);
        CREATE TABLE attributes(device_uuid TEXT, key TEXT, value TEXT);`)
      db.prepare('INSERT INTO components VALUES(?, ?, 4)').run(uuid, 'Footprint')
      db.prepare('INSERT INTO devices VALUES(?, ?)').run(device, 'Device')
      const insert = db.prepare('INSERT INTO attributes VALUES(?, ?, ?)')
      insert.run(device, 'Footprint', uuid)
      insert.run(device, 'FootprintName', JSON.stringify({ uuid, source: '' }))
    } finally {
      db.close()
    }

    const manifestPath = 'Trial/Trial.eprj3'
    const sch = 'Trial/sch/P1.esch2'
    const pcb = 'Trial/pcb/Board.epcb2'
    await mkdir(join(root, 'Trial/sch'), { recursive: true })
    await mkdir(join(root, 'Trial/pcb'))
    await writeFile(join(root, manifestPath), JSON.stringify({ format: 'folder', profile: { sheets: { page: {} }, pcbs: { board: {} } } }))
    const atom = (type: string, id: string, data: object, ticket = 1) => `${JSON.stringify({ type, id, ticket })}||${JSON.stringify(data)}|\n`
    const embedded = (docType: string, id: string, meta: object) => atom('DOCHEAD', '', { docType, uuid: id }) + atom('META', 'META', meta)
    const placement = (id: string, footprint?: string) => atom('COMPONENT', id, {}) +
      atom('ATTR', id + '-device', { parentId: id, key: 'Device', value: 'edev' }) +
      atom('ATTR', id + '-ref', { parentId: id, key: 'Designator', value: id }) +
      (footprint ? atom('ATTR', id + '-fp', { parentId: id, key: 'Footprint', value: footprint }) : '')
    const page = embedded('FOOTPRINT', 'efp', { source: `${uuid}|${libraryUuid}` }) +
      embedded('FOOTPRINT', 'wrong', { source: `${other}|${libraryUuid}` }) +
      embedded('DEVICE', 'edev', { source: `${device}|${libraryUuid}`, attributes: { Footprint: 'efp' } }) +
      atom('DOCHEAD', '', { docType: 'SCH_PAGE', uuid: 'page' }) +
      placement('X1') + placement('X2', 'wrong') + placement('X9') +
      '{"type":"COMPONENT","id":"X9","ticket":2}|||\n'
    const board = embedded('DEVICE', 'edev', { source: `${device}|${libraryUuid}`, attributes: { Footprint: 'missing' } }) +
      atom('DOCHEAD', '', { docType: 'PCB', uuid: 'board' }) + placement('X1', 'missing') +
      '{"type":"NET","id":"deleted","ticket":2}||'
    await writeFile(join(root, sch), page)
    await writeFile(join(root, pcb), board)
    const noEda: NonNullable<Parameters<typeof createLibrarySdkTool>[2]> = async () => { throw new Error('offline operation reached EDA') }
    const sdk = createLibrarySdkTool(root, undefined, noEda)
    const call = () => sdk.execute('project-usage', { action: 'project_usage', inputPath: 'fixture.elib', manifestPath,
      libraryUuid, kind: 'footprint', uuid }, undefined, undefined, undefined as never)
    const baseline = await readFile(join(root, 'fixture.elib'))
    const result = await call()
    assert.equal(result.isError, false, JSON.stringify(result.details))
    const details = result.details as { edaWriteAttempted: boolean; deletionVerified: boolean; placementCounts: unknown;
      placements: { status: string; designator: string }[]; projectFileRevisions: Record<string, string> }
    assert.equal(details.edaWriteAttempted, false)
    assert.equal(details.deletionVerified, false)
    assert.deepEqual(details.placementCounts, { confirmed: 1, conflicting: 1, unresolved: 1, unattributed: 0 })
    assert.deepEqual(details.placements.map(({ designator, status }) => [designator, status]), [
      ['X1', 'confirmed'], ['X2', 'conflicting'], ['X1', 'unresolved'],
    ])
    assert.equal(details.projectFileRevisions['pcb/Board.epcb2'], createHash('sha256').update(board).digest('hex'))
    assert.deepEqual(await readFile(join(root, 'fixture.elib')), baseline)
    assert.equal(await readFile(join(root, pcb), 'utf8'), board)
    await rm(join(root, pcb))
    const incomplete = await call()
    assert.equal(incomplete.isError, true)
    assert.match((incomplete.details as { error: string }).error, /missing from the detached project/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('native device readback checks both library references and expands numbered pads', async () => {
  const root = await workspace()
  try {
    const request = { action: 'verify_device', libraryUuid: '默认', uuid: 'dev', name: 'TestDevice' } as const
    const symbol = { libraryUuid: '默认', uuid: 'sym', name: 'TestSymbol' }
    const footprint = { libraryUuid: '默认', uuid: 'fp', name: 'TestFootprint' }
    const source = (docType: string, uuid: string) => `{"type":"DOCHEAD"}||${JSON.stringify({ docType, uuid })}|\n`
    const pads = [{ padId: 'p1', padNumber: '1' }, { padId: 'p2', padNumber: '2' }, { padId: 'p2b', padNumber: '2' }, { padId: 'mechanical' }]
    const units = ['A', 'B']
    let returnedFootprint = 'fp'
    let part = 'bound'
    let sourceType = 'FOOTPRINT'
    let padSearchArgs: unknown[] | undefined
    const eda = {
      dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: part }) },
      lib_Device: {
        search: async () => [{ uuid: request.uuid, name: request.name, libraryUuid: request.libraryUuid, symbol, footprint }],
        get: async () => ({ uuid: request.uuid, name: request.name, libraryUuid: null, association: {
          symbol: { uuid: 'sym', libraryUuid: null }, footprint: { uuid: returnedFootprint, libraryUuid: null },
        } }),
      },
      lib_Symbol: {
        get: async () => ({ ...symbol, libraryUuid: '', subPartNames: units }),
        getDocumentSource: async () => source('SYMBOL', 'sym'),
        getGeometry: async (_uuid: string, _library: string, unit: string) => ({ uuid: 'sym', pins: unit === 'A'
          ? [{ pinId: 'nc', pinNumber: '1' }] : [{ pinId: 'power', pinNumber: '2, 3' }] }),
      },
      lib_Footprint: {
        search: async (...args: unknown[]) => { padSearchArgs = args; return [footprint] },
        get: async () => ({ ...footprint, libraryUuid: '' }),
        getDocumentSource: async () => source(sourceType, 'fp'),
        getGeometry: async () => ({ uuid: 'fp', pads }),
      },
      sys_FileManager: {
        getDeviceFileByDeviceUuid: async (uuid: string, library: string, type: string) => {
          assert.deepEqual([uuid, library, type], ['dev', '默认', 'elibz2'])
          return new File([Uint8Array.of(1, 2, 3, 4)], 'TestDevice.elibz2')
        },
      },
    }
    const invoke: NonNullable<Parameters<typeof createLibrarySdkTool>[2]> = async (script, target, options) => {
      assert.equal(target?.projectUuid, 'bound')
      assert.equal(options?.verifiesProject, true)
      return new Function('eda', `return (async()=>{${script}})()`)(eda)
    }
    const tool = createLibrarySdkTool(root, 'bound', invoke)
    const verify = () => tool.execute('verify-native', request, undefined, undefined, undefined as never)
    const incomplete = await verify()
    assert.equal(incomplete.isError, true)
    assert.deepEqual((incomplete.details as { unmappedPins: unknown[] }).unmappedPins, [{ unit: 'B', pinId: 'power', numbers: ['2', '3'] }])
    pads.push({ padId: 'p3', padNumber: '3' })
    const verified = await verify()
    assert.equal(verified.isError, false)
    assert.deepEqual((verified.details as { mappings: unknown[] }).mappings, [
      { unit: 'A', pinId: 'nc', numbers: ['1'], padIds: ['p1'] },
      { unit: 'B', pinId: 'power', numbers: ['2', '3'], padIds: ['p2', 'p2b', 'p3'] },
    ])
    assert.deepEqual((verified.details as { unnumberedPads: unknown[] }).unnumberedPads, ['mechanical'])
    assert.equal((verified.details as { persistedVerified: boolean }).persistedVerified, false)
    returnedFootprint = 'wrong'
    assert.match(((await verify()).details as { error: string }).error, /不一致/)
    returnedFootprint = 'fp'
    sourceType = 'PCB'
    assert.match(((await verify()).details as { error: string }).error, /源码文档身份/)
    const searchReply = await tool.execute('find-footprint', { action: 'search', kind: 'footprint', libraryUuid: '默认', query: 'Test', limit: 3, page: 2 }, undefined, undefined, undefined as never)
    assert.equal(searchReply.isError, false)
    assert.deepEqual(padSearchArgs, ['Test', '默认', undefined, 3, 2])
    const exported = await tool.execute('export-native', { ...request, action: 'export_device' }, undefined, undefined, undefined as never)
    assert.equal(exported.isError, false)
    assert.deepEqual(await readFile(join(root, (exported.details as { filePath: string }).filePath)), Buffer.from([1, 2, 3, 4]))
    part = 'different'
    assert.match(((await verify()).details as { error: string }).error, /工程身份已变化/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('project_copy validates and embeds only a snapshot; source stays unchanged', async () => {
  const sandbox = await workspace()
  const root = join(sandbox, 'Native')
  try {
    const example = fileURLToPath(new URL('../../../docs/examples/library/lm358bdr.py', import.meta.url))
    const sheet = 'sch/Schematic1/P1.esch2'
    const baseline = '{"type":"DOCHEAD","ticket":1}||{"docType":"SCH_PAGE","uuid":"0123456789abcdef"}|\n'
    await mkdir(join(root, 'sch', 'Schematic1'), { recursive: true })
    await mkdir(join(root, 'pcb'), { recursive: true })
    await promisify(execFile)(resolveBundledPythonPath(), ['-I', '-X', 'utf8', example, join(root, 'draft.json')])
    await writeFile(join(root, 'Native.eprj3'), '{"name":"Native"}')
    await writeFile(join(root, sheet), baseline)
    await writeFile(join(root, 'pcb', 'PCB1.epcb2'), 'board bytes')
    await writeFile(join(root, 'unrelated.txt'), 'not tracked by folder format')
    const checker = async (file: string) => {
      const data = await readFile(file, 'utf8')
      assert.equal((data.match(/"type":"COMPONENT"/g) ?? []).length, 3)
      return { status: 'format_valid' as const, summary: { error: 0 }, problems: [] }
    }
    const request = { action: 'project_copy' as const, inputPath: 'draft.json', sheetPath: sheet,
      manifestPath: 'Native.eprj3', unitsAt: { A: [1, 2] as [number, number], B: [3, 4] as [number, number], PWR: [10, 10] as [number, number] }, designator: 'U77' }
    const tool = createLibrarySdkTool(root, undefined, undefined, checker)
    const reply = await tool.execute('copy', request, undefined, undefined, undefined as never)
    assert.equal(reply.isError, false)
    const result = reply.details as { status: string; copiedManifest: string; directory: string; edaWriteAttempted: boolean }
    assert.equal(result.status, 'isolated_project_copy')
    assert.equal(result.edaWriteAttempted, false)
    assert.match(await readFile(join(root, result.copiedManifest), 'utf8'), /Native/)
    assert.match(await readFile(join(root, result.directory, 'Native', sheet), 'utf8'), /"docType":"SYMBOL"/)
    assert.equal(await readFile(join(root, result.directory, 'Native/pcb/PCB1.epcb2'), 'utf8'), 'board bytes')
    await assert.rejects(readFile(join(root, result.directory, 'Native/unrelated.txt')))
    assert.equal(await readFile(join(root, sheet), 'utf8'), baseline)
    const unstable = createLibrarySdkTool(root, undefined, undefined, async file => {
      await writeFile(join(root, sheet), baseline + '\n')
      return checker(file)
    })
    const rejected = await unstable.execute('copy-stale', request, undefined, undefined, undefined as never)
    assert.equal(rejected.isError, true)
    assert.match((rejected.details as { error: string }).error, /发生变化/)
  } finally {
    await rm(sandbox, { recursive: true, force: true })
  }
})
