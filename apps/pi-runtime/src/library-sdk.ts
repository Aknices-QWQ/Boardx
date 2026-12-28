// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { invokeEasyedaCli, validateEasyedaSourceFile } from './easyeda-cli.js'
import { importLibraryDeviceCopy, publishLibraryCopy } from './library-publish.js'
import { executePython, resolveBundledPythonPath } from './python-runtime.js'

const text = Type.String({ minLength: 1, maxLength: 256, pattern: '\\S' })
const path = Type.String({ minLength: 1, maxLength: 512 })
const kind = Type.Union([Type.Literal('symbol'), Type.Literal('footprint'), Type.Literal('device')])
const search = Type.Object({ action: Type.Literal('search'), kind, libraryUuid: Type.Optional(text), query: text,
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })), page: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }, { additionalProperties: false })
const get = Type.Object({ action: Type.Literal('get'), kind, libraryUuid: text, uuid: text,
  source: Type.Optional(Type.Boolean()) }, { additionalProperties: false })
const verifyDevice = Type.Object({ action: Type.Literal('verify_device'), libraryUuid: text, uuid: text, name: text }, { additionalProperties: false })
const elibDependencies = Type.Object({ action: Type.Literal('elib_dependencies'), inputPath: path,
  kind: Type.Union([Type.Literal('symbol'), Type.Literal('footprint')]), uuid: Type.String({ pattern: '^[a-f0-9]{32}$' }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })) }, { additionalProperties: false })
const projectUsage = Type.Object({ ...elibDependencies.properties, action: Type.Literal('project_usage'),
  manifestPath: path, libraryUuid: Type.String({ minLength: 1, maxLength: 256 }) }, { additionalProperties: false })
const exportDevice = Type.Object({ action: Type.Literal('export_device'), libraryUuid: text, uuid: text, name: text,
  fileType: Type.Optional(Type.Union([Type.Literal('elibz'), Type.Literal('elibz2')])) }, { additionalProperties: false })
const list = Type.Object({ action: Type.Literal('libraries') }, { additionalProperties: false })
const local = Type.Object({ action: Type.Union([Type.Literal('validate'), Type.Literal('preview'), Type.Literal('compile')]),
  inputPath: path }, { additionalProperties: false })
const inspect = Type.Object({ action: Type.Literal('inspect'), inputPath: path, uuid: Type.Optional(text),
  recordType: Type.Optional(Type.String({ pattern: '^[A-Z][A-Z0-9_]{0,47}$' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 40 })), offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 100000 })) }, { additionalProperties: false })
const coordinate = Type.Tuple([Type.Number({ minimum: -1e9, maximum: 1e9 }), Type.Number({ minimum: -1e9, maximum: 1e9 })])
const embed = Type.Object({ action: Type.Literal('embed'), inputPath: path, sheetPath: path,
  at: Type.Optional(coordinate), unitsAt: Type.Optional(Type.Record(text, coordinate, { minProperties: 1, maxProperties: 128 })),
  designator: Type.String({ pattern: '^[A-Za-z]+[1-9][0-9]*$', maxLength: 40 }) }, { additionalProperties: false })
const projectCopy = Type.Object({ ...embed.properties, action: Type.Literal('project_copy'), manifestPath: path }, { additionalProperties: false })
const publishCopy = Type.Object({ action: Type.Literal('publish_copy'), inputPath: path, templateLibraryPath: path }, { additionalProperties: false })
const importDeviceCopy = Type.Object({ action: Type.Literal('import_device_copy'), inputPath: path, templateLibraryPath: path, name: text }, { additionalProperties: false })
const patch = Type.Object({ action: Type.Literal('patch'), inputPath: path, patchPath: path }, { additionalProperties: false })
const catalogId = Type.String({ pattern: '^[a-f0-9]{16}$' })
const catalogRevision = Type.Integer({ minimum: 1, maximum: 1_000_000_000 })
const catalogList = Type.Object({ action: Type.Literal('catalog_list'), query: Type.Optional(Type.String({ maxLength: 256 })),
  archived: Type.Optional(Type.Boolean()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000 })) }, { additionalProperties: false })
const catalogSave = Type.Object({ action: Type.Literal('catalog_save'), inputPath: path, expectedRevision: Type.Optional(catalogRevision) }, { additionalProperties: false })
const catalogGet = Type.Object({ action: Type.Literal('catalog_get'), id: catalogId, revision: Type.Optional(catalogRevision) }, { additionalProperties: false })
const catalogClone = Type.Object({ action: Type.Literal('catalog_clone'), id: catalogId, revision: catalogRevision,
  name: text, partNumber: text }, { additionalProperties: false })
const catalogArchive = Type.Object({ action: Type.Literal('catalog_archive'), id: catalogId, revision: catalogRevision,
  archived: Type.Boolean() }, { additionalProperties: false })
const catalogActions = Type.Union([catalogList, catalogSave, catalogGet, catalogClone, catalogArchive])
const parameters = Type.Union([list, search, get, verifyDevice, elibDependencies, projectUsage, exportDevice, local, inspect, embed, projectCopy, publishCopy, importDeviceCopy, patch, catalogActions])

const sourceExtensions = ['.esym', '.efoo', '.edev', '.esch2', '.easyeda']
const artifactFiles = /^(?:symbol(?:-\d+\.svg|\.esym)|footprint\.(?:svg|efoo)|device\.edev|library\.easyeda|candidate\.(?:esch2|easyeda)|(?:report|draft)\.json)$/

function inside(root: string, file: string) {
  const ref = relative(root, file)
  return ref !== '' && ref !== '..' && !ref.startsWith(`..${sep}`) && !isAbsolute(ref)
}

async function readBounded(file: string, limit: number) {
  const handle = await open(file, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > limit) throw new Error(`文件不可读或超过 ${limit} 字节。`)
    const buffer = Buffer.alloc(info.size + 1)
    let used = 0
    while (used < buffer.length) {
      const result = await handle.read(buffer, used, buffer.length - used, null)
      if (result.bytesRead === 0) break
      used += result.bytesRead
    }
    if (used !== info.size) throw new Error('文件在读取期间改变了大小。')
    return buffer.subarray(0, used)
  } finally {
    await handle.close()
  }
}

async function readWorkspace(root: string, requested: string, extensions: string[], limit: number) {
  const file = resolve(root, requested)
  if (isAbsolute(requested) || !inside(root, file) || !extensions.includes(extname(file).toLowerCase())) {
    throw new Error('请指定工作区内相对路径及受支持的文件扩展名。')
  }
  const physical = await realpath(file)
  if (!inside(root, physical) || !extensions.includes(extname(physical).toLowerCase())) throw new Error('文件实际路径不在工作区或类型不匹配。')
  return readBounded(physical, limit)
}

async function readLibraryTemplate(root: string, requested: string) {
  const file = resolve(root, requested)
  if (isAbsolute(requested) || !inside(root, file) || extname(file).toLowerCase() !== '.elib' || await realpath(file) !== file) {
    throw new Error('请选择工作区内真实的 .elib 副本。')
  }
  const assertClosedSnapshot = async () => {
    for (const suffix of ['-journal', '-wal', '-shm']) {
      const transaction = await lstat(file + suffix).catch(error => { if (error?.code !== 'ENOENT') throw error })
      if (transaction) throw new Error('库模板含事务文件。请关闭库后重新制作独立副本。')
    }
    const info = await lstat(file)
    return [info.size, info.mtimeMs, info.ctimeMs, info.ino]
  }
  const before = await assertClosedSnapshot()
  const seed = await readBounded(file, 32_000_000)
  const after = await assertClosedSnapshot()
  if (before.some((value, index) => value !== after[index]) ||
      seed.subarray(0, 16).toString('ascii') !== 'SQLite format 3\0' || seed[18] !== 1 || seed[19] !== 1) {
    throw new Error('库模板已变化、不可独立复制，或不是关闭后的 SQLite 格式 .elib。')
  }
  return seed
}

async function artifactDirectory(root: string) {
  let parent = root
  for (const name of ['artifacts', 'library']) {
    const child = join(parent, name)
    await mkdir(child).catch(error => { if (error?.code !== 'EEXIST') throw error })
    const actual = await realpath(child)
    if (!inside(root, actual)) throw new Error('器件库工件目录实际路径不在工作区。')
    parent = actual
  }
  return mkdtemp(join(parent, 'candidate-'))
}

async function catalogPath(root: string) {
  const directory = join(root, '.boardx')
  await mkdir(directory).catch(error => { if (error?.code !== 'EEXIST') throw error })
  const actual = await realpath(directory)
  if (!inside(root, actual)) throw new Error('本地库目录必须在工作区内。')
  const database = join(actual, 'library-sdk.sqlite')
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const metadata = await lstat(database + suffix).catch(error => { if (error?.code !== 'ENOENT') throw error })
    if (metadata && !metadata.isFile()) throw new Error('本地库数据库或事务文件不是普通文件。')
  }
  return database
}

const projectDirectories = new Map([['sch', new Set(['.esch2', '.ecfg', '.evar'])], ['pcb', new Set(['.epcb2'])], ['panel', new Set(['.epan2'])]])

async function readProjectSnapshot(root: string, manifestPath: string, signal?: AbortSignal) {
  const manifest = resolve(root, manifestPath)
  const source = dirname(manifest)
  if (isAbsolute(manifestPath) || !inside(root, manifest) ||
      extname(manifest).toLowerCase() !== '.eprj3' || basename(manifest, extname(manifest)) !== basename(source) ||
      await realpath(manifest) !== manifest) {
    throw new Error('请选择工作区内真实的 .eprj3 工程清单。')
  }
  const files = new Map<string, Buffer>()
  let bytes = 0
  const add = async (parts: string[]) => {
    signal?.throwIfAborted()
    const file = join(source, ...parts)
    const stat = await lstat(file)
    if (!stat.isFile() || await realpath(file) !== file || stat.size > 8_000_000 || bytes + stat.size > 32_000_000 || files.size >= 256) {
      throw new Error('试验工程含重定向、非普通文件或超出复制上限。')
    }
    const data = await readBounded(file, Math.min(32_000_000 - bytes, 8_000_000))
    bytes += data.length
    files.set(parts.join('/'), data)
  }
  const visit = async (parts: string[], extensions: ReadonlySet<string>) => {
    const directory = join(source, ...parts)
    const identity = await lstat(directory).catch(error => {
      if (error?.code === 'ENOENT' && parts.length === 1) return undefined
      throw error
    })
    if (!identity) return
    if (!identity.isDirectory() || await realpath(directory) !== directory) throw new Error('工程目录已重定向。')
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      signal?.throwIfAborted()
      const child = [...parts, entry.name]
      if (entry.isDirectory() && parts[0] === 'sch' && parts.length === 1) await visit(child, extensions)
      else if (extensions.has(extname(entry.name).toLowerCase())) await add(child)
      else if (!entry.isFile()) throw new Error('发现不支持的工程目录或重定向。')
    }
  }
  await add([basename(manifest)])
  const metadata = JSON.parse(files.get(basename(manifest))!.toString('utf8').replace(/^\uFEFF/, ''))
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('工程清单不是嘉立创文件夹工程对象。')
  for (const [name, extensions] of projectDirectories) await visit([name], extensions)
  return { files, name: basename(source), manifest: basename(manifest) }
}

async function readProject(root: string, manifestPath: string, sheetPath: string, signal?: AbortSignal) {
  const source = dirname(resolve(root, manifestPath))
  const sheet = resolve(root, sheetPath)
  if (isAbsolute(sheetPath) || !inside(root, sheet) || !inside(source, sheet) || await realpath(sheet) !== sheet) {
    throw new Error('请选择工作区内指定工程的真实原理图页。')
  }
  const snapshot = await readProjectSnapshot(root, manifestPath, signal)
  const sheetKey = relative(source, sheet).replaceAll('\\', '/')
  if (!sheetKey.startsWith('sch/') || !sheetKey.endsWith('.esch2') || !snapshot.files.has(sheetKey)) throw new Error('目标页不在指定项目的 sch 目录。')
  return { ...snapshot, sheetKey }
}

type ProjectSnapshot = Awaited<ReturnType<typeof readProjectSnapshot>>

async function writeProjectSnapshot(directory: string, project: ProjectSnapshot, signal?: AbortSignal) {
  const target = join(directory, project.name)
  await mkdir(target)
  for (const [key, data] of project.files) {
    signal?.throwIfAborted()
    const file = join(target, ...key.split('/'))
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, data, { flag: 'wx' })
  }
  return join(target, project.manifest)
}

type LiveRequest = Static<typeof list> | Static<typeof search> | Static<typeof get> | Static<typeof verifyDevice> | Static<typeof exportDevice>

const exactNativeDevice = `
  const scoped=(library)=>library==null||library===''||library===input.libraryUuid;
  const results=await eda.lib_Device.search(input.name,input.libraryUuid,undefined,undefined,30,1);
  if(!Array.isArray(results))throw Error('库 API 未返回器件搜索列表');
  const exact=results.filter(o=>o.name===input.name&&o.uuid===input.uuid&&o.libraryUuid===input.libraryUuid);
  if(exact.length!==1)throw Error('未在指定库的搜索页中唯一找到名称和 UUID 均匹配的器件');
  const item=exact[0];
  const device=await eda.lib_Device.get(input.uuid,input.libraryUuid);
  if(device?.uuid!==input.uuid||device.name!==input.name||!scoped(device.libraryUuid))throw Error('器件 UUID 读回不匹配');`

const nativeDeviceReadbackScript = String.raw`
  const refs=[['symbol',eda.lib_Symbol,item.symbol,device.association?.symbol],['footprint',eda.lib_Footprint,item.footprint,device.association?.footprint]];
  const dependencies={};
  for(const [kind,api,hit,ref] of refs){
    if(!hit?.uuid||!hit.libraryUuid||!hit.name||hit.uuid!==ref?.uuid||
        (ref.libraryUuid&&ref.libraryUuid!==hit.libraryUuid))throw Error('器件依赖缺少明确库身份，或搜索与 UUID 读回不一致：'+kind);
    const metadata=await api.get(hit.uuid,hit.libraryUuid);
    if(metadata?.uuid!==hit.uuid||metadata.name!==hit.name||
        (metadata.libraryUuid&&metadata.libraryUuid!==hit.libraryUuid))throw Error('无法按库与 UUID 读回器件依赖：'+kind);
    const source=await api.getDocumentSource(hit.uuid,hit.libraryUuid);
    if(typeof source!=='string'||!source.length||source.length>600_000)throw Error('器件依赖源码无法读取或超出上限：'+kind);
    const first=source.trimStart().split('\n',1)[0].replace(/\|\s*$/,'');
    const bar=first.indexOf('||');
    if(bar<0||JSON.parse(first.slice(0,bar)).type!=='DOCHEAD')throw Error('器件依赖源码没有文档头：'+kind);
    const head=JSON.parse(first.slice(bar+2));
    if(head.uuid!==hit.uuid||head.docType!==kind.toUpperCase())throw Error('器件依赖源码文档身份不匹配：'+kind);
    const found={uuid:hit.uuid,libraryUuid:hit.libraryUuid,name:hit.name,source};
    if(kind==='symbol'){
      const units=metadata.subPartNames;
      if(!Array.isArray(units)||!units.length||units.length>128||new Set(units).size!==units.length)throw Error('符号子单元未明确');
      const geometry=[];
      let total=0;
      for(const unit of units){
        const g=await api.getGeometry(hit.uuid,hit.libraryUuid,unit);
        if(g?.uuid!==hit.uuid||!Array.isArray(g.pins))throw Error('符号子单元几何无法读取：'+unit);
        total+=g.pins.length;
        if(total>2048)throw Error('符号引脚超过读取上限');
        geometry.push({unit,pins:g.pins.map(p=>({pinId:p.pinId,pinNumber:p.pinNumber}))});
      }
      dependencies.symbol={...found,geometry};
    }else{
      const g=await api.getGeometry(hit.uuid,hit.libraryUuid);
      if(g?.uuid!==hit.uuid||!Array.isArray(g.pads)||g.pads.length>2048)throw Error('封装几何无法读取或超出上限');
      dependencies.footprint={...found,pads:g.pads.map(p=>({padId:p.padId,padNumber:p.padNumber}))};
    }
  }
  result={device:{uuid:item.uuid,libraryUuid:input.libraryUuid,name:item.name},dependencies};`

type NativeDependency = { uuid: string; libraryUuid: string; name: string; source: string }
type NativeDeviceReadback = {
  device: Omit<NativeDependency, 'source'>
  dependencies: {
    symbol: NativeDependency & { geometry: { unit: string; pins: { pinId: string; pinNumber?: string }[] }[] }
    footprint: NativeDependency & { pads: { padId: string; padNumber?: string }[] }
  }
}

function verifyNativeMapping(result: NativeDeviceReadback) {
  const { symbol, footprint } = result.dependencies
  const available = new Map<string, string[]>()
  const unnumberedPads: string[] = []
  const allPadIds = new Set<string>()
  for (const { padId, padNumber } of footprint.pads) {
    if (!padId || allPadIds.has(padId)) throw new Error('焊盘图元身份不明确。')
    allPadIds.add(padId)
    const number = padNumber?.trim()
    if (!number) {
      unnumberedPads.push(padId)
      continue
    }
    const group = available.get(number) ?? []
    group.push(padId)
    available.set(number, group)
  }
  const matched = new Set<string>()
  let links = 0
  const unmappedPins: { unit: string; pinId: string; numbers: string[] }[] = []
  const mappings = symbol.geometry.flatMap(({ unit, pins }) => {
    const pinIds = new Set<string>()
    return pins.map(({ pinId, pinNumber }) => {
      if (!pinId || pinIds.has(pinId)) throw new Error('符号子单元的引脚图元身份不明确。')
      pinIds.add(pinId)
      const numbers = (pinNumber ?? '').split(',').map(number => number.trim())
      if (numbers.some(number => !available.has(number))) unmappedPins.push({ unit, pinId, numbers })
      const padIds = [...new Set(numbers.flatMap(number => available.get(number) ?? []))]
      links += padIds.length
      if (links > 20_000) throw new Error('引脚至焊盘的关联数量超过读取上限。')
      padIds.forEach(id => matched.add(id))
      return { unit, pinId, numbers, padIds }
    })
  })
  const unmatchedNumberedPads = [...available.values()].flat().filter(id => !matched.has(id))
  const summarize = ({ uuid, libraryUuid, name, source }: NativeDependency) => ({
    uuid, libraryUuid, name, sourceRevision: createHash('sha256').update(source).digest('hex'),
  })
  const passed = mappings.length > 0 && unmappedPins.length === 0 && unmatchedNumberedPads.length === 0
  return {
    status: passed ? 'native_number_mapping_read' : 'native_number_mapping_incomplete',
    passed, verification: 'current_native_geometry_and_number_mapping', persistedVerified: false, manufacturingVerified: false,
    device: result.device, symbol: summarize(symbol), footprint: summarize(footprint), mappings, unmappedPins, unmatchedNumberedPads, unnumberedPads,
  }
}

function libraryQuery(request: LiveRequest, projectUuid: string) {
  return `
const input=${JSON.stringify(request).replace(/[\u0080-\uffff]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))};
const verify=async()=>{
  if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==${JSON.stringify(projectUuid)}) throw Error('库查询的工程身份已变化');
};
await verify();
const lib=eda.lib_LibrariesList;
const api={symbol:eda.lib_Symbol,footprint:eda.lib_Footprint,device:eda.lib_Device}[input.kind];
let result;
if(input.action==='libraries'){
  const [project,personal,system,favorite]=await Promise.all([lib.getProjectLibraryUuid(),lib.getPersonalLibraryUuid(),lib.getSystemLibraryUuid(),lib.getFavoriteLibraryUuid()]);
  result={project,personal,system,favorite,libraryTypes:await lib.getAllLibrariesList()};
}else if(input.action==='search'){
  const page=[input.limit??10,input.page??1];
  const items=input.kind==='footprint'
    ?await api.search(input.query,input.libraryUuid,undefined,...page)
    :await api.search(input.query,input.libraryUuid,undefined,undefined,...page);
  if(!Array.isArray(items))throw Error('库 API 未返回搜索列表');
  result={items:items.slice(0,input.limit??10).map(o=>({uuid:o.uuid,libraryUuid:o.libraryUuid,name:o.name,description:o.description,
    symbolUuid:o.symbolUuid,footprintUuid:o.footprintUuid,manufacturer:o.manufacturer,
    partNumber:o.otherProperty?.['Manufacturer Part']??o.manufacturerId,supplierPart:o.otherProperty?.['Supplier Part']??o.supplierId})),
    status:items.length?'matches':'no_results_in_this_scope'};
}else if(input.action==='verify_device'){
  ${exactNativeDevice}
  ${nativeDeviceReadbackScript}
}else if(input.action==='export_device'){
  ${exactNativeDevice}
  const fileType=input.fileType??'elibz2';
  const file=await eda.sys_FileManager.getDeviceFileByDeviceUuid(input.uuid,input.libraryUuid,fileType);
  if(!file||!file.name.toLowerCase().endsWith('.'+fileType)||!file.size||file.size>2_000_000)throw Error('未得到受支持、非空且大小合格的器件包');
  const bytes=new Uint8Array(await file.arrayBuffer());
  if(bytes.length!==file.size)throw Error('器件包长度不一致');
  const chunks=[];
  for(let i=0;i<bytes.length;i+=32768)chunks.push(String.fromCharCode(...bytes.subarray(i,i+32768)));
  result={base64:btoa(chunks.join('')),size:bytes.length};
}else{
  const metadata=await api.get(input.uuid,input.libraryUuid);
  if(!metadata){result={status:'unavailable'};}
  else if(input.kind==='device'){
    result={status:'read',metadata,sourceStatus:input.source?'unsupported_for_device':undefined};
  }else{
    const unitNames=input.kind==='symbol'&&metadata.subPartNames?.length?metadata.subPartNames:[undefined];
    const geometry=[];
    for(const unit of unitNames){
       try{const g=input.kind==='symbol'?await api.getGeometry(input.uuid,input.libraryUuid,unit):await api.getGeometry(input.uuid,input.libraryUuid);geometry.push({unit,data:g??null});}
      catch(error){geometry.push({unit,error:String(error)});}
    }
    const source=input.source?await api.getDocumentSource(input.uuid,input.libraryUuid):undefined;
    result={status:'read',metadata,geometry,source,
      sourceStatus:!input.source?undefined:typeof source==='string'&&source.length?'current_may_include_unsaved_changes':'unavailable'};
  }
}
await verify();
return result;
`
}

type RunnerResult = Record<string, unknown> & { ok: boolean; edaWriteAttempted: false; error?: string; files?: string[]; output?: string; issues?: unknown[] }

export function createLibrarySdkTool(workspace: string, projectUuid?: string, invoke = invokeEasyedaCli,
  validateNative = validateEasyedaSourceFile): ToolDefinition<typeof parameters> {
  return {
    name: 'library_sdk', label: '器件库 SDK', executionMode: 'sequential',
    description: '查询绑定的嘉立创库并核对器件依赖及引脚编号映射，管理 Boardx 本地版本库；校验、渲染、生成或修改隔离器件候选。发布和导入只写新建的半离线个人库副本。不写已有 EDA 库或工程。',
    promptSnippet: '制作器件时先通过 load_skills 加载 library-sdk；脚本生成 Boardx draft JSON，用 library_sdk validate、preview、compile 或 embed 返回证据。',
    parameters,
    async execute(_id, input, signal) {
      const reply = (details: unknown, isError = false) => ({ content: [{ type: 'text' as const, text: JSON.stringify(details) }], details, isError })
      let temporary: string | undefined
      let artifact: string | undefined
      let retained = false
      try {
        if (!Value.Check(parameters, input)) throw new Error('器件库请求无效。')
        signal?.throwIfAborted()
        const root = await realpath(workspace)
        if (input.action === 'import_device_copy') {
          const extension = extname(input.inputPath).toLowerCase()
          if (extension !== '.elibz' && extension !== '.elibz2') throw new Error('导入仅支持 .elibz 或 .elibz2 单器件包。')
          const [archive, seed] = await Promise.all([
            readWorkspace(root, input.inputPath, [extension], 2_000_000), readLibraryTemplate(root, input.templateLibraryPath),
          ])
          if (archive.length === 0) throw new Error('器件交换包为空。')
          artifact = await artifactDirectory(root)
          const imported = await importLibraryDeviceCopy(seed, archive, extension === '.elibz' ? 'elibz' : 'elibz2', input.name, artifact, signal)
          retained = true
          return reply({ ...imported, directory: relative(root, artifact) }, !imported.persistedVerified)
        }
        if (input.action === 'libraries' || input.action === 'search' || input.action === 'get' || input.action === 'verify_device' || input.action === 'export_device') {
          if (!projectUuid) throw new Error('搜索和读取实时库需要绑定嘉立创 EDA 工程。')
          if (input.action === 'verify_device') {
            const live = await invoke<NativeDeviceReadback>(libraryQuery(input, projectUuid), { projectUuid }, { verifiesProject: true })
            signal?.throwIfAborted()
            const checked = verifyNativeMapping(live)
            return reply({ ...checked, edaWriteAttempted: false }, !checked.passed)
          }
          const result = await invoke<Record<string, unknown>>(libraryQuery(input, projectUuid), { projectUuid }, { verifiesProject: true })
          signal?.throwIfAborted()
          if (input.action === 'export_device') {
            if (typeof result.base64 !== 'string' || typeof result.size !== 'number' || !Number.isSafeInteger(result.size) ||
                result.size < 1 || result.size > 2_000_000 || result.base64.length !== Math.ceil(result.size / 3) * 4) {
              throw new Error('器件包回执无效。')
            }
            const data = Buffer.from(result.base64, 'base64')
            if (data.toString('base64') !== result.base64) throw new Error('器件包数据损坏。')
            artifact = await artifactDirectory(root)
            const file = join(artifact, `device.${input.fileType ?? 'elibz2'}`)
            await writeFile(file, data, { flag: 'wx' })
            retained = true
            return reply({ status: 'native_device_export', libraryUuid: input.libraryUuid, uuid: input.uuid, name: input.name,
              filePath: relative(root, file), size: data.length, sha256: createHash('sha256').update(data).digest('hex'), edaWriteAttempted: false })
          }
          const { source, ...summary } = result
          if (typeof source === 'string' && source.length && input.action === 'get' && input.kind !== 'device') {
            artifact = await artifactDirectory(root)
            const file = join(artifact, input.kind === 'symbol' ? 'symbol.esym' : 'footprint.efoo')
            await writeFile(file, source, { flag: 'wx' })
            retained = true
            return reply({ ...summary, sourcePath: relative(root, file), sourceRevision: createHash('sha256').update(source).digest('hex'), edaWriteAttempted: false })
          }
          return reply({ ...summary, edaWriteAttempted: false })
        }
        const action = input.action
        const project = input.action === 'project_copy' ? await readProject(root, input.manifestPath, input.sheetPath, signal) : undefined
        temporary = await mkdtemp(join(tmpdir(), 'boardx-library-'))
        const resultPath = join(temporary, 'response.json')
        const args = ['-I', '-X', 'utf8', '-m', 'boardx.library', '--result', resultPath]
        const catalogRequest = Value.Check(catalogActions, input)
        if (catalogRequest) args.push('--catalog', await catalogPath(root))
        args.push(project ? 'embed' : action === 'publish_copy' ? 'compile' : action)
        if ('inputPath' in input) {
          const payload = join(temporary, 'input')
          const source = action === 'inspect' || action === 'patch'
          const snapshot = action === 'elib_dependencies' || action === 'project_usage' ? await readLibraryTemplate(root, input.inputPath)
            : await readWorkspace(root, input.inputPath, source ? sourceExtensions : ['.json'], source ? 8_000_000 : 2_000_000)
          await writeFile(payload, snapshot, { flag: 'wx' })
          args.push(payload)
        }
        if ('id' in input) args.push(input.id)
        if (['preview', 'compile', 'embed', 'project_copy', 'publish_copy', 'patch', 'catalog_get', 'catalog_clone'].includes(action)) {
          artifact = await artifactDirectory(root)
          args.push(artifact)
        }
        if (catalogRequest) {
          if ('revision' in input && input.revision !== undefined) args.push('--revision', String(input.revision))
          if (input.action === 'catalog_save' && input.expectedRevision !== undefined) args.push('--revision', String(input.expectedRevision))
          if (input.action === 'catalog_list') {
            if (input.archived) args.push('--archived')
            args.push(`--query=${input.query ?? ''}`, '--limit', String(input.limit ?? 20), '--offset', String(input.offset ?? 0))
          }
          if (input.action === 'catalog_archive') args.push(input.archived ? '--archived' : '--no-archived')
          if (input.action === 'catalog_clone') args.push(`--name=${input.name}`, `--part-number=${input.partNumber}`)
        }
        if (input.action === 'inspect') {
          if (input.uuid) args.push(`--uuid=${input.uuid}`)
          if (input.recordType) args.push(`--type=${input.recordType}`)
          args.push('--limit', String(input.limit ?? 20), '--offset', String(input.offset ?? 0))
        }
        if (input.action === 'elib_dependencies' || input.action === 'project_usage') {
          args.push('--kind', input.kind, '--uuid', input.uuid, '--limit', String(input.limit ?? 20))
        }
        if (input.action === 'project_usage') {
          const snapshot = await readProjectSnapshot(root, input.manifestPath, signal)
          const stable = await readProjectSnapshot(root, input.manifestPath, signal)
          if (stable.files.size !== snapshot.files.size || [...snapshot.files].some(([key, data]) => !stable.files.get(key)?.equals(data))) {
            throw new Error('源工程在准备占用检查期间发生变化。')
          }
          const staging = await mkdtemp(join(temporary, 'project-'))
          const manifest = await writeProjectSnapshot(staging, snapshot, signal)
          args.push('--manifest', manifest, `--library-uuid=${input.libraryUuid}`)
        }
        if (input.action === 'embed' || input.action === 'project_copy') {
          if (Boolean(input.at) === Boolean(input.unitsAt)) throw new Error('放置需提供 at 或 unitsAt 中的一个。')
          const sheet = join(temporary, 'baseline.esch2')
          const baseline = project ? project.files.get(project.sheetKey)! : await readWorkspace(root, input.sheetPath, ['.esch2'], 8_000_000)
          await writeFile(sheet, baseline, { flag: 'wx' })
          args.push('--sheet', sheet, '--designator', input.designator)
          if (input.at) args.push('--at', ...input.at.map(String))
          else args.push('--units-at', JSON.stringify(input.unitsAt))
        }
        if (action === 'patch') {
          const edits = join(temporary, 'patch.json')
          await writeFile(edits, await readWorkspace(root, input.patchPath, ['.json'], 150_000), { flag: 'wx' })
          args.push('--patch', edits)
        }
        const run = await executePython(resolveBundledPythonPath(), args, temporary, temporary,
          { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: temporary, TMP: temporary }, 35_000, signal)
        signal?.throwIfAborted()
        if (run.timedOut) throw new Error('器件库 SDK 本地运行超时。')
        const result = JSON.parse((await readBounded(resultPath, 2_000_000)).toString('utf8')) as RunnerResult
        if (!result.ok || run.exitCode !== 0 || result.edaWriteAttempted !== false) throw new Error(result.error ?? '器件库 SDK 未返回有效结果。')
        const output = result.files ?? (result.output ? [result.output] : [])
        if (!Array.isArray(output) || output.some(name => typeof name !== 'string' || !artifactFiles.test(name))) throw new Error('无效器件库工件名称。')
        let nativeFormat: Awaited<ReturnType<typeof validateEasyedaSourceFile>> | { status: 'unavailable'; error: string } | undefined
        let copiedManifest: string | undefined
        let nativePublication: Awaited<ReturnType<typeof publishLibraryCopy>> | undefined
        if (artifact && output.length) {
          const stream = output.find(file => /^(library\.easyeda|candidate\.(esch2|easyeda))$/.test(file))
          if (stream) {
            nativeFormat = await validateNative(join(artifact, stream)).catch(error => ({ status: 'unavailable' as const, error: String(error) }))
            signal?.throwIfAborted()
          }
          if (project && nativeFormat?.status === 'format_valid') {
            if (input.action !== 'project_copy') throw new Error('副本请求类型错误。')
            const stable = await readProject(root, input.manifestPath, input.sheetPath, signal)
            if (stable.files.size !== project.files.size || [...project.files].some(([key, content]) => !stable.files.get(key)?.equals(content))) {
              throw new Error('源工程在准备副本期间发生变化；没有复制候选。')
            }
            project.files.set(project.sheetKey, await readBounded(join(artifact, 'candidate.esch2'), 8_000_000))
            copiedManifest = relative(root, await writeProjectSnapshot(artifact, project, signal))
          }
          await writeFile(join(artifact, 'report.json'), JSON.stringify({ ...result, nativeFormat, copiedManifest }, null, 2), { flag: 'wx' })
          retained = true
          if (input.action === 'publish_copy' && nativeFormat?.status === 'format_valid') {
            const seed = await readLibraryTemplate(root, input.templateLibraryPath)
            const [symbol, footprint, device] = await Promise.all(['symbol.esym', 'footprint.efoo', 'device.edev'].map(async file =>
              (await readBounded(join(artifact!, file), 900_000)).toString('utf8'),
            ))
            nativePublication = await publishLibraryCopy(seed, { symbol, footprint, device }, artifact, signal)
          }
        }
        const issues = result.issues ?? []
        const directory = retained && artifact ? relative(root, artifact) : undefined
        return reply({ ...result, ...(copiedManifest && { status: 'isolated_project_copy', copiedManifest }),
          ...(nativePublication && { status: nativePublication.status, edaWriteAttempted: nativePublication.edaWriteAttempted, nativePublication }),
          issues: issues.slice(0, 30), issueCount: issues.length, directory, nativeFormat },
          (result.passed === false && action !== 'preview') || nativeFormat?.status === 'format_invalid' || Boolean(project && !copiedManifest) ||
          (action === 'publish_copy' && nativePublication?.persistedVerified !== true))
      } catch (error) {
        return reply({ error: error instanceof Error ? error.message : String(error), edaWriteAttempted: false }, true)
      } finally {
        if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => undefined)
        if (artifact && !retained) await rm(artifact, { recursive: true, force: true }).catch(() => undefined)
      }
    },
  }
}
