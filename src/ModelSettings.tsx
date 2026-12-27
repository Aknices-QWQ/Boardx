// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { useEffect, useState } from 'react'
import { Check, KeyRound, Plus, RefreshCw, Server, Trash2, X } from 'lucide-react'
import { invoke, isTauri } from '@tauri-apps/api/core'

type CompatibleApi = 'openai-completions' | 'openai-responses'
type DiscoveredModel = { id: string; name: string; supportsImages?: boolean }
type DesignModelRole = 'fast' | 'quality'
type DesignModelAssignment = { providerId: string; modelId: string }

type StoredProvider = {
  id: string
  name: string
  baseUrl: string
  api: CompatibleApi
  models: DiscoveredModel[]
  apiKeyConfigured: boolean
}

type DesignModelClearance = {
  role: DesignModelRole
  reason: 'model-removed' | 'provider-removed' | 'invalid-config'
  providerId: string
  providerName: string
  modelId: string
  modelName: string
}

type ProviderSettingsResponse = {
  providers: StoredProvider[]
  activeProviderId: string
  activeModelId: string
  designModelPools: Record<DesignModelRole, DesignModelAssignment | null>
  useSystemProxy: boolean
  legacyModel?: { id: string; baseUrl: string }
  clearedDesignModels?: DesignModelClearance[]
}

type ModelSettingsProps = { apiBase: string }

async function syncSystemProxy(apiBase: string, url: string, enabled: boolean, options?: { refreshOnly: true; signal: AbortSignal }) {
  const proxyUrl = enabled ? await invoke<string | null>('resolve_system_proxy_for_url', { url }).catch(cause => {
    throw new Error(typeof cause === 'string' ? cause : '无法读取 Windows 系统代理。')
  }) : null
  const response = await fetchLocalApi(`${apiBase}/api/models/proxy`, {
    method: 'PUT', signal: options?.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ useSystemProxy: enabled, proxyUrl, refreshOnly: options?.refreshOnly }),
  })
  const body = await response.json() as { error?: string }
  if (!response.ok) throw new Error(body.error ?? '系统代理设置失败。')
}

export async function refreshActiveModelProxy(apiBase: string, signal: AbortSignal) {
  if (!isTauri()) return
  const settings = await fetchProviderSettings(apiBase, signal)
  if (!settings.useSystemProxy) return
  const url = settings.providers.find(provider => provider.id === settings.activeProviderId)?.baseUrl ?? settings.legacyModel?.baseUrl
  if (url) await syncSystemProxy(apiBase, url, true, { refreshOnly: true, signal })
}

function ModelSettings({ apiBase }: ModelSettingsProps) {
  const [settings, setSettings] = useState<ProviderSettingsResponse>({ providers: [], activeProviderId: '', activeModelId: '', designModelPools: { fast: null, quality: null }, useSystemProxy: false })
  const [editingProviderId, setEditingProviderId] = useState('')
  const [name, setName] = useState('')
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1')
  const [api, setApi] = useState<CompatibleApi>('openai-completions')
  const [apiKey, setApiKey] = useState('')
  const [models, setModels] = useState<DiscoveredModel[]>([])
  const [activeModelId, setActiveModelId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [warning, setWarning] = useState('')
  const [editingBaseUrl, setEditingBaseUrl] = useState('')
  const [editingHasStoredKey, setEditingHasStoredKey] = useState(false)
  const selectedModel = models.find((model) => model.id === activeModelId)
  const canReuseStoredKey = Boolean(editingProviderId && editingHasStoredKey
    && normalizeBaseUrlForCompare(baseUrl) === editingBaseUrl)
  const canDiscover = Boolean(baseUrl.trim()) && (Boolean(apiKey.trim()) || canReuseStoredKey)

  useEffect(() => {
    let active = true
    void fetchProviderSettings(apiBase).then((value) => {
      if (active) {
        setSettings(value)
        if (value.clearedDesignModels?.length) setWarning(formatClearances(value.clearedDesignModels))
      }
    }).catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : '无法连接 Pi Runtime。')
    })
    return () => { active = false }
  }, [apiBase])

  async function changeProxySetting(enabled: boolean) {
    const activeProvider = settings.providers.find((provider) => provider.id === settings.activeProviderId)
    const targetUrl = activeProvider?.baseUrl ?? baseUrl
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await syncSystemProxy(apiBase, targetUrl, enabled)
      setSettings((current) => ({ ...current, useSystemProxy: enabled }))
      setNotice(enabled ? '模型服务将通过 Windows 系统代理访问。' : '模型服务已切换为直连或 PI_HTTP_PROXY 环境配置。')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '系统代理设置失败。')
    } finally {
      setBusy(false)
    }
  }

  async function discoverModels() {
    setBusy(true)
    setError('')
    setNotice('')
    setWarning('')
    try {
      if (settings.useSystemProxy) await syncSystemProxy(apiBase, baseUrl, true)
      const response = await fetchLocalApi(`${apiBase}/api/models/discover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl, apiKey, providerId: canReuseStoredKey ? editingProviderId : undefined }),
      })
      const body = await response.json() as { models?: DiscoveredModel[]; error?: string }
      if (!response.ok) throw new Error(body.error ?? '模型列表获取失败。')
      const discovered = body.models ?? []
      setModels((current) => {
        const capabilities = new Map(current.map((model) => [model.id, model.supportsImages]))
        return discovered.map((model) => ({ ...model, supportsImages: capabilities.get(model.id) ?? model.supportsImages }))
      })
      setActiveModelId((current) => discovered.some((model) => model.id === current) ? current : discovered[0]?.id ?? '')
      setNotice(`已读取 ${body.models?.length ?? 0} 个模型。`)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '模型列表获取失败。')
    } finally {
      setBusy(false)
    }
  }

  async function saveProvider() {
    setBusy(true)
    setError('')
    setNotice('')
    setWarning('')
    try {
      if (settings.useSystemProxy) await syncSystemProxy(apiBase, baseUrl, true)
      const response = await fetch(`${apiBase}/api/models/providers`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: editingProviderId || undefined, name, baseUrl, api, apiKey, models, activeModelId }),
      })
      const body = await response.json() as Partial<ProviderSettingsResponse> & { error?: string }
      if (!response.ok) throw new Error(body.error ?? '模型服务保存失败。')
      setSettings(normalizeProviderSettings(body))
      setWarning(formatClearances(body.clearedDesignModels ?? []))
      resetForm()
      setNotice('模型服务已保存，当前模型已设为活动模型。')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '模型服务保存失败。')
    } finally {
      setBusy(false)
    }
  }

  async function selectModel(providerId: string, modelId: string) {
    setError('')
    try {
      if (settings.useSystemProxy) {
        const provider = settings.providers.find((item) => item.id === providerId)
        if (provider) await syncSystemProxy(apiBase, provider.baseUrl, true)
      }
      const response = await fetch(`${apiBase}/api/models/active`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId, modelId }),
      })
      const body = await response.json() as { error?: string }
      if (!response.ok) throw new Error(body.error ?? '模型切换失败。')
      setSettings((current) => ({ ...current, activeProviderId: providerId, activeModelId: modelId }))
      setNotice('活动模型已切换。')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '模型切换失败。')
    }
  }

  async function selectDesignModel(role: DesignModelRole, value: string) {
    setBusy(true)
    setError('')
    setNotice('')
    setWarning('')
    try {
      const assignment = value ? JSON.parse(value) as DesignModelAssignment : null
      const response = await fetch(`${apiBase}/api/models/design-pools`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [role]: assignment }),
      })
      const body = await response.json() as Partial<ProviderSettingsResponse> & { error?: string }
      if (!response.ok) throw new Error(body.error ?? '长程设计模型保存失败。')
      setSettings(normalizeProviderSettings(body))
      setWarning(formatClearances(body.clearedDesignModels ?? []))
      setNotice(`${role === 'fast' ? '快速模型' : '质量模型'}已更新。`)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '长程设计模型保存失败。')
    } finally {
      setBusy(false)
    }
  }

  async function deleteProvider(provider: StoredProvider) {
    if (!window.confirm(`删除模型服务“${provider.name}”？`)) return
    setError('')
    setNotice('')
    setWarning('')
    try {
      const response = await fetch(`${apiBase}/api/models/providers/${encodeURIComponent(provider.id)}`, { method: 'DELETE' })
      const body = await response.json() as Partial<ProviderSettingsResponse> & { error?: string }
      if (!response.ok) throw new Error(body.error ?? '模型服务删除失败。')
      setSettings(normalizeProviderSettings(body))
      setWarning(formatClearances(body.clearedDesignModels ?? []))
      if (editingProviderId === provider.id) resetForm()
      setNotice('模型服务已删除。')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '模型服务删除失败。')
    }
  }

  function editProvider(provider: StoredProvider) {
    setEditingProviderId(provider.id)
    setEditingBaseUrl(normalizeBaseUrlForCompare(provider.baseUrl))
    setEditingHasStoredKey(provider.apiKeyConfigured)
    setName(provider.name)
    setBaseUrl(provider.baseUrl)
    setApi(provider.api)
    setApiKey('')
    setModels(provider.models)
    setActiveModelId(settings.activeProviderId === provider.id ? settings.activeModelId : provider.models[0]?.id ?? '')
    setError('')
    setNotice('')
    setWarning('')
  }

  function resetForm() {
    setEditingProviderId('')
    setEditingBaseUrl('')
    setEditingHasStoredKey(false)
    setName('')
    setBaseUrl('https://api.openai.com/v1')
    setApi('openai-completions')
    setApiKey('')
    setModels([])
    setActiveModelId('')
  }

  return (
    <section className="model-settings-page">
      <header className="editor-page-heading">
        <div className="file-breadcrumb"><span>设置</span><span>/</span><strong>AI 服务</strong></div>
        <h1>模型与服务</h1>
        <p>管理模型服务、活动模型，以及长程硬件设计使用的快速与质量模型。</p>
      </header>

      <section className="model-proxy-setting" aria-label="AI 服务网络">
        <div className="model-proxy-copy"><strong>通过系统代理访问 AI 服务</strong><span>按当前模型服务地址解析 Windows 系统代理，适用于代理网络环境。</span></div>
        <button className={`ide-toggle ${settings.useSystemProxy ? 'enabled' : ''}`} type="button" role="switch" aria-checked={settings.useSystemProxy} disabled={busy} onClick={() => void changeProxySetting(!settings.useSystemProxy)}><span />{settings.useSystemProxy ? '已开启' : '关闭'}</button>
      </section>

      {settings.legacyModel && <div className="legacy-model-note"><Server size={15} /><span>当前环境仍配置了旧模型 {settings.legacyModel.id}。添加并选择新服务后将使用新配置。</span></div>}
      {warning && <div className="ide-inline-error" role="alert">{warning}</div>}

      <section className="provider-list-section" aria-labelledby="configured-providers-title">
        <div className="ide-section-heading"><h2 id="configured-providers-title">已配置服务</h2><button className="ide-action-button" onClick={() => { resetForm(); setNotice(''); setError('') }}><Plus size={14} />添加服务</button></div>
        {settings.providers.length === 0 ? <div className="ide-empty-row">尚未添加模型服务。</div> : settings.providers.map((provider) => <article className={`provider-row ${settings.activeProviderId === provider.id ? 'active-provider' : ''}`} key={provider.id}>
          <div className="provider-row-icon"><Server size={16} /></div>
          <div className="provider-row-copy"><strong>{provider.name}</strong><span>{provider.baseUrl}</span><small>{provider.models.length} 个模型 · {provider.apiKeyConfigured ? 'API Key 已保存' : '需要 API Key'}</small></div>
          <select aria-label={`${provider.name} 的活动模型`} value={settings.activeProviderId === provider.id ? settings.activeModelId : ''} onChange={(event) => void selectModel(provider.id, event.target.value)}>
            <option value="" disabled>选择模型</option>
            {provider.models.map((model) => <option value={model.id} key={model.id} disabled={!provider.apiKeyConfigured}>{model.name}{provider.apiKeyConfigured ? '' : '（需配置有效 API Key）'}</option>)}
          </select>
          <button className="ide-icon-button" title="编辑服务" aria-label={`编辑 ${provider.name}`} onClick={() => editProvider(provider)}><KeyRound size={14} /></button>
          <button className="ide-icon-button danger" title="删除服务" aria-label={`删除 ${provider.name}`} onClick={() => void deleteProvider(provider)}><Trash2 size={14} /></button>
        </article>)}
      </section>

      <section className="design-model-pools" aria-labelledby="design-model-pools-title">
        <div className="ide-section-heading"><h2 id="design-model-pools-title">长程设计模型</h2><span className="design-pool-caption">使用上方已配置的模型服务</span></div>
        <p>为多阶段设计任务指定执行模型。选择“自动匹配”时，将从已配置服务中寻找兼容候选。</p>
        <div className="design-pool-grid">
          {([
            { role: 'fast' as const, title: '快速模型', detail: '阶段执行、资料整理与工具工作项' },
            { role: 'quality' as const, title: '质量模型', detail: '总体计划、关键决策与阶段审查' },
          ]).map(({ role, title, detail }) => {
            const selected = settings.designModelPools[role]
            const value = selected ? JSON.stringify(selected) : ''
            const provider = selected && settings.providers.find((item) => item.id === selected.providerId)
            const model = provider?.models.find((item) => item.id === selected?.modelId)
            return <label className="design-pool-card" key={role}>
              <span className="design-pool-card-heading"><strong>{title}</strong><small>{detail}</small></span>
              <select aria-label={title} disabled={busy} value={value} onChange={(event) => void selectDesignModel(role, event.target.value)}>
                <option value="">自动匹配候选</option>
                {settings.providers.flatMap((item) => item.models.map((configuredModel) => <option
                  value={JSON.stringify({ providerId: item.id, modelId: configuredModel.id })}
                  key={`${item.id}:${configuredModel.id}`}
                  disabled={!item.apiKeyConfigured}
                >{item.name} · {configuredModel.name}{item.apiKeyConfigured ? '' : '（需配置有效 API Key）'}</option>))}
              </select>
              <small className="design-pool-status">{selected ? model ? `${provider?.name} · ${model.name}${provider?.apiKeyConfigured ? '' : '（需配置 API Key）'}` : '已选择的模型不可用' : '按兼容候选自动选择（仅使用凭据有效的服务）'}</small>
            </label>
          })}
        </div>
      </section>

      <section className="provider-editor" aria-labelledby="provider-editor-title">
        <div className="ide-section-heading"><h2 id="provider-editor-title">{editingProviderId ? '编辑服务' : '添加 OpenAI 兼容服务'}</h2>{editingProviderId && <button className="ide-icon-button" title="取消编辑" aria-label="取消编辑" onClick={resetForm}><X size={15} /></button>}</div>
        <div className="provider-form-grid">
          <label>服务名称<input value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：公司模型网关" /></label>
          <label>API 类型<select value={api} onChange={(event) => setApi(event.target.value as CompatibleApi)}><option value="openai-completions">Chat Completions</option><option value="openai-responses">Responses</option></select></label>
          <label className="provider-form-wide">Base URL<input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="https://api.example.com/v1" /></label>
          <label className="provider-form-wide">API Key<input type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder={editingProviderId ? '留空以保留已保存的 Key' : '输入 API Key'} autoComplete="new-password" /></label>
          {selectedModel && <label className="provider-form-wide">{selectedModel.name} 的输入能力<select disabled={busy} value={selectedModel.supportsImages ? 'image' : 'text'} onChange={(event) => {
            const supportsImages = event.target.value === 'image'
            setModels((current) => current.map((model) => model.id === selectedModel.id ? { ...model, supportsImages } : model))
          }}><option value="text">仅文本</option><option value="image">文本与图片</option></select></label>}
        </div>
        <div className="provider-form-actions">
          <button className="ide-secondary-button" disabled={busy || !canDiscover} onClick={() => void discoverModels()}>{busy ? <span className="spinner" /> : <RefreshCw size={14} />}{busy ? '处理中…' : '获取模型列表'}</button>
          {models.length > 0 && <label className="active-model-field">活动模型<select value={activeModelId} onChange={(event) => setActiveModelId(event.target.value)}>{models.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}</select></label>}
          <button className="ide-primary-button" disabled={busy || !name.trim() || !baseUrl.trim() || models.length === 0 || !activeModelId} onClick={() => void saveProvider()}><Check size={14} />保存并使用</button>
        </div>
        {error && <div className="ide-inline-error" role="alert">{error}</div>}
        {notice && <div className="ide-inline-notice" role="status">{notice}</div>}
      </section>
      <p className="settings-footnote">API Key 由 Pi Runtime 凭据存储保管，不会保存在浏览器存储中。模型服务配置保存在本机用户数据目录。</p>
    </section>
  )
}

export default ModelSettings

async function fetchLocalApi(url: string, init?: RequestInit): Promise<Response> {
  let lastError: unknown
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      return await fetch(url, init)
    } catch (error) {
      init?.signal?.throwIfAborted()
      lastError = error
      if (attempt < 7) await new Promise((resolve) => window.setTimeout(resolve, 400))
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Pi Runtime 未连接。')
}

function normalizeProviderSettings(value: Partial<ProviderSettingsResponse>): ProviderSettingsResponse {
  return {
    providers: Array.isArray(value.providers) ? value.providers : [],
    activeProviderId: typeof value.activeProviderId === 'string' ? value.activeProviderId : '',
    activeModelId: typeof value.activeModelId === 'string' ? value.activeModelId : '',
    designModelPools: {
      fast: value.designModelPools?.fast ?? null,
      quality: value.designModelPools?.quality ?? null,
    },
    useSystemProxy: value.useSystemProxy === true,
    legacyModel: value.legacyModel,
    clearedDesignModels: Array.isArray(value.clearedDesignModels) ? value.clearedDesignModels : [],
  }
}

function formatClearances(items: DesignModelClearance[]) {
  if (items.length === 0) return ''
  const lines = items.map((item) => {
    const role = item.role === 'fast' ? '快速模型' : '质量模型'
    const target = `${item.providerName} · ${item.modelName}`
    if (item.reason === 'provider-removed') return `${role}已失效：所引用的服务“${item.providerName}”已删除，原模型 ${target} 已清除。`
    if (item.reason === 'model-removed') return `${role}已失效：服务“${item.providerName}”中已无模型 ${item.modelName}，原模型 ${target} 已清除。`
    return `${role}已失效：原配置 ${target} 指向的服务或模型不存在，已清除，请重新选择。`
  })
  return [...new Set(lines)].join(' ')
}

function normalizeBaseUrlForCompare(value: string) {
  const trimmed = value.trim()
  if (!trimmed) return ''
  try {
    return new URL(trimmed).href.replace(/\/+$/, '')
  } catch {
    return trimmed.replace(/\/+$/, '')
  }
}

async function fetchProviderSettings(apiBase: string, signal?: AbortSignal) {
  const response = await fetchLocalApi(`${apiBase}/api/models/providers`, { signal })
  const body = await response.json() as Partial<ProviderSettingsResponse> & { error?: string }
  if (!response.ok) throw new Error(body.error ?? '无法读取模型服务。')
  return normalizeProviderSettings(body)
}
