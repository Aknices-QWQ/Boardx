// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import type { BottomSmdPad } from './pcb-saved-source.js'

type Bounds = [number, number, number, number]
type RuleRow = Record<string, unknown>
const safeSpacing = 'Safe Spacing'
const milNm = 25_400

const record = (v: unknown): RuleRow | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as RuleRow : undefined
const rows = (v: unknown) => Array.isArray(v) && v.every(record) ? v as RuleRow[] : undefined
const explicit = (value: unknown): value is string => typeof value === 'string' && value !== '' && value !== 'default'
const boundsOf = (points: number[][], radius: number): Bounds => {
  const x = points.map(p => p[0]!), y = points.map(p => p[1]!)
  return [Math.min(...x) - radius, Math.min(...y) - radius, Math.max(...x) + radius, Math.max(...y) + radius]
}
const intersects = (a: Bounds, b: Bounds) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1]

function regionBounds(shape: RuleRow): Bounds {
  const path: unknown = shape.path
  if (!Array.isArray(path) || path.length !== 7 || path[0] !== 'R' || path[5] !== 0 || path[6] !== 0 ||
      !path.slice(1, 5).every(v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v * milNm) <= 1e9) ||
      path[3] <= 0 || path[4] <= 0) throw new Error('安全间距区域仅支持可核验的无圆角正交矩形。')
  const [, x, y, width, height] = path
  // Native rectangles start at the top left and extend down in PCB space.
  return [Math.floor(x * milNm), Math.floor((y - height) * milNm), Math.ceil((x + width) * milNm), Math.ceil(y * milNm)]
}

export function bottomPadSpacingRules(configuration: unknown, assignments: unknown, regionShapes: unknown) {
  const rules = record(record(record(configuration)?.Spacing)?.[safeSpacing])
  const binding = record(assignments)
  const networks = rows(binding?.nets), regions = rows(binding?.regions), pairs = rows(binding?.pairs)
  const shapes = rows(regionShapes)
  if (!rules || !networks || !regions || !pairs || !shapes || pairs.length) {
    throw new Error('无法核验网络或区域安全间距；当前不支持网络对间距矩阵。')
  }
  function constraint(rule: string, source: 'default' | 'net' | 'region', name?: string, regionId?: string) {
    const value = record(rules![rule]), tables = record(value?.tables)
    const table = record(tables?.['2'] ?? tables?.['1'])
    const row = Array.isArray(value?.row) ? value.row.indexOf('SMD Pad') : -1
    const col = Array.isArray(value?.column) ? value.column.indexOf('Track') : -1
    const gap = Array.isArray(table?.content) ? table.content[row]?.[col] : undefined
    const scale = value?.unit === 'mm' ? 1_000_000 : value?.unit === 'mil' ? milNm : 0
    if (row < 0 || col < 0 || !scale || table?.status !== 1 || typeof gap !== 'number' || !Number.isFinite(gap) || gap < 0 || gap * scale > 1e9) {
      throw new Error(`无法确认底层 Track / SMD Pad 安全间距：${rule}。`)
    }
    return { rule, source, ...(name === undefined ? {} : { name }), ...(regionId === undefined ? {} : { regionId }), clearanceNm: Math.ceil(gap * scale) }
  }
  const defaults = Object.entries(rules).filter(([, rule]) => record(rule)?.isSetDefault === true)
  if (defaults.length !== 1) throw new Error('默认安全间距规则不唯一。')
  const fallback = constraint(defaults[0]![0], 'default')
  const named = (net: string) => {
    const matches = networks.filter(row => row.name === net || rows(row.sub)?.some(item => item.name === net))
    if (matches.length !== 1 || matches[0]?.type !== 'net') throw new Error(`无法确认独立网络的安全间距规则：${net}。`)
    const setting = matches[0][safeSpacing]
    if (!explicit(setting)) {
      if (setting === 'default' || setting === null) return fallback
      throw new Error(`网络安全间距绑定无效：${net}。`)
    }
    return constraint(setting, 'net', net)
  }
  const regionRules = regions.map(row => {
    const regionId = row.name
    const name = row.constraintName, setting = row[safeSpacing]
    const matches = shapes.filter(shape => shape.PrimitiveId === regionId)
    const shape = matches[0]
    if (typeof regionId !== 'string' || !regionId || regions.filter(r => r.name === regionId).length !== 1 ||
        typeof name !== 'string' || !name || matches.length !== 1 || !shape || shape.RegionName !== name || shape.Layer !== 2 ||
        !Array.isArray(shape.RuleType) || shape.RuleType.length !== 1 || shape.RuleType[0] !== 9 || !explicit(setting)) {
      throw new Error('底层安全间距区域的身份、名称、图层、绑定或类型无法核验。')
    }
    return { box: regionBounds(shape), spacing: constraint(setting, 'region', name, regionId) }
  })
  if (shapes.filter(shape => Array.isArray(shape.RuleType) && shape.RuleType.includes(9)).length !== regions.length) {
    throw new Error('安全间距区域图元与规则绑定不对应。')
  }

  return (track: { net: string; widthNm: number }, a: number[], b: number[], pad: BottomSmdPad) => {
    const options = [fallback, named(track.net), ...(pad.net ? [named(pad.net)] : [])]
    const padBox = boundsOf([pad.centerNm], 0).map((v, i) => v + (i < 2 ? -1 : 1) * pad.sizeNm[i % 2]! / 2) as Bounds
    const traceBox = boundsOf([a, b], track.widthNm / 2)
    // Keep the stricter threshold when a boundary or a different rule source could apply.
    for (const region of regionRules) {
      if (intersects(traceBox, region.box) || intersects(padBox, region.box)) options.push(region.spacing)
    }
    return options.reduce((strictest, current) => current.clearanceNm > strictest.clearanceNm ? current : strictest)
  }
}
