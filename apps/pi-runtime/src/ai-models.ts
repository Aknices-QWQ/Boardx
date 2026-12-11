import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import OpenAI from 'openai'
import { fetch as undiciFetch, getGlobalDispatcher } from 'undici'
import { ModelRuntime, readStoredCredential } from '@earendil-works/pi-coding-agent'

export type CompatibleApi = 'openai-completions' | 'openai-responses'

export type DiscoveredModel = {
  id: string
  name: string
  supportsImages?: boolean
}

export type ManagedProvider = {
  id: string
  name: string
  baseUrl: string
  api: CompatibleApi
  models: DiscoveredModel[]
}

type ModelSettingsFile = {
  providers: ManagedProvider[]
  activeProviderId: string
  activeModelId: string
  useSystemProxy: boolean
  systemProxyUrl: string | null
}

const configDirectory = resolve(
  process.env.LOCALAPPDATA ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
  'Boardx',
)
const modelSettingsPath = join(configDirectory, 'model-providers.json')
const authPath = join(configDirectory, 'auth.json')

let runtimePromise: Promise<ModelRuntime> | undefined
const modelFetch = undiciFetch as unknown as typeof globalThis.fetch

export async function listCompatibleModels(baseUrl: string, apiKey: string): Promise<DiscoveredModel[]> {
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl)
  const key = apiKey.trim()
  if (!key || key.length > 8192) throw new Error('请填写有效的 API Key。')
  if (!isAsciiApiKey(key)) throw new Error('API Key 只能包含 ASCII 字符，请检查输入。')

  const client = new OpenAI({
    apiKey: key,
    baseURL: normalizedBaseUrl,
    maxRetries: 0,
    timeout: 15000,
    fetch: modelFetch,
    fetchOptions: { dispatcher: getGlobalDispatcher() },
  })
  const uniqueModels = new Map<string, DiscoveredModel>()
  const response = await client.models.list()
  for (const model of response.data) {
    const id = model.id.trim()
    if (id && !uniqueModels.has(id)) uniqueModels.set(id, { id, name: id })
    if (uniqueModels.size >= 500) break
  }
  return [...uniqueModels.values()]
}

export async function getModelSettings() {
  const settings = await readModelSettings()
  const runtime = settings.providers.length > 0 ? await getRuntime(settings) : undefined
  const legacyModel = !settings.activeProviderId && process.env.PI_API_BASE_URL && process.env.PI_API_KEY && process.env.PI_MODEL_ID
    ? { id: process.env.PI_MODEL_ID, baseUrl: process.env.PI_API_BASE_URL }
    : undefined
  return {
    providers: settings.providers.map((provider) => ({
      ...provider,
      apiKeyConfigured: Boolean(
        runtime?.getProviderAuthStatus(provider.id).configured
          && isAsciiApiKey(readStoredCredential(provider.id, authPath)?.key ?? ''),
      ),
    })),
    activeProviderId: settings.activeProviderId,
    activeModelId: settings.activeModelId,
    useSystemProxy: settings.useSystemProxy,
    legacyModel,
  }
}

export async function saveManagedProvider(input: {
  id?: string
  name: string
  baseUrl: string
  api: CompatibleApi
  apiKey?: string
  models: DiscoveredModel[]
  activeModelId: string
}) {
  const name = input.name.trim()
  const baseUrl = normalizeBaseUrl(input.baseUrl)
  const apiKey = input.apiKey?.trim() ?? ''
  if (apiKey && !isAsciiApiKey(apiKey)) throw new Error('API Key 只能包含 ASCII 字符，请检查输入。')
  const settings = await readModelSettings()
  const id = input.id?.trim() || `openai-${randomUUID()}`
  const previous = settings.providers.find((provider) => provider.id === id)
  const models = normalizeModels(input.models, previous?.models)
  if (!name || name.length > 80) throw new Error('服务名称必须为 1 到 80 个字符。')
  if (models.length === 0) throw new Error('请先获取至少一个模型。')
  if (!models.some((model) => model.id === input.activeModelId)) throw new Error('请选择有效的活动模型。')
  if (input.api !== 'openai-completions' && input.api !== 'openai-responses') throw new Error('请选择有效的 OpenAI 兼容 API 类型。')

  const previousCredential = readStoredCredential(id, authPath)
  if (!apiKey && !previous) throw new Error('请填写 API Key。')

  const provider: ManagedProvider = { id, name, baseUrl, api: input.api, models }
  const nextSettings: ModelSettingsFile = {
    providers: previous
      ? settings.providers.map((item) => item.id === id ? provider : item)
      : [...settings.providers, provider],
    activeProviderId: id,
    activeModelId: input.activeModelId,
    useSystemProxy: settings.useSystemProxy,
    systemProxyUrl: settings.systemProxyUrl,
  }
  const runtime = await getRuntime(settings)
  await writeModelSettings(nextSettings)
  try {
    registerProvider(runtime, provider)
    if (apiKey) {
      await runtime.login(id, 'api_key', {
        prompt: async () => apiKey,
        notify: () => undefined,
      })
    }
  } catch (error) {
    await writeModelSettings(settings).catch(() => undefined)
    if (previous) registerProvider(runtime, previous)
    else runtime.unregisterProvider(id)
    if (apiKey) await restoreProviderCredential(runtime, id, previousCredential).catch(() => undefined)
    throw error
  }

  runtimePromise = Promise.resolve(runtime)

  return getModelSettings()
}

async function restoreProviderCredential(
  runtime: ModelRuntime,
  providerId: string,
  previous: ReturnType<typeof readStoredCredential>,
) {
  if (previous?.type === 'api_key' && previous.key) {
    await runtime.login(providerId, 'api_key', {
      prompt: async () => previous.key!,
      notify: () => undefined,
    })
    return
  }
  await runtime.logout(providerId)
}

export async function setActiveModel(providerId: string, modelId: string) {
  const settings = await readModelSettings()
  const provider = settings.providers.find((item) => item.id === providerId)
  if (!provider || !provider.models.some((item) => item.id === modelId)) {
    throw new Error('所选模型不存在。')
  }
  const nextSettings = { ...settings, activeProviderId: providerId, activeModelId: modelId }
  await writeModelSettings(nextSettings)
  runtimePromise = getRuntime(nextSettings)
  return { activeProviderId: providerId, activeModelId: modelId }
}

export async function getModelProxySettings() {
  const settings = await readModelSettings()
  return { useSystemProxy: settings.useSystemProxy, systemProxyUrl: settings.systemProxyUrl }
}

export async function setModelProxySettings(enabled: boolean, proxyUrl: string | null) {
  if (typeof enabled !== 'boolean') throw new Error('代理开关值无效。')
  const normalizedProxyUrl = proxyUrl ? normalizeProxyUrl(proxyUrl) : null
  const settings = await readModelSettings()
  const nextSettings = { ...settings, useSystemProxy: enabled, systemProxyUrl: enabled ? normalizedProxyUrl : null }
  await writeModelSettings(nextSettings)
  return { useSystemProxy: nextSettings.useSystemProxy }
}

export async function removeManagedProvider(providerId: string) {
  const settings = await readModelSettings()
  const provider = settings.providers.find((item) => item.id === providerId)
  if (!provider) throw new Error('模型服务不存在。')

  const providers = settings.providers.filter((item) => item.id !== providerId)
  const nextSettings: ModelSettingsFile = settings.activeProviderId === providerId
    ? { ...settings, providers, activeProviderId: '', activeModelId: '' }
    : { ...settings, providers }
  await writeModelSettings(nextSettings)
  const runtime = await getRuntime(settings)
  runtime.unregisterProvider(providerId)
  await runtime.removeRuntimeApiKey(providerId).catch(() => undefined)
  runtimePromise = getRuntime(nextSettings)
  return getModelSettings()
}

export async function resolveActiveModel(): Promise<{ modelRuntime: ModelRuntime; model: NonNullable<ReturnType<ModelRuntime['getModel']>> } | undefined> {
  const settings = await readModelSettings()
  if (settings.activeProviderId) {
    const credential = readStoredCredential(settings.activeProviderId, authPath)
    if (credential?.type !== 'api_key' || !isAsciiApiKey(credential.key)) {
      throw new Error('活动模型的 API Key 未配置或格式无效，请在模型服务设置中重新保存。')
    }
    const runtime = await getRuntime(settings)
    const model = runtime.getModel(settings.activeProviderId, settings.activeModelId)
    if (model) return { modelRuntime: runtime, model }
  }

  const baseUrl = process.env.PI_API_BASE_URL
  const apiKey = process.env.PI_API_KEY
  const modelId = process.env.PI_MODEL_ID
  if (!baseUrl || !apiKey || !modelId) return undefined

  const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false })
  runtime.registerProvider('custom-openai', {
    name: 'OpenAI compatible endpoint',
    baseUrl,
    apiKey,
    api: 'openai-responses',
    headers: { 'x-openai-actor-authorization': process.env.PI_ACTOR_HEADER_VALUE ?? 'local-image-extension' },
    models: [modelDefinition({ id: modelId, name: modelId, supportsImages: process.env.PI_MODEL_SUPPORTS_IMAGES === 'true' }, 'openai-responses')],
  })
  const model = runtime.getModel('custom-openai', modelId)
  return model ? { modelRuntime: runtime, model } : undefined
}

async function getRuntime(settings?: ModelSettingsFile): Promise<ModelRuntime> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const currentSettings = settings ?? await readModelSettings()
      await mkdir(configDirectory, { recursive: true })
      const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false })
      for (const provider of currentSettings.providers) registerProvider(runtime, provider)
      return runtime
    })()
  }
  return runtimePromise
}

function registerProvider(runtime: ModelRuntime, provider: ManagedProvider) {
  runtime.unregisterProvider(provider.id)
  runtime.registerProvider(provider.id, {
    name: provider.name,
    baseUrl: provider.baseUrl,
    api: provider.api,
    models: provider.models.map((model) => modelDefinition(model, provider.api)),
  })
}

function modelDefinition(model: DiscoveredModel, api: CompatibleApi) {
  const input: Array<'text' | 'image'> = model.supportsImages === true ? ['text', 'image'] : ['text']
  return {
    id: model.id,
    name: model.name,
    api,
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 128000,
    maxTokens: 8192,
  }
}

async function readModelSettings(): Promise<ModelSettingsFile> {
  try {
    const contents = await readFile(modelSettingsPath, 'utf8')
    const parsed = JSON.parse(contents) as Partial<ModelSettingsFile>
    const providers = Array.isArray(parsed.providers) ? parsed.providers.filter(isManagedProvider) : []
    return {
      providers,
      activeProviderId: typeof parsed.activeProviderId === 'string' ? parsed.activeProviderId : '',
      activeModelId: typeof parsed.activeModelId === 'string' ? parsed.activeModelId : '',
      useSystemProxy: parsed.useSystemProxy === true,
      systemProxyUrl: typeof parsed.systemProxyUrl === 'string' ? parsed.systemProxyUrl : null,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptySettings()
    throw new Error('无法读取模型服务配置文件。')
  }
}

async function writeModelSettings(settings: ModelSettingsFile) {
  await mkdir(configDirectory, { recursive: true })
  const temporaryPath = `${modelSettingsPath}.tmp`
  await writeFile(temporaryPath, JSON.stringify(settings, null, 2), { encoding: 'utf8', mode: 0o600 })
  await rename(temporaryPath, modelSettingsPath)
}

function emptySettings(): ModelSettingsFile {
  return { providers: [], activeProviderId: '', activeModelId: '', useSystemProxy: false, systemProxyUrl: null }
}

function normalizeBaseUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw new Error('请输入有效的 API Base URL。')
  }
  if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error('Base URL 仅支持不包含账号信息、查询参数或片段的 HTTP/HTTPS 地址。')
  }
  return url.href.replace(/\/+$/, '')
}

function normalizeProxyUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw new Error('Windows 系统代理地址无效。')
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) throw new Error('系统代理地址必须是 HTTP 或 HTTPS。')
  return url.href.replace(/\/+$/, '')
}

function isAsciiApiKey(value: unknown): value is string {
  return typeof value === 'string' && !/[^\x00-\x7F]/.test(value)
}

function normalizeModels(models: DiscoveredModel[], previousModels: DiscoveredModel[] = []): DiscoveredModel[] {
  if (!Array.isArray(models) || models.length > 500) throw new Error('模型列表无效。')
  const uniqueModels = new Map<string, DiscoveredModel>()
  const previousCapabilities = new Map(previousModels.map(model => [model.id, model.supportsImages]))
  for (const item of models) {
    if (!item || typeof item.id !== 'string' || item.id.length > 200) continue
    const id = item.id.trim()
    if (!id || uniqueModels.has(id)) continue
    const supportsImages = typeof item.supportsImages === 'boolean' ? item.supportsImages : previousCapabilities.get(id) === true
    uniqueModels.set(id, { id, name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 200) : id, supportsImages })
  }
  return [...uniqueModels.values()]
}

function isManagedProvider(value: unknown): value is ManagedProvider {
  if (!value || typeof value !== 'object') return false
  const provider = value as Partial<ManagedProvider>
  return typeof provider.id === 'string'
    && typeof provider.name === 'string'
    && typeof provider.baseUrl === 'string'
    && (provider.api === 'openai-completions' || provider.api === 'openai-responses')
    && Array.isArray(provider.models)
}
