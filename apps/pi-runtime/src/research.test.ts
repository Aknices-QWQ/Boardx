// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { DuckDuckGoResearchProvider } from './research.js'
import { ResearchRouting } from './research-routing.js'
import { ResearchSettings } from './research-settings.js'
import { completeResearchCommand, takeResearchCommand } from './research-browser.js'

const originalFetch = globalThis.fetch

after(() => {
  globalThis.fetch = originalFetch
})

test('uses the secondary search result after DuckDuckGo returns a challenge page', async () => {
  const requests: string[] = []
  globalThis.fetch = (async (input) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    requests.push(url.hostname)
    if (url.hostname === 'html.duckduckgo.com') {
      return new Response('<html><body>verification required</body></html>', { status: 202 })
    }
    return new Response(`
      <ol>
        <li class="first">
          <div class="dd algo algo-sr">
            <div class="compTitle"><a href="https://r.search.yahoo.com/path/RU=https%3a%2f%2fwww.ti.com%2fproduct%2fTPS62130/RK=1">TPS62130 product page</a></div>
            <div class="compText"><p>Official TPS62130 data sheet from Texas Instruments.</p></div>
          </div>
        </li>
      </ol>`, { status: 200 })
  }) as typeof fetch

  const results = await new DuckDuckGoResearchProvider().search({
    query: 'TPS62130',
    targets: [{ domain: 'ti.com', query: 'TPS62130 datasheet', reason: 'manufacturer' }],
  })

  assert.deepEqual(requests, ['html.duckduckgo.com', 'html.duckduckgo.com', 'search.yahoo.com'])
  assert.equal(results.length, 1)
  assert.equal(results[0].url, 'https://www.ti.com/product/TPS62130')
  assert.equal(results[0].sourceKind, 'manufacturer')
  assert.equal(results[0].evidenceStatus, 'search_snippet_unverified')
})

test('unwraps Yahoo result links and keeps only the planned manufacturer domain', async () => {
  globalThis.fetch = (async (input) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.hostname === 'html.duckduckgo.com') {
      return new Response('<html><body>verification required</body></html>', { status: 202 })
    }
    return new Response(`
      <ol>
        <li class="first">
          <div class="dd fst algo algo-sr relsrch">
            <div class="compTitle options-toggle"><a href="https://r.search.yahoo.com/path/RU=https%3a%2f%2fwww.ti.com%2fproduct%2fTPS62130/RK=1">TPS62130 product page</a></div>
            <div class="compText"><p>Official TPS62130 data sheet from Texas Instruments.</p></div>
          </div>
        </li>
        <li class="first">
          <div class="dd algo algo-sr">
            <div class="compTitle"><a href="https://r.search.yahoo.com/path/RU=https%3a%2f%2fexample.net%2ftest/RK=1">TPS62130 copy</a></div>
            <div class="compText"><p>Unverified mirror.</p></div>
          </div>
        </li>
      </ol>`, { status: 200 })
  }) as typeof fetch

  const results = await new DuckDuckGoResearchProvider().search({
    query: 'TPS62130',
    targets: [{ domain: 'ti.com', query: 'TPS62130 datasheet', reason: 'manufacturer' }],
  })

  assert.equal(results.length, 1)
  assert.equal(results[0].hostname, 'www.ti.com')
  assert.equal(results[0].snippet, 'Official TPS62130 data sheet from Texas Instruments.')
})

test('Agent search reports missing keys, falls back to domestic results, and skips cached failures until network changes', async () => {
  const routing = new ResearchRouting(new ResearchSettings(), new ResearchSettings(undefined, 'jina'))
  const requests: string[] = []
  takeResearchCommand(false)
  const bridge = setInterval(() => {
    const command = takeResearchCommand(true)
    if (!command) return
    requests.push(command.service)
    const result = command.service === 'bing'
      ? { results: [{ title: 'NE555', url: 'https://www.ti.com/product/NE555', snippet: 'Timer datasheet' }], proxy: null }
      : { results: [], proxy: null, error: command.service === 'duckduckgo' ? 'network' : 'challenge_timeout' }
    completeResearchCommand(command.id, result)
  }, 5)
  try {
    const tool = routing.tool()
    const context = {} as Parameters<ToolDefinition['execute']>[4]
    const response = await tool.execute('test', { query: 'NE555 datasheet' }, undefined, undefined, context)
    const first = JSON.parse(response.content[0].type === 'text' ? response.content[0].text : '{}')
    assert.equal(first.provider, 'bing')
    assert.equal(first.results[0].sourceKind, 'manufacturer')
    assert.match(first.attempts[0].reason, /未配置 API Key/)
    assert.ok(first.attempts.some((attempt: { reason: string }) => attempt.reason.includes('超时')))
    assert.deepEqual(requests, ['duckduckgo', 'baidu', 'bing'])
    await routing.search({ query: 'NE556 datasheet' })
    assert.deepEqual(requests.slice(3), ['bing'])
    routing.updateProxy({ revision: 'new-proxy', enabled: true })
    await routing.search({ query: 'NE556 datasheet' })
    assert.deepEqual(requests.slice(4), ['duckduckgo', 'baidu', 'bing'])
  } finally {
    clearInterval(bridge)
  }
})
