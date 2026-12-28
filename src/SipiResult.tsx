// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { useState } from 'react'
import './SipiResult.css'

type Point = [number, number]
type Segment = { id: string; layer: number | string; a: Point; b: Point; value: number; voltage?: number }
type Curve = { kind: 'curve'; unit: string; xUnit?: string; series: { name: string; points: Point[] }[]
  smith?: { referenceOhm: number; port?: number; points: [number, number, number][] }; tdr?: Point[] }
type MapPreview = { kind: 'map'; unit: string; segments: Segment[] }
type SectionPreview = { kind: 'cross_section'; excited: string; cells: [number, number, number, number, number][] }
type EyePreview = { kind: 'eye'; offsetUi: number[]; limitsV: Point; traces: { bit: number; voltageV: number[] }[] }
export type SipiReceipt = {
  resultId: string; method: string; level: string; solver: string; status: string; artifactPath: string
  validBandHz?: number[] | null; preview?: Curve | MapPreview | SectionPreview | EyePreview | null
  comparison?: { artifactPath: string; resultId: string }
  previousPreview?: Curve | MapPreview | null
}

const colors = ['#3293c7', '#d28538', '#679e63', '#9a72bb']
const readable = (value: number) => Number(value.toPrecision(4)).toString()

function Curves({ plot, previous }: { plot: Curve; previous?: Curve }) {
  const [view, setView] = useState('amplitude')
  const smith = plot.smith
  const xUnit = plot.xUnit ?? 'Hz'
  const tdr = view === 'tdr' && plot.tdr
  const current = tdr ? [{ name: '反射系数 Γ', points: tdr }] : plot.series
  const baseline = tdr ? (previous?.tdr ? [{ name: '反射系数 Γ', points: previous.tdr }] : [])
    : previous?.unit === plot.unit && previous?.xUnit === plot.xUnit ? previous.series : []
  const series = [...current.map(item => ({ ...item, baseline: false })), ...baseline.map(item => ({ ...item, baseline: true }))]
  const unit = tdr ? 'Γ' : plot.unit
  const values = series.flatMap(item => item.points.filter(point => point.every(Number.isFinite)))
  if (!values.length) return null
  const minHz = Math.min(...values.map(p => p[0])), maxHz = Math.max(...values.map(p => p[0]))
  const min = Math.min(...values.map(p => p[1])), max = Math.max(...values.map(p => p[1]))
  const axis = xUnit === 'Hz' && minHz > 0 ? Math.log10 : (value: number) => value
  const x = (f: number) => 59 + (axis(f) - axis(minHz)) / (axis(maxHz) - axis(minHz) || 1) * 369
  const y = (v: number) => 160 - (v - min) / (max - min || 1) * 140
  return <>
    {(smith || plot.tdr) && <label className="sipi-controls">视图 <select value={view} onChange={event => setView(event.target.value)}>
      <option value="amplitude">幅度</option>{smith && <option value="smith">Smith 图 · S{smith.port ?? 1}{smith.port ?? 1}</option>}
      {plot.tdr && <option value="tdr">理想线时域反射 · Γ</option>}</select></label>}
    {view === 'smith' && smith ? <SmithChart plot={smith} /> : <>
    <svg viewBox="0 0 448 194" role="img" aria-label={`${xUnit === 'Hz' ? '频域' : '时域'}曲线，${unit}`}>
      {[0, 1, 2, 3, 4].map(i => <g key={i}><line x1="59" x2="428" y1={160 - i * 35} y2={160 - i * 35} className="sipi-grid" />
        <text x="55" y={164 - i * 35} textAnchor="end">{readable(min + (max - min) * i / 4)}</text></g>)}
      <text x="59" y="12">{unit}</text>
      <text x="59" y="181">{readable(minHz)} {xUnit}</text><text x="428" y="181" textAnchor="end">{readable(maxHz)} {xUnit}</text>
      {series.map((item, i) => <polyline key={`${item.name}-${i}`} fill="none" stroke={colors[(item.baseline ? i - current.length : i) % colors.length]}
        strokeWidth="1.7" strokeDasharray={item.baseline ? '5 3' : undefined} points={item.points.map(([f, v]) => `${x(f)},${y(v)}`).join(' ')} />)}
    </svg>
    <div className="sipi-legend">{current.map((item, i) => <span key={item.name}><i style={{ background: colors[i % colors.length] }} />{item.name}</span>)}</div>
    {series.some(item => item.baseline) && <small>实线：当前；虚线：对照。各用自身采样点。</small>}
    </>}
  </>
}

function SmithChart({ plot }: { plot: NonNullable<Curve['smith']> }) {
  // Normalized impedance z -> reflection coefficient (z-1)/(z+1).
  const coordinates = (r: number, x: number): Point => {
    const den = (r + 1) ** 2 + x ** 2
    return [(r ** 2 + x ** 2 - 1) / den, 2 * x / den]
  }
  const scale = 94 / Math.max(1, ...plot.points.map(([, x, y]) => Math.hypot(x, y)))
  const at = ([x, y]: Point) => `${224 + x * scale},${102 - y * scale}`
  const values = [0, .2, .5, 1, 2, 5]
  const port = plot.port ?? 1
  return <><svg viewBox="0 0 448 204" role="img" aria-label={`S${port}${port} 归一化阻抗 Smith 图`}>
    <circle cx="224" cy="102" r={scale} fill="none" className="sipi-grid" />
    <line x1={224 - scale} x2={224 + scale} y1="102" y2="102" className="sipi-grid" />
    {values.slice(1).map(r => <circle key={r} cx={224 + scale * r / (r + 1)} cy="102" r={scale / (r + 1)} fill="none" className="sipi-grid" />)}
    {values.slice(1).flatMap(value => [value, -value]).map(x => <polyline key={x} fill="none" className="sipi-grid"
      points={Array.from({ length: 41 }, (_, i) => coordinates(i === 40 ? 1e6 : Math.tan(Math.PI / 2 * i / 40), x)).map(at).join(' ')} />)}
    <polyline stroke={colors[0]} fill="none" strokeWidth="2" points={plot.points.map(([, x, y]) => at([x, y])).join(' ')} />
    {plot.points.filter((_, i) => i === 0 || i === plot.points.length - 1).map(([f, x, y], i) =>
      <circle key={i} cx={224 + x * scale} cy={102 - y * scale} r="3" fill={colors[i]}><title>{readable(f)} Hz</title></circle>)}
  </svg><small>S{port}{port} · {plot.referenceOhm} Ω · 只显示采样点，不对文件做重归一化</small></>
}

function BoardMap({ plot }: { plot: MapPreview }) {
  const layers = [...new Set(plot.segments.map(segment => String(segment.layer)))]
  const [selectedLayer, setLayer] = useState('')
  const [selectedObject, setObject] = useState('')
  const [voltage, setVoltage] = useState(false)
  const visible = plot.segments.filter(row => String(row.layer) === (selectedLayer || layers[0]))
  if (!visible.length) return null
  const metric = (row: Segment) => voltage ? (row.voltage ?? 0) : row.value
  const values = visible.map(metric)
  const low = Math.min(...values), high = Math.max(...values)
  const points = visible.flatMap(item => [item.a, item.b])
  const x0 = Math.min(...points.map(p => p[0])), x1 = Math.max(...points.map(p => p[0]))
  const y0 = Math.min(...points.map(p => p[1])), y1 = Math.max(...points.map(p => p[1]))
  const scale = Math.min(416 / (x1 - x0 || Infinity) || Infinity, 162 / (y1 - y0 || Infinity) || Infinity)
  const coord = (p: Point) => [(p[0] - (x0 + x1) / 2) * scale + 224, 97 - (p[1] - (y0 + y1) / 2) * scale]
  const selection = visible.find(item => item.id === selectedObject)
  return <>
    <div className="sipi-controls">
      <label>铜层 <select value={selectedLayer || layers[0]} onChange={event => { setLayer(event.target.value); setObject('') }}>
        {layers.map(layer => <option key={layer}>{layer}</option>)}</select></label>
      {visible.some(row => row.voltage !== undefined) && <label>指标 <select value={String(voltage)} onChange={event => setVoltage(event.target.value === 'true')}>
        <option value="false">电流密度</option><option value="true">电位</option></select></label>}
      <label>原始对象 <select value={selectedObject} onChange={event => setObject(event.target.value)}>
        <option value="">全部</option>{[...new Set(visible.map(row => row.id))].map(id => <option key={id}>{id}</option>)}</select></label>
    </div>
    <svg viewBox="0 0 448 194" role="img" aria-label="分析对象局部平面图">
      {visible.map((row, i) => {
        const [ax, ay] = coord(row.a), [bx, by] = coord(row.b)
        const fraction = high === low ? .5 : (metric(row) - low) / (high - low)
        return <line key={i} x1={ax} y1={ay} x2={bx} y2={by} stroke={`hsl(${209 - 188 * fraction} 65% 48%)`}
          strokeWidth={selectedObject === row.id ? 6 : 3} opacity={selectedObject && row.id !== selectedObject ? .3 : 1}
          strokeLinecap="round" onClick={() => setObject(row.id)}><title>{row.id}: {readable(metric(row))} {voltage ? 'V' : plot.unit}</title></line>
      })}
    </svg>
    <small>{readable(low)} – {readable(high)} {voltage ? 'V' : plot.unit} · 保持横纵比例的局部预览</small>
    {selection && <code className="sipi-path">{selection.id}</code>}
  </>
}

function Potential({ plot }: { plot: SectionPreview }) {
  if (!plot.cells.length) return null
  const xmin = Math.min(...plot.cells.map(row => row[0])), xmax = Math.max(...plot.cells.map(row => row[2]))
  const ymin = Math.min(...plot.cells.map(row => row[1])), ymax = Math.max(...plot.cells.map(row => row[3]))
  const scale = Math.min(416 / (xmax - xmin), 156 / (ymax - ymin))
  const x = (value: number) => 224 + (value - (xmax + xmin) / 2) * scale
  const y = (value: number) => 94 - (value - (ymax + ymin) / 2) * scale
  return <><svg viewBox="0 0 448 188" role="img" aria-label="二维横截面静电电位网格">
    {plot.cells.map(([a, b, c, d, v], i) => <rect key={i} x={x(a)} y={y(d)} width={x(c) - x(a)} height={y(b) - y(d)}
      fill={`hsl(${212 - 182 * Math.min(1, Math.max(0, v))} 70% ${26 + 25 * v}%)`}><title>{readable(v)} V</title></rect>)}
  </svg><small>{plot.excited} = 1 V，其余边界与导体 = 0 V · 粗化截面，完整电位网格在工件中</small></>
}

function Eye({ plot }: { plot: EyePreview }) {
  if (!plot.traces.length) return null
  const voltages = [...plot.limitsV, ...plot.traces.flatMap(row => row.voltageV)]
  const min = Math.min(...voltages), max = Math.max(...voltages)
  const x = (ui: number) => 56 + (ui + .5) * 368
  const y = (value: number) => 155 - (value - min) / (max - min || 1) * 130
  return <>
    <svg viewBox="0 0 448 184" role="img" aria-label="已提供的接收端波形折叠眼图">
      <line x1={x(0)} x2={x(0)} y1="20" y2="160" className="sipi-grid" strokeDasharray="4 3" />
      {plot.limitsV.map(v => <g key={v}><line x1={x(-.5)} x2={x(.5)} y1={y(v)} y2={y(v)} className="sipi-grid" />
        <text x="52" y={y(v) + 4} textAnchor="end">{readable(v)} V</text></g>)}
      {plot.traces.map((row, i) => <polyline key={i} fill="none" stroke={colors[row.bit ? 0 : 1]} strokeOpacity=".42"
        points={row.voltageV.map((v, j) => `${x(plot.offsetUi[j])},${y(v)}`).join(' ')} />)}
      <text x={x(-.5)} y="176">−0.5 UI</text><text x={x(.5)} y="176" textAnchor="end">+0.5 UI</text>
    </svg><small>中心线为声明的采样相位，横线是输入阈值。图中为抽样轨迹。</small>
  </>
}

export default function SipiResult({ result }: { result: SipiReceipt }) {
  const plot = result.preview
  const previous = result.previousPreview
  return <section className="sipi-result" aria-label="PCB 物理分析结果">
    <div className="sipi-heading"><strong>{result.solver}</strong><span>{result.method} · {result.level}</span></div>
    {result.status === 'sensitivity_exceeds_tolerance' && <p role="status">网格或边界变化超过输入容限，结果仅供排查。</p>}
    {result.status === 'energy_decay_unconfirmed' && <p role="status">求解日志未确认全部运行达到能量衰减条件，结果仅供排查。</p>}
    {result.status === 'model_only' && <p>已提取电阻模型和节点；尚未施加负载进行压降计算。</p>}
    {plot?.kind === 'curve' && <Curves plot={plot} previous={previous?.kind === 'curve' ? previous : undefined} />}
    {plot?.kind === 'map' && <BoardMap plot={plot} />}
    {plot?.kind === 'map' && previous?.kind === 'map' && previous.unit === plot.unit && <>
      <small>对照平面图 · 使用对照自身数值范围</small><BoardMap plot={previous} />
    </>}
    {plot?.kind === 'cross_section' && <Potential plot={plot} />}
    {plot?.kind === 'eye' && <Eye plot={plot} />}
    <code className="sipi-path">{result.artifactPath}</code>
    {result.comparison && <small>对照产物：<code className="sipi-path">{result.comparison.artifactPath}</code></small>}
  </section>
}
