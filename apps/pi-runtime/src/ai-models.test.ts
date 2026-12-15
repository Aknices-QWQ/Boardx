import assert from 'node:assert/strict'
import test from 'node:test'
import { findConfiguredDesignModel, matchDesignModelCandidate, type ManagedProvider } from './ai-models.js'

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
