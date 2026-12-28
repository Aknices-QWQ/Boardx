// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import { useEffect, useState } from 'react'

const labels: Record<string, string> = {
  AVAILABLE: '可用', RESERVED: '已预留', STARTING: '启动中', RUNNING: '运行中', SAVING: '核验保存',
  RELEASING: '释放中', QUARANTINED: '已隔离', ERROR: '故障', CHECKPOINT: '已建立检查点',
}
const limits = [
  ['maxConcurrent', '最大并发实例'], ['maxBoxes', '最大沙箱数'], ['reserveGiB', '保留内存（GiB）'],
  ['instanceGiB', '单实例估算（GiB）'], ['idleSeconds', '空闲保留（秒）'], ['waitSeconds', '排队超时（秒）'],
  ['leaseSeconds', '租约超时（秒）'], ['maxQueue', '队列长度上限'],
] as const
type LimitKey = typeof limits[number][0]
type Status = {
  paused: boolean; dynamicLimit: number; limits: Record<LimitKey, number> & { autoCreate: boolean };
  pressure?: { free: number; commitFree: number; cpu: number };
  boxes: { id: string; state: string; memoryBytes: number; error?: string; lease?: {session: string; since: number; clean: boolean} }[];
  queue: {session: string; since: number; priority: number}[];
  workspaces: {session: string; revision?: string; checkedAt?: number; manifest?: string}[];
  history: {at: number; state: string; box?: string; session?: string; detail?: string}[];
}
const gib = (bytes?: number) => bytes === undefined ? '—' : `${(bytes / 1024 ** 3).toFixed(2)} GiB`
const timestamp = (value?: number) => value ? new Date(value).toLocaleString() : '—'

export default function EdaSandboxSettings({ apiBase, sessionId }: { apiBase: string; sessionId?: string }) {
  const url = `${apiBase}/api/eda-sandboxes`
  const [status, setStatus] = useState<Status>()
  const [draft, setDraft] = useState<Status['limits']>()
  const [chosenSession, setChosenSession] = useState('')
  const [source, setSource] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    const load = async () => {
      try {
        const response = await fetch(url, { signal: controller.signal })
        const result = await response.json()
        if (!response.ok) throw new Error(result.error ?? '读取沙箱状态失败。')
        if (!cancelled) { setStatus(result); setDraft(current => current ?? result.limits) }
      } catch (reason) { if (!cancelled) setError(String(reason instanceof Error ? reason.message : reason)) }
    }
    void load()
    const timer = window.setInterval(() => void load(), 5000)
    return () => { cancelled = true; controller.abort(); window.clearInterval(timer) }
  }, [url])

  async function send(input: object) {
    setBusy(true)
    setError('')
    try {
      const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? '更新沙箱失败。')
      setStatus(result)
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setBusy(false) }
  }

  const selectedSession = chosenSession || sessionId
  const current = status?.workspaces.find(item => item.session === selectedSession)
  return <section className="model-settings-page" aria-label="嘉立创 EDA 沙箱">
    <header className="editor-page-heading"><h1>嘉立创 EDA 沙箱</h1><p>独立保存会话工程，按需租用嘉立创实例。</p></header>
    {error && <p role="alert" className="ide-inline-error">{error}</p>}
    {status && <>
      <section className="provider-editor">
      <div className="ide-section-heading"><h2>资源概览</h2><button className="ide-secondary-button" type="button" disabled={busy} onClick={() => void send({ action: 'settings', settings: { paused: !status.paused } })}>{status.paused ? '恢复资源调度' : '暂停资源调度'}</button></div>
      <p>{status.boxes.length} 个沙箱 · {status.boxes.filter(box => box.state === 'AVAILABLE').length} 可用 · {status.boxes.filter(box => box.state === 'RUNNING').length} 运行中 · 动态并发 {status.dynamicLimit} · {status.queue.length} 排队</p>
      <p>可用物理内存 {gib(status.pressure?.free)} · 可提交内存 {gib(status.pressure?.commitFree)} · CPU {status.pressure ? `${status.pressure.cpu}%` : '—'}</p>
      </section>
      <section className="provider-editor">
      <div className="ide-section-heading"><h2>会话工程</h2></div>
      <label>会话 <select value={chosenSession} onChange={event => { setChosenSession(event.target.value); setSource('') }}>
        <option value="">当前 Boardx 会话</option>
        {status.workspaces.filter(item => item.session !== sessionId).map(item => <option key={item.session} value={item.session}>{item.session}{item.manifest ? ` · ${item.manifest}` : ' · 待登记工程'}</option>)}
      </select></label>
      <p>{current?.manifest ? `${current.manifest} · 最近检查点 ${timestamp(current.checkedAt)}` : '尚未登记独立工程。选择保存版 .eprj3 后会创建本地独立副本。'}</p>
      {selectedSession && !current?.manifest && <form onSubmit={event => { event.preventDefault(); void send({ action: 'provision', session: selectedSession, manifest: source.trim() }) }}>
        <label>本地 .eprj3 路径 <input value={source} onChange={event => setSource(event.target.value)} /></label>
        <button className="ide-secondary-button" type="submit" disabled={busy || !source.trim()}>登记工程副本</button>
      </form>}
      </section>
      <section className="provider-editor">
      <div className="ide-section-heading"><h2>沙箱与租约</h2></div>
      {status.boxes.map(box => <div key={box.id}>
        <p><strong>{box.id}</strong> · {labels[box.state] ?? box.state} · {gib(box.memoryBytes)}{box.lease && ` · ${box.lease.session} · ${timestamp(box.lease.since)} · ${box.lease.clean ? '无待确认修改' : '保存待核对'}`}</p>
        {box.error && <p>{box.error}</p>}
        {box.state === 'RUNNING' && <>
          <button className="ide-secondary-button" type="button" disabled={busy} onClick={() => void send({ box: box.id, action: 'release' })}>请求安全释放</button>
          <button className="ide-secondary-button" type="button" disabled={busy || status.paused} onClick={() => void send({ box: box.id, action: 'restart' })}>重启实例</button>
        </>}
        {box.state === 'QUARANTINED' || box.state === 'ERROR' ?
          <button className="ide-secondary-button" type="button" disabled={busy} onClick={() => void send({ box: box.id, action: 'recover' })}>检查并恢复</button> :
          <button className="ide-secondary-button" type="button" disabled={busy} onClick={() => void send({ box: box.id, action: 'quarantine' })}>隔离</button>}
      </div>)}
      <h4>等待队列</h4>
      {status.queue.length ? <ol>{status.queue.map((item, index) => <li key={`${item.session}:${index}`}>{item.session} · 优先级 {item.priority} · {timestamp(item.since)}</li>)}</ol> : <p>当前没有等待任务。</p>}
      </section>
      <section className="provider-editor">
      <div className="ide-section-heading"><h2>资源限制</h2></div>
      {draft && <form onSubmit={event => { event.preventDefault(); void send({ action: 'settings', settings: draft }) }}>
        {limits.map(([key, label]) => <p key={key}><label>{label} <input type="number" min="0.5" step={key.endsWith('GiB') ? '0.5' : '1'} value={draft[key]} onChange={event => setDraft({ ...draft, [key]: event.target.valueAsNumber })} /></label></p>)}
        <label><input type="checkbox" checked={draft.autoCreate} onChange={event => setDraft({ ...draft, autoCreate: event.target.checked })} /> 资源充足时创建受管沙箱</label>{' '}
        <button className="ide-secondary-button" type="submit" disabled={busy}>保存限制</button>
      </form>}
      </section>
      <section className="provider-editor">
      <div className="ide-section-heading"><h2>最近检查点与异常</h2></div>
      <ul>{status.history.filter(item => ['QUARANTINED', 'ERROR', 'CHECKPOINT', 'RESOURCE_SAMPLE_FAILED'].includes(item.state)).map((item, index) =>
        <li key={`${item.at}:${index}`}>{timestamp(item.at)} · {labels[item.state] ?? item.state} · {item.box ?? item.session} {item.detail}</li>)}</ul>
      </section>
    </>}
  </section>
}
