import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, CircleAlert, RefreshCw, X } from 'lucide-react'

type Bounds = { minX: number; minY: number; maxX: number; maxY: number; estimated?: boolean }
type ReviewChange = { operation: { type: string; [key: string]: unknown }; label: string; bounds: Bounds; beforeBounds?: Bounds; afterBounds?: Bounds; oldValue?: unknown; newValue?: unknown; route?: number[]; beforeRoute?: number[]; warnings?: string[] }
type Review = {
  reviewId: string
  target?: { projectUuid: string; sheetId: string }
  kind?: 'schematic' | 'management'
  scopeLabel?: string
  projectName: string
  sheetName: string
  coordinateUnit: string
  grid?: { spacing: number; originX?: number; originY?: number }
  baseHash: string
  status: string
  changes: ReviewChange[]
  expectedConnectivity: {
    sameNet?: Array<{ from: { designator: string; pinNumber: string }; to: { designator: string; pinNumber: string } }>
    separateNet?: Array<{ from: { designator: string; pinNumber: string }; to: { designator: string; pinNumber: string } }>
    disconnected?: Array<{ designator: string; pinNumber: string }>
    netNames?: string[]
  }
  createdAt: string
  result?: Record<string, unknown>
}
type PluginStatus = { connected: boolean; connectedAt: string; extensionVersion: string | null }

const statusLabels: Record<string, string> = {
  draft: '草稿',
  pendingReview: '待审阅',
  approved: '已批准',
  rejected: '已拒绝',
  applying: '应用中',
  applied: '已应用',
  stale: '已过期',
  needsReconcile: '需核对',
}

function summarizeValue(value: unknown) {
  if (value === undefined) return '—'
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function changeKind(change: ReviewChange) {
  if (change.operation.type === 'management') {
    if (change.operation.action === 'delete') return 'delete'
    if (change.operation.action === 'rename') return 'modify'
  }
  return change.operation.type === 'removeObject' ? 'delete' : change.operation.type === 'modifyObject' ? 'modify' : 'add'
}

function ChangeMap({ changes }: { changes: ReviewChange[] }) {
  const geometry = useMemo(() => {
    const points = changes.flatMap(change => [
      { x: change.bounds.minX, y: change.bounds.minY },
      { x: change.bounds.maxX, y: change.bounds.maxY },
    ])
    const minX = Math.min(...points.map(point => point.x), 0)
    const minY = Math.min(...points.map(point => point.y), 0)
    const maxX = Math.max(...points.map(point => point.x), 100)
    const maxY = Math.max(...points.map(point => point.y), 100)
    const width = Math.max(maxX - minX, 100)
    const height = Math.max(maxY - minY, 100)
    const pad = Math.max(width, height) * 0.08
    return { minX: minX - pad, minY: minY - pad, width: width + pad * 2, height: height + pad * 2 }
  }, [changes])

  if (!changes.length) return <div className="schematic-review-empty-map">没有可显示的变更区域</div>

  return <svg className="schematic-review-map" viewBox={`${geometry.minX} ${geometry.minY} ${geometry.width} ${geometry.height}`} role="img" aria-label="原理图变更区域和新增、删除图元预览">
    <defs><pattern id="review-grid" width="20" height="20" patternUnits="userSpaceOnUse"><path d="M 20 0 L 0 0 0 20" className="review-grid-line" fill="none" /></pattern></defs>
    <rect x={geometry.minX} y={geometry.minY} width={geometry.width} height={geometry.height} fill="url(#review-grid)" />
    {changes.map((change, index) => {
      const kind = changeKind(change)
      const drawBounds = (bounds: Bounds, state: 'add' | 'delete' | 'modify', marker: string) => {
        const rectWidth = Math.max(bounds.maxX - bounds.minX, geometry.width * 0.025)
        const rectHeight = Math.max(bounds.maxY - bounds.minY, geometry.height * 0.025)
        return <g key={`${marker}-${index}`} className={`review-map-change ${state}`}>
          <rect x={bounds.minX} y={bounds.minY} width={rectWidth} height={rectHeight} rx={Math.max(geometry.width * 0.006, 1)} />
          <text x={bounds.minX + rectWidth / 2} y={bounds.minY + rectHeight / 2} textAnchor="middle" dominantBaseline="central">{marker} {index + 1}</text>
        </g>
      }
      const linePoints = (route?: number[]) => route?.map((value, pointIndex) => pointIndex % 2 === 0 ? `${value},${route[pointIndex + 1]}` : '').filter(Boolean).join(' ')
      const beforeLine = linePoints(change.beforeRoute)
      const afterLine = linePoints(change.route)
      const moved = Boolean(change.beforeBounds && change.afterBounds && (change.beforeBounds.minX !== change.afterBounds.minX || change.beforeBounds.minY !== change.afterBounds.minY || change.beforeBounds.maxX !== change.afterBounds.maxX || change.beforeBounds.maxY !== change.afterBounds.maxY))
      const currentBounds = moved ? undefined : change.afterBounds ?? change.beforeBounds ?? change.bounds
      return <g key={`${change.operation.type}-${index}`} className={`review-map-change ${kind}`}>
        {beforeLine && <polyline className="review-map-before-line" points={beforeLine} />}
        {afterLine && <polyline points={afterLine} />}
        {moved && change.beforeBounds && drawBounds(change.beforeBounds, 'delete', '−')}
        {moved && change.afterBounds && drawBounds(change.afterBounds, 'add', '+')}
        {!moved && currentBounds && drawBounds(currentBounds, kind, kind === 'add' ? '+' : kind === 'delete' ? '−' : '±')}
      </g>
    })}
  </svg>
}

export default function SchematicReview({ apiBase }: { apiBase: string }) {
  const [reviews, setReviews] = useState<Review[]>([])
  const [plugin, setPlugin] = useState<PluginStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState('')
  const [error, setError] = useState('')

  const refresh = useCallback(async () => {
    try {
      const response = await fetch(`${apiBase}/api/schematic/reviews`)
      const body = await response.json() as { reviews?: Review[]; error?: string }
      if (!response.ok) throw new Error(body.error ?? '读取 Review 失败。')
      setReviews(body.reviews ?? [])
      const pluginResponse = await fetch(`${apiBase}/api/schematic/plugin-status`)
      const pluginBody = await pluginResponse.json() as { plugins?: PluginStatus[] }
      setPlugin(pluginBody.plugins?.find(item => item.connected) ?? null)
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法连接 Pi Runtime。')
    } finally {
      setLoading(false)
    }
  }, [apiBase])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), 2500)
    return () => window.clearInterval(timer)
  }, [refresh])

  const decide = async (review: Review, decision: 'approve' | 'reject') => {
    setBusyId(review.reviewId)
    setError('')
    try {
      const response = await fetch(`${apiBase}/api/schematic/reviews/${encodeURIComponent(review.reviewId)}/${decision}`, { method: 'POST' })
      const body = await response.json() as { review?: Review; error?: string }
      if (!response.ok) throw new Error(body.error ?? '无法处理 Review。')
      await refresh()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法处理 Review。')
    } finally {
      setBusyId('')
    }
  }

  return <section className="schematic-review-view" aria-label="原理图 Review">
    <header className="schematic-review-heading">
      <div><span className="schematic-review-eyebrow">SCHEMATIC · CHANGE REVIEW</span><h1>原理图 Review</h1><p>检查图面改动和电气连接，再应用到嘉立创 EDA。</p></div>
      <button className="schematic-review-refresh" onClick={() => void refresh()} disabled={loading}><RefreshCw size={14} />刷新</button>
    </header>
    {error && <div className="schematic-review-error" role="status"><CircleAlert size={15} /><span>{error}</span></div>}
    <div className={`schematic-plugin-status ${plugin ? 'connected' : ''}`} role="status"><span className="status-dot" />{plugin ? `嘉立创 EDA L2 插件已连接 · v${plugin.extensionVersion ?? '未知'}` : 'L2 插件未连接，当前会通过 API Gateway 兼容通道调用'}</div>
    {loading && reviews.length === 0 ? <div className="schematic-review-placeholder">正在读取 Review…</div> : reviews.length === 0 ? <div className="schematic-review-placeholder">Agent 创建变更预览后会显示在这里。</div> : <div className="schematic-review-list">
      {reviews.map(review => <article key={review.reviewId} className="schematic-review-card">
        <header className="schematic-review-card-heading"><div><strong>{review.projectName}{review.kind === 'management' ? ` / ${review.scopeLabel ?? '工程对象管理'}` : ` / ${review.sheetName}`}</strong><span>{new Date(review.createdAt).toLocaleString()}</span></div><span className={`schematic-review-status ${review.status}`}>{statusLabels[review.status] ?? review.status}</span></header>
        <div className="schematic-review-meta">{review.target && <span>页面 {review.target.sheetId}</span>}<span>{review.kind === 'management' ? '工程对象 ID' : `坐标 ${review.coordinateUnit}`}</span>{review.kind !== 'management' && <span>栅格 {review.grid?.spacing ? `${review.grid.spacing} 单位` : '未提供'}</span>}<span>基准 {review.baseHash.slice(0, 12)}</span><span>{review.changes.length} 项改动</span></div>
        <ChangeMap changes={review.changes} />
        <div className="schematic-review-legend"><span className="added">+ 新增</span><span className="deleted">− 删除</span><span className="modified">± 修改</span><span>坐标区域示意</span></div>
        {(review.expectedConnectivity.sameNet?.length || review.expectedConnectivity.separateNet?.length || review.expectedConnectivity.disconnected?.length || review.expectedConnectivity.netNames?.length) ? <div className="schematic-review-connectivity">
          <strong>预期连接</strong>
          {review.expectedConnectivity.sameNet?.map((pair, index) => <span key={`same-${index}`}>{pair.from.designator}.{pair.from.pinNumber} ↔ {pair.to.designator}.{pair.to.pinNumber}</span>)}
          {review.expectedConnectivity.separateNet?.map((pair, index) => <span key={`separate-${index}`}>{pair.from.designator}.{pair.from.pinNumber} ≠ {pair.to.designator}.{pair.to.pinNumber}</span>)}
          {review.expectedConnectivity.disconnected?.map((pin, index) => <span key={`disconnected-${index}`}>{pin.designator}.{pin.pinNumber} 断开</span>)}
          {review.expectedConnectivity.netNames?.map((net, index) => <span key={`net-${index}`}>网络 {net}</span>)}
        </div> : null}
        <div className="schematic-review-changes">{review.changes.map((change, index) => <div key={`${review.reviewId}-${index}`} className="schematic-review-change-row">
          <span className={`schematic-review-change-icon ${changeKind(change) === 'delete' ? 'deleted' : changeKind(change) === 'modify' ? 'modified' : 'added'}`}>{changeKind(change) === 'delete' ? '−' : changeKind(change) === 'modify' ? '±' : '+'}</span>
          <div><strong>{change.label}</strong>{(change.oldValue !== undefined || change.newValue !== undefined) && <small>{summarizeValue(change.oldValue)} → {summarizeValue(change.newValue)}</small>}{change.warnings?.map(warning => <small className="schematic-review-warning" key={warning}>{warning}</small>)}</div>
        </div>)}</div>
        {review.result && <div className={`schematic-review-result ${review.status === 'applied' ? 'success' : 'warning'}`}><strong>{review.status === 'applied' ? '应用结果' : '需要核对'}</strong><pre>{JSON.stringify(review.result, null, 2)}</pre></div>}
        {review.status === 'pendingReview' && <footer className="schematic-review-actions"><button className="schematic-review-reject" disabled={busyId === review.reviewId} onClick={() => void decide(review, 'reject')}><X size={14} />拒绝</button><button className="schematic-review-approve" disabled={busyId === review.reviewId} onClick={() => void decide(review, 'approve')}>{busyId === review.reviewId ? <span className="spinner" /> : <Check size={14} />}批准并应用</button></footer>}
      </article>)}
    </div>}
  </section>
}
