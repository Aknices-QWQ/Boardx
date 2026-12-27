// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  findConfiguredDesignModel,
  getModelProxySettings,
  getModelSettings,
  matchDesignModelCandidate,
  removeManagedProvider,
  resolveActiveModel,
  resolveDesignModel,
  saveManagedProvider,
  setActiveModel,
  setDesignModelPools,
  setModelProxySettings,
  type ManagedProvider,
} from './ai-models.js'

async function withIsolatedConfig(run: () => Promise<void>) {
  const previousLocalAppData = process.env.LOCALAPPDATA
  const previousXdgConfigHome = process.env.XDG_CONFIG_HOME
  const previousBaseUrl = process.env.PI_API_BASE_URL
  const previousApiKey = process.env.PI_API_KEY
  const previousModelId = process.env.PI_MODEL_ID
  const directory = await mkdtemp(join(tmpdir(), 'boardx-ai-models-'))
  process.env.LOCALAPPDATA = directory
  delete process.env.XDG_CONFIG_HOME
  delete process.env.PI_API_BASE_URL
  delete process.env.PI_API_KEY
  delete process.env.PI_MODEL_ID
  try {
    await run()
  } finally {
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previousLocalAppData
    if (previousXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previousXdgConfigHome
    if (previousBaseUrl === undefined) delete process.env.PI_API_BASE_URL
    else process.env.PI_API_BASE_URL = previousBaseUrl
    if (previousApiKey === undefined) delete process.env.PI_API_KEY
    else process.env.PI_API_KEY = previousApiKey
    if (previousModelId === undefined) delete process.env.PI_MODEL_ID
    else process.env.PI_MODEL_ID = previousModelId
    await rm(directory, { recursive: true, force: true })
  }
}

test('chat proxy refresh follows Windows port changes and direct mode without re-enabling a disabled toggle', async () => {
  await withIsolatedConfig(async () => {
    await setModelProxySettings(true, 'http://localhost:50298')
    await setModelProxySettings(true, 'http://localhost:50299', true)
    assert.deepEqual(await getModelProxySettings(), { useSystemProxy: true, systemProxyUrl: 'http://localhost:50299' })
    await setModelProxySettings(true, null, true)
    assert.deepEqual(await getModelProxySettings(), { useSystemProxy: true, systemProxyUrl: null })
    await setModelProxySettings(false, null)
    await setModelProxySettings(true, 'http://localhost:50298', true)
    assert.deepEqual(await getModelProxySettings(), { useSystemProxy: false, systemProxyUrl: null })
  })
})

test('design model pool candidates resolve to compatible configured model names without priority ordering', () => {
  assert.equal(matchDesignModelCandidate('fast', 'deepseek-v4-flash', 'DeepSeek V4 Flash'), 'deepseekv4-flash')
  assert.equal(matchDesignModelCandidate('fast', 'gpt-luna-2', 'GPT Luna 2'), 'gpt luna')
  assert.equal(matchDesignModelCandidate('quality', 'provider/sol-2', 'Sol 2'), 'sol')
  assert.equal(matchDesignModelCandidate('quality', 'astra', 'ASTRA'), 'astra')
  assert.equal(matchDesignModelCandidate('quality', 'console', 'Console'), undefined)
})

test('explicit design model assignment resolves against the provider configurator list', () => {
  const providers: ManagedProvider[] = [{
    id: 'provider-a', name: '测试服务', baseUrl: 'https://example.test/v1', api: 'openai-completions',
    models: [{ id: 'custom-fast-v2', name: 'Custom Fast v2' }],
  }]
  assert.deepEqual(findConfiguredDesignModel({ providerId: 'provider-a', modelId: 'custom-fast-v2' }, providers), {
    provider: providers[0], model: providers[0].models[0],
  })
  assert.equal(findConfiguredDesignModel({ providerId: 'missing', modelId: 'custom-fast-v2' }, providers), undefined)
  assert.equal(findConfiguredDesignModel({ providerId: 'provider-a', modelId: 'removed-model' }, providers), undefined)
})

test('GPT-6.2 Sol resolves with a 500,000-token window through managed and legacy configuration', async () => {
  await withIsolatedConfig(async () => {
    const sol = 'gpt-6.2-sol'
    process.env.PI_API_BASE_URL = 'https://legacy.test/v1'
    process.env.PI_API_KEY = 'sk-legacy'
    process.env.PI_MODEL_ID = sol
    assert.equal((await resolveActiveModel())?.model.contextWindow, 500_000)

    const saved = await saveManagedProvider({
      name: 'Managed', baseUrl: 'https://managed.test/v1', api: 'openai-responses', apiKey: 'sk-managed',
      models: [{ id: sol, name: 'GPT-6.2 Sol' }, { id: 'other-model', name: 'Other Model' }],
      activeModelId: sol,
    })
    const providerId = saved.providers[0].id
    const active = await resolveActiveModel()
    assert.equal(active?.model.provider, providerId)
    assert.equal(active?.model.contextWindow, 500_000)
    assert.equal(active?.model.maxTokens, 8192)
    await setDesignModelPools({ quality: { providerId, modelId: sol } })
    assert.equal((await resolveDesignModel('quality')).model.contextWindow, 500_000)

    await setActiveModel(providerId, 'other-model')
    assert.equal((await resolveActiveModel())?.model.contextWindow, 128_000)
  })
})

test('multiple providers persist across reads and fast/quality resolve to separate provider endpoints and protocols', async () => {
  await withIsolatedConfig(async () => {
    const first = await saveManagedProvider({
      name: 'Alpha', baseUrl: 'https://alpha.test/v1', api: 'openai-completions', apiKey: 'sk-alpha',
      models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }, { id: 'alpha-only', name: 'Alpha Only' }],
      activeModelId: 'deepseek-v4-flash',
    })
    const alpha = first.providers[0]
    const second = await saveManagedProvider({
      name: 'Beta', baseUrl: 'https://beta.test/v1/', api: 'openai-responses', apiKey: 'sk-beta',
      models: [{ id: 'astra', name: 'ASTRA' }], activeModelId: 'astra',
    })
    const beta = second.providers.find((provider) => provider.name === 'Beta')!
    assert.equal(second.providers.length, 2)
    assert.equal(second.providers.find((provider) => provider.id === alpha.id)?.baseUrl, 'https://alpha.test/v1')
    assert.equal(second.providers.every((provider) => provider.apiKeyConfigured), true)
    assert.equal(JSON.stringify(second).includes('sk-alpha'), false)
    assert.equal(JSON.stringify(second).includes('sk-beta'), false)

    const pools = await setDesignModelPools({
      fast: { providerId: alpha.id, modelId: 'alpha-only' },
      quality: { providerId: beta.id, modelId: 'astra' },
    })
    assert.deepEqual(pools.designModelPools.fast, { providerId: alpha.id, modelId: 'alpha-only' })
    assert.deepEqual(pools.designModelPools.quality, { providerId: beta.id, modelId: 'astra' })

    const restarted = await getModelSettings()
    assert.deepEqual(restarted.providers.map((provider) => [provider.name, provider.apiKeyConfigured]), [['Alpha', true], ['Beta', true]])
    assert.deepEqual(restarted.designModelPools.quality, { providerId: beta.id, modelId: 'astra' })
    const fast = await resolveDesignModel('fast')
    const quality = await resolveDesignModel('quality')
    assert.equal(fast.providerId, alpha.id)
    assert.equal(fast.modelId, 'alpha-only')
    assert.equal(fast.model.baseUrl, 'https://alpha.test/v1')
    assert.equal(fast.model.api, 'openai-completions')
    assert.equal(quality.providerId, beta.id)
    assert.equal(quality.modelId, 'astra')
    assert.equal(quality.model.baseUrl, 'https://beta.test/v1')
    assert.equal(quality.model.api, 'openai-responses')
  })
})

test('editing a provider reports cleared design model roles and deleting a referenced provider reports invalidation', async () => {
  await withIsolatedConfig(async () => {
    const first = await saveManagedProvider({
      name: 'Alpha', baseUrl: 'https://alpha.test/v1', api: 'openai-completions', apiKey: 'sk-alpha',
      models: [{ id: 'deepseek-v4-flash', name: 'Fast' }, { id: 'keep', name: 'Keep' }], activeModelId: 'keep',
    })
    const alpha = first.providers[0]
    const second = await saveManagedProvider({
      name: 'Beta', baseUrl: 'https://beta.test/v1', api: 'openai-responses', apiKey: 'sk-beta',
      models: [{ id: 'astra', name: 'Quality' }], activeModelId: 'astra',
    })
    const beta = second.providers.find((provider) => provider.name === 'Beta')!
    await setDesignModelPools({
      fast: { providerId: alpha.id, modelId: 'deepseek-v4-flash' },
      quality: { providerId: beta.id, modelId: 'astra' },
    })

    const edited = await saveManagedProvider({
      id: alpha.id, name: 'Alpha 2', baseUrl: 'https://alpha.test/v1', api: 'openai-completions',
      models: [{ id: 'keep', name: 'Keep' }], activeModelId: 'keep',
    })
    assert.equal(edited.providers.length, 2)
    assert.equal(edited.designModelPools.fast, null)
    assert.deepEqual(edited.clearedDesignModels, [{
      role: 'fast', reason: 'model-removed', providerId: alpha.id, providerName: 'Alpha 2',
      modelId: 'deepseek-v4-flash', modelName: 'Fast',
    }])

    const deleted = await removeManagedProvider(beta.id)
    assert.equal(deleted.providers.some((provider) => provider.id === beta.id), false)
    assert.equal(deleted.designModelPools.quality, null)
    assert.deepEqual(deleted.clearedDesignModels, [{
      role: 'quality', reason: 'provider-removed', providerId: beta.id, providerName: 'Beta',
      modelId: 'astra', modelName: 'Quality',
    }])
    await assert.rejects(() => resolveDesignModel('quality'), /没有可用的已配置模型/)
  })
})

test('a persisted design assignment that no longer exists is cleared and reported on settings load', async () => {
  await withIsolatedConfig(async () => {
    const saved = await saveManagedProvider({
      name: 'Alpha', baseUrl: 'https://alpha.test/v1', api: 'openai-completions', apiKey: 'sk-alpha',
      models: [{ id: 'astra', name: 'ASTRA' }], activeModelId: 'astra',
    })
    await setDesignModelPools({ quality: { providerId: saved.providers[0].id, modelId: 'astra' } })
    const settingsPath = join(process.env.LOCALAPPDATA!, 'Boardx', 'model-providers.json')
    const raw = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>
    raw.designModelPools = { fast: { providerId: 'missing', modelId: 'ghost' }, quality: { providerId: saved.providers[0].id, modelId: 'removed-model' } }
    await writeFile(settingsPath, JSON.stringify(raw, null, 2), 'utf8')

    const settings = await getModelSettings()
    assert.deepEqual(settings.designModelPools, { fast: null, quality: null })
    assert.deepEqual(settings.clearedDesignModels.map((item) => [item.role, item.reason, item.modelId]), [
      ['fast', 'invalid-config', 'ghost'],
      ['quality', 'invalid-config', 'removed-model'],
    ])
  })
})

test('models lacking a valid stored API key cannot be selected and auto matching only uses providers with usable credentials', async () => {
  await withIsolatedConfig(async () => {
    const valid = await saveManagedProvider({
      name: 'Valid', baseUrl: 'https://valid.test/v1', api: 'openai-completions', apiKey: 'sk-valid',
      models: [{ id: 'deepseek-v4-flash', name: 'Fast One' }], activeModelId: 'deepseek-v4-flash',
    })
    const validProvider = valid.providers[0]
    const noKey = await saveManagedProvider({
      name: 'NoKey', baseUrl: 'https://nokey.test/v1', api: 'openai-completions', apiKey: 'sk-temp',
      models: [{ id: 'gpt-luna', name: 'Luna' }], activeModelId: 'gpt-luna',
    })
    const noKeyProvider = noKey.providers.find((provider) => provider.name === 'NoKey')!
    const authPath = join(process.env.LOCALAPPDATA!, 'Boardx', 'auth.json')
    const credentials = JSON.parse(await readFile(authPath, 'utf8')) as Record<string, unknown>
    credentials[noKeyProvider.id] = { type: 'api_key', key: 'bad-\u4e2d\u6587' }
    await writeFile(authPath, JSON.stringify(credentials, null, 2), 'utf8')

    const settings = await getModelSettings()
    assert.equal(settings.providers.find((provider) => provider.id === validProvider.id)?.apiKeyConfigured, true)
    assert.equal(settings.providers.find((provider) => provider.id === noKeyProvider.id)?.apiKeyConfigured, false)
    await assert.rejects(
      () => setDesignModelPools({ fast: { providerId: noKeyProvider.id, modelId: 'gpt-luna' } }),
      /尚未配置有效 API Key/,
    )

    const resolved = await resolveDesignModel('fast')
    assert.equal(resolved.providerId, validProvider.id)
    assert.equal(resolved.modelId, 'deepseek-v4-flash')
    await assert.rejects(() => resolveDesignModel('quality'), /没有可用的已配置模型/)
  })
})

test('fast and quality design models send requests with their own base URL, API type, credential and model ID', async () => {
  await withIsolatedConfig(async () => {
    const first = await saveManagedProvider({
      name: 'Alpha', baseUrl: 'https://alpha.test/v1', api: 'openai-completions', apiKey: 'sk-alpha',
      models: [{ id: 'alpha-fast', name: 'Alpha Fast' }], activeModelId: 'alpha-fast',
    })
    const alpha = first.providers[0]
    const second = await saveManagedProvider({
      name: 'Beta', baseUrl: 'https://beta.test/v1', api: 'openai-responses', apiKey: 'sk-beta',
      models: [{ id: 'beta-quality', name: 'Beta Quality' }], activeModelId: 'beta-quality',
    })
    const beta = second.providers.find((provider) => provider.name === 'Beta')!
    await setDesignModelPools({
      fast: { providerId: alpha.id, modelId: 'alpha-fast' },
      quality: { providerId: beta.id, modelId: 'beta-quality' },
    })

    const requests: { url: string; authorization: string | null; body: Record<string, unknown> }[] = []
    const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const headers = new Headers(init?.headers)
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      requests.push({ url, authorization: headers.get('authorization'), body })
      if (url.includes('/responses')) {
        return new Response(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'ok-quality' })}\n\n`
          + `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'r1', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok-quality' }] }] } })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
      }
      const chunk = { id: 'c1', choices: [{ index: 0, delta: { content: 'ok-fast' }, finish_reason: 'stop' }] }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
    }
    const context = { messages: [{ role: 'user' as const, content: 'hello', timestamp: Date.now() }] }
    const fast = await resolveDesignModel('fast')
    const quality = await resolveDesignModel('quality')
    const fastResult = await fast.modelRuntime.completeSimple(fast.model, context, { fetch: fakeFetch as typeof fetch })
    const qualityResult = await quality.modelRuntime.completeSimple(quality.model, context, { fetch: fakeFetch as typeof fetch })
    assert.equal(fastResult.stopReason, 'stop')
    assert.equal(qualityResult.stopReason, 'stop')
    assert.equal(requests.length, 2)
    assert.equal(requests[0].url, 'https://alpha.test/v1/chat/completions')
    assert.equal(requests[0].authorization, 'Bearer sk-alpha')
    assert.equal(requests[0].body.model, 'alpha-fast')
    assert.equal(requests[1].url, 'https://beta.test/v1/responses')
    assert.equal(requests[1].authorization, 'Bearer sk-beta')
    assert.equal(requests[1].body.model, 'beta-quality')
  })
})

test('saving an edited provider without a new API key keeps the stored key and clears stale form fields', async () => {
  await withIsolatedConfig(async () => {
    const first = await saveManagedProvider({
      name: 'Alpha', baseUrl: 'https://alpha.test/v1', api: 'openai-completions', apiKey: 'sk-alpha',
      models: [{ id: 'astra', name: 'ASTRA' }], activeModelId: 'astra',
    })
    const provider = first.providers[0]
    const edited = await saveManagedProvider({
      id: provider.id, name: 'Alpha Edited', baseUrl: 'https://alpha.test/v2', api: 'openai-responses',
      models: [{ id: 'astra', name: 'ASTRA' }], activeModelId: 'astra',
    })
    const current = edited.providers.find((item) => item.id === provider.id)
    assert.equal(current?.name, 'Alpha Edited')
    assert.equal(current?.baseUrl, 'https://alpha.test/v2')
    assert.equal(current?.api, 'openai-responses')
    assert.equal(current?.apiKeyConfigured, true)

    await assert.rejects(
      () => saveManagedProvider({
        name: 'Missing', baseUrl: 'https://missing.test/v1', api: 'openai-completions', apiKey: '',
        models: [{ id: 'm', name: 'M' }], activeModelId: 'm',
      }),
      /请填写有效的 API Key/,
    )
  })
})
