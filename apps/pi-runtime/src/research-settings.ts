// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { TavilyResearchProvider } from './research.js'
import { JinaSearchProvider } from './jina-search.js'

const configDirectory = resolve(process.env.LOCALAPPDATA ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'Boardx')

export class ResearchSettings {
  private apiKey = ''
  private pendingWrite: Promise<unknown> = Promise.resolve()

  private readonly credentialPath: string
  readonly label: string

  constructor(credentialPath?: string, readonly service: 'tavily' | 'jina' = 'tavily') {
    this.credentialPath = credentialPath ?? join(configDirectory, `${service}-credentials.json`)
    this.label = service === 'tavily' ? 'Tavily' : 'Jina'
  }

  async load() {
    try {
      const stored = JSON.parse(await readFile(this.credentialPath, 'utf8')) as { apiKey?: unknown }
      if (stored.apiKey !== null && stored.apiKey !== undefined) {
        this.apiKey = validateApiKey(stored.apiKey)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`无法读取 ${this.label} 凭据文件。`)
    }
  }

  fetcher(proxy?: string | null) {
    if (this.service === 'tavily' && this.apiKey) return new TavilyResearchProvider(this.apiKey, proxy)
  }

  provider(proxy?: string | null, key = this.apiKey) {
    return this.service === 'tavily' ? new TavilyResearchProvider(key, proxy) : new JinaSearchProvider(key, proxy)
  }

  configured() {
    return Boolean(this.apiKey)
  }

  status() {
    const fetchAvailable = this.service === 'tavily' && this.configured()
    return { apiKeyConfigured: this.configured(), fetchProvider: fetchAvailable ? 'tavily' : null, fetchAvailable }
  }

  save(value: unknown) {
    const apiKey = validateApiKey(value)
    return this.persist(apiKey)
  }

  remove() {
    return this.persist('')
  }

  async test(value: unknown, resolveProxy?: () => Promise<string | null>) {
    const apiKey = value === undefined || (typeof value === 'string' && !value.trim()) ? this.apiKey : validateApiKey(value)
    if (!apiKey) throw new Error(`请先输入或保存 ${this.label} API Key。`)
    try {
      await this.provider(await resolveProxy?.(), apiKey).search({ query: 'NE555 datasheet' })
    } catch (error) {
      throw new Error(researchFailure(this.label, error))
    }
    return { success: true, message: `${this.label} 连接测试成功。` }
  }

  private persist(apiKey: string) {
    const operation = this.pendingWrite.then(async () => {
      const temporaryPath = `${this.credentialPath}.tmp`
      try {
        await mkdir(dirname(this.credentialPath), { recursive: true })
        await writeFile(temporaryPath, JSON.stringify({ apiKey: apiKey || null }), { encoding: 'utf8', mode: 0o600 })
        await rename(temporaryPath, this.credentialPath)
      } catch {
        throw new Error(`无法保存 ${this.label} 凭据，请检查本机配置目录权限。`)
      }
      this.apiKey = apiKey
      return this.status()
    })
    this.pendingWrite = operation.catch(() => undefined)
    return operation
  }
}

function validateApiKey(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 8192 || /[^\x21-\x7e]/.test(value.trim())) {
    throw new Error('请填写有效的 API Key（不含空白的 ASCII 字符）。')
  }
  return value.trim()
}

export function researchFailure(label: string, error: unknown) {
  const failure = error as { status?: number; response?: { status?: number } } | undefined
  const status = failure?.response?.status ?? failure?.status
  if (status === 401 || status === 403) return `${label} 认证失败，请检查 API Key。`
  if ([402, 429, 432, 433].includes(status ?? 0)) return `${label} 请求受限，请检查账户额度或稍后重试。`
  return `${label} 访问失败，请检查网络或系统代理。`
}
