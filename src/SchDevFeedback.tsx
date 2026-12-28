// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { invoke } from '@tauri-apps/api/core'
import { useCallback, useEffect, useState, type PointerEvent } from 'react'
import './SchDevFeedback.css'

type DiagnosticEvent = { id: string; seq: number; kind: string; invocation?: string; meta: Record<string, unknown>; hasBody: boolean }
type TracePage = { status: string; outcome?: string; items?: DiagnosticEvent[]; nextCursor?: number | null }
type Point = { x: number; y: number }
type Rectangle = Point & { width: number; height: number }
type ObjectMark = { id: string; label: string; points: Point[]; box?: Rectangle }
type SheetDrawing = { bounds: Rectangle; marks: ObjectMark[] }
type View = { id: string; image?: string; drawing?: SheetDrawing; source: string; sheet?: string }

export type SchFeedbackTarget = { project: string; conversation: string; reply: string; run?: string; event?: string }

export function schDevRequest<T>(action: string, payload: object) {
  return invoke<T>('sch_dev_request', { action, payload })
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function point(x: unknown, y: unknown): Point | undefined {
  return typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : undefined
}

function paths(line: unknown): Point[][] {
  if (!Array.isArray(line) || !line.length) return []
  if (Array.isArray(line[0])) return line.flatMap(paths)
  const points: Point[] = []
  for (let index = 0; index < line.length; index += 2) {
    const value = point(line[index], line[index + 1])
    if (!value) return []
    points.push(value)
  }
  return points.length >= 2 ? [points] : []
}

function readDrawing(body: Record<string, unknown>): SheetDrawing | undefined {
  const marks: ObjectMark[] = []
  for (const raw of Array.isArray(body.components) ? body.components : []) {
    const component = record(raw)
    if (typeof component.id !== 'string' || component.componentType === 'sheet') continue
    const center = point(component.x, component.y)
    if (!center) continue
    const bounds = record(component.bounds)
    const low = point(bounds.minX, bounds.minY)
    const high = point(bounds.maxX, bounds.maxY)
    const box = low && high && high.x > low.x && high.y > low.y
      ? { ...low, width: high.x - low.x, height: high.y - low.y } : { x: center.x - 6, y: center.y - 6, width: 12, height: 12 }
    const label = String(component.designator || component.id)
    marks.push({ id: `component:${component.id}`, label, points: [center], box })
    for (const rawPin of Array.isArray(component.pins) ? component.pins : []) {
      const pin = record(rawPin)
      const at = point(pin.x, pin.y)
      const number = pin.number ?? pin.pinNumber
      if (at && typeof number === 'string') marks.push({ id: `pin:${component.id}:${number}`, label: `${label}.${number}`, points: [at] })
    }
  }
  for (const raw of Array.isArray(body.wires) ? body.wires : []) {
    const wire = record(raw)
    if (typeof wire.id !== 'string') continue
    paths(wire.line).forEach((points, path) => points.slice(1).forEach((end, index) =>
      marks.push({ id: `wire:${wire.id}:${path}:${index}`, label: `导线 ${String(wire.net || wire.id)} · ${path + 1}.${index + 1}`, points: [points[index], end] })))
  }
  if (!marks.length) return undefined
  let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity
  for (const mark of marks) {
    for (const at of mark.points) {
      left = Math.min(left, at.x); right = Math.max(right, at.x)
      bottom = Math.min(bottom, at.y); top = Math.max(top, at.y)
    }
    if (mark.box) {
      left = Math.min(left, mark.box.x); right = Math.max(right, mark.box.x + mark.box.width)
      bottom = Math.min(bottom, mark.box.y); top = Math.max(top, mark.box.y + mark.box.height)
    }
  }
  const width = right - left + 40, height = top - bottom + 40
  if (!Number.isFinite(width + height)) return undefined
  return { marks, bounds: { x: left - 20, y: bottom - 20, width, height } }
}

function regionBetween(from: Point, to: Point): Rectangle | undefined {
  const width = Math.abs(from.x - to.x), height = Math.abs(from.y - to.y)
  return width > 0 && height > 0 ? { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width, height } : undefined
}

function intersects(mark: ObjectMark, box: Rectangle) {
  const xs = mark.points.map(item => item.x), ys = mark.points.map(item => item.y)
  const left = mark.box?.x ?? Math.min(...xs), bottom = mark.box?.y ?? Math.min(...ys)
  const right = mark.box ? left + mark.box.width : Math.max(...xs), top = mark.box ? bottom + mark.box.height : Math.max(...ys)
  if (left > box.x + box.width || right < box.x || bottom > box.y + box.height || top < box.y) return false
  if (mark.box || mark.points.length < 2) return true
  const [start, end] = mark.points
  const cross = (x: number, y: number) => (end.x - start.x) * (y - start.y) - (end.y - start.y) * (x - start.x)
  const corners = [cross(box.x, box.y), cross(box.x + box.width, box.y),
    cross(box.x, box.y + box.height), cross(box.x + box.width, box.y + box.height)]
  return Math.min(...corners) <= 0 && Math.max(...corners) >= 0
}

function sharedBounds(a: Rectangle, b: Rectangle): Rectangle {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y)
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y }
}

function Drawing({ drawing, selected, onSelect }: { drawing: SheetDrawing; selected: string[]; onSelect?: (ids: string[], region?: Rectangle) => void }) {
  const { bounds, marks } = drawing
  const [start, setStart] = useState<{ world: Point; screen: Point }>()
  const [preview, setPreview] = useState<Rectangle>()
  const [choices, setChoices] = useState<ObjectMark[]>([])
  const top = bounds.y + bounds.height
  function locate(event: PointerEvent<SVGSVGElement>) {
    const matrix = event.currentTarget.getScreenCTM()
    if (!matrix) return undefined
    const position = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse())
    return { x: position.x, y: -position.y }
  }
  function dragBox(world: Point, at: Point) {
    return regionBetween(world, { x: Math.min(bounds.x + bounds.width, Math.max(bounds.x, at.x)), y: Math.min(top, Math.max(bounds.y, at.y)) })
  }
  function choose(mark: ObjectMark) {
    onSelect?.(selected.includes(mark.id) ? selected.filter(id => id !== mark.id) : [...selected, mark.id].slice(-64))
    setChoices([])
  }
  return <><svg className="sch-dev-drawing" viewBox={`${bounds.x} ${-top} ${bounds.width} ${bounds.height}`} aria-label={onSelect ? '同版本几何，可点选或框选' : '对照几何'}
    onPointerDown={event => {
      if (!onSelect || event.button !== 0) return
      const world = locate(event)
      if (!world || world.x < bounds.x || world.x > bounds.x + bounds.width || world.y < bounds.y || world.y > top) return
      setChoices([])
      setStart({ world, screen: { x: event.clientX, y: event.clientY } })
      event.currentTarget.setPointerCapture(event.pointerId)
    }} onPointerMove={event => { const at = locate(event); if (start && at) setPreview(dragBox(start.world, at)) }}
    onPointerUp={event => {
      const at = locate(event)
      if (onSelect && start && at) {
        if (Math.hypot(event.clientX - start.screen.x, event.clientY - start.screen.y) >= 4) {
          const box = dragBox(start.world, at)
          if (box) onSelect(marks.filter(mark => intersects(mark, box)).map(mark => mark.id).slice(0, 64), box)
        } else {
          const matrix = event.currentTarget.getScreenCTM()
          if (matrix) {
            const dx = 6 / Math.hypot(matrix.a, matrix.b), dy = 6 / Math.hypot(matrix.c, matrix.d)
            const hits = marks.filter(mark => intersects(mark, { x: at.x - dx, y: at.y - dy, width: 2 * dx, height: 2 * dy }))
            if (hits.length === 1) choose(hits[0])
            else if (hits.length > 1) setChoices(hits)
          }
        }
      }
      setStart(undefined); setPreview(undefined)
    }} onPointerCancel={() => { setStart(undefined); setPreview(undefined) }}>
    {marks.map(mark => <g key={mark.id} className={selected.includes(mark.id) ? 'is-selected' : ''}>
      <title>{mark.label}</title>
      {mark.box ? <><rect x={mark.box.x} y={-mark.box.y - mark.box.height} width={mark.box.width} height={mark.box.height} />
        <text x={mark.box.x + 2} y={-mark.box.y - mark.box.height + 8}>{mark.label}</text></> : mark.points.length === 1
        ? <circle cx={mark.points[0].x} cy={-mark.points[0].y} r={2.5} />
        : <polyline points={mark.points.map(item => `${item.x},${-item.y}`).join(' ')} />}
    </g>)}
    {preview && <rect className="sch-dev-selection" x={preview.x} y={-preview.y - preview.height} width={preview.width} height={preview.height} />}
  </svg>{choices.length > 0 && <div aria-label="重叠对象">
    {choices.map(mark => <button type="button" className="text-button" key={mark.id} onClick={() => choose(mark)}>{mark.label}</button>)}
  </div>}</>
}

export function SchDevFeedback({ target, live, onClose }: { target: SchFeedbackTarget; live: boolean; onClose: () => void }) {
  const [id, nextId] = useState(() => crypto.randomUUID())
  const [text, setText] = useState('')
  const [saved, setSaved] = useState<{ id: string; anchor: string }>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [items, setItems] = useState<DiagnosticEvent[]>([])
  const [view, setView] = useState<View>()
  const [comparison, setComparison] = useState<View>()
  const [attachment, setAttachment] = useState<string>()
  const [region, setRegion] = useState<Rectangle>()
  const [selection, setSelection] = useState<string[]>([])
  const [start, setStart] = useState<Point>()
  const [pageCursor, setPageCursor] = useState<number | null>(null)
  const [inspection, setInspection] = useState<unknown>()
  const [evidenceOpen, setEvidenceOpen] = useState(false)
  const [following, setFollowing] = useState(live)

  const loadEvents = useCallback(async (after = 0, automatic = false) => {
    if (!target.run) return
    try {
      // Tool feedback is anchored by the execution-start event, whose ID is the invocation ID.
      const page = await schDevRequest<TracePage>('events', { project: target.project, run: target.run, invocation: target.event, after })
      if (page.status !== 'ok') {
        if (!automatic) setError(page.status === 'expired' ? '该运行的证据已过期。' : '尚未取得步骤证据，可以先保存文字反馈。')
        return page
      }
      setItems(current => {
        if (!after) return page.items ?? []
        const next = (page.items ?? []).filter(item => !current.some(previous => previous.id === item.id))
        return next.length ? [...current, ...next].slice(-120) : current
      })
      setPageCursor(page.nextCursor ?? null)
      return page
    } catch { if (!automatic) setError('尚未取得步骤证据。可以先保存文字反馈，或刷新证据。') }
  }, [target.project, target.run, target.event])

  const lastSeq = items.at(-1)?.seq ?? 0
  useEffect(() => {
    if (!following || !evidenceOpen || !target.run || saved) return
    let cancelled = false
    let timer: number
    let missingAfterReply = 0
    async function readProgress() {
      const page = await loadEvents(lastSeq, true)
      if (cancelled) return
      const reachedEnd = page?.outcome && page.outcome !== 'active_or_unconfirmed' && page.nextCursor == null
      if (reachedEnd || page?.status === 'expired' || (!live && !page?.outcome && ++missingAfterReply >= 5)) {
        setFollowing(false)
        return
      }
      timer = window.setTimeout(() => void readProgress(), 800)
    }
    timer = window.setTimeout(() => void readProgress(), 800)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [following, evidenceOpen, target.run, saved, lastSeq, live, loadEvents])

  async function inspect(item: DiagnosticEvent) {
    try {
      const result = await schDevRequest<DiagnosticEvent & { body?: unknown }>('event', { project: target.project, id: item.id })
      const body = record(result.body)
      const image = item.kind === 'sheet.image' && typeof body.image === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(body.image) ? body.image : undefined
      const drawing = item.kind === 'sheet.state' ? readDrawing(body) : undefined
      if (image || drawing) {
        const target = record(item.meta.target)
        const sheet = typeof target.projectUuid === 'string' && typeof target.sheetId === 'string' ? `${target.projectUuid}/${target.sheetId}` : undefined
        setView({ id: item.id, image, drawing, sheet, source: drawing ? '同版本几何（派生视图）' : '原生图像（仅标注图面区域）' })
        setRegion(undefined); setSelection([]); setInspection(undefined)
      } else setInspection({ metadata: result.meta, evidence: result.body })
    } catch { setError('证据暂不可用。') }
  }

  async function submit() {
    if (!text.trim() || busy) return
    setBusy(true); setError('')
    try {
      const annotation = view?.image && region ? { imageEvent: view.id, rectangle: region }
        : view?.drawing && (selection.length || region) ? { sheetEvent: view.id, objects: selection, worldRegion: region } : undefined
      const result = await schDevRequest<{ id: string; anchor: string }>('feedback', { ...target, id, text, annotation, attachment })
      setSaved(result)
    } catch { setError('未保存。保留了输入内容，可以重试。') }
    finally { setBusy(false) }
  }

  function imagePoint(event: PointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect()
    return { x: Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)), y: Math.max(0, Math.min(1, (event.clientY - box.top) / box.height)) }
  }

  const bounds = view?.drawing && comparison?.drawing && view.sheet && view.sheet === comparison.sheet
    ? sharedBounds(view.drawing.bounds, comparison.drawing.bounds) : undefined
  return <div className="sch-dev-backdrop" onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <section className="sch-dev-panel" role="dialog" aria-modal="true" aria-label="原理图开发反馈">
      <header><strong>原理图开发反馈</strong><button type="button" className="text-button" onClick={onClose}>关闭</button></header>
      {saved ? <div className="sch-dev-success" role="status"><p>{saved.anchor === 'pending' ? '反馈已保存，等待工具证据关联。' : '反馈已保存。'}</p>
        <code>{saved.id}</code><button type="button" className="text-button" onClick={() => void navigator.clipboard.writeText(saved.id).catch(() => setError('无法访问剪贴板。'))}>复制反馈 ID</button>
        <button type="button" className="text-button" onClick={() => { setSaved(undefined); setText(''); setAttachment(undefined); nextId(crypto.randomUUID()) }}>再提一条</button></div>
        : <>
          <label htmlFor="sch-dev-comment">哪里不符合预期？</label>
          <textarea id="sch-dev-comment" value={text} onChange={event => setText(event.target.value)} maxLength={4000} rows={3} />
          <label>附加截图（可选，PNG ≤ 1 MB） <input type="file" accept="image/png" onChange={event => {
            const file = event.target.files?.[0]
            setAttachment(undefined)
            if (!file) return
            if (file.type !== 'image/png' || file.size > 1_000_000) { setError('请选择不超过 1 MB 的 PNG。'); return }
            const reader = new FileReader()
            reader.onload = () => { if (typeof reader.result === 'string') setAttachment(reader.result) }
            reader.onerror = () => setError('截图无法读取。')
            reader.readAsDataURL(file)
          }} /></label>
          {target.run && <details onToggle={event => {
            const open = event.currentTarget.open
            setEvidenceOpen(open)
            if (open && !following && items.length === 0) void loadEvents()
          }}><summary>{live ? '本次执行证据 · 实时' : '本次执行证据'}</summary>
            <button type="button" className="text-button" onClick={() => { setError(''); void loadEvents(following ? lastSeq : 0) }}>刷新证据</button>
            <ol>{items.map(item => <li key={item.id}><button type="button" className="text-button" onClick={() => void inspect(item)}>
              {item.kind} {String(item.meta.operation ?? item.meta.tool ?? item.meta.role ?? '')}
              {item.meta.phase ? ` · ${String(item.meta.phase)}` : ''}{typeof item.meta.durationMs === 'number' ? ` · ${Math.round(item.meta.durationMs)} ms` : ''}
            </button></li>)}</ol>
            {!following && pageCursor !== null && <button type="button" className="text-button" onClick={() => void loadEvents(pageCursor)}>下一页</button>}
            {inspection !== undefined && <pre>{JSON.stringify(inspection, null, 2).slice(0, 16000)}</pre>}
          </details>}
          {view && <section className="sch-dev-view"><h4>{view.source}</h4>
            <button type="button" className="text-button" onClick={() => setComparison(view)}>保留此版本作对照</button>
            {comparison && comparison.id !== view.id && <div className="sch-dev-view"><h4>对照 · {comparison.source}</h4>
              {comparison.image && <div className="sch-dev-image"><img src={comparison.image} alt="对照版本" /></div>}
               {comparison.drawing && <Drawing drawing={bounds ? { ...comparison.drawing, bounds } : comparison.drawing} selected={[]} />}
              <button type="button" className="text-button" onClick={() => setComparison(undefined)}>清除对照</button>
            </div>}
             {view.drawing && <Drawing key={view.id} drawing={bounds ? { ...view.drawing, bounds } : view.drawing} selected={selection} onSelect={(ids, box) => { setSelection(ids); setRegion(box) }} />}
            {view.image && <div className="sch-dev-image" onPointerDown={event => {
              setStart(imagePoint(event)); setRegion(undefined); event.currentTarget.setPointerCapture(event.pointerId)
            }} onPointerMove={event => { if (start) setRegion(regionBetween(start, imagePoint(event))) }}
               onPointerUp={event => { if (start) setRegion(regionBetween(start, imagePoint(event))); setStart(undefined) }}
               onPointerCancel={() => { setRegion(undefined); setStart(undefined) }}>
              <img src={view.image} alt="当时记录的原理图" draggable={false} />
              {region && <span style={{ left: `${region.x * 100}%`, top: `${region.y * 100}%`, width: `${region.width * 100}%`, height: `${region.height * 100}%` }} />}
            </div>}
             <p>{selection.length ? `已选 ${selection.length} 个对象` : region ? '已标注区域' : view.image ? '可拖动标注区域' : '可点击对象或拖动框选'}</p>
          </section>}
          <button type="button" className="new-project-button" disabled={busy || !text.trim()} onClick={() => void submit()}>{busy ? '保存中…' : '保存反馈'}</button>
        </>}
      {error && <p role="alert">{error}</p>}
    </section>
  </div>
}
