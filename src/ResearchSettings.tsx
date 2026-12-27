// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { useEffect, useState } from 'react'

type ResearchStatus = { apiKeyConfigured: boolean }

export default function ResearchSettings({ apiBase }: { apiBase: string }) {
  return <section className="model-settings-page">
    <header className="editor-page-heading"><h1>资料检索</h1></header>
    <CredentialSettings endpoint={`${apiBase}/api/research`} service="Tavily" />
    <CredentialSettings endpoint={`${apiBase}/api/research/jina`} service="Jina" />
    <p className="settings-footnote">密钥保存在本机，保存或移除后立即生效。</p>
  </section>
}

function CredentialSettings({ endpoint, service }: { endpoint: string; service: 'Tavily' | 'Jina' }) {
  const [status, setStatus] = useState<ResearchStatus | null>(null)
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let active = true
    void fetch(`${endpoint}/settings`)
      .then(async response => {
        const body = await response.json()
        if (!response.ok) throw new Error(body.error ?? '无法读取资料检索设置。')
        if (active) setStatus(body)
      })
      .catch(() => { if (active) setError('无法读取资料检索设置，请确认 Pi Runtime 已连接。') })
    return () => { active = false }
  }, [endpoint])

  async function configure(action: 'test' | 'save' | 'remove') {
    if (action === 'remove' && !window.confirm(`移除 ${service} 密钥？`)) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(`${endpoint}/${action === 'test' ? 'test' : 'settings'}`, {
        method: action === 'test' ? 'POST' : action === 'save' ? 'PUT' : 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        ...(action !== 'remove' ? { body: JSON.stringify({ apiKey }) } : {}),
      })
      const body = await response.json()
      if (!response.ok) throw new Error(body.error ?? `${service} 配置操作失败。`)
      if (action === 'test') {
        setNotice(`${service} 连接测试成功。测试不会保存输入的密钥。`)
      } else {
        setStatus(body)
        setApiKey('')
        setNotice(action === 'save' ? '密钥已保存并立即生效。' : '密钥已移除。')
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `${service} 配置操作失败。`)
    } finally {
      setBusy(false)
    }
  }

  return <section className="provider-editor" aria-labelledby={`${service}-heading`}>
      <div className="ide-section-heading"><h2 id={`${service}-heading`}>{service}</h2><span>{status ? status.apiKeyConfigured ? '已配置' : '未配置' : error ? '状态不可用' : '正在读取…'}</span></div>
      <div className="provider-form-grid"><label className="provider-form-wide">{service} API Key<input type="password" autoComplete="new-password" value={apiKey} disabled={busy} onChange={event => { setApiKey(event.target.value); setNotice('') }} placeholder={status?.apiKeyConfigured ? '输入新密钥以替换，留空可测试已保存密钥' : `输入 ${service} API Key`} /></label></div>
      <div className="provider-form-actions">
        <button className="ide-secondary-button" disabled={busy || (!apiKey.trim() && !status?.apiKeyConfigured)} onClick={() => void configure('test')}>测试连接</button>
        <button className="ide-primary-button" disabled={busy || !apiKey.trim()} onClick={() => void configure('save')}>保存密钥</button>
        <button className="ide-secondary-button" disabled={busy || !status?.apiKeyConfigured} onClick={() => void configure('remove')}>移除密钥</button>
        {busy && <span role="status">正在处理…</span>}
      </div>
      <p className="settings-footnote">测试会发起实际检索请求，可能消耗 {service} 用量。</p>
      {error && <div className="ide-inline-error" role="alert">{error}</div>}
      {notice && <div className="ide-inline-notice" role="status">{notice}</div>}
  </section>
}
