// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { useEffect, useState } from 'react'

type LcscStatus = {
  apiKeyConfigured: boolean
  endpointConfigured: boolean
  connected: boolean
  tools: string[]
  missingTools: string[]
  webViewEnabled: boolean
  error?: string
}

async function requestLcscStatus(url: string, options?: RequestInit): Promise<LcscStatus> {
  const response = await fetch(url, options)
  const isJson = response.headers.get('content-type')?.toLowerCase().includes('application/json')
  if (!isJson && response.status === 404) {
    throw new Error('当前 Pi Runtime 未提供立创商城设置接口，请重启 Pi Runtime 后刷新状态。')
  }
  const body = isJson ? await response.json().catch(() => null) : null
  if (!response.ok && typeof body?.error === 'string') throw new Error(body.error)
  if (!response.ok || !Array.isArray(body?.tools) || !Array.isArray(body?.missingTools)) {
    throw new Error(`立创商城设置接口响应异常（HTTP ${response.status}），请检查 Pi Runtime 后重试。`)
  }
  return body
}

export default function LcscSettings({ apiBase }: { apiBase: string }) {
  const [status, setStatus] = useState<LcscStatus>()
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function refresh(clearError = true) {
    setStatus(await requestLcscStatus(`${apiBase}/api/lcsc/settings`))
    if (clearError) setError('')
  }

  useEffect(() => {
    let active = true
    void requestLcscStatus(`${apiBase}/api/lcsc/settings`).then(body => {
      if (active) setStatus(body)
    }).catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '无法读取立创商城设置。') })
    return () => { active = false }
  }, [apiBase])

  async function configure(action: 'save' | 'remove') {
    if (action === 'remove' && !window.confirm('移除立创商城 API Key？')) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const body = await requestLcscStatus(`${apiBase}/api/lcsc/settings`, {
        method: action === 'save' ? 'PUT' : 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        ...(action === 'save' ? { body: JSON.stringify({ apiKey }) } : {}),
      })
      setStatus(body)
      setApiKey('')
      setNotice(action === 'save' ? '密钥已在本机保存，连接状态已刷新。' : '密钥已移除。')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '立创商城设置操作失败。')
      void refresh(false).catch(() => undefined)
    } finally {
      setBusy(false)
    }
  }

  async function setWebViewEnabled(enabled: boolean) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const body = await requestLcscStatus(`${apiBase}/api/lcsc/webview`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      })
      setStatus(body)
      setNotice(enabled ? '立创商城 WebView2 检索已启用。' : '立创商城 WebView2 检索已关闭。')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法更新 WebView2 设置。')
      void refresh(false).catch(() => undefined)
    } finally {
      setBusy(false)
    }
  }

  return <section className="model-settings-page">
    <header className="editor-page-heading"><h1>立创商城</h1></header>
    <section className="provider-editor" aria-labelledby="lcsc-heading">
      <div className="ide-section-heading"><h2 id="lcsc-heading">立创商城工具组</h2><span>{status ? status.connected ? `已连接 · ${status.tools.length}/13` : status.apiKeyConfigured ? '未连接' : '未配置' : error ? '读取失败' : '正在读取…'}</span></div>
      <p>用于商品搜索、详情、替代料、规格书、渠道、BOM 和现货链接。商城数据以工具返回为准；只生成链接，不代下单。</p>
      <label className="provider-form-wide"><input type="checkbox" checked={status?.webViewEnabled ?? false} disabled={busy || !status} onChange={event => void setWebViewEnabled(event.target.checked)} /> 启用旧版立创商城 WebView2 检索（默认关闭）</label>
      <div className="provider-form-grid"><label className="provider-form-wide">立创商城 API Key<input type="password" autoComplete="new-password" value={apiKey} disabled={busy} onChange={event => setApiKey(event.target.value)} placeholder={status?.apiKeyConfigured ? '输入新密钥以替换' : '输入 API Key'} /></label></div>
      <div className="provider-form-actions">
        <button className="ide-primary-button" disabled={busy || !apiKey.trim()} onClick={() => void configure('save')}>保存并连接</button>
        <button className="ide-secondary-button" disabled={busy || !status?.apiKeyConfigured} onClick={() => void configure('remove')}>移除密钥</button>
        <button className="ide-secondary-button" disabled={busy} onClick={() => void refresh().catch(cause => setError(cause instanceof Error ? cause.message : '刷新失败。'))}>刷新状态</button>
        {busy && <span role="status">正在处理…</span>}
      </div>
      {status?.error && <div className="ide-inline-error" role="status">{status.error}</div>}
      {status?.missingTools.length ? <p className="settings-footnote">服务端未提供：{status.missingTools.join('、')}</p> : null}
      <p className="settings-footnote">密钥保存在本机，不会返回前端配置或聊天内容。现有 WebView2 检索保留，默认关闭。</p>
      {error && <div className="ide-inline-error" role="alert">{error}</div>}
      {notice && <div className="ide-inline-notice" role="status">{notice}</div>}
    </section>
  </section>
}
