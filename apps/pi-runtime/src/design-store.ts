// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readFile, readdir, rm } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { Design } from '../../../shared/design-memory.js'

export class VersionConflict extends Error {
  constructor() { super('设计记忆已更新。请刷新并核对差异后再提交。') }
}

export const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

// Immutable snapshots: the exclusive link publishes a complete version or loses
// to a concurrent writer. A crash before publication leaves only an ignored temp.
export class DesignStore {
  constructor(readonly workspace: string, readonly project: string) {
    if (!project?.trim()) throw new Error('缺少项目标识。')
  }

  private async folder(area: 'history' | 'cache' | 'simulations' | 'experiments' | 'spice-models', create = false) {
    let path = this.workspace
    for (const segment of ['.boardx', digest(this.project), area]) {
      path = join(path, segment)
      if (create) await mkdir(path).catch(e => { if (e.code !== 'EEXIST') throw e })
      const info = await lstat(path)
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('无效的设计记忆目录。')
    }
    return path
  }

  private async publish(area: 'history' | 'cache' | 'simulations' | 'spice-models', name: string, content: Buffer | string) {
    const folder = await this.folder(area, true)
    const temp = join(folder, randomUUID() + '.tmp')
    const file = await open(temp, 'wx')
    try {
      try { await file.writeFile(content); await file.sync() } finally { await file.close() }
      await link(temp, join(folder, name)).catch(error => {
        if (error.code !== 'EEXIST') throw error
        if (area === 'history') throw new VersionConflict()
      })
    } finally { await rm(temp, { force: true }).catch(() => {}) }
  }

  async read(version?: number): Promise<Design> {
    if (version === undefined) {
      const entries = await this.folder('history').then(path => readdir(path)).catch(error => {
        if (error.code === 'ENOENT') return [] as string[]
        throw error
      })
      version = entries.reduce((last, name) => /^\d+\.json$/.test(name) ? Math.max(last, parseInt(name)) : last, 0)
    }
    if (!Number.isSafeInteger(version) || version < 0) throw new Error('无效的版本号。')
    if (!version) return { schema: 1, version, project: this.project, defaults: {}, modules: [], components: [], constraints: [], connections: [], notes: [], resources: [] }
    const path = join(await this.folder('history'), `${version}.json`)
    if (!(await lstat(path)).isFile()) throw new Error('设计版本文件不可用。')
    const design: Design = JSON.parse(await readFile(path, 'utf8'))
    if (design.version !== version || design.schema !== 1 || design.project !== this.project) throw new Error('设计记忆版本或项目不匹配。')
    return design
  }

  async commit(design: Design, change: Design['change']) {
    const next = { ...design, version: design.version + 1, change }
    await this.publish('history', `${next.version}.json`, JSON.stringify(next, null, 2))
    return next
  }

  async cache(data: Buffer) {
    const hash = digest(data)
    await this.publish('cache', hash, data)
    return hash
  }

  async saveSimulationSnapshot(bytes: Buffer) {
    const name = `simulation-snapshot-${digest(bytes)}.json`
    await this.publish('cache', name, bytes)
    return relative(this.workspace, join(await this.folder('cache'), name))
  }

  async saveSimulation(sheetId: string, data: string) {
    const id = `${Date.now()}-${digest(data)}`
    await this.publish('simulations', `${digest(sheetId)}-${id}.json`, data)
    return id
  }

  async simulationIds(sheetId: string) {
    const prefix = `${digest(sheetId)}-`
    const names = await this.folder('simulations').then(path => readdir(path)).catch(error => {
      if (error.code === 'ENOENT') return [] as string[]
      throw error
    })
    return names.filter(name => name.startsWith(prefix) && name.endsWith('.json'))
      .map(name => name.slice(prefix.length, -5)).filter(id => /^\d{13}-[a-f0-9]{64}$/.test(id)).sort().reverse()
  }

  async simulation(sheetId: string, id: string) {
    if (!/^\d{13}-[a-f0-9]{64}$/.test(id)) throw new Error('仿真记录 ID 无效。')
    const path = join(await this.folder('simulations'), `${digest(sheetId)}-${id}.json`)
    if (!(await lstat(path)).isFile()) throw new Error('仿真记录不可用。')
    const data = await readFile(path, 'utf8')
    if (!id.endsWith(digest(data))) throw new Error('仿真记录校验失败，请重新仿真。')
    return data
  }

  async experimentDirectory(id: string, create = false) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new Error('无效的仿真实验 ID。')
    const directory = join(await this.folder('experiments', create), id)
    if (create) await mkdir(directory)
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('无效的仿真实验目录。')
    return directory
  }

  async experimentIds() {
    const directory = await this.folder('experiments').catch(error => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!directory) return []
    const records = await readdir(directory, { withFileTypes: true })
    return records.filter(record => record.isDirectory() && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(record.name)).map(record => record.name)
  }

  async experimentStorageBytes(limit: number, knownExperimentDirectory?: string) {
    const root = knownExperimentDirectory ?? await this.folder('experiments').catch(error => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!root) return 0
    const pending = [{ path: root, depth: 0 }]
    let bytes = 0
    let entries = 0
    while (pending.length && bytes <= limit) {
      const { path, depth } = pending.pop()!
      if (!(await lstat(path)).isDirectory()) throw new Error('仿真产物目录不可用。')
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (++entries > 100_000) throw new Error('仿真产物目录过大，无法核对项目存储配额。')
        const child = join(path, entry.name)
        if (entry.isDirectory() && depth < 2) pending.push({ path: child, depth: depth + 1 })
        if (entry.isFile()) bytes += (await lstat(child)).size
        if (bytes > limit) break
      }
    }
    return bytes
  }

  async saveSpiceModel(id: string, metadata: object) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('无效的仿真模型 ID。')
    await this.publish('spice-models', `${id}.json`, JSON.stringify(metadata))
  }

  async spiceModel(id: string): Promise<unknown> {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('无效的仿真模型 ID。')
    const path = join(await this.folder('spice-models'), `${id}.json`)
    const info = await lstat(path)
    if (!info.isFile() || info.size > 2_000_000) throw new Error('仿真模型登记不可用。')
    return JSON.parse(await readFile(path, 'utf8'))
  }

  async spiceModelIds() {
    const directory = await this.folder('spice-models').catch(error => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!directory) return []
    return (await readdir(directory)).filter(filename => /^[a-f0-9]{64}\.json$/.test(filename)).map(filename => filename.slice(0, -5))
  }

  async readPdfIndex(hash: string, format: number) {
    const path = join(await this.folder('cache'), `pdf-index-${format}-${digest(hash)}.json`)
    if (!(await lstat(path)).isFile()) throw new Error('PDF 索引不可用。')
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  }

  async cachePdfIndex(hash: string, format: number, index: unknown) {
    await this.publish('cache', `pdf-index-${format}-${digest(hash)}.json`, JSON.stringify(index))
  }

  async resource(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('无效的缓存标识。')
    const path = join(await this.folder('cache'), hash)
    if (!(await lstat(path)).isFile()) throw new Error('资料缓存不可用。')
    const data = await readFile(path)
    if (digest(data) !== hash) throw new Error('缓存校验失败，请重新下载。')
    return data
  }
}
