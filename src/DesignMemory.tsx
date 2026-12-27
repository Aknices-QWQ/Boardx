// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { useEffect, useState, type FormEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Check, ChevronRight, Download, ExternalLink, History, Plus, RefreshCw, Search, X } from 'lucide-react'
import { bindingLabel, effectiveSpec, findingNeedsReview, partLabel, selection, specSources, type Constraint, type Design, type Domain, type Part } from '../shared/design-memory'
import type { BoardxProject } from './project-store'
import './DesignMemory.css'

type Input = Record<string, unknown>
type Comparison = {
  domain: Domain; documentId: string
  components: { id: string; status: string; differences?: string[]; missing?: string[]; actual?: { ref: string; spec: Input } }[]
  constraints: { rule: { id: string }; status: string; distanceMm?: number }[]
  unbound: { id: string; ref: string }[]; skipped?: string[]; skippedNets?: string[]; netlistAvailable?: boolean
}
const statuses = { candidate: '候选', confirmed: '已确认', review: '待复核', retired: '已移除' }
const domains = { schematic: '原理图', pcb: 'PCB' }
const empty = { ref: '', role: '', kind: '', value: '', module: '', mpn: '', description: '', package: '', dielectric: '', tolerance: '', voltage: '', near: '' }
const fieldNames: Record<keyof typeof empty, string> = { ref: '位号', role: '功能角色', module: '模块', value: '标称值', mpn: '制造商型号', kind: '类别', description: '用途与说明', package: '封装', dielectric: '介质', tolerance: '容差', voltage: '耐压', near: '新增靠近约束' }
const tabs = ['器件', '连接与约束', '说明与决策', '资料', '历史'] as const

function PartEditor({ part, onSave, close }: { part?: Part; onSave: (input: Input) => void; close: () => void }) {
  const [replace, setReplace] = useState(false)
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    const fields = Object.fromEntries(Array.from(values).filter(([key, v]) => v || (part && ['ref', 'module', 'role', 'description'].includes(key))))
    const { near, ...spec } = fields
    const unsetSpec = ['value', 'mpn', 'package', 'dielectric', 'tolerance', 'voltage'].filter(key => part?.spec[key] && !values.get(key))
    const item = { id: part?.id, ...spec, ...(near ? { pcb: { near } } : {}), ...(unsetSpec.length ? { unsetSpec } : {}) }
    onSave({ action: replace ? 'replace_component' : 'upsert_components', items: [item] })
  }
  return <form className="dm-card dm-form" onSubmit={submit}>
    <header><strong>{part ? `编辑 ${partLabel(part)}` : '添加器件'}</strong><button type="button" onClick={close} aria-label="关闭编辑"><X size={14} /></button></header>
    <div className="dm-grid">{(Object.keys(empty) as (keyof typeof empty)[]).map(key => {
      const value = part ? key in part ? part[key as keyof Part] : part.spec[key] : ''
      return <label key={key}>{fieldNames[key]}<input name={key} list={key === 'kind' ? 'dm-kinds' : undefined} defaultValue={String(value ?? '')}
        placeholder={key === 'near' ? '例如 U1.VDD' : key === 'kind' ? '根据位号识别' : key === 'value' ? '10k / 100nF' : ''} /></label>
    })}</div>
    <datalist id="dm-kinds">{['resistor', 'capacitor', 'inductor', 'MCU', '钽电容', '铝电解电容', '功率电感'].map(k => <option key={k}>{k}</option>)}</datalist>
    <footer>{part && <label><input type="checkbox" checked={replace} onChange={e => setReplace(e.target.checked)} /> 更换器件</label>}
      <button className="primary">保存到设计记忆</button></footer>
  </form>
}

function RuleEditor({ rule, parts, onSave, close }: { rule?: Constraint; parts: Part[]; onSave: (input: Input) => void; close: () => void }) {
  const [type, setType] = useState(rule?.type ?? 'placement.near')
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const { subject, pin, target, targetPin, limit, ...remaining } = Object.fromEntries(new FormData(event.currentTarget))
    const endpoint = (id: FormDataEntryValue, name: FormDataEntryValue) => name ? `${id}.${name}` : id
    onSave({ action: 'set_constraints', items: [{ ...remaining, id: rule?.id, subject: endpoint(subject, pin),
      target: target ? endpoint(target, targetPin) : undefined, maxDistanceMm: limit ? Number(limit) : undefined }] })
  }
  const options = (key: 'subject' | 'target') => <select required={key === 'subject' || type !== 'note'} name={key} defaultValue={rule?.[key] ?? ''}>
    <option value="">选择器件</option>{parts.map(c => <option value={c.id} key={c.id}>{partLabel(c)}</option>)}</select>
  return <form className="dm-card dm-form" onSubmit={save}>
    <header><strong>{rule ? '编辑约束' : '添加约束'}</strong><button type="button" onClick={close} aria-label="取消编辑约束"><X size={14} /></button></header>
    <div className="dm-grid"><label>约束类型<select name="type" value={type} onChange={e => setType(e.target.value)}>
      {Object.entries({ 'placement.near': '靠近', same_side: '同侧', opposite_side: '异侧', note: '说明', ...(rule && !['placement.near', 'same_side', 'opposite_side', 'note'].includes(rule.type) ? { [rule.type]: rule.type } : {}) }).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
    </select></label><label>阶段<input name="stage" required defaultValue={rule?.stage ?? 'pcb_layout'} /></label>
      <label>器件{options('subject')}</label><label>引脚 / 焊盘（可选）<input name="pin" defaultValue={rule?.pin} /></label>
      <label>关联器件{options('target')}</label><label>关联引脚 / 焊盘（可选）<input name="targetPin" defaultValue={rule?.targetPin} /></label>
      <label>优先级<select name="priority" defaultValue={rule?.priority ?? 'preferred'}><option value="required">必须</option><option value="preferred">优先</option><option value="advisory">建议</option><option value="informational">说明</option></select></label>
      <label>最大距离 mm（可留空）<input name="limit" type="number" min="0.001" step="any" disabled={!['near', 'placement.near'].includes(type)} defaultValue={rule?.maxDistanceMm} /></label>
    </div><label>设计意图<textarea name="text" required defaultValue={rule?.text} /></label><button className="primary">保存约束</button>
  </form>
}

export default function DesignMemory({ project, apiBase }: { project: BoardxProject; apiBase: string }) {
  const { workspacePath, edaProjectUuid } = project
  const [design, setDesign] = useState<Design>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [selectionIds, setSelectionIds] = useState<string[]>([])
  const [edit, setEdit] = useState<string>()
  const [ruleEdit, setRuleEdit] = useState<string>()
  const [tab, setTab] = useState<typeof tabs[number]>('器件')
  const [comparison, setComparison] = useState<Comparison>()
  const [edaDocumentId, setEdaDocumentId] = useState('')
  const [changes, setChanges] = useState<(Design['change'] & { version: number })[]>([])
  const [preview, setPreview] = useState<{ resourceId: string; text: string; page: number; pages: number }>()
  const [resourceResults, setResourceResults] = useState<{ subject: string; files: { title: string; url: string }[] }>()
  const [newNote, setNewNote] = useState('')
  const [notice, setNotice] = useState('')
  const endpoint = `${apiBase}/api/design-memory`
  const body = (input: Input) => JSON.stringify({ workspacePath, edaProjectUuid, expectedVersion: design?.version, input })

  async function request(input: Input) {
    const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body(input) })
    const result = await response.json().catch(() => undefined)
    if (!response.ok || !result) throw new Error(result?.error || `设计记忆服务不可用（HTTP ${response.status}）。`)
    return result
  }
  useEffect(() => {
    let closed = false
    if (!workspacePath) return
    fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspacePath, edaProjectUuid, input: { action: 'snapshot' } }) })
      .then(r => r.json()).then(r => { if (!closed) { if (r.error) setError(r.error); else setDesign(r.data) } })
      .catch(() => { if (!closed) setError('无法连接设计记忆服务。') })
    return () => { closed = true }
  }, [endpoint, workspacePath, edaProjectUuid])

  async function run(input: Input) {
    if (busy) return
    setBusy(true); setError(''); setNotice('')
    try {
      if (input.action === 'file') {
        const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body(input) })
        if (!response.ok) throw new Error((await response.json().catch(() => undefined))?.error || `无法读取资料（HTTP ${response.status}）。`)
        const url = URL.createObjectURL(await response.blob())
        const link = document.createElement('a')
        link.href = url; link.download = String(input.name); link.click()
        setTimeout(() => URL.revokeObjectURL(url), 30000)
        return
      }
      const { data, version } = await request(input)
      if (input.action === 'read_resource') { setPreview({ ...data, resourceId: input.resourceId }); return }
      if (input.action === 'find_resources') { setResourceResults({ subject: String(input.subject), files: data }); return }
      if (input.action === 'history') { setChanges(data); return }
      if (input.action === 'compare_eda') {
        if (version !== design?.version) throw new Error('设计已变化，请刷新后重新比对。')
        setComparison(data); return
      }
      const next: Design = input.action === 'snapshot' ? data : (await request({ action: 'snapshot' })).data
      setDesign(next); setEdit(undefined); setRuleEdit(undefined); setSelectionIds([]); setComparison(input.action === 'import_eda' && version === next.version ? data : undefined)
      if (input.action === 'add_note' || input.action === 'record_decision') setNewNote('')
      if (input.action !== 'snapshot') setNotice(`已保存到设计记忆 v${version} · 未改图`)
      if (tab === '历史') setChanges((await request({ action: 'history' })).data)
    } catch (e) { setError(e instanceof Error ? e.message : '操作失败。') } finally { setBusy(false) }
  }
  if (!workspacePath) return <p>请先打开项目并设置工作目录。</p>
  if (!design) return <div className="dm">{error || '正在读取设计记忆…'} {error && <button onClick={() => run({ action: 'snapshot' })}>重试</button>}</div>
  const d = design
  const parts = d.components.filter(p => p.status !== 'retired')
  const labels = new Map(d.components.map(c => [c.id, partLabel(c)]))
  const label = (id?: string, pin?: string) => id ? `${labels.get(id) ?? id}${pin ? `.${pin}` : ''}` : ''
  const matches = (value: unknown) => JSON.stringify(value).toLowerCase().includes(query.trim().toLowerCase())
  const filtered = parts.filter(p => matches([p, effectiveSpec(d, p), statuses[p.status]]))
  const groups = [...new Set(filtered.map(c => c.module))]
  const toggle = (id: string) => setSelectionIds(prev => prev.includes(id) ? prev.filter(key => key !== id) : [...prev, id])
  const eda = (domain: Domain) => run({ domain, action: 'compare_eda', documentId: edaDocumentId.trim() || undefined })
  const ruleView = (rule: Design['constraints'][number]) => {
    const check = comparison?.constraints.find(item => item.rule.id === rule.id)
    return <div className="dm-rule" key={rule.id}><strong>{label(rule.subject, rule.pin)} {rule.type} {label(rule.target, rule.targetPin)}</strong>
      {rule.maxDistanceMm !== undefined && ` ≤ ${rule.maxDistanceMm} mm`}<p>{rule.text}</p>
      {!!rule.evidence?.length && <small>依据：{rule.evidence.map(e => [d.resources.find(r => r.id === e.resourceId)?.title, e.page && `第 ${e.page} 页`, e.location].filter(Boolean).join(' ')).join('；')}</small>}
      <small>{rule.stage} · {rule.priority} · {rule.source === 'agent' ? 'AI 记录' : '用户'} · {rule.review ? '待复核' : check?.status ?? '待检查'} {check?.distanceMm != null && ` · ${check.distanceMm.toFixed(2)} mm`}</small></div>
  }
  return <section className="dm" aria-label="项目设计记忆">
    <header><div><strong>设计记忆</strong> <small>v{d.version} · {parts.length} 个器件</small></div>
      <div><button disabled={busy} title="刷新" aria-label="刷新设计记忆" onClick={() => run({ action: 'snapshot' })}><RefreshCw size={14} /></button>
        <button className="primary" onClick={() => { setEdit('new'); setTab('器件') }}><Plus size={14} />器件</button></div></header>
    <nav>{tabs.map(t => <button key={t} aria-pressed={tab === t} onClick={() => { setTab(t); setQuery(''); if (t === '历史') void run({ action: 'history' }) }}>{t === '历史' && <History size={14} />}{t}</button>)}</nav>
    {tab !== '历史' && <label className="dm-search"><Search size={15} /><input aria-label="搜索设计记忆" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索位号、模块、参数或说明" /></label>}
    {error && <p role="alert">{error}</p>}{(busy || notice) && <p role="status">{busy ? '处理中…' : notice}</p>}
    <fieldset disabled={busy}>
      {tab === '器件' && <>
        <div className="dm-actions"><button onClick={() => setSelectionIds(selectionIds.length ? [] : filtered.map(c => c.id))}>{selectionIds.length ? '清空' : '全选'}</button>
          <button disabled={!selectionIds.length} onClick={() => run({ action: 'confirm_components', refs: selectionIds })}><Check size={14} />确认规格 {selectionIds.length || ''}</button>
          <button onClick={() => eda('schematic')}>比对原理图</button><button onClick={() => eda('pcb')}>比对 PCB</button></div>
        <details><summary>指定图页或 PCB（可选）</summary><input aria-label="目标文档 ID" value={edaDocumentId} onChange={e => setEdaDocumentId(e.target.value)} placeholder="文档 ID，留空使用活动文档" /></details>
        {comparison && <div className="dm-card"><strong>{domains[comparison.domain]} · {comparison.unbound.length} 个未关联实例</strong>
          {comparison.skipped && <p>已跳过 {comparison.skipped.length} 个重名或已关联对象、{comparison.skippedNets?.length} 个重名或不完整网络。{comparison.domain === 'schematic' && !comparison.netlistAvailable && '网表不可用。'}</p>}
          {!!comparison.unbound.length && <button onClick={() => run({ action: 'import_eda', domain: comparison.domain, documentId: comparison.documentId })}>导入新位号</button>}
          {selectionIds.length === 1 && <form onSubmit={e => { e.preventDefault(); void run({ action: 'bind_eda', domain: comparison.domain, documentId: comparison.documentId,
            items: [{ id: selectionIds[0], instanceId: new FormData(e.currentTarget).get('instance') }] }) }}>
            <select name="instance" required defaultValue=""><option value="">选择实际实例</option>{comparison.unbound.map(i => <option key={i.id} value={i.id}>{i.ref} · {i.id}</option>)}</select>
            <button>关联 {label(selectionIds[0])}</button></form>}</div>}
        {edit && <PartEditor key={edit} part={parts.find(c => c.id === edit)} onSave={run} close={() => setEdit(undefined)} />}
        {!filtered.length && !edit && <p className="dm-empty">{parts.length ? '没有匹配的器件。' : '添加设计器件，或比对现有图纸后导入。确认规格只更新项目记忆。'}</p>}
        {groups.map(group => <div key={group}><h3>{group || '未分组'}</h3>{filtered.filter(p => p.module === group).map(c => {
          const spec = effectiveSpec(d, c)
          const diff = comparison?.components.find(x => x.id === c.id)
          return <div className="dm-row" key={c.id}><input type="checkbox" aria-label={`选择 ${partLabel(c)}`} checked={selectionIds.includes(c.id)} onChange={() => toggle(c.id)} />
            <details><summary><ChevronRight size={14} /><b>{partLabel(c)}</b><span>{[spec.value, spec.mpn, spec.package, spec.dielectric].filter(Boolean).join(' · ') || c.kind}</span>
              <small data-state={c.status}>{statuses[c.status]}</small></summary>
              <div className="dm-detail"><p>{c.description || c.role || c.kind} · {selection(spec)}</p>
                {Object.entries(specSources(d, c)).map(([k, { value, source }]) => <div key={k}>{k}：{value} <small>{source}</small></div>)}
                <small>原理图：{comparison?.domain === 'schematic' ? diff?.status : bindingLabel(c, 'schematic')} / PCB：{comparison?.domain === 'pcb' ? diff?.status : bindingLabel(c, 'pcb')}</small>
                {diff?.actual && <p>实图：{diff.actual.ref} {Object.values(diff.actual.spec).join(' · ')}{diff.differences?.length ? `，差异：${diff.differences.join('、')}` : ''}{diff.missing?.length ? `，无法核验：${diff.missing.join('、')}` : ''}</p>}
                {d.connections.filter(n => n.pins.some(p => p.id === c.id)).map(n => <p key={n.name}>{n.name}：{n.pins.map(p => label(p.id, p.pin)).join(' · ')}</p>)}
                {d.constraints.filter(r => r.subject === c.id || r.target === c.id).map(ruleView)}
                {d.notes.filter(n => n.subject === c.id).map(n => <p key={n.id}>{n.text}</p>)}
                <footer><button onClick={() => { setEdit(c.id); document.querySelector('.dm')?.scrollIntoView() }}>编辑 / 更换</button>
                  <button onClick={() => { setSelectionIds([c.id]); setQuery(''); setTab('资料') }}>资料</button>
                  <button onClick={() => run({ action: 'remove_components', refs: [c.id] })}>移出记忆</button></footer>
              </div></details></div>
        })}</div>)}
      </>}
      {tab === '连接与约束' && <>
        <div className="dm-actions"><button onClick={() => eda('pcb')}>从 PCB 检查约束</button><button disabled={!parts.length} onClick={() => setRuleEdit('new')}>添加约束</button></div>
        {ruleEdit && <RuleEditor key={ruleEdit} rule={d.constraints.find(r => r.id === ruleEdit)} parts={parts} onSave={run} close={() => setRuleEdit(undefined)} />}
        {d.constraints.filter(r => matches([r, label(r.subject), label(r.target)])).map(r => <div key={r.id}>{ruleView(r)}<button onClick={() => setRuleEdit(r.id)}>编辑约束</button></div>)}
        <h3>逻辑网络 · {d.connections.length}</h3>{d.connections.map(n => {
          const pins = n.pins.map(p => label(p.id, p.pin)).join(' · ')
          return matches([n.name, pins]) && <p key={n.name}><b>{n.name}</b> {pins} {n.review && ' · 待复核'}</p>
        })}
        <h3>模块与接口</h3>{d.modules.filter(matches).map(m => <p key={m.name}><b>{m.name}</b> {m.description} {[...m.interfaces, ...m.supplies].join(' · ')}</p>)}
      </>}
      {tab === '说明与决策' && <><textarea value={newNote} onChange={e => setNewNote(e.target.value)} placeholder="项目说明、设计原因或注意事项" />
        <footer>{['add_note', 'record_decision'].map(action => <button key={action} disabled={!newNote.trim()} onClick={() => run({ action, text: newNote })}>{action === 'add_note' ? '添加说明' : '记录决策'}</button>)}</footer>
        {d.notes.filter(n => matches([n, label(n.subject)])).map(n => <div className="dm-card" key={n.id}>
          <small>{label(n.subject) || n.module || '项目'} · {n.finding ? '资料结论' : n.kind === 'decision' ? '决策' : '说明'} · {n.source === 'agent' ? n.finding ? 'AI 整理' : 'AI 建议' : '用户'}{findingNeedsReview(d, n) && ' · 待复核'}</small>
          <p>{n.text}</p>{n.finding && <p>适用条件：{n.finding.conditions}</p>}
          {Object.entries(n.fields).map(([k,v]) => <p key={k}>{k}：{v}</p>)}
          {n.evidence?.map((entry, i) => <p key={`${entry.resourceId}-${i}`}><small>{[d.resources.find(r => r.id === entry.resourceId)?.title,
            entry.documentVersion, entry.page && `第 ${entry.page} 页`, entry.location].filter(Boolean).join(' · ')}</small></p>)}
        </div>)}</>}
      {tab === '资料' && <>
        <form className="dm-card" onSubmit={e => {
          e.preventDefault(); setResourceResults(undefined)
          const fields = new FormData(e.currentTarget)
          void run({ action: 'find_resources', subject: fields.get('subject'), productCode: fields.get('productCode') || undefined })
        }}>
          <label>查找立创商城数据手册<select name="subject" required defaultValue={selectionIds.length === 1 ? selectionIds[0] : ''}><option value="">选择器件</option>{parts.map(c => <option value={c.id} key={c.id}>{partLabel(c)}</option>)}</select></label>
          <input name="productCode" aria-label="立创商城编号" placeholder="商城编号，留空使用器件已有编号" /><button>查找</button>
          {resourceResults && <div>{resourceResults.files.length ? resourceResults.files.map(file => <p key={file.url}>{file.title} <button type="button" onClick={() => run({ action: 'bind_resource', ...file, subject: resourceResults.subject, prefetch: true })}>绑定并预下载</button></p>) : <p>未返回数据手册直链。</p>}</div>}
        </form>
        <form className="dm-card" onSubmit={e => { e.preventDefault(); void run({ action: 'bind_resource', ...Object.fromEntries(new FormData(e.currentTarget)) }) }}>
          <select name="subject" required defaultValue={selectionIds.length === 1 ? selectionIds[0] : ''}><option value="">选择器件</option>{parts.map(c => <option value={c.id} key={c.id}>{partLabel(c)}</option>)}</select>
          <input name="url" type="url" required placeholder="https://… 数据手册链接" /><button>绑定链接</button></form>
        {d.resources.filter(r => matches([r, label(r.subject)])).map(r => <div key={r.id} className="dm-card"><strong>{label(r.subject)} · {r.title}</strong>
          <small> {r.pending ? '等待缓存（完成后可刷新查看）' : r.cache ? '已缓存' : '仅链接'} {r.review && ' · 待复核'}</small><p>{r.url}</p>{r.error && <p role="alert">{r.error}</p>}
          <footer><button onClick={() => invoke('open_research_browser', { url: r.url, proxyMode: 'system' }).catch(() => window.open(r.url, '_blank', 'noopener,noreferrer'))}><ExternalLink size={14} />来源</button>
            <button disabled={r.pending} onClick={() => run({ action: 'download_resource', resourceId: r.id, refresh: !!r.cache, prefetch: !r.cache })}>{r.cache ? '重新下载' : '预下载'}</button>
            {r.cache && <><button onClick={() => run({ action: 'read_resource', resourceId: r.id })}>阅读</button>
              <button onClick={() => run({ action: 'file', resourceId: r.id, name: `${r.title}.${r.cache?.mime === 'application/pdf' ? 'pdf' : 'txt'}` })}><Download size={14} />导出</button></>}</footer>
          {preview?.resourceId === r.id && <><footer>{[-1, 1].map(step => <button key={step} disabled={preview.page + step < 1 || preview.page + step > preview.pages} onClick={() => run({ action: 'read_resource', resourceId: r.id, page: preview.page + step })}>{step < 0 ? '上一页' : '下一页'}</button>)}{preview.page} / {preview.pages}</footer><p>{preview.text}</p></>}
        </div>)}
      </>}
      {tab === '历史' && <>{changes.map(change => <div key={change.version} className="dm-card"><strong>v{change.version} · {change.actor === 'user' ? '用户' : 'Agent'}</strong> <small>{new Date(change.at).toLocaleString()}</small><p>{change.actions.join(' · ')}</p>{change.affected.map(id => label(id)).join('、')}</div>)}
        {changes.length > 0 && <footer>{[-1,1].map(step => { const page = Math.floor((d.version - changes[0].version) / 15) + 1 + step; return <button key={step} disabled={page < 1 || page > Math.ceil(d.version / 15)} onClick={() => run({ action: 'history', page })}>{step < 0 ? '较新' : '更早'}</button> })}</footer>}</>}
    </fieldset>
  </section>
}
