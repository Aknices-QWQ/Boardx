// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { randomUUID } from 'node:crypto'
import { Type } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { getSystemProxyUrl, normalizeResearchResults, type ResearchQuery, type ResearchResult } from './research.js'
import { researchBrowser, researchBrowserConnected } from './research-browser.js'
import { ResearchSettings, researchFailure } from './research-settings.js'

const sources = [
  { id: 'tavily', label: 'Tavily' },
  { id: 'duckduckgo', label: 'DuckDuckGo' },
  { id: 'jina', label: 'Jina' },
  { id: 'baidu', label: '百度' },
  { id: 'bing', label: '必应中国' },
] as const
type Source = typeof sources[number]
type ServiceId = Source['id']
type Check = { state: 'available' | 'unavailable'; reason: string; checkedAt: number }
const cacheMs = 120_000
const parameters = Type.Object({
  query: Type.String({ minLength: 2, maxLength: 160 }),
  manufacturer: Type.Optional(Type.String({ maxLength: 80 })),
})

export class ResearchRouting {
  private readonly checks = new Map<ServiceId, Check>()
  private readonly checking = new Set<ServiceId>()
  private generation = 0
  private activeCheck?: Promise<void>
  private proxyState?: { revision: string; enabled: boolean }
  private runtimeProxy?: string | null
  private desktopConnected = false

  constructor(private readonly tavily: ResearchSettings, private readonly jina: ResearchSettings) {}

  private credentials(id: ServiceId) {
    if (id === 'tavily') return this.tavily
    if (id === 'jina') return this.jina
  }

  invalidate(id?: ServiceId) {
    this.generation++
    if (id) this.checks.delete(id)
    else {
      this.checks.clear()
      this.runtimeProxy = undefined
    }
  }

  updateProxy(state: unknown) {
    const value = state as { revision?: unknown; enabled?: unknown } | undefined
    if (typeof value?.revision !== 'string' || typeof value.enabled !== 'boolean') return
    if (this.proxyState?.revision !== value.revision) this.invalidate()
    this.proxyState = { revision: value.revision, enabled: value.enabled }
  }

  private syncDesktop() {
    const connected = researchBrowserConnected()
    if (connected !== this.desktopConnected) {
      this.desktopConnected = connected
      if (!connected) this.proxyState = undefined
      this.invalidate()
    }
  }

  private recent(id: ServiceId) {
    const check = this.checks.get(id)
    if (check && Date.now() - check.checkedAt < cacheMs) return check
  }

  private async resolveProxy(id: 'tavily' | 'jina') {
    if (researchBrowserConnected()) return (await researchBrowser(id, '', true)).proxy
    this.runtimeProxy = (await getSystemProxyUrl(true)) ?? null
    return this.runtimeProxy
  }

  async testCredential(settings: ResearchSettings, apiKey: unknown) {
    const id = settings.service
    const result = await settings.test(apiKey, () => this.resolveProxy(id))
    if (apiKey === undefined || (typeof apiKey === 'string' && !apiKey.trim())) this.invalidate(id)
    return result
  }

  networkStatus() {
    this.syncDesktop()
    return {
      cacheSeconds: cacheMs / 1000,
      desktopConnected: this.desktopConnected,
      proxy: this.proxyState ? (this.proxyState.enabled ? 'system' : 'direct') : this.runtimeProxy === undefined ? 'unknown' : this.runtimeProxy ? 'system' : 'direct',
      services: sources.map(source => ({
        ...source,
        ...(this.credentials(source.id)?.configured() === false
          ? { state: 'unavailable', reason: '未配置 API Key。' }
          : this.checking.has(source.id) ? { state: 'checking', reason: '' }
          : this.recent(source.id) ?? { state: 'unknown', reason: '尚未检测或检测已过期。' }),
      })),
    }
  }

  checkNetwork() {
    this.syncDesktop()
    if (this.activeCheck) return this.activeCheck
    this.activeCheck = Promise.all(sources.map(async source => {
      if (this.credentials(source.id)?.configured() === false) return
      await this.runSource(source, { query: 'NE555 datasheet' }, true)
    })).then(() => undefined).finally(() => { this.activeCheck = undefined })
    return this.activeCheck
  }

  private async runSource(source: Source, input: ResearchQuery, probe: boolean) {
    const { id, label } = source
    const settings = this.credentials(id)
    const generation = this.generation
    if (probe) this.checking.add(id)
    let results: ResearchResult[] = []
    let failure = ''
    try {
      if (settings) {
        const proxy = await this.resolveProxy(settings.service)
        const provider = settings.provider(proxy)
        results = await provider.search(input)
        if (!results.length && input.targets?.length) results = await provider.search({ ...input, targets: undefined })
      } else {
        const query = [input.query, input.manufacturer].filter(Boolean).join(' ')
        const response = await researchBrowser(id, query, probe)
        if (response.error === 'challenge') failure = `${label} 要求验证码，验证等待超时。`
        else if (response.error === 'network') failure = `${label} 无法加载搜索页面。`
        else if (response.error === 'challenge_timeout') failure = `${label} 验证等待 60 秒后超时。`
        else results = normalizeResearchResults(response.results)
      }
    } catch (error) {
      failure = settings ? researchFailure(label, error) : `${label}：${error instanceof Error ? error.message : '搜索访问失败。'}`
    } finally {
      if (probe) this.checking.delete(id)
    }
    if (generation === this.generation) {
      this.checks.set(id, { state: failure ? 'unavailable' : 'available', reason: failure, checkedAt: Date.now() })
    }
    return { results, failure }
  }

  async search(input: ResearchQuery, signal?: AbortSignal, unattended = false) {
    this.syncDesktop()
    const attempts: { provider: string; reason: string }[] = []
    let emptySource: Source | undefined
    for (const source of sources) {
      signal?.throwIfAborted()
      if (unattended && !this.credentials(source.id)) continue
      if (source.id === 'tavily' && !this.tavily.configured()) {
        attempts.push({ provider: source.label, reason: '未配置 API Key。' })
        continue
      }
      if (source.id === 'jina' && !this.jina.configured()) {
        attempts.push({ provider: source.label, reason: '未配置 API Key。' })
        continue
      }
      const check = this.recent(source.id)
      const settings = this.credentials(source.id)
      const skip = settings?.configured() === false ? '未配置 API Key。' : check?.state === 'unavailable' ? check.reason : ''
      if (skip) {
        attempts.push({ provider: source.label, reason: skip })
        continue
      }
      const { results, failure } = await this.runSource(source, input, false)
      signal?.throwIfAborted()
      if (results.length) return { provider: source.id, source: source.label, results, attempts, fetchAvailable: this.fetchAvailable() }
      if (!failure) emptySource ??= source
      attempts.push({ provider: source.label, reason: failure || '未找到结果。' })
    }
    return { provider: emptySource?.id ?? null, source: emptySource?.label ?? null, results: [], attempts, fetchAvailable: this.fetchAvailable() }
  }

  fetchAvailable() {
    this.syncDesktop()
    return this.tavily.configured() && this.recent('tavily')?.state !== 'unavailable'
  }

  async fetchDocument(input: { url: string; query?: string }) {
    const proxy = await this.resolveProxy('tavily')
    const fetcher = this.tavily.fetcher(proxy)
    if (fetcher) return fetcher.fetch(input)
  }

  tool(unattended = false): ToolDefinition<typeof parameters> {
    return {
      name: 'web_search', label: '联网检索', parameters,
      description: 'Search public documentation and datasheets through Boardx. Returns source titles, links and unverified search snippets, with reasons for skipped services.',
      promptSnippet: '查公开技术资料前用 load_skills 加载 web-search。搜索摘要用于定位来源；不要当作已核实的事实。',
      execute: async (_id, input, signal) => {
        const result = await this.search(input, signal, unattended)
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result, isError: result.provider === null }
      },
    }
  }
}
