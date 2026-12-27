// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { Agent, ProxyAgent, request } from 'undici'
import { getSystemProxyUrl, normalizeResearchResults, type ResearchQuery } from './research.js'

const direct = new Agent()

export class JinaSearchProvider {
  readonly id = 'jina'

  constructor(private readonly apiKey: string, private readonly systemProxy?: string | null) {}

  async search(input: ResearchQuery) {
    const target = input.targets?.[0]
    const query = [target?.query ?? input.query, input.manufacturer, target?.domain && `site:${target.domain}`].filter(Boolean).join(' ')
    const url = new URL('https://s.jina.ai/')
    url.searchParams.set('q', query)
    const proxy = this.systemProxy === undefined ? await getSystemProxyUrl(true) : this.systemProxy
    const dispatcher = proxy ? new ProxyAgent(proxy) : direct
    try {
      const response = await request(url, {
        dispatcher, signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${this.apiKey}`, accept: 'application/json' },
      })
      if (response.statusCode >= 400) {
        await response.body.dump()
        throw Object.assign(new Error('Jina request failed'), { status: response.statusCode })
      }
      const body = await response.body.json() as { data?: { title: string; url: string; description?: string; content?: string }[] }
      if (!Array.isArray(body.data)) throw new Error('Unexpected Jina response')
      return normalizeResearchResults(body.data.map(item => ({ title: item.title, url: item.url, snippet: item.description || item.content })))
    } finally {
      if (dispatcher !== direct) await dispatcher.destroy()
    }
  }
}
