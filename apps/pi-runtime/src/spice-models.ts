// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { lstat, readFile, readdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DesignStore, digest } from './design-store.js'
import { downloadPublicFile } from './design-resources.js'

const maxBytes = 1024 * 1024
const modelFile = /\.(?:spice|sp|lib|cir|mod|model|sub|ckt|inc)$/i
const terminals: Record<string, string[]> = {
  D: ['A', 'K'], NPN: ['C', 'B', 'E'], PNP: ['C', 'B', 'E'],
  NMOS: ['D', 'G', 'S', 'B'], PMOS: ['D', 'G', 'S', 'B'], NJF: ['D', 'G', 'S'], PJF: ['D', 'G', 'S'],
}

// Only declarative SPICE cards belong in the temporary deck. Library files
// must be self-contained, including any nested subcircuits they reference.
export function checkCards(text: string, library = false) {
  const allowed = library ? /^(?:model|subckt|ends|param|func)$/i
    : /^(?:model|subckt|ends|param|func|global|temp|options?|nodeset|ic|title|save|op|ac|dc|tran|noise|tf|pz|sens|disto|four|meas(?:ure)?|print|end)$/i
  let depth = 0
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    const card = line.trim()
    if (/[\x00\r]/.test(line)) throw new Error(`SPICE 第 ${i + 1} 行含不支持的字符。`)
    if (!card || card.startsWith('*') || (!library && i === 0 && !card.startsWith('.'))) continue
    if (card.includes('`')) throw new Error(`SPICE 第 ${i + 1} 行含不支持的字符。`)
    const first = card.split(/\s+/, 1)[0]
    if (first.startsWith('.') ? !allowed.test(first.slice(1)) : !/^[a-z+]/i.test(first) || (library && !depth && (!i || !first.startsWith('+')))) {
      throw new Error(`SPICE 第 ${i + 1} 行不支持 ${first}，请使用独立模型和批处理分析指令。`)
    }
    if (/^\.subckt$/i.test(first)) depth++
    if (/^\.ends$/i.test(first) && --depth < 0) throw new Error('子电路 .ends 不匹配。')
  }
  if (depth) throw new Error('子电路缺少 .ends。')
}

export function definitions(text: string) {
  const cards = text.replace(/\r?\n\s*\+/g, ' ').split(/\r?\n/)
  return cards.flatMap(line => {
    const match = /^\s*\.(model|subckt)\s+([\w.+-]+)\s+(.+)$/i.exec(line)
    if (!match) return []
    const [, kind, name, args] = match
    const sub = kind.toLowerCase() === 'subckt'
    const type = sub ? 'SUBCKT' : args.split(/[\s(]/)[0].toUpperCase()
    const pins = sub ? args.split(/\s+(?:params?:|\S+\s*=|[$;])/i)[0].trim().split(/\s+/) : terminals[type] ?? []
    return [{ name, type, pins }]
  })
}

export type SpiceModelRecord = {
  id: string; source: string; sourceHash: string; contentHash: string; models: ReturnType<typeof definitions>
  importedAt: string; manufacturer: string; part: string; version: string; kind: 'vendor' | 'behavioral' | 'approximate' | 'ideal' | 'unverified'
  reference?: string; limitations?: string; license?: string; simulator: 'ngspice'
}

type ModelMetadata = Pick<SpiceModelRecord, 'manufacturer' | 'part' | 'version' | 'kind' | 'reference' | 'limitations' | 'license'>

export function isSpiceModelRecord(value: unknown): value is SpiceModelRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as SpiceModelRecord
  const { id, models, importedAt, ...identity } = record
  return typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) &&
    typeof record.contentHash === 'string' && /^[a-f0-9]{64}$/.test(record.contentHash) &&
    typeof record.source === 'string' && typeof record.part === 'string' && Array.isArray(models) &&
    models.every(model => typeof model?.name === 'string') && typeof importedAt === 'string' && digest(JSON.stringify(identity)) === id
}

async function localModel(workspace: string, source: string) {
  if (isAbsolute(source)) throw new Error('请提供项目内的相对路径。')
  const path = resolve(workspace, source)
  const parts = relative(workspace, path).split(sep)
  if (!modelFile.test(source) || parts.includes('..') || parts.some(p => !p || p.includes(':'))) throw new Error('请指定当前项目内的 SPICE 文件。')
  let current = workspace
  for (const part of parts) {
    current = join(current, part)
    const info = await lstat(current)
    if (info.isSymbolicLink() || (current === path && (!info.isFile() || info.size > maxBytes))) throw new Error('需要不超过 1 MiB 的普通模型文件。')
  }
  return readFile(path)
}

export async function readModel(store: DesignStore, source: string, hash: string) {
  if (source.startsWith('boardx:model:')) {
    const id = source.slice('boardx:model:'.length)
    if (id !== hash) throw new Error('型号登记 ID 与绑定摘要不符。')
    const record = await getRegisteredSpiceModel(store, id)
    const text = (await store.resource(record.contentHash)).toString('utf8').trim()
    checkCards(text, true)
    return text
  }
  return (await checkedModelSource(store, source, hash)).text
}

async function checkedModelSource(store: DesignStore, source: string, hash: string) {
  const remote = /^https?:\/\//i.test(source)
  const data = remote ? await store.resource(hash) : await localModel(store.workspace, source)
  if (digest(data) !== hash) throw new Error(`${source} 已变化，请重新查找并核对模型。`)
  const prefix = Buffer.from(`${source}\n`, 'utf8')
  if (remote && !data.subarray(0, prefix.length).equals(prefix)) throw new Error('缓存模型与来源不符，请重新查找。')
  const original = remote ? data.subarray(prefix.length) : data
  const text = original.toString('utf8').trim()
  checkCards(text, true)
  return { text, original }
}

export async function getRegisteredSpiceModel(store: DesignStore, id: string) {
  const record = await store.spiceModel(id)
  if (!isSpiceModelRecord(record) || record.id !== id) throw new Error('项目仿真模型登记无效。')
  return record
}

export async function registerSpiceModel(store: DesignStore, source: string, expectedHash: string, metadata: ModelMetadata) {
  if (source.startsWith('boardx:model:')) throw new Error('请选择项目原始模型文件或已核对的缓存直链。')
  const { text, original } = await checkedModelSource(store, source, expectedHash)
  const models = definitions(text)
  if (!models.length || !models.some(model => model.pins.length)) throw new Error('模型文件没有可绑定的端口声明。')
  if (![metadata.part, metadata.manufacturer, metadata.version].every(value => value.trim())) throw new Error('请填写厂商、料号和模型版本。')
  if (metadata.kind === 'vendor' && !metadata.reference?.trim()) throw new Error('原厂类别需要可核对的厂商资料出处。')
  const allowedKinds = ['vendor', 'behavioral', 'approximate', 'ideal', 'unverified']
  if (!allowedKinds.includes(metadata.kind)) throw new Error('未知的仿真模型类别。')
  const contentHash = await store.cache(original)
  const { manufacturer, part, version, kind, reference, limitations, license } = metadata
  const identity = { source, contentHash, sourceHash: expectedHash, manufacturer, part, version, kind, reference, limitations, license, simulator: 'ngspice' as const }
  const id = digest(JSON.stringify(identity))
  const record = { id, ...identity, models, importedAt: new Date().toISOString() } satisfies SpiceModelRecord
  await store.saveSpiceModel(id, record)
  return { ...await getRegisteredSpiceModel(store, id), binding: { source: `boardx:model:${id}`, hash: id } }
}

export async function listRegisteredSpiceModels(store: DesignStore, query = '', signal?: AbortSignal) {
  const rows = []
  const normalized = query.trim().toLowerCase()
  for (const id of await store.spiceModelIds()) {
    signal?.throwIfAborted()
    const model = await store.spiceModel(id).catch(() => undefined)
    if (!isSpiceModelRecord(model) || model.id !== id || !`${model.manufacturer} ${model.part} ${model.version} ${model.models.map(entry => entry.name).join(' ')}`.toLowerCase().includes(normalized)) continue
    rows.push({ ...model, models: model.models.slice(0, 40), binding: { source: `boardx:model:${id}`, hash: id } })
    rows.sort((a, b) => b.importedAt.localeCompare(a.importedAt) || a.id.localeCompare(b.id))
    if (rows.length > 10) rows.pop()
  }
  return rows
}

export async function findModels(store: DesignStore, query = '', source?: string, signal?: AbortSignal) {
  const matches = []
  const issues: string[] = []
  const files: string[] = []
  const folders = ['']
  let visited = 0
  if (source) files.push(source)
  else {
    while (folders.length && files.length < 128 && visited++ < 300) {
      signal?.throwIfAborted()
      const dir = folders.shift()!
      for (const file of await readdir(join(store.workspace, dir), { withFileTypes: true })) {
        if (file.name.startsWith('.') || file.isSymbolicLink()) continue
        const path = join(dir, file.name)
        if (file.isDirectory() && !['node_modules', 'target', 'dist', 'build'].includes(file.name)) folders.push(path)
        if (file.isFile() && modelFile.test(file.name)) files.push(path)
      }
    }
    if (folders.length || files.length > 128) issues.push('已限制搜索范围，可指定 source 直接检查文件。')
  }
  for (const path of files.slice(0, 128)) {
    signal?.throwIfAborted()
    try {
      const remote = /^https?:\/\//i.test(path)
      const { data, url } = remote ? await downloadPublicFile(path, signal, maxBytes) : { data: await localModel(store.workspace, path), url: path }
      const text = data.toString('utf8').trim()
      const models = definitions(text).filter(m => `${path} ${m.name}`.toLowerCase().includes(query.toLowerCase()))
      if (!models.length) {
        if (source) issues.push('未找到匹配的 .model 或 .subckt 声明。需要纯文本模型直链或项目文件。')
        continue
      }
      checkCards(text, true)
      // Bind the actual resolved URL to the cached bytes, not just an Agent-supplied label.
      const hash = remote ? await store.cache(Buffer.concat([Buffer.from(`${url}\n`), data])) : digest(data)
      matches.push({ source: url, hash, models: models.slice(0, 40), header: text.slice(0, 500) })
      if (matches.length === 20) { issues.push('仅返回前 20 个文件，请缩小查询范围。'); break }
    } catch (error) {
      signal?.throwIfAborted()
      issues.push(`${path}: ${error instanceof Error ? error.message : '读取失败'}`)
    }
  }
  return { status: matches.length ? 'candidates' : 'unavailable', matches, issues: issues.slice(0, 12),
    note: '声明与端口仅供核对，须用器件资料确认型号和引脚顺序。未找到时用 web_search 查原厂 SPICE 模型，再用 source 检查直链。' }
}
