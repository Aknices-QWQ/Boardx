// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash, randomBytes } from 'node:crypto'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { assertEasyedaLibraryCopyAvailable, withEasyedaLibraryCopy } from './easyeda-cli.js'

type NativeRecord = { type: string; id?: string; body: Record<string, unknown> }
type DraftFiles = { symbol: string; footprint: string; device: string }
type Session = Parameters<Parameters<typeof withEasyedaLibraryCopy>[1]>[0]
type Domain = 'symbol' | 'footprint'
type Item = { name: string; uuid: string; libraryUuid?: string | null }

function nativeRecords(source: string): NativeRecord[] {
  if (typeof source !== 'string' || !source.length) throw new Error('嘉立创未返回原生库源码。')
  const active = new Map<string, NativeRecord>()
  for (const line of source.trim().split(/\r?\n/)) {
    const bar = line.indexOf('||')
    if (bar < 0) throw new Error('原生库源码记录缺少分隔符。')
    const { type, id } = JSON.parse(line.slice(0, bar)) as { type: string; id?: string }
    const content = line.slice(bar + 2).replace(/\|$/, '')
    const key = JSON.stringify([type, id])
    if (content) active.set(key, { type, id, body: JSON.parse(content) as Record<string, unknown> })
    else active.delete(key)
  }
  return [...active.values()]
}

function metadata(records: NativeRecord[]): Record<string, unknown> & { title: string } {
  const value = records.find(record => record.type === 'META')?.body
  if (!value || typeof value.title !== 'string' || !value.title.trim()) throw new Error('原生候选缺少命名元数据。')
  return { ...value, title: value.title }
}

function encoded(value: unknown) {
  return JSON.stringify(value).replace(/[\u0080-\uffff]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

function canvasSource(baseline: string, uuid: string, domain: Domain, candidate: NativeRecord[]) {
  const current = nativeRecords(baseline)
  const head = current.shift()
  if (head?.type !== 'DOCHEAD' || head.body.uuid !== uuid ||
      !(domain === 'symbol' ? head.body.docType === 'SYMBOL' : ['FOOTPRINT', 'PCB'].includes(String(head.body.docType)))) {
    throw new Error('活动库编辑页与目标身份不一致。')
  }
  const payload = contentRecords(domain, candidate)
  const drawing = new Set([...payload.map(record => record.type), domain === 'symbol' ? 'PIN' : 'PAD'])
  // The blank footprint already has a name ATTR; the blank symbol has a PART.
  if (current.some(record => drawing.has(record.type) && !['PART', 'ATTR'].includes(record.type))) {
    throw new Error('拒绝覆盖已有内容的库编辑页。')
  }
  const preserved = current.filter(({ type }) => type !== 'PART' && type !== 'META')
  return [head, ...preserved, ...payload].map(({ type, id, body }, i) =>
    `${JSON.stringify(i ? { type, id, ticket: i } : { type })}||${JSON.stringify(body)}|`,
  ).join('\n') + '\n'
}

const drawingTypes = {
  symbol: new Set(['PART', 'PIN', 'ATTR', 'LINE', 'POLY', 'RECT', 'CIRCLE', 'ARC', 'ELLIPSE', 'TEXT', 'PATH']),
  footprint: new Set(['PAD', 'POLY', 'FILL', 'STRING']),
}

function contentRecords(domain: Domain, records: NativeRecord[]) {
  return records.filter(row => !['DOCHEAD', 'META', 'CANVAS', 'LAYER', 'ACTIVE_LAYER'].includes(row.type)).map(row => {
    if (!drawingTypes[domain].has(row.type) || !row.id) throw new Error(`当前库写入不支持的 ${domain} 记录：${row.type}`)
    return row
  })
}

export function symbolEditorRecords(authored: NativeRecord[]) {
  // The .eprj3 compiler emits Y-up records. The standalone symbol editor's source is Y-down,
  // even when a per-record yAxisDirection is present in the input to setDocumentSource.
  const invertY = (value: unknown) => typeof value === 'number' && value !== 0 ? -value : value
  return authored.map(({ type, id, body }) => {
    const converted = { ...body }
    delete converted.yAxisDirection
    if (type === 'PART' && Array.isArray(body.BBOX)) {
      const [left, bottom, right, top] = body.BBOX
      converted.BBOX = [left, invertY(top), right, invertY(bottom)]
    }
    for (const field of ['y', 'dotY1', 'dotY2', 'centerY', 'startY', 'referY', 'endY']) {
      if (field in body) converted[field] = invertY(body[field])
    }
    if (type === 'POLY' && Array.isArray(body.points)) {
      converted.points = body.points.map(point => ({ ...point, y: invertY(point.y) }))
    }
    return { type, id, body: converted }
  })
}

function symbolPinGeometry(authored: NativeRecord[]) {
  const pinAttributes = new Map<string, Record<string, unknown>>()
  for (const { type, body } of authored) {
    if (type !== 'ATTR' || typeof body.parentId !== 'string' || typeof body.key !== 'string') continue
    const attributes = pinAttributes.get(body.parentId) ?? {}
    attributes[body.key] = body.value
    pinAttributes.set(body.parentId, attributes)
  }
  const pinsByPart = new Map<string, { pinId: string; x: unknown; y: unknown; rotation: number; length: unknown;
    pinNumber: unknown; pinName: unknown; direction: unknown }[]>()
  for (const { type, id, body } of authored) {
    if (type !== 'PIN' || !id || typeof body.partId !== 'string' || typeof body.rotation !== 'number') continue
    const pins = pinsByPart.get(body.partId) ?? []
    const attributes = pinAttributes.get(id)
    pins.push({ pinId: id, x: body.x, y: body.y, rotation: (body.rotation + 180) % 360, length: body.length,
      pinNumber: attributes?.['Pin Number'], pinName: attributes?.['Pin Name'], direction: attributes?.['Pin Type'] })
    pinsByPart.set(body.partId, pins)
  }
  return authored.filter(row => row.type === 'PART').map(row => ({ name: row.body.title, pins: pinsByPart.get(row.id!) ?? [] }))
}

function fieldMatches(expected: unknown, observed: unknown): boolean {
  if (typeof expected === 'number' && typeof observed === 'number') return Math.abs(expected - observed) < 1e-9
  if (Array.isArray(expected)) return Array.isArray(observed) && expected.length === observed.length &&
    expected.every((value, i) => fieldMatches(value, observed[i]))
  if (expected && observed && typeof expected === 'object' && typeof observed === 'object') {
    const fields = observed as Record<string, unknown>
    return Object.entries(expected).every(([key, value]) => fieldMatches(value, fields[key]))
  }
  return isDeepStrictEqual(expected, observed)
}

function drawingEvidence(source: string, uuid: string, domain: Domain, expected: NativeRecord[]) {
  const actual = nativeRecords(source)
  const head = actual[0]
  if (head?.type !== 'DOCHEAD' || head.body.uuid !== uuid ||
      !(domain === 'symbol' ? head.body.docType === 'SYMBOL' : ['FOOTPRINT', 'PCB'].includes(String(head.body.docType)))) {
    throw new Error(`${domain} 源码读回身份不匹配。`)
  }
  const wanted = contentRecords(domain, expected)
  const wantedIds = new Set(wanted.map(row => JSON.stringify([row.type, row.id])))
  const parts = new Set(wanted.filter(row => row.type === 'PART').map(row => row.id))
  const byId = new Map(actual.map(row => [JSON.stringify([row.type, row.id]), row]))
  const expectedTypes = new Map<string, number>()
  const actualTypes = new Map<string, number>()
  for (const row of wanted) expectedTypes.set(row.type, (expectedTypes.get(row.type) ?? 0) + 1)
  for (const row of actual) {
    if (!drawingTypes[domain].has(row.type) || (row.type === 'ATTR' && !row.body.partId && !row.body.parentId)) continue
    if (domain === 'symbol' && row.type === 'ATTR' && row.body.key === 'Symbol' && row.body.value === uuid &&
        row.body.parentId === row.body.partId && parts.has(String(row.body.partId)) &&
        !wantedIds.has(JSON.stringify([row.type, row.id]))) continue
    actualTypes.set(row.type, (actualTypes.get(row.type) ?? 0) + 1)
  }
  if (!isDeepStrictEqual(actualTypes, expectedTypes)) {
    throw new Error(`${domain} 读回图元类型或数量与候选不符：${JSON.stringify(Object.fromEntries(actualTypes))}。`)
  }
  // Compare compiler-owned fields; the editor supplies its own zIndex and default metadata.
  for (const { type, id, body } of wanted) {
    const observed = byId.get(JSON.stringify([type, id]))?.body
    if (!observed) throw new Error(`${domain} 缺少候选图元 ${type}/${id}。`)
    for (const [field, value] of Object.entries(body)) {
      const actualValue = observed[field]
      // The native symbol normalizes hidden NC attributes and drops cached drawing metadata.
      if (field === 'zIndex' || (value === null && actualValue === undefined)) continue
      if (domain === 'symbol' && actualValue === undefined && ['BBOX', 'yAxisDirection', 'version'].includes(field)) continue
      if (type === 'POLY' && field === 'closed' && value === false && actualValue === undefined) continue
      if (type === 'ATTR' && body.key === 'NO_CONNECT' &&
          ((field === 'value' && value === '1' && actualValue === 'yes') ||
           (['x', 'y', 'rotation', 'align', 'keyVisible', 'valueVisible'].includes(field) &&
            (actualValue === undefined || actualValue === null || (value === null && actualValue === 0))))) continue
      if (type === 'PAD' && field === 'relativeAngle' && !body.hole && value === 0 && actualValue === null) continue
      if (type === 'PAD' && value === null && actualValue === 0 &&
          ((body.layerId === 1 && /^bottom(?:Solder|Paste)Expansion$/.test(field)) ||
           (body.layerId === 2 && /^top(?:Solder|Paste)Expansion$/.test(field)))) continue
      if (!fieldMatches(value, actualValue)) throw new Error(`${domain} ${type}/${id} ${field} 与候选不符。`)
    }
  }
  return Object.fromEntries(actualTypes)
}

const search = (domain: Domain | 'device', word: string) =>
  `(await eda.lib_${domain === 'device' ? 'Device' : domain === 'symbol' ? 'Symbol' : 'Footprint'}.search(${encoded(word)},lib,undefined,${domain === 'footprint' ? '' : 'undefined,'}30,1))`

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

async function libraryCopyDestination() {
  assertEasyedaLibraryCopyAvailable()
  const profile = process.env.BOARDX_JLCEDA_LIBRARY_DIR || (process.env.USERPROFILE && join(process.env.USERPROFILE, 'Documents', 'LCEDA-Pro', 'libraries'))
  if (!profile || !isAbsolute(profile)) throw new Error('嘉立创个人库目录不可用。')
  const directory = await realpath(profile)
  const libraryUuid = `Boardx-Library-${randomBytes(8).toString('hex')}`
  return { libraryUuid, libraryPath: join(directory, `${libraryUuid}.elib`) }
}

const libraryGuard = (libraryUuid: string) => `const lib=${encoded(libraryUuid)};const libs=await eda.lib_LibrariesList.getAllLibrariesList();
if(!Array.isArray(libs)||libs.filter(x=>x.uuid===lib&&x.name===lib).length!==1)throw Error('库副本未在客户端就绪');
if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid)throw Error('会话打开了工程而非库副本');`

async function attachLibraryCopy(session: Session, guard: string, signal?: AbortSignal) {
  let failure: unknown
  for (let attempt = 0; attempt < 4; attempt++) {
    signal?.throwIfAborted()
    try {
      if (await session.invoke(`${guard}return true;`, 12_000) === true) return
    } catch (error) { failure = error }
    await delay(600, undefined, { signal })
  }
  throw new Error(`未能绑定半离线库副本：${String(failure ?? '')}`)
}

export async function publishLibraryCopy(template: Buffer, files: DraftFiles, artifact: string, signal?: AbortSignal) {
  const authoredSymbol = nativeRecords(files.symbol)
  const expectedUnits = symbolPinGeometry(authoredSymbol)
  const expected = { symbol: symbolEditorRecords(authoredSymbol), footprint: nativeRecords(files.footprint), device: nativeRecords(files.device) }
  for (const domain of ['symbol', 'footprint'] as const) contentRecords(domain, expected[domain])
  const definitions = { symbol: metadata(expected.symbol), footprint: metadata(expected.footprint), device: metadata(expected.device) }
  const attributes = definitions.device.attributes as Record<string, string | number | boolean> & { Designator: string }
  if (!attributes || typeof attributes.Designator !== 'string') throw new Error('器件候选缺少位号属性。')
  const { Designator, Manufacturer, 'Manufacturer Part': manufacturerId, Name, Symbol: _symbol, Footprint: _footprint,
    SymbolName: _symbolName, FootprintName: _footprintName, 'Add into BOM': bom, 'Convert to PCB': pcb, ...otherProperty } = attributes
  const properties = { designator: Designator.replace(/\?$/, ''), manufacturer: Manufacturer, manufacturerId, name: Name,
    addIntoBom: bom === 'yes', addIntoPcb: pcb === 'yes', otherProperty }
  const { libraryUuid, libraryPath } = await libraryCopyDestination()
  const evidencePath = join(artifact, 'native-publish.json')
  const steps: { name: string; status: 'started' | 'verified' }[] = []
  const ids: Partial<Record<Domain | 'device', string>> = {}
  const reopened: Partial<Record<Domain, Record<string, number>>> = {}
  const receipt = { libraryUuid, libraryPath, seedRevision: sha256(template), ids, reopened, steps,
    writerSession: '', readerSession: '', status: 'candidate_prepared', edaWriteAttempted: false,
    persistedVerified: false, nativeSymbolGeometryVerified: false, nativeFootprintGeometryVerified: false, manufactureScope: 'not_evaluated',
    manufacturingVerified: false, error: '', libraryRevision: '' }
  const flush = () => writeFile(evidencePath, JSON.stringify(receipt, null, 2))
  await writeFile(evidencePath, JSON.stringify(receipt, null, 2), { flag: 'wx' })
  const guard = libraryGuard(libraryUuid)

  const read = <T>(session: Session, code: string, timeout?: number) => {
    signal?.throwIfAborted()
    return session.invoke<T>(guard + code, timeout)
  }
  const mutate = async <T>(session: Session, name: string, code: string, verify: (result: T) => boolean) => {
    signal?.throwIfAborted()
    const step = { name, status: 'started' as 'started' | 'verified' }
    steps.push(step)
    receipt.edaWriteAttempted = true
    await flush()
    const response = await read<T>(session, code, 46_000)
    if (!verify(response)) throw new Error(`${name} 未获成功回执；应先核对副本，不能重发。`)
    step.status = 'verified'
    await flush()
    return response
  }
  const localId = (id: unknown) => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)
  const confirm = (answer: unknown) => answer === true
  const itemGuard = (id: string) => `if((await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==${encoded(id)})throw Error('活动文档已改变');`
  const compareSymbolGeometry = async (session: Session) => {
    for (const { name, pins } of expectedUnits) {
      const observed = await read<{ uuid: string; pins: { pinId: string }[] }>(session,
        `return await eda.lib_Symbol.getGeometry(${encoded(ids.symbol)},lib,${encoded(name)});`)
      if (observed?.uuid !== ids.symbol || !Array.isArray(observed.pins) || observed.pins.length !== pins.length) {
        throw new Error(`符号子单元 ${String(name)} 身份或原生引脚数与草案不符。`)
      }
      const observedById = new Map(observed.pins.map(pin => [pin.pinId, pin]))
      for (const pin of pins) {
        const actual = observedById.get(pin.pinId)
        if (!fieldMatches(pin, actual)) {
          throw new Error(`符号子单元 ${String(name)} 引脚 ${String(pin.pinNumber)} 方向、标签或连接点不符：${JSON.stringify(actual ?? null)}。`)
        }
      }
    }
  }

  const compareFootprintGeometry = async (session: Session) => {
    const observed = await read<{ uuid: string; pads: { padId: string; padNumber?: string; x: number; y: number }[] }>(session,
      `return await eda.lib_Footprint.getGeometry(${encoded(ids.footprint)},lib);`)
    const pads = expected.footprint.filter(row => row.type === 'PAD')
    if (observed?.uuid !== ids.footprint || !Array.isArray(observed.pads) || observed.pads.length !== pads.length) {
      throw new Error('封装原生几何身份或焊盘数量与草案不符。')
    }
    const observedById = new Map(observed.pads.map(pad => [pad.padId, pad]))
    for (const { id, body } of pads) {
      const actual = id === undefined ? undefined : observedById.get(id)
      if (!actual || (actual.padNumber ?? '') !== body.num || !fieldMatches(body.centerX, actual.x) || !fieldMatches(body.centerY, actual.y)) {
        throw new Error(`封装焊盘 ${String(body.num || id)} 编号或原生中心与草案不符。`)
      }
    }
  }

  try {
    signal?.throwIfAborted()
    await writeFile(libraryPath, template, { flag: 'wx' })
    await withEasyedaLibraryCopy(libraryPath, async session => {
      receipt.writerSession = session.id
      await attachLibraryCopy(session, guard, signal)
      for (const domain of ['symbol', 'footprint', 'device'] as const) {
        const title = definitions[domain].title
        const found = await read<Item[]>(session, `return ${search(domain, title)};`)
        if (!Array.isArray(found) || found.length >= 30 || found.some(item => item.name.trim().toLowerCase() === title.trim().toLowerCase())) {
          throw new Error(`${domain} 的库副本内已有同名项，或无法穷尽同名检查。`)
        }
      }
      for (const domain of ['symbol', 'footprint'] as const) {
        const title = definitions[domain].title
        const api = domain === 'symbol' ? 'eda.lib_Symbol' : 'eda.lib_Footprint'
        const id = await mutate<string>(session, `create_${domain}`,
          `return await ${api}.create(lib,${encoded(title)},[],${domain === 'symbol' ? '2,' : ''}'Boardx compiled library candidate');`, localId)
        ids[domain] = id
        await flush()
        const tab = await read<string>(session, `return await ${api}.openInEditor(${encoded(id)},lib);`, 48_000)
        if (tab !== `${id}@${libraryUuid}`) throw new Error('打开的库编辑标签身份不匹配。')
        const baseline = await read<string>(session, `await eda.dmt_EditorControl.activateDocument(${encoded(tab)});
if(!await eda.dmt_EditorControl.waitForDocumentReady(${encoded(tab)},25000))throw Error('库编辑器未就绪');
${itemGuard(id)}return await eda.sys_FileManager.getDocumentSource();`, 40_000)
        const candidate = canvasSource(baseline, id, domain, expected[domain])
        await mutate(session, `apply_${domain}`, `${itemGuard(id)}return await eda.sys_FileManager.setDocumentSource(${encoded(candidate)});`, confirm)
        const observed = await read<string>(session, `${itemGuard(id)}return await eda.sys_FileManager.getDocumentSource();`)
        if (typeof observed === 'string') await writeFile(join(artifact, `${domain}-canvas.easyeda`), observed, { flag: 'wx' })
        drawingEvidence(observed, id, domain, expected[domain])
        await mutate(session, `save_${domain}`, `${itemGuard(id)}return await eda.${domain === 'symbol' ? 'sch' : 'pcb'}_Document.save();`, confirm)
        const closed = await read<boolean>(session, `${itemGuard(id)}return await eda.dmt_EditorControl.closeDocument(${encoded(tab)});`)
        if (!closed) throw new Error('库编辑标签未关闭。')
      }
      await compareSymbolGeometry(session)
      await compareFootprintGeometry(session)
      ids.device = await mutate<string>(session, 'create_device', `return await eda.lib_Device.create(lib,${encoded(definitions.device.title)},[],
{symbol:{uuid:${encoded(ids.symbol)},libraryUuid:lib},footprint:{uuid:${encoded(ids.footprint)},libraryUuid:lib}},
${encoded(typeof definitions.device.description === 'string' ? definitions.device.description : '')},${encoded(properties)});`, localId)
      await flush()
    })
    await withEasyedaLibraryCopy(libraryPath, async session => {
      if (session.id === receipt.writerSession) throw new Error('没有获得独立的新库会话。')
      receipt.readerSession = session.id
      await attachLibraryCopy(session, guard, signal)
      for (const domain of ['symbol', 'footprint'] as const) {
        const id = ids[domain]!
        const title = definitions[domain].title
        const api = domain === 'symbol' ? 'eda.lib_Symbol' : 'eda.lib_Footprint'
        const observed = await read<string>(session, `const exact=${search(domain, title)}.filter(x=>x.name===${encoded(title)});
if(exact.length!==1||exact[0].uuid!==${encoded(id)}||(exact[0].libraryUuid&&exact[0].libraryUuid!==lib))throw Error('库副本按名查找不匹配');
return await ${api}.getDocumentSource(${encoded(id)},lib);`)
        if (typeof observed === 'string') await writeFile(join(artifact, `${domain}-reopened.easyeda`), observed, { flag: 'wx' })
        reopened[domain] = drawingEvidence(observed, id, domain, expected[domain])
      }
      await compareSymbolGeometry(session)
      await compareFootprintGeometry(session)
      receipt.nativeSymbolGeometryVerified = true
      receipt.nativeFootprintGeometryVerified = true
      const confirmed = await read<{ association: boolean; property?: { otherProperty?: Record<string, unknown> } }>(session, `const rows=${search('device', definitions.device.title)}.filter(x=>x.name===${encoded(definitions.device.title)});
const [hit]=rows;const device=await eda.lib_Device.get(${encoded(ids.device)},lib);
return {association:rows.length===1&&hit.uuid===${encoded(ids.device)}&&hit.libraryUuid===lib&&device?.uuid===hit.uuid&&device.name===hit.name&&
hit.symbol?.uuid===${encoded(ids.symbol)}&&hit.footprint?.uuid===${encoded(ids.footprint)}&&hit.symbol.libraryUuid===lib&&hit.footprint.libraryUuid===lib&&
device.association?.symbol?.uuid===hit.symbol.uuid&&device.association?.footprint?.uuid===hit.footprint.uuid,property:device?.property};`)
      if (!confirmed.association) throw new Error('独立库会话的器件及依赖回读不匹配。')
      const stored = confirmed.property?.otherProperty
      if (!stored || !fieldMatches({ ...otherProperty, Manufacturer, 'Manufacturer Part': manufacturerId, 'Add into BOM': bom, 'Convert to PCB': pcb }, stored)) {
        throw new Error('独立库会话的原厂、资料或器件扩展属性与草案不符。')
      }
    })
    receipt.libraryRevision = sha256(await readFile(libraryPath))
    if (receipt.libraryRevision === receipt.seedRevision) throw new Error('库副本文件没有落盘变化。')
    receipt.status = 'persisted_on_library_copy'
    receipt.persistedVerified = true
  } catch (error) {
    receipt.status = receipt.edaWriteAttempted ? 'library_copy_reconcile_required' : 'library_copy_not_written'
    receipt.error = error instanceof Error ? error.message : String(error)
  }
  try {
    await flush()
  } catch (error) {
    receipt.status = receipt.edaWriteAttempted ? 'library_copy_reconcile_required' : 'library_copy_not_written'
    receipt.persistedVerified = false
    receipt.error = `${receipt.error ? `${receipt.error}；` : ''}库发布回执无法落盘：${String(error)}`
  }
  return receipt
}

export async function importLibraryDeviceCopy(template: Buffer, archive: Buffer, type: 'elibz' | 'elibz2', name: string, artifact: string, signal?: AbortSignal) {
  const { libraryUuid, libraryPath } = await libraryCopyDestination()
  const guard = libraryGuard(libraryUuid)
  const evidencePath = join(artifact, 'native-import.json')
  type Kind = 'devices' | 'symbols' | 'footprints'
  type LibraryItem = { uuid: string; title: string }
  type LibraryContents = Record<Kind, LibraryItem[]>
  type ImportResult = Record<Kind, Item[]> & { libraryUuid: string; mode: string }
  const kinds = ['devices', 'symbols', 'footprints'] as const
  const itemName = { devices: 'device', symbols: 'symbol', footprints: 'footprint' } as const
  const receipt = { libraryUuid, libraryPath, name, seedRevision: sha256(template), archiveSha256: sha256(archive),
    writerSession: '', readerSession: '', status: 'candidate_prepared', edaWriteAttempted: false, persistedVerified: false,
    nativeNumberMappingVerified: false, manufacturingVerified: false, error: '', libraryRevision: '', ids: {} as Partial<Record<Kind, string>> }
  const flush = (exclusive = false) => writeFile(evidencePath, JSON.stringify(receipt, null, 2), exclusive ? { flag: 'wx' } : undefined)
  await flush(true)
  const source = `const file=new File([Uint8Array.from(atob(${encoded(archive.toString('base64'))}),ch=>ch.charCodeAt(0))],${encoded(`device.${type}`)},{type:'application/zip'});`
  const read = <T>(session: Session, code: string, timeout?: number) => {
    signal?.throwIfAborted()
    return session.invoke<T>(guard + code, timeout)
  }
  try {
    signal?.throwIfAborted()
    await writeFile(libraryPath, template, { flag: 'wx' })
    const titles = await withEasyedaLibraryCopy(libraryPath, async session => {
      receipt.writerSession = session.id
      await attachLibraryCopy(session, guard, signal)
      const contents = await read<LibraryContents>(session, `${source}const data=await eda.sys_FileManager.extractLibInfo(file);
if(!data||Object.keys(data).some(key=>!['devices','symbols','footprints'].includes(key)&&Array.isArray(data[key])&&data[key].length))throw Error('包内含超出单器件范围的其它条目');
return Object.fromEntries(['devices','symbols','footprints'].map(key=>[key,data[key]?.map(item=>({uuid:item.uuid,title:item.title}))]));`)
      if (!contents || !kinds.every(key => contents[key]?.length === 1 && contents[key][0].title?.trim() && contents[key][0].uuid) ||
          contents.devices[0].title !== name) throw new Error('交换包必须只有指定器件及各一个符号和封装。')
      const titles = Object.fromEntries(kinds.map(kind => [kind, contents[kind][0].title])) as Record<Kind, string>
      for (const kind of kinds) {
        const found = await read<Item[]>(session, `return ${search(itemName[kind], titles[kind])};`)
        if (!Array.isArray(found) || found.length >= 30 || found.some(item => item.name.trim().toLowerCase() === titles[kind].trim().toLowerCase())) {
          throw new Error(`模板中存在可能被更新的 ${itemName[kind]} 同名项，或检索结果不完整。`)
        }
      }
      signal?.throwIfAborted()
      receipt.edaWriteAttempted = true
      await flush()
      const imported = await read<ImportResult>(session, `${source}return await eda.sys_FileManager.importLibrary(lib,file);`, 52_000)
      if (imported?.libraryUuid !== libraryUuid || imported.mode !== 'create' || !kinds.every(kind =>
        imported[kind]?.length === 1 && imported[kind][0].name === titles[kind] && /^[a-f0-9]{32}$/.test(imported[kind][0].uuid))) {
        throw new Error('导入未回执三项预期新增库件；请先核对隔离副本。')
      }
      for (const kind of kinds) receipt.ids[kind] = imported[kind][0].uuid
      await flush()
      return titles
    })
    await withEasyedaLibraryCopy(libraryPath, async session => {
      if (session.id === receipt.writerSession) throw new Error('没有获得独立的新库会话。')
      receipt.readerSession = session.id
      await attachLibraryCopy(session, guard, signal)
      const out = await read<boolean>(session, `const refs=${encoded(receipt.ids)};
const device=${search('device', titles.devices)}.filter(x=>x.name===${encoded(titles.devices)});
const symbol=${search('symbol', titles.symbols)}.filter(x=>x.name===${encoded(titles.symbols)});
const footprint=${search('footprint', titles.footprints)}.filter(x=>x.name===${encoded(titles.footprints)});
if(device.length!==1||symbol.length!==1||footprint.length!==1)return false;
if(device[0].uuid!==refs.devices||symbol[0].uuid!==refs.symbols||footprint[0].uuid!==refs.footprints||device[0].libraryUuid!==lib||
   device[0].symbol?.uuid!==refs.symbols||device[0].footprint?.uuid!==refs.footprints||
   device[0].symbol.libraryUuid!==lib||device[0].footprint.libraryUuid!==lib)return false;
const [symbolItem,pcb]=await Promise.all([eda.lib_Symbol.get(refs.symbols,lib),eda.lib_Footprint.getGeometry(refs.footprints,lib)]);
if(pcb?.uuid!==refs.footprints||!pcb.pads?.length||!symbolItem?.subPartNames?.length||symbolItem.subPartNames.length>128)return false;
const padNumbers=new Set(pcb.pads.map(p=>p.padNumber?.trim()).filter(Boolean));
const seen=new Set();let count=0;
for(const subPart of symbolItem.subPartNames){
 const sch=await eda.lib_Symbol.getGeometry(refs.symbols,lib,subPart);
 if(sch?.uuid!==refs.symbols||!Array.isArray(sch.pins))return false;
 for(const pin of sch.pins){
  count++;if(count>2048||typeof pin.pinNumber!=='string')return false;
  for(const number of pin.pinNumber.split(',').map(x=>x.trim())){if(!padNumbers.has(number))return false;seen.add(number);}
 }
}
return count>0&&seen.size===padNumbers.size;`)
      if (!out) throw new Error('独立会话未能核对导入器件、依赖及引脚编号映射。')
      receipt.nativeNumberMappingVerified = true
    })
    receipt.libraryRevision = sha256(await readFile(libraryPath))
    if (receipt.libraryRevision === receipt.seedRevision) throw new Error('导入后库副本没有落盘变化。')
    receipt.status = 'persisted_import_on_library_copy'
    receipt.persistedVerified = true
  } catch (error) {
    receipt.status = receipt.edaWriteAttempted ? 'library_copy_reconcile_required' : 'library_copy_not_written'
    receipt.error = error instanceof Error ? error.message : String(error)
  }
  try {
    await flush()
  } catch (error) {
    receipt.status = receipt.edaWriteAttempted ? 'library_copy_reconcile_required' : 'library_copy_not_written'
    receipt.persistedVerified = false
    receipt.error = `${receipt.error ? `${receipt.error}；` : ''}库导入回执无法落盘：${String(error)}`
  }
  return receipt
}
