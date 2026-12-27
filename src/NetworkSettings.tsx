// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { useEffect, useState } from 'react'

type LcscWebViewDiagnostic = {
  windowFound: boolean
  mainDomain: string
  loginTaskWaiting: boolean | null
  page: null | {
    host: string
    readyState: string
    authenticationState?: 'authenticated' | 'login_required' | 'unknown'
    loginPromptVisible: boolean
    loginLinkVisible: boolean
    accountLinkVisible: boolean
    accountGreetingVisible: boolean
  }
}

type NetworkStatus = {
  proxy: 'system' | 'direct' | 'unknown'
  desktopConnected: boolean
  cacheSeconds: number
  services: { id: string; label: string; state: 'available' | 'unavailable' | 'checking' | 'unknown'; reason: string }[]
}

const labels = { available: '可用', unavailable: '不可用', checking: '检测中', unknown: '待检测' }

export default function NetworkSettings({ apiBase }: { apiBase: string }) {
  const [status, setStatus] = useState<NetworkStatus>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [diagnostic, setDiagnostic] = useState<LcscWebViewDiagnostic | null>(null)
  const [diagnosticBusy, setDiagnosticBusy] = useState(false)
  const url = `${apiBase}/api/research/network`

  useEffect(() => {
    const controller = new AbortController()
    let timer: number | undefined
    async function refresh() {
      try {
        const response = await fetch(url, { signal: controller.signal })
        if (!response.ok) throw new Error()
        setStatus(await response.json())
        setError('')
      } catch {
        if (!controller.signal.aborted) setError('无法读取网络状态，请检查 Pi Runtime 连接。')
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(() => void refresh(), 800)
      }
    }
    void refresh()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [url])

  async function check() {
    setBusy(true)
    try {
      const response = await fetch(url, { method: 'POST' })
      if (!response.ok) throw new Error()
      setStatus(await response.json())
    } catch {
      setError('无法启动连通性检测。')
    } finally {
      setBusy(false)
    }
  }

  async function diagnoseLcscWebView() {
    if (diagnosticBusy) return
    setDiagnosticBusy(true)
    setError('')
    try {
      const response = await fetch(`${apiBase}/api/debug/lcsc-webview`, { cache: 'no-store' })
      const body = await response.json() as LcscWebViewDiagnostic & { error?: string }
      if (!response.ok) throw new Error(body.error ?? '无法读取立创商城 WebView2 状态。')
      setDiagnostic(body)
    } catch (cause) {
      setError(`WebView2 诊断失败：${cause instanceof Error ? cause.message : String(cause)}`)
      setDiagnostic(null)
    } finally {
      setDiagnosticBusy(false)
    }
  }

  function authenticationStateLabel(page: NonNullable<LcscWebViewDiagnostic['page']>) {
    const state = page.authenticationState
      ?? (page.accountLinkVisible && page.accountGreetingVisible
        ? 'authenticated'
        : page.loginPromptVisible && !page.accountLinkVisible ? 'login_required' : 'unknown')
    return state === 'authenticated' ? '检测到已登录' : state === 'login_required' ? '页面要求登录' : '页面状态不足以判断'
  }

  return <section className="model-settings-page">
    <header className="editor-page-heading"><h1>网络与代理</h1><p>检索遵循系统代理设置。检测可能消耗已配置搜索服务的用量。</p></header>
    <section className="provider-editor">
      <div className="ide-section-heading"><h2>检索连通性</h2><button className="ide-secondary-button" disabled={busy || status?.services.some(service => service.state === 'checking')} onClick={() => void check()}>重新检测</button></div>
      <p>系统代理：{status?.proxy === 'system' ? '已检测到代理' : status?.proxy === 'direct' ? '直连' : '待检测'}。{status && `检测结果保留 ${status.cacheSeconds} 秒。`}</p>
      {status?.desktopConnected === false && <p>内置 WebView2 搜索需要 Windows 桌面应用在线。</p>}
      <ul className="network-service-list">{status?.services.map(service => <li key={service.id}><strong>{service.label}</strong><span>{labels[service.state]}{service.reason && ` · ${service.reason}`}</span></li>)}</ul>
      {error && <div role="alert" className="ide-inline-error">{error}</div>}
    </section>
    <section className="provider-editor" aria-labelledby="lcsc-diagnostic-heading">
      <div className="ide-section-heading"><h2 id="lcsc-diagnostic-heading">立创商城 WebView2 诊断</h2><button className="ide-secondary-button" disabled={diagnosticBusy} onClick={() => void diagnoseLcscWebView()}>{diagnosticBusy ? '正在检查…' : '运行只读诊断'}</button></div>
      <p>按需读取窗口、页面加载和登录状态标记；不读取 Cookie、令牌或页面正文。</p>
      {diagnostic && <div className="research-diagnostic" role="status">
        <span>窗口：{diagnostic.windowFound ? '已创建' : '未创建'}</span>
        <span>筛选任务：{diagnostic.loginTaskWaiting === null ? '状态不可用' : diagnostic.loginTaskWaiting ? '等待登录后继续' : '当前没有等待登录的任务'}</span>
        {diagnostic.page && <>
          <span>登录状态：{authenticationStateLabel(diagnostic.page)}</span>
          <span>当前主机：{diagnostic.page.host}</span>
          <span>页面：{diagnostic.page.readyState}</span>
          <span>页面检测到登录提示：{diagnostic.page.loginPromptVisible ? '是' : '否'}</span>
          <span>页面可见登录入口：{diagnostic.page.loginLinkVisible ? '是' : '否'}</span>
          <span>账户链接：{diagnostic.page.accountLinkVisible ? '存在' : '未检测到'}</span>
          <span>账户问候语：{diagnostic.page.accountGreetingVisible ? '存在' : '未检测到'}</span>
        </>}
      </div>}
    </section>
  </section>
}
