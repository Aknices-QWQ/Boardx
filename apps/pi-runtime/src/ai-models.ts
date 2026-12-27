// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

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

export type DesignModelRole = 'fast' | 'quality'
export type DesignModelAssignment = { providerId: string; modelId: string }

type ModelSettingsFile = {
  providers: ManagedProvider[]
  activeProviderId: string
  activeModelId: string
  designModelPools: Record<DesignModelRole, DesignModelAssignment | null>
  useSystemProxy: boolean
  systemProxyUrl: string | null
}

export type DesignModelClearanceReason = 'model-removed' | 'provider-removed' | 'invalid-config'
export type DesignModelClearance = {
  role: DesignModelRole
  reason: DesignModelClearanceReason
  providerId: string
  providerName: string
  modelId: string
  modelName: string
}

type LoadedModelSettings = ModelSettingsFile & {
  clearedDesignModels: DesignModelClearance[]
}

function getConfigPaths() {
  const configDirectory = resolve(
    process.env.LOCALAPPDATA ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
    'Boardx',
  )
  return {
    configDirectory,
    modelSettingsPath: join(configDirectory, 'model-providers.json'),
    authPath: join(configDirectory, 'auth.json'),
  }
}

let runtimeState: { authPath: string; promise: Promise<ModelRuntime> } | undefined
const modelFetch = undiciFetch as unknown as typeof globalThis.fetch

function readUsableStoredApiKey(providerId: string): string | undefined {
  const credential = readStoredCredential(providerId, getConfigPaths().authPath)
  if (credential?.type !== 'api_key' || typeof credential.key !== 'string') return undefined
  const key = credential.key.trim()
  if (!key || key.length > 8192 || !isAsciiApiKey(key)) return undefined
  return key
}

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

export async function listCompatibleModelsWithStoredCredential(providerId: string, baseUrl: string): Promise<DiscoveredModel[]> {
  const settings = await readModelSettings()
  const provider = settings.providers.find((item) => item.id === providerId)
  if (!provider) throw new Error('模型服务不存在。')
  const requestedBaseUrl = normalizeBaseUrl(baseUrl.trim() || provider.baseUrl)
  if (requestedBaseUrl !== normalizeBaseUrl(provider.baseUrl)) {
    throw new Error('已修改 Base URL，请重新输入 API Key 后再获取模型列表。')
  }
  const apiKey = readUsableStoredApiKey(providerId)
  if (!apiKey) throw new Error(`模型服务“${provider.name}”尚未配置有效 API Key，请先输入并保存 API Key。`)
  return listCompatibleModels(provider.baseUrl, apiKey)
}

export async function getModelSettings(extraCleared: DesignModelClearance[] = []) {
  const settings = await readModelSettings()
  const legacyModel = !settings.activeProviderId && process.env.PI_API_BASE_URL && process.env.PI_API_KEY && process.env.PI_MODEL_ID
    ? { id: process.env.PI_MODEL_ID, baseUrl: process.env.PI_API_BASE_URL }
    : undefined
  const clearedDesignModels = dedupeClearances([...settings.clearedDesignModels, ...extraCleared])
  return {
    providers: settings.providers.map((provider) => ({
      ...provider,
      apiKeyConfigured: Boolean(readUsableStoredApiKey(provider.id)),
    })),
    activeProviderId: settings.activeProviderId,
    activeModelId: settings.activeModelId,
    designModelPools: settings.designModelPools,
    useSystemProxy: settings.useSystemProxy,
    legacyModel,
    clearedDesignModels,
  }
}

function dedupeClearances(items: DesignModelClearance[]): DesignModelClearance[] {
  const result: DesignModelClearance[] = []
  for (const item of items) {
    if (!result.some((existing) => existing.role === item.role && existing.reason === item.reason
      && existing.providerId === item.providerId && existing.modelId === item.modelId)) {
      result.push(item)
    }
  }
  return result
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
  if (apiKey.length > 8192) throw new Error('API Key 长度超出限制，请检查输入。')
  if (apiKey && !isAsciiApiKey(apiKey)) throw new Error('API Key 只能包含 ASCII 字符，请检查输入。')
  const settings = await readModelSettings()
  const id = input.id?.trim() || `openai-${randomUUID()}`
  const previous = settings.providers.find((provider) => provider.id === id)
  const models = normalizeModels(input.models, previous?.models)
  if (!name || name.length > 80) throw new Error('服务名称必须为 1 到 80 个字符。')
  if (models.length === 0) throw new Error('请先获取至少一个模型。')
  if (!models.some((model) => model.id === input.activeModelId)) throw new Error('请选择有效的活动模型。')
  if (input.api !== 'openai-completions' && input.api !== 'openai-responses') throw new Error('请选择有效的 OpenAI 兼容 API 类型。')

  const previousCredential = readStoredCredential(id, getConfigPaths().authPath)
  if (!apiKey && !readUsableStoredApiKey(id)) throw new Error('请填写有效的 API Key。')

  const provider: ManagedProvider = { id, name, baseUrl, api: input.api, models }
  const clearedDesignModels: DesignModelClearance[] = []
  for (const role of ['fast', 'quality'] as const) {
    const assignment = settings.designModelPools[role]
    if (!assignment || assignment.providerId !== id) continue
    if (models.some((model) => model.id === assignment.modelId)) continue
    const previousProvider = settings.providers.find((item) => item.id === id)
    const previousModel = previousProvider?.models.find((model) => model.id === assignment.modelId)
    clearedDesignModels.push({
      role,
      reason: 'model-removed',
      providerId: id,
      providerName: name,
      modelId: assignment.modelId,
      modelName: previousModel?.name ?? assignment.modelId,
    })
  }
  const nextSettings: ModelSettingsFile = {
    providers: previous
      ? settings.providers.map((item) => item.id === id ? provider : item)
      : [...settings.providers, provider],
    activeProviderId: id,
    activeModelId: input.activeModelId,
    designModelPools: {
      fast: clearedDesignModels.some((item) => item.role === 'fast') ? null : settings.designModelPools.fast,
      quality: clearedDesignModels.some((item) => item.role === 'quality') ? null : settings.designModelPools.quality,
    },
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

  runtimeState = { authPath: getConfigPaths().authPath, promise: Promise.resolve(runtime) }

  return getModelSettings(clearedDesignModels)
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
  if (!readUsableStoredApiKey(providerId)) {
    throw new Error(`模型服务“${provider.name}”尚未配置有效 API Key，请先保存有效的 API Key。`)
  }
  const nextSettings = designSettingsFile(settings, { activeProviderId: providerId, activeModelId: modelId })
  await writeModelSettings(nextSettings)
  runtimeState = { authPath: getConfigPaths().authPath, promise: getRuntime(nextSettings) }
  return { activeProviderId: providerId, activeModelId: modelId }
}

export async function setDesignModelPools(input: Partial<Record<DesignModelRole, DesignModelAssignment | null>>) {
  const settings = await readModelSettings()
  const designModelPools = { ...settings.designModelPools }
  for (const role of ['fast', 'quality'] as const) {
    if (!(role in input)) continue
    const assignment = input[role]
    if (assignment === null) {
      designModelPools[role] = null
      continue
    }
    if (!assignment || typeof assignment.providerId !== 'string' || typeof assignment.modelId !== 'string') {
      throw new Error('长程设计模型配置无效。')
    }
    const configured = findConfiguredDesignModel(assignment, settings.providers)
    if (!configured) throw new Error('所选模型不在已配置服务中，请先在 AI 服务设置中添加该模型。')
    if (!readUsableStoredApiKey(assignment.providerId)) {
      throw new Error(`模型服务“${configured.provider.name}”尚未配置有效 API Key。`)
    }
    designModelPools[role] = { providerId: assignment.providerId, modelId: assignment.modelId }
  }
  await writeModelSettings(designSettingsFile(settings, { designModelPools }))
  runtimeState = { authPath: getConfigPaths().authPath, promise: getRuntime(await readModelSettings()) }
  return getModelSettings()
}

export async function getModelProxySettings() {
  const settings = await readModelSettings()
  return { useSystemProxy: settings.useSystemProxy, systemProxyUrl: settings.systemProxyUrl }
}

export async function setModelProxySettings(enabled: boolean, proxyUrl: string | null, refreshOnly = false) {
  if (typeof enabled !== 'boolean') throw new Error('代理开关值无效。')
  const normalizedProxyUrl = proxyUrl ? normalizeProxyUrl(proxyUrl) : null
  const settings = await readModelSettings()
  // A pending chat refresh must not undo a user's newer toggle choice.
  if (refreshOnly && settings.useSystemProxy !== enabled) return { useSystemProxy: settings.useSystemProxy }
  const nextSettings = designSettingsFile(settings, { useSystemProxy: enabled, systemProxyUrl: enabled ? normalizedProxyUrl : null })
  if (settings.useSystemProxy !== enabled || settings.systemProxyUrl !== nextSettings.systemProxyUrl) {
    await writeModelSettings(nextSettings)
  }
  return { useSystemProxy: nextSettings.useSystemProxy }
}

export async function removeManagedProvider(providerId: string) {
  const settings = await readModelSettings()
  const provider = settings.providers.find((item) => item.id === providerId)
  if (!provider) throw new Error('模型服务不存在。')

  const removedClearances: DesignModelClearance[] = []
  const designModelPools = { ...settings.designModelPools }
  for (const role of ['fast', 'quality'] as const) {
    const assignment = designModelPools[role]
    if (!assignment || assignment.providerId !== providerId) continue
    const model = provider.models.find((item) => item.id === assignment.modelId)
    removedClearances.push({
      role,
      reason: 'provider-removed',
      providerId,
      providerName: provider.name,
      modelId: assignment.modelId,
      modelName: model?.name ?? assignment.modelId,
    })
    designModelPools[role] = null
  }
  const providers = settings.providers.filter((item) => item.id !== providerId)
  const nextSettings = designSettingsFile(settings, {
    providers,
    ...(settings.activeProviderId === providerId ? { activeProviderId: '', activeModelId: '' } : {}),
    designModelPools,
  })
  await writeModelSettings(nextSettings)
  const runtime = await getRuntime(settings)
  await runtime.logout(providerId).catch(() => undefined)
  runtime.unregisterProvider(providerId)
  runtimeState = { authPath: getConfigPaths().authPath, promise: getRuntime(nextSettings) }
  return getModelSettings(removedClearances)
}

export async function resolveActiveModel(): Promise<{ modelRuntime: ModelRuntime; model: NonNullable<ReturnType<ModelRuntime['getModel']>> } | undefined> {
  const settings = await readModelSettings()
  if (settings.activeProviderId) {
    if (!readUsableStoredApiKey(settings.activeProviderId)) {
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

  const runtime = await ModelRuntime.create({ authPath: getConfigPaths().authPath, modelsPath: null, refreshOnCreate: false })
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

export type ResolvedDesignModel = NonNullable<Awaited<ReturnType<typeof resolveActiveModel>>> & {
  role: DesignModelRole
  candidate: string
  providerId: string
  modelId: string
}

const designModelCandidates: Record<DesignModelRole, string[]> = {
  fast: ['deepseekv4-flash', 'gpt luna'],
  quality: ['sol', 'astra'],
}
const designModelPoolOffsets: Record<DesignModelRole, number> = { fast: 0, quality: 0 }

/** Resolve compatibility labels against the models and credentials configured on this machine. */
export async function resolveDesignModel(role: DesignModelRole): Promise<ResolvedDesignModel> {
  const settings = await readModelSettings()
  const runtime = await getRuntime(settings)
  const assignment = settings.designModelPools[role]
  if (assignment) {
    const configured = findConfiguredDesignModel(assignment, settings.providers)
    if (!configured) throw new Error(`长程设计${role === 'fast' ? '快速' : '质量'}模型配置已失效，请在设置中重新选择。`)
    if (!readUsableStoredApiKey(configured.provider.id)) {
      throw new Error(`长程设计${role === 'fast' ? '快速' : '质量'}模型的 API Key 不可用，请检查 AI 服务设置。`)
    }
    const model = runtime.getModel(configured.provider.id, configured.model.id)
    if (!model) throw new Error(`长程设计模型 ${configured.model.id} 当前不可用，请检查 AI 服务配置。`)
    return {
      modelRuntime: runtime,
      model,
      role,
      candidate: matchDesignModelCandidate(role, configured.model.id, configured.model.name) ?? configured.model.id,
      providerId: configured.provider.id,
      modelId: configured.model.id,
    }
  }
  const available: ResolvedDesignModel[] = []

  for (const provider of settings.providers) {
    if (!readUsableStoredApiKey(provider.id)) continue
    for (const configuredModel of provider.models) {
      const model = runtime.getModel(provider.id, configuredModel.id)
      if (!model) continue
      const candidate = matchDesignModelCandidate(role, configuredModel.id, configuredModel.name)
      if (!candidate) continue
      available.push({ modelRuntime: runtime, model, role, candidate, providerId: provider.id, modelId: configuredModel.id })
    }
  }

  if (available.length === 0) {
    throw new Error(`模型池“${role === 'fast' ? '快速' : '质量'}”没有可用的已配置模型；请检查候选名称、供应商模型 ID 和 API Key。`)
  }

  // Sort all matches together: candidate labels are compatibility alternatives, not a priority list.
  available.sort((left, right) => `${left.providerId}/${left.modelId}`.localeCompare(`${right.providerId}/${right.modelId}`))
  const selected = available[designModelPoolOffsets[role] % available.length]
  designModelPoolOffsets[role] = (designModelPoolOffsets[role] + 1) % available.length
  return selected
}

export function findConfiguredDesignModel(assignment: DesignModelAssignment, providers: ManagedProvider[]) {
  const provider = providers.find((item) => item.id === assignment.providerId)
  const model = provider?.models.find((item) => item.id === assignment.modelId)
  return provider && model ? { provider, model } : undefined
}

export function matchDesignModelCandidate(role: DesignModelRole, id: string, name: string) {
  const candidates = designModelCandidates[role]
  return candidates.find((label) => matchesModelLabel(label, id, name))
}

function matchesModelLabel(label: string, id: string, name: string) {
  const wanted = normalizeModelLabel(label)
  const idLabel = normalizeModelLabel(id)
  const nameLabel = normalizeModelLabel(name)
  if (wanted.length === 3) {
    const exactToken = (value: string) => value.toLocaleLowerCase().split(/[^a-z0-9]+/).includes(wanted)
    if (exactToken(id) || exactToken(name)) return true
  }
  return idLabel === wanted || nameLabel === wanted
    || (wanted.length >= 6 && (idLabel.includes(wanted) || nameLabel.includes(wanted)))
}

function normalizeModelLabel(value: string) {
  return value.toLocaleLowerCase().replace(/[^a-z0-9]/g, '')
}

async function getRuntime(settings?: ModelSettingsFile): Promise<ModelRuntime> {
  const { configDirectory, authPath } = getConfigPaths()
  if (!runtimeState || runtimeState.authPath !== authPath) {
    const promise = (async () => {
      const currentSettings = settings ?? await readModelSettings()
      await mkdir(configDirectory, { recursive: true })
      const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false })
      for (const provider of currentSettings.providers) registerProvider(runtime, provider)
      await runtime.refresh({ allowNetwork: false })
      return runtime
    })()
    runtimeState = { authPath, promise }
    promise.catch(() => {
      if (runtimeState?.promise === promise) runtimeState = undefined
    })
  }
  return runtimeState.promise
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
    contextWindow: model.id === 'gpt-6.2-sol' ? 500_000 : 128_000,
    maxTokens: 8192,
  }
}

async function readModelSettings(): Promise<LoadedModelSettings> {
  const { modelSettingsPath } = getConfigPaths()
  try {
    const contents = await readFile(modelSettingsPath, 'utf8')
    const parsed = JSON.parse(contents) as Partial<ModelSettingsFile>
    const providers = Array.isArray(parsed.providers) ? parsed.providers.filter(isManagedProvider) : []
    const normalized = normalizeDesignModelPools(parsed.designModelPools, providers)
    return {
      providers,
      activeProviderId: typeof parsed.activeProviderId === 'string' ? parsed.activeProviderId : '',
      activeModelId: typeof parsed.activeModelId === 'string' ? parsed.activeModelId : '',
      designModelPools: normalized.designModelPools,
      useSystemProxy: parsed.useSystemProxy === true,
      systemProxyUrl: typeof parsed.systemProxyUrl === 'string' ? parsed.systemProxyUrl : null,
      clearedDesignModels: normalized.clearedDesignModels,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptySettings()
    throw new Error('无法读取模型服务配置文件。')
  }
}

function designSettingsFile(settings: ModelSettingsFile, overrides: Partial<ModelSettingsFile> = {}): ModelSettingsFile {
  return {
    providers: settings.providers,
    activeProviderId: settings.activeProviderId,
    activeModelId: settings.activeModelId,
    designModelPools: settings.designModelPools,
    useSystemProxy: settings.useSystemProxy,
    systemProxyUrl: settings.systemProxyUrl,
    ...overrides,
  }
}

async function writeModelSettings(settings: ModelSettingsFile) {
  const { configDirectory, modelSettingsPath } = getConfigPaths()
  await mkdir(configDirectory, { recursive: true })
  const temporaryPath = `${modelSettingsPath}.tmp`
  await writeFile(temporaryPath, JSON.stringify(designSettingsFile(settings), null, 2), { encoding: 'utf8', mode: 0o600 })
  await rename(temporaryPath, modelSettingsPath)
}

function emptySettings(): LoadedModelSettings {
  return {
    providers: [],
    activeProviderId: '',
    activeModelId: '',
    designModelPools: { fast: null, quality: null },
    useSystemProxy: false,
    systemProxyUrl: null,
    clearedDesignModels: [],
  }
}

function normalizeDesignModelPools(value: unknown, providers: ManagedProvider[]): {
  designModelPools: ModelSettingsFile['designModelPools']
  clearedDesignModels: DesignModelClearance[]
} {
  const parsed = value && typeof value === 'object' ? value as Partial<Record<DesignModelRole, unknown>> : {}
  const designModelPools = { fast: null, quality: null } as ModelSettingsFile['designModelPools']
  const clearedDesignModels: DesignModelClearance[] = []
  for (const role of ['fast', 'quality'] as const) {
    const assignment = parsed[role]
    if (assignment === undefined || assignment === null) continue
    const candidate = assignment && typeof assignment === 'object'
      ? assignment as Partial<DesignModelAssignment>
      : undefined
    if (!candidate || typeof candidate.providerId !== 'string' || typeof candidate.modelId !== 'string') {
      clearedDesignModels.push({
        role,
        reason: 'invalid-config',
        providerId: '',
        providerName: '未知服务',
        modelId: '',
        modelName: '未知模型',
      })
      continue
    }
    const provider = providers.find((item) => item.id === candidate.providerId)
    const model = provider?.models.find((item) => item.id === candidate.modelId)
    if (provider && model) {
      designModelPools[role] = { providerId: provider.id, modelId: model.id }
      continue
    }
    clearedDesignModels.push({
      role,
      reason: 'invalid-config',
      providerId: candidate.providerId,
      providerName: provider?.name ?? (candidate.providerId || '未知服务'),
      modelId: candidate.modelId,
      modelName: model?.name ?? (candidate.modelId || '未知模型'),
    })
  }
  return { designModelPools, clearedDesignModels }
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
