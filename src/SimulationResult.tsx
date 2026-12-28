// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { useCallback, useEffect, useState, type FormEvent } from 'react'
import './SimulationResult.css'

type Signal = { name: string; unit: string }
type Case = { index: number; label: string; status: string; error?: string; artifacts?: { raw: string };
  waveform?: { signals: Signal[]; signalCount: number; complex: boolean; axis?: Signal };
  check?: Check; checks?: Record<string, Check> }
type Check = { status: string; unit?: string; value?: number; error?: string }
type Status = { status: string; progress: { finished: number; total: number }; cases: Case[]; error?: string; stoppedEarly?: boolean }
type Catalog = { signals: Signal[]; signalCount: number }
type Waveform = { image?: string; unit: string; samples: number; min?: [number, number]; max?: [number, number] }
const busy = (status: string) => status === 'queued' || status === 'running'
const statusText: Record<string, string> = { queued: '排队中', running: '运行中', completed: '已完成', partial: '部分完成', cancelled: '已取消', failed: '失败', interrupted: '已中断', skipped_after_pass: '达标后跳过' }
const readable = (n: number) => Number(n.toPrecision(6)).toString()
const message = (reason: unknown) => reason instanceof Error ? reason.message : '仿真结果不可用。'

export default function SimulationResult({ endpoint, workspacePath, edaProjectUuid, projectId, runId }: {
  endpoint: string; workspacePath: string; edaProjectUuid: string; projectId: string; runId: string
}) {
  const [status, setStatus] = useState<Status>()
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [selected, setSelected] = useState(0)
  const [cancelling, setCancelling] = useState(false)
  const operation = useCallback(async <T,>(args: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
    const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspacePath, edaProjectUuid, projectId, operation: { runId, ...args } }), signal })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || '仿真结果不可用。')
    return result as T
  }, [endpoint, workspacePath, edaProjectUuid, projectId, runId])

  useEffect(() => {
    const controller = new AbortController()
    const load = async () => {
      let waitMs = 0
      while (!controller.signal.aborted) {
        const next = await operation<Status>({ action: 'status', waitMs }, controller.signal)
        if (controller.signal.aborted) return
        setStatus(next)
        if (!busy(next.status)) return
        waitMs = 8000
      }
    }
    void load().catch(reason => { if (!controller.signal.aborted) setError(message(reason)) })
    return () => controller.abort()
  }, [operation, reload])

  const candidate = status?.cases[selected]
  return <section className="simulation-receipt" aria-label="仿真实验">
    <header>
      <strong>仿真实验</strong>
      <span role="status">{status ? `${status.stoppedEarly ? '达标后提前结束' : statusText[status.status] ?? status.status} · ${status.progress.finished}/${status.progress.total}` : '读取结果中'}</span>
      {status && busy(status.status) && <button type="button" disabled={cancelling} onClick={() => {
        setCancelling(true)
        void operation<Status>({ action: 'cancel' }).catch(reason => { setError(message(reason)); setCancelling(false) })
      }}>{cancelling ? '正在取消' : '取消实验'}</button>}
    </header>
    {error && <p role="alert">{error} <button type="button" onClick={() => { setError(''); setReload(value => value + 1) }}>重新读取</button></p>}
    {status?.error && <p>{status.error}</p>}
    {status && <details>
      <summary>查看结果与波形</summary>
      <label>候选 <select value={selected} onChange={event => setSelected(Number(event.target.value))}>
        {status.cases.map(item => <option key={item.index} value={item.index}>{item.label} · {statusText[item.status] ?? '未执行'}</option>)}
      </select></label>
      {candidate?.error && <p>{candidate.error}</p>}
      {candidate?.check && <CheckResult name="指标" check={candidate.check} />}
      {Object.entries(candidate?.checks ?? {}).map(([name, check]) => <CheckResult key={name} name={name} check={check} />)}
      {candidate?.waveform && <WaveformViewer key={candidate.index} candidate={candidate} operation={operation} />}
      <small>实验 ID：<code>{runId}</code></small>
    </details>}
  </section>
}

function CheckResult({ name, check }: { name: string; check: Check }) {
  return <p>{name}：{check.status === 'passed' ? '达标' : check.status === 'not_met' ? '未达标' : '不可用'}
    {check.value !== undefined && ` · ${readable(check.value)} ${check.unit ?? ''}`}
    {check.error && ` · ${check.error}`}</p>
}

function WaveformViewer({ candidate, operation }: { candidate: Case;
  operation: <T>(args: Record<string, unknown>, signal?: AbortSignal) => Promise<T> }) {
  const [catalog, setCatalog] = useState(candidate.waveform?.signals ?? [])
  const [selected, setSelected] = useState(() => catalog.find(signal => signal.name.startsWith('v('))?.name ?? catalog[0]?.name ?? '')
  const [error, setError] = useState('')
  const [result, setResult] = useState<Waveform>()
  const [query, setQuery] = useState<Record<string, unknown>>()
  const [loading, setLoading] = useState(false)
  const notice = candidate.waveform?.axis?.unit || '采样序号'

  useEffect(() => {
    if (!query) return
    const controller = new AbortController()
    void operation<Waveform>({ action: 'waveform', caseIndex: candidate.index, ...query, plot: true }, controller.signal).then(next => {
      if (!controller.signal.aborted) { setResult(next); setLoading(false) }
    }).catch(reason => { if (!controller.signal.aborted) { setError(message(reason)); setLoading(false) } })
    return () => controller.abort()
  }, [candidate.index, operation, query])

  function draw(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const start = String(data.get('start') ?? '').trim(), end = String(data.get('end') ?? '').trim()
    if ((start && !Number.isFinite(Number(start))) || (end && !Number.isFinite(Number(end))) || (start && end && Number(start) > Number(end))) {
      setError('请输入有效区间，起点不能大于终点。')
      return
    }
    setError(''); setResult(undefined); setLoading(true)
    setQuery({ signal: selected, ...(start && { start: Number(start) }), ...(end && { end: Number(end) }), ...(data.get('view') && { view: data.get('view') }) })
  }

  const showMore = candidate.waveform && catalog.length < candidate.waveform.signalCount
  return <>
    <form onSubmit={draw}>
      <label>信号 <select value={selected} onChange={event => setSelected(event.target.value)}>
        {catalog.map(signal => <option key={signal.name} value={signal.name}>{signal.name}</option>)}
      </select></label>
      {showMore && <button type="button" onClick={() => void operation<Catalog>({ action: 'waveform', caseIndex: candidate.index, offset: catalog.length })
        .then(page => setCatalog(current => [...new Map([...current, ...page.signals].map(signal => [signal.name, signal])).values()]))
        .catch(reason => setError(message(reason)))}>更多信号</button>}
      {candidate.waveform?.complex && <label>表示 <select name="view"><option value="magnitude">幅值</option><option value="phase">相位</option><option value="real">实部</option><option value="imag">虚部</option></select></label>}
      <label>起点 ({notice}) <input name="start" inputMode="decimal" placeholder="自动" /></label>
      <label>终点 ({notice}) <input name="end" inputMode="decimal" placeholder="自动" /></label>
      <button disabled={loading || !selected}>{loading ? '读取中' : '绘制波形'}</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {result?.image && /^[A-Za-z0-9+/=]+$/.test(result.image) && <figure>
      <img alt="仿真波形极值预览" src={`data:image/png;base64,${result.image}`} />
      <figcaption>{result.samples} 个原始采样 · {result.min && result.max && `${readable(result.min[1])} – ${readable(result.max[1])} ${result.unit}`}</figcaption>
    </figure>}
    {candidate.artifacts?.raw && <p><small>原始波形：<code>{candidate.artifacts.raw}</code></small></p>}
  </>
}
