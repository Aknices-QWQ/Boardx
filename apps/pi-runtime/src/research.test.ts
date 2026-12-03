import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { DuckDuckGoResearchProvider } from './research.js'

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
