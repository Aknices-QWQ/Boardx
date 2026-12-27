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
    if (!card || card.startsWith('*') || (!library && i === 0 && !card.startsWith('.'))) continue
    if (/[\x00\r`]/.test(card)) throw new Error(`SPICE 第 ${i + 1} 行含不支持的字符。`)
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
  const remote = /^https?:\/\//i.test(source)
  const data = remote ? await store.resource(hash) : await localModel(store.workspace, source)
  if (digest(data) !== hash) throw new Error(`${source} 已变化，请重新查找并核对模型。`)
  const body = data.toString('utf8')
  if (remote && !body.startsWith(`${source}\n`)) throw new Error('缓存模型与来源不符，请重新查找。')
  const text = (remote ? body.slice(source.length + 1) : body).trim()
  checkCards(text, true)
  return text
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
