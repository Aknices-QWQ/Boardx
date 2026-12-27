// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Agent, ProxyAgent, type Dispatcher } from 'undici'
import { tavily } from '@tavily/core'

const execFileAsync = promisify(execFile)
const directDispatcher = new Agent()
let systemProxyDispatcher: Promise<Dispatcher | undefined> | undefined
let systemProxyUrl: Promise<string | undefined> | undefined

export type ResearchQuery = {
  query: string
  manufacturer?: string
  targets?: ResearchTarget[]
}

export type ResearchTarget = {
  domain: string
  query: string
  reason: string
}

export type ResearchPlan = {
  planner: 'pi' | 'fallback'
  targets: ResearchTarget[]
}

export type ResearchSourceKind = 'manufacturer' | 'distributor' | 'community' | 'other'

export type ResearchResult = {
  title: string
  url: string
  hostname: string
  snippet: string
  sourceKind: ResearchSourceKind
  evidenceStatus: 'search_snippet_unverified'
}

export type ResearchDocument = {
  url: string
  title: string
  content: string
  requestId: string
}

export type ResearchFetchFailure = {
  url: string
  accessRequired: boolean
  message: string
}

export interface ResearchProvider {
  readonly id: string
  search(input: ResearchQuery): Promise<ResearchResult[]>
}

export interface ResearchPlanner {
  plan(input: ResearchQuery): Promise<ResearchPlan>
}

export interface ResearchFetcher {
  readonly id: string
  fetch(input: { url: string; query?: string }): Promise<ResearchDocument | ResearchFetchFailure>
}

const manufacturerDomains = [
  'analog.com', 'diodes.com', 'espressif.com', 'infineon.com', 'microchip.com',
  'nxp.com', 'onsemi.com', 'renesas.com', 'rohm.com', 'st.com', 'ti.com',
  'toshiba.com', 'vishay.com', 'winbond.com', 'intel.com', 'amd.com',
]
const distributorDomains = ['digikey.com', 'mouser.com', 'lcsc.com', 'szlcsc.com', 'arrow.com', 'farnell.com', 'element14.com']

function decodeHtml(value: string) {
  const named: Record<string, string> = {
    amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"',
  }
  return value
    .replace(/&#(\d+);/g, (_match, decimal: string) => String.fromCodePoint(Number(decimal)))
    .replace(/&#x([\da-f]+);/gi, (_match, hexadecimal: string) => String.fromCodePoint(parseInt(hexadecimal, 16)))
    .replace(/&([a-z]+);/gi, (match, name: string) => named[name.toLowerCase()] ?? match)
}

function textFromHtml(value: string) {
  return decodeHtml(value.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function getAttribute(attributes: string, name: string) {
  const match = attributes.match(new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, 'i'))
  return match ? decodeHtml(match[2]) : ''
}

function resolveResultUrl(href: string) {
  try {
    const url = new URL(href.startsWith('//') ? `https:${href}` : href, 'https://duckduckgo.com')
    const yahooTarget = url.pathname.match(/\/RU=([^/]+)/i)?.[1]
    const decodedYahooTarget = yahooTarget ? decodeURIComponent(yahooTarget) : undefined
    const redirected = url.searchParams.get('uddg') ?? decodedYahooTarget
    const result = new URL(redirected ?? url.href)
    return result.protocol === 'https:' || result.protocol === 'http:' ? result : undefined
  } catch {
    return undefined
  }
}

function domainMatches(hostname: string, domains: string[]) {
  const host = hostname.toLowerCase().replace(/^www\./, '')
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`))
}

function sourceKindFor(hostname: string): ResearchSourceKind {
  if (domainMatches(hostname, manufacturerDomains)) return 'manufacturer'
  if (domainMatches(hostname, distributorDomains)) return 'distributor'
  if (/\b(?:forum|community|reddit|electronics.stackexchange)\b/i.test(hostname)) return 'community'
  return 'other'
}

export async function getSystemProxyUrl(refresh = false) {
  if (refresh) systemProxyUrl = undefined
  if (!systemProxyUrl) {
    systemProxyUrl = (async () => {
      let proxyUrl = ''
      if (process.platform === 'win32') {
        const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
        const { stdout: enabled } = await execFileAsync('reg.exe', ['query', key, '/v', 'ProxyEnable'], { encoding: 'utf8', windowsHide: true }).catch(() => ({ stdout: '' }))
        if (/ProxyEnable\s+REG_DWORD\s+0x1/i.test(enabled)) {
          const { stdout } = await execFileAsync('reg.exe', ['query', key, '/v', 'ProxyServer'], { encoding: 'utf8', windowsHide: true }).catch(() => ({ stdout: '' }))
          const setting = stdout.match(/ProxyServer\s+REG_SZ\s+(.+)/i)?.[1]?.trim() ?? ''
          proxyUrl = setting.match(/(?:^|;)https=([^;]+)/i)?.[1]
            ?? setting.match(/(?:^|;)http=([^;]+)/i)?.[1]
            ?? setting.split(';')[0]
            ?? ''
        }
      }
      if (!proxyUrl) proxyUrl = process.env.PI_HTTP_PROXY ?? ''
      if (!proxyUrl || proxyUrl.includes('@')) return undefined
      return /^[a-z]+:\/\//i.test(proxyUrl) ? proxyUrl : `http://${proxyUrl}`
    })().catch(() => undefined)
  }
  return systemProxyUrl
}

async function getSystemProxyDispatcher(): Promise<Dispatcher | undefined> {
  if (!systemProxyDispatcher) {
    systemProxyDispatcher = getSystemProxyUrl()
      .then((proxyUrl) => proxyUrl ? new ProxyAgent(proxyUrl) : undefined)
      .catch(() => undefined)
  }
  return systemProxyDispatcher
}

function parseResults(html: string): ResearchResult[] {
  const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)]
  const snippets = anchors.flatMap(([, attributes, body]) =>
    /(?:^|\s)result__snippet(?:\s|$)/.test(getAttribute(attributes, 'class'))
      ? [textFromHtml(body)]
      : [],
  )
  const results: ResearchResult[] = []
  for (const [, attributes, body] of anchors) {
    if (!/(?:^|\s)result__a(?:\s|$)/.test(getAttribute(attributes, 'class'))) continue
    const url = resolveResultUrl(getAttribute(attributes, 'href'))
    const title = textFromHtml(body)
    if (!url || !title) continue
    results.push({
      title,
      url: url.href,
      hostname: url.hostname,
      snippet: snippets[results.length] ?? '',
      sourceKind: sourceKindFor(url.hostname),
      evidenceStatus: 'search_snippet_unverified',
    })
    if (results.length === 12) break
  }
  return results
}

function parseYahooResults(html: string): ResearchResult[] {
  const blocks = [...html.matchAll(/<li\b([^>]*)>([\s\S]*?)<\/li>/gi)]
  const results: ResearchResult[] = []
  for (const [, attributes, block] of blocks) {
    if (!/\balgo-sr\b/.test(`${getAttribute(attributes, 'class')} ${block}`)) continue
    const heading = block.match(/<div\b[^>]*class=["'][^"']*\bcompTitle\b[^"']*["'][^>]*>[\s\S]*?<a\b([^>]*)>([\s\S]*?)<\/a>/i)
    if (!heading) continue
    const url = resolveResultUrl(getAttribute(heading[1], 'href'))
    const title = textFromHtml(heading[2])
    if (!url || !title) continue
    const snippetMatch = [...block.matchAll(/<(?:p|div)\b([^>]*)>([\s\S]*?)<\/(?:p|div)>/gi)]
      .find(([, snippetAttributes]) => /\bcompText\b/.test(getAttribute(snippetAttributes, 'class')))
    const snippet = textFromHtml(snippetMatch?.[2] ?? '')
    results.push({
      title,
      url: url.href,
      hostname: url.hostname,
      snippet,
      sourceKind: sourceKindFor(url.hostname),
      evidenceStatus: 'search_snippet_unverified',
    })
    if (results.length === 12) break
  }
  return results
}

export class DuckDuckGoResearchProvider implements ResearchProvider {
  readonly id = 'duckduckgo-html-with-yahoo-fallback'

  async search(input: ResearchQuery) {
    const searches = input.targets?.length ? input.targets : [{ domain: '', query: `${input.query} ${input.manufacturer ?? ''} datasheet specifications`, reason: '' }]
    const pages = await Promise.all(searches.map(async (target) => {
      const url = new URL('https://html.duckduckgo.com/html/')
      const terms = [target.domain ? `site:${target.domain}` : '', target.query, input.manufacturer].filter(Boolean).join(' ')
      url.searchParams.set('q', terms)
      const isRelevant = (result: ResearchResult) => {
        const evidence = `${result.title} ${result.snippet}`.toLowerCase()
        const modelLikeQuery = /^[a-z0-9][a-z0-9._+-]*$/i.test(input.query.trim())
        const includesQuery = !modelLikeQuery || evidence.includes(input.query.trim().toLowerCase())
        const matchesTarget = !target.domain || result.hostname === target.domain || result.hostname.endsWith(`.${target.domain}`)
        return includesQuery && matchesTarget
      }
      const duckDuckGoResults = await this.fetchResults(url, parseResults).catch(() => []).then((results) => results.filter(isRelevant))
      if (duckDuckGoResults.length) return duckDuckGoResults

      const yahooUrl = new URL('https://search.yahoo.com/search')
      yahooUrl.searchParams.set('p', terms)
      const yahooResults = await this.fetchResults(yahooUrl, parseYahooResults).catch(() => []).then((results) => results.filter(isRelevant))
      if (yahooResults.length) return yahooResults
      throw new Error('公开搜索服务未返回资料，可能遇到验证或权限限制。请打开资料平台预设处理验证后重试。')
    }))
    return [...new Map(pages.flat().map((result) => [result.url, result])).values()].slice(0, 12)
  }

  private async fetchResults(url: URL, parse: (html: string) => ResearchResult[]) {
    const proxy = await getSystemProxyDispatcher()
    const dispatchers = [directDispatcher, proxy].filter((dispatcher): dispatcher is Dispatcher => dispatcher !== undefined)
    for (const dispatcher of dispatchers) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), dispatcher === directDispatcher ? 3500 : 8000)
      try {
        const response = await fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Boardx/0.1; hardware reference search)' },
          signal: controller.signal,
          dispatcher,
        } as RequestInit & { dispatcher: Dispatcher })
        if (!response.ok) continue
        const results = parse(await response.text())
        if (results.length) return results
      } catch {
        // Retry through the system proxy after a direct request fails or returns no results.
      } finally {
        clearTimeout(timer)
      }
    }
    return []
  }
}

export class TavilyResearchProvider implements ResearchProvider, ResearchFetcher {
  readonly id = 'tavily'
  private readonly client

  constructor(apiKey: string, proxy?: string | null) {
    this.client = (proxy === undefined ? getSystemProxyUrl(true) : Promise.resolve(proxy)).then((systemProxy) => {
      const http = process.env.TAVILY_HTTP_PROXY ?? systemProxy
      const https = process.env.TAVILY_HTTPS_PROXY ?? systemProxy
      const proxies = http || https ? { http: http ?? undefined, https: https ?? undefined } : undefined
      return tavily({ apiKey, ...(proxies ? { proxies } : {}) })
    })
  }

  async search(input: ResearchQuery) {
    const client = await this.client
    const targets = input.targets?.length ? input.targets : [{
      domain: '',
      query: `${input.query} ${input.manufacturer ?? ''} datasheet specifications`.trim(),
      reason: '',
    }]
    const responses = await Promise.all(targets.map((target) => client.search(target.query, {
      searchDepth: 'advanced',
      maxResults: 4,
      timeout: 10,
      includeAnswer: false,
      includeRawContent: false,
      ...(target.domain ? { includeDomains: [target.domain] } : {}),
    })))
    const results = responses.flatMap((response) => response.results.map((result): ResearchResult => {
      const url = new URL(result.url)
      return {
        title: result.title,
        url: url.href,
        hostname: url.hostname,
        snippet: result.content,
        sourceKind: sourceKindFor(url.hostname),
        evidenceStatus: 'search_snippet_unverified',
      }
    }))
    return [...new Map(results.map((result) => [result.url, result])).values()].slice(0, 12)
  }

  async fetch(input: { url: string; query?: string }): Promise<ResearchDocument | ResearchFetchFailure> {
    const client = await this.client
    const response = await client.extract([input.url], {
      extractDepth: 'advanced',
      format: 'markdown',
      ...(input.query ? { query: input.query, chunksPerSource: 3 } : {}),
    })
    const result = response.results[0]
    if (result) {
      return {
        url: result.url,
        title: result.title ?? new URL(result.url).hostname,
        content: result.rawContent,
        requestId: response.requestId,
      }
    }

    const failure = response.failedResults[0]
    const message = failure?.error ?? '网页抓取未返回内容。'
    return {
      url: input.url,
      accessRequired: /401|403|captcha|login|sign in|verify|forbidden|restricted|paywall/i.test(message),
      message,
    }
  }
}

export function normalizeResearchResults(items: { title?: unknown; url?: unknown; snippet?: unknown }[]): ResearchResult[] {
  const results = new Map<string, ResearchResult>()
  for (const item of items.slice(0, 12)) {
    if (!item || typeof item.title !== 'string' || typeof item.url !== 'string') continue
    const url = URL.parse(item.url)
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue
    results.set(url.href, {
      title: item.title.slice(0, 300), url: url.href, hostname: url.hostname,
      snippet: typeof item.snippet === 'string' ? item.snippet.slice(0, 1200) : '',
      sourceKind: sourceKindFor(url.hostname), evidenceStatus: 'search_snippet_unverified',
    })
  }
  return [...results.values()]
}

export function parseResearchPlan(value: string): ResearchTarget[] {
  const json = value.match(/\{[\s\S]*\}/)?.[0]
  if (!json) return []
  try {
    const parsed = JSON.parse(json) as { targets?: unknown }
    if (!Array.isArray(parsed.targets)) return []
    const targets: ResearchTarget[] = []
    for (const candidate of parsed.targets) {
      if (!candidate || typeof candidate !== 'object') continue
      const item = candidate as Record<string, unknown>
      const domain = typeof item.domain === 'string' ? item.domain.toLowerCase().replace(/^www\./, '') : ''
      const query = typeof item.query === 'string' ? item.query.trim() : ''
      const reason = typeof item.reason === 'string' ? item.reason.trim().slice(0, 180) : ''
      if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(domain) || !query || query.length > 180) continue
      if (!targets.some((target) => target.domain === domain)) targets.push({ domain, query, reason })
      if (targets.length === 3) break
    }
    return targets
  } catch {
    return []
  }
}
