// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { convertToLlm, ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent'
import type { ToolResultMessage } from '@earendil-works/pi-ai'
import { ProxyAgent, fetch as proxiedFetch } from 'undici'
import { archiveOldObservations, createProjectContext } from './project-context.js'
import { ProjectContextStore } from './project-context-store.js'
import type { ManagedProvider } from './ai-models.js'

const modelId = 'gpt-6.2-sol'
const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
const mode = process.argv[2]
const afterCompaction = process.argv.includes('--after-compaction')
if (mode !== '--live') throw new Error('Use npm run bench:context:live -- --live to send up to 12 synthetic requests through the configured Windows proxy.')
if (process.platform !== 'win32') throw new Error('Cannot verify the Windows system proxy on this platform.')

const local = process.env.LOCALAPPDATA
assert.ok(local, 'Boardx local configuration directory is unavailable')
const config = join(local, 'Boardx')
const settings = JSON.parse(await readFile(join(config, 'model-providers.json'), 'utf8')) as { providers: ManagedProvider[]; activeProviderId: string }
const providers = settings.providers.filter(provider => provider.models.some(model => model.id === modelId))
const provider = providers.find(item => item.id === settings.activeProviderId) ?? (providers.length === 1 ? providers[0] : undefined)
assert.ok(provider && provider.api === 'openai-responses', 'The repeatable benchmark requires one configured GPT-6.2 Sol Responses model')
const origin = new URL(provider.baseUrl).origin
assert.ok(origin.startsWith('https://'))
const proxyUrl = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
  $target = [uri]$env:BOARDX_CONTEXT_PROBE_TARGET
  $proxy = [System.Net.WebRequest]::GetSystemWebProxy()
  $result = $proxy.GetProxy($target)
  if ($proxy.IsBypassed($target) -or -not $result.IsLoopback) { exit 1 }
  $result.AbsoluteUri
`], { encoding: 'utf8', env: { ...process.env, BOARDX_CONTEXT_PROBE_TARGET: origin } }).trim()
const credentials = JSON.parse(await readFile(join(config, 'auth.json'), 'utf8')) as Record<string, { type?: string; key?: string }>
const credential = credentials[provider.id]
assert.ok(credential?.type === 'api_key' && credential.key)

const root = await mkdtemp(join(process.env.OPENCODE_TEST_TMP ?? tmpdir(), 'boardx-context-live-'))
const proxy = new ProxyAgent(proxyUrl)
const store = new ProjectContextStore(join(root, 'fixture.sqlite'))
try {
  const runtime = await ModelRuntime.create({ authPath: join(root, 'auth.json'), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false })
  runtime.registerProvider(provider.id, { name: 'Isolated context benchmark', baseUrl: provider.baseUrl, api: provider.api,
    models: [{ id: modelId, name: modelId, contextWindow: 500_000, maxTokens: 8_192, input: ['text'], reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  })
  const model = runtime.getModel(provider.id, modelId)
  assert.ok(model)
  const fixtures = [
    { seed: 21, pin: 17, net: 'BX_ISO_FAULT_N', strategies: ['baseline', 'archive'] },
    { seed: 68, pin: 23, net: 'BX_CLK_RET_EN', strategies: ['archive', 'baseline'] },
  ] as const
  let totalAttempts = 0
  const outcomes: boolean[] = []
  for (const fixture of fixtures) {
    for (const strategy of fixture.strategies) {
      const conversation = `${fixture.seed}-${strategy}`
      const project = `fixture-${conversation}`
      const memory = createProjectContext(store, project, conversation)
      const manager = SessionManager.inMemory(root)
      const marker = `BOARDX_FIXTURE_${fixture.seed}_PAGE_ONE_DECISION`
      manager.appendMessage({ role: 'user', content: `The fixture has 22 PDF pages. For ${marker}, only page 1 is authoritative.`, timestamp: 1 })
      for (let page = 1; page <= 22; page++) {
        const toolCallId = `call_fixture_${fixture.seed}_${page}`
        manager.appendMessage({ role: 'assistant', api: model.api, provider: model.provider, model: model.id,
          content: [{ type: 'toolCall', id: toolCallId, name: 'pdf', arguments: { action: 'read', page } }], stopReason: 'toolUse', usage: emptyUsage, timestamp: page + 1 })
        const decision = page === 1 ? `${marker}: pin ${fixture.pin}; net ${fixture.net}; revision A is obsolete.`
          : `Decoy selection page ${page}: pin ${page + 71}; unrelated control net SGND_ALT.`
        const rows = Array.from({ length: 48 }, (_, i) => `${i + 1} | simulated port UID-${fixture.seed}-${page}-${i} | lane ${i % 7} | nominal ${25 + i % 5} mil | disturbance ${i * page / 8} mV | mask observed at room temperature`)
        manager.appendMessage({ role: 'toolResult', toolName: 'pdf', toolCallId, isError: false,
          content: [{ type: 'text', text: [decision, ...rows].join('\n') }], timestamp: page + 1 })
      }
      if (strategy === 'archive') {
        const projection = manager.buildSessionProjection()
        const { edits } = archiveOldObservations({ contextEntries: projection.entries, contextMessages: projection.messages,
          llmMessages: [], pendingMessages: [], canContinue: false }, model.contextWindow,
          (value, location) => store.archive(project, conversation, value, location))
        assert.ok(edits.length >= 10)
        for (const edit of edits) manager.appendContextEdit(edit.targetId, edit.replacement)
        if (afterCompaction) manager.appendCompaction('The old PDF study was compacted. The authoritative decision was on page 1, kept in the observation catalogue. No exact decision is recorded in this checkpoint.', null, 40_000)
      }
      manager.appendMessage({ role: 'user', content: `Find ${marker} exactly. If page 1 has been archived, recover that archive using project_context. Return JSON {"pin":number,"net":string}. Do not guess.`, timestamp: 99 })
      const sessionId = randomUUID()
      const requests = []
      let correct = false
      for (let step = 0; step < 3; step++) {
        let bytes = 0, status = 0
        let ttftMs: number | undefined
        let reported = false
        const start = performance.now()
        const response = runtime.streamSimple(model, {
          systemPrompt: 'You are analyzing a synthetic hardware fixture. Use only the requested source. If the answer already appears in a tool result, answer directly. Use project_context with action observation only with an explicit archiveId. If the archiveId is missing because the history was compacted, first call project_context with action find_observations and query page=1. Never invent an archiveId.',
          messages: convertToLlm(manager.buildSessionProjection().messages),
          tools: [{ name: memory.tool.name, description: memory.tool.description, parameters: memory.tool.parameters }],
        }, {
          apiKey: credential.key, maxTokens: 190, temperature: 0, maxRetries: 0, timeoutMs: 22_000, signal: AbortSignal.timeout(25_000),
          transport: 'sse', disableContinuation: true, cacheRetention: 'short', sessionId,
          fetch: (input, options) => {
            const address = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
            assert.equal(address.origin, origin)
            assert.ok(++totalAttempts <= 12)
            return proxiedFetch(address, { method: options?.method, headers: Object.fromEntries(new Headers(options?.headers)),
              body: options?.body as string | undefined, signal: options?.signal, dispatcher: proxy, redirect: 'error' }) as unknown as Promise<Response>
          },
          onPayload: payload => {
            const request = payload as { tools?: { strict?: boolean }[] }
            const sent = { ...request, tools: request.tools?.map(tool => ({ ...tool, strict: false })) }
            bytes = Buffer.byteLength(JSON.stringify(sent))
            return sent
          },
          onResponse: value => { status = value.status },
          onProviderStreamEvent: event => {
            const value = event as { usage?: unknown; response?: { usage?: unknown } }
            if (value?.usage || value?.response?.usage) reported = true
          },
        })
        for await (const event of response) if (ttftMs === undefined && event.type === 'text_delta' && event.delta) ttftMs = Math.round(performance.now() - start)
        const result = await response.result()
        const usage = result.usage
        const metrics = { bytes, status, ttftMs: ttftMs ?? null, wallMs: Math.round(performance.now() - start), stop: result.stopReason,
          usage: reported ? { input: usage.input + usage.cacheRead + usage.cacheWrite, cacheRead: usage.cacheRead, output: usage.output } : null,
          archiveReads: [] as { id: unknown; error: boolean }[],
        }
        requests.push(metrics)
        if (result.stopReason === 'error' || !reported) break
        const calls = result.content.filter(block => block.type === 'toolCall')
        if (!calls.length) {
          const answer = result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('').trim().replace(/^```(?:json)?\s*|\s*```$/g, '')
          try { const parsed = JSON.parse(answer); correct = parsed.pin === fixture.pin && parsed.net === fixture.net } catch { /* Include non-JSON answers as failures. */ }
          break
        }
        manager.appendMessage(result)
        for (const call of calls) {
          assert.equal(call.name, memory.tool.name)
          const args = call.arguments as Parameters<typeof memory.tool.execute>[1]
          const returned = await memory.tool.execute(call.id, args, undefined, undefined, { model } as Parameters<typeof memory.tool.execute>[4])
          metrics.archiveReads.push({ id: args.archiveId, error: Boolean(returned.isError) })
          const evidence: ToolResultMessage = { role: 'toolResult', toolName: call.name, toolCallId: call.id,
            content: returned.content, isError: Boolean(returned.isError), timestamp: 100 + step }
          manager.appendMessage(evidence)
        }
      }
      console.log(JSON.stringify({ seed: fixture.seed, strategy, afterCompaction, correct, requests }))
      outcomes.push(correct)
    }
  }
  if (outcomes.some(correct => !correct)) process.exitCode = 1
} finally {
  store.close()
  await proxy.close()
  await rm(root, { recursive: true, force: true })
}
