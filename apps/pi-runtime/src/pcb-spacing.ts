// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import type { BottomSmdPad } from './pcb-saved-source.js'

type Bounds = [number, number, number, number]
type RuleRow = Record<string, unknown>
type NetSelector = { type: 'net' | 'netClass'; name: string }
type RuleSource = 'default' | 'net' | 'netClass' | 'netPair' | 'region'
type RuleBinding = { name?: string; regionId?: string; selectors?: [NetSelector, NetSelector] }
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
// Region bounds round outward. Keep at least one nanometre clear of that rounding and the boundary.
const insideRegion = (copper: Bounds, region: Bounds) => copper[0] > region[0] + 1 && copper[1] > region[1] + 1 &&
  copper[2] < region[2] - 1 && copper[3] < region[3] - 1

function regionBounds(shape: RuleRow): Bounds {
  const path: unknown = shape.path
  if (!Array.isArray(path) || path.length !== 7 || path[0] !== 'R' || path[5] !== 0 || path[6] !== 0 ||
      !path.slice(1, 5).every(v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v * milNm) <= 1e9) ||
      path[3] <= 0 || path[4] <= 0) throw new Error('安全间距区域仅支持可核验的无圆角正交矩形。')
  const [, x, y, width, height] = path
  // Native rectangles start at the top left and extend down in PCB space.
  return [Math.floor(x * milNm), Math.floor((y - height) * milNm), Math.ceil((x + width) * milNm), Math.ceil(y * milNm)]
}

const regionRuleFields = ['Safe Spacing', 'Copper Safe Spacing', 'Plane Safe Spacing', 'Other Spacing', 'Track',
  'Differential Pair', 'Via Size', 'Plane Zone', 'Copper Zone', 'Creepage Distance', 'Height']

function onlyRegionRule(row: RuleRow, rule: 'Track' | 'Via Size' | 'Other Spacing') {
  return row.type === 'region' && explicit(row[rule]) && regionRuleFields.every(field =>
    field === rule || row[field] === null) &&
    Object.keys(row).every(field => ['type', 'name', 'constraintName'].includes(field) || regionRuleFields.includes(field))
}

function bottomRegionGeometry(regions: RuleRow[], shapes: RuleRow[]) {
  const constraints = shapes.filter(shape => Array.isArray(shape.RuleType) && shape.RuleType.includes(9))
  if (constraints.length !== regions.length) throw new Error('底层约束区域图元与规则绑定不对应。')
  return regions.map(row => {
    const id = row.name, name = row.constraintName
    const matches = constraints.filter(shape => shape.PrimitiveId === id)
    const shape = matches[0]
    if (typeof id !== 'string' || !id || regions.filter(r => r.name === id).length !== 1 ||
        typeof name !== 'string' || !name || matches.length !== 1 || !shape || shape.RegionName !== name || shape.Layer !== 2 ||
        (shape.RuleType as unknown[]).length !== 1) throw new Error('底层约束区域的身份、名称、图层或类型无法核验。')
    return { row, id, name, box: regionBounds(shape) }
  })
}

function bottomSizeRegionGeometry(assignments: unknown, regionShapes: unknown, allowHoleSpacing: boolean) {
  const regions = rows(assignments), shapes = rows(regionShapes)
  if (!regions || !shapes || !regions.every(row => onlyRegionRule(row, 'Track') || onlyRegionRule(row, 'Via Size') ||
      allowHoleSpacing && onlyRegionRule(row, 'Other Spacing'))) {
    throw new Error('无法核验区域覆盖规则；仅支持已核验单项绑定的矩形区域。')
  }
  return bottomRegionGeometry(regions, shapes)
}

export function bottomTrackWidthRegions(assignments: unknown, regionShapes: unknown, holeSpacingVerified = false) {
  const bounds = bottomSizeRegionGeometry(assignments, regionShapes, holeSpacingVerified).filter(({ row }) => explicit(row.Track))
  return (track: { layer: string; widthNm: number; pointsNm: number[][] }) => {
    if (track.layer !== 'Bottom') return []
    return bounds.flatMap(region => {
      const segmentIndices = track.pointsNm.slice(1).flatMap((end, i) =>
        intersects(boundsOf([track.pointsNm[i]!, end], track.widthNm / 2), region.box) ? [i] : [])
      return segmentIndices.length ? [{ rule: region.row.Track as string, regionId: region.id, name: region.name, segmentIndices }] : []
    })
  }
}

export function bottomViaRegions(assignments: unknown, regionShapes: unknown) {
  const regions = bottomSizeRegionGeometry(assignments, regionShapes, true)
  const holeSpacing = regions.flatMap(({ row, id, name, box }) =>
    explicit(row['Other Spacing']) ? [{ rule: row['Other Spacing'], regionId: id, name, box }] : [])
  const sizes = (via: { atNm: number[]; diameterNm: number }) => {
    // Boundary cases keep both the network limit and each potentially applicable regional limit.
    const copper = boundsOf([via.atNm], via.diameterNm / 2)
    return regions.filter(region => explicit(region.row['Via Size']) && intersects(copper, region.box))
      .map(region => ({ rule: region.row['Via Size'] as string, regionId: region.id, name: region.name }))
  }
  return { sizes, holeSpacing }
}

export function bottomPadSpacingRules(configuration: unknown, assignments: unknown, regionShapes: unknown, holeSpacingVerified = false) {
  const rules = record(record(record(configuration)?.Spacing)?.[safeSpacing])
  const binding = record(assignments)
  const networks = rows(binding?.nets), regions = rows(binding?.regions), pairs = rows(binding?.pairs)
  const shapes = rows(regionShapes)
  if (!rules || !networks || !regions || !pairs || !shapes) {
    throw new Error('无法核验网络、网络类、网络对或区域的安全间距绑定。')
  }
  function constraint(rule: string, source: RuleSource, metadata?: RuleBinding) {
    const value = Object.hasOwn(rules!, rule) ? record(rules![rule]) : undefined
    const tables = record(value?.tables)
    const table = record(tables?.['2'] ?? tables?.['1'])
    const row = Array.isArray(value?.row) ? value.row.indexOf('SMD Pad') : -1
    const col = Array.isArray(value?.column) ? value.column.indexOf('Track') : -1
    const gap = Array.isArray(table?.content) ? table.content[row]?.[col] : undefined
    const scale = value?.unit === 'mm' ? 1_000_000 : value?.unit === 'mil' ? milNm : 0
    if (row < 0 || col < 0 || !scale || table?.status !== 1 || typeof gap !== 'number' || !Number.isFinite(gap) || gap < 0 || gap * scale > 1e9) {
      throw new Error(`无法确认底层 Track / SMD Pad 安全间距：${rule}。`)
    }
    return { rule, source, ...metadata, clearanceNm: Math.ceil(gap * scale) }
  }
  const defaults = Object.entries(rules).filter(([, rule]) => record(rule)?.isSetDefault === true)
  if (defaults.length !== 1) throw new Error('默认安全间距规则不唯一。')
  const fallback = constraint(defaults[0]![0], 'default')
  const groups = new Map<string, RuleRow[]>()
  const members = new Map<string, { row: RuleRow; parent?: RuleRow }[]>()
  for (const row of networks) {
    const name = row.name
    if (typeof name !== 'string' || !name) throw new Error('网络规则绑定缺少名称。')
    const entries = row.type === 'net' ? [row] : rows(row.sub)
    if (!entries) throw new Error(`无法核对分组网络成员：${name}。`)
    if (row.type === 'netClass') {
      if (groups.has(name)) throw new Error(`网络类不唯一：${name}。`)
      groups.set(name, entries)
    }
    for (const member of entries) {
      if (member.type !== 'net' || typeof member.name !== 'string' || !member.name) throw new Error(`无效的网络成员：${name}。`)
      const refs = members.get(member.name) ?? []
      refs.push({ row: member, ...(row === member ? {} : { parent: row }) })
      members.set(member.name, refs)
    }
  }
  function setting(row: RuleRow, source: 'net' | 'netClass') {
    const rule = row[safeSpacing]
    if (rule === 'default' || rule === null) return []
    if (!explicit(rule)) throw new Error(`网络安全间距绑定无效：${row.name}。`)
    return [constraint(rule, source, { name: row.name as string })]
  }
  const named = (net: string) => {
    const refs = members.get(net)
    const ref = refs?.[0]
    if (refs?.length !== 1 || !ref || ref.parent && ref.parent.type !== 'netClass') {
      throw new Error(`无法唯一核对网络或网络类的安全间距规则：${net}。`)
    }
    // The class and its member store independent fields. A differing field never lowers the bound.
    return [...(ref.parent ? setting(ref.parent, 'netClass') : []), ...setting(ref.row, 'net')]
  }
  function selector(value: unknown): { selector: NetSelector; nets: Set<string> } {
    const { type, name } = record(value) ?? {}
    if (typeof name !== 'string' || !name || type !== 'net' && type !== 'netClass') {
      throw new Error('无法核验网络对间距矩阵的选择器。')
    }
    const entries = type === 'netClass' ? groups.get(name)?.map(row => row.name as string) : [name]
    if (!entries || entries.some(net => members.get(net)?.length !== 1)) {
      throw new Error(`网络对间距矩阵的选择器不存在或不唯一：${name}。`)
    }
    return { selector: { type, name }, nets: new Set(entries) }
  }
  const pairRules = pairs.flatMap(row => {
    const { rule } = row
    // Plane-only matrix entries do not constrain Track / SMD Pad spacing.
    if (rule === null || rule === 'default') return []
    if (!explicit(rule)) throw new Error('网络对间距矩阵缺少有效规则。')
    const first = selector(row.net1), second = selector(row.net2)
    const exact = first.selector.type === 'net' && second.selector.type === 'net'
    return [{ first: first.nets, second: second.nets, exact, spacing: constraint(rule, 'netPair', {
      selectors: [first.selector, second.selector],
    }) }]
  })
  const regionRules = bottomRegionGeometry(regions, shapes).flatMap(({ row, id, name, box }) => {
    if (onlyRegionRule(row, 'Track') || onlyRegionRule(row, 'Via Size') || holeSpacingVerified && onlyRegionRule(row, 'Other Spacing')) return []
    const setting = row[safeSpacing]
    if (!explicit(setting)) throw new Error('底层区域安全间距绑定无法核验。')
    return [{ box, spacing: constraint(setting, 'region', { name, regionId: id }) }]
  })
  const synchronizedClass = (options: ReturnType<typeof named>) => options.length === 2 &&
    options[0]?.source === 'netClass' && options[1]?.source === 'net' && options[0].rule === options[1].rule

  return (track: { net: string; widthNm: number }, a: number[], b: number[], pad: BottomSmdPad) => {
    const trackRules = named(track.net), padRules = pad.net ? named(pad.net) : []
    const matchedPairs = pairRules.filter(({ first, second }) =>
      (first.has(track.net) && second.has(pad.net)) || (first.has(pad.net) && second.has(track.net)))
    const padBox = boundsOf([pad.centerNm], 0).map((v, i) => v + (i < 2 ? -1 : 1) * pad.sizeNm[i % 2]! / 2) as Bounds
    const traceBox = boundsOf([a, b], track.widthNm / 2)
    const matchedRegions = regionRules.filter(region => intersects(traceBox, region.box) || intersects(padBox, region.box))
    const exactPair = matchedPairs.length === 1 && matchedPairs[0]?.exact
    // Native DRC gives one exact pair precedence over a synchronized class on one side.
    const overridesClass = !matchedRegions.length && exactPair &&
      ((trackRules.length === 0 && synchronizedClass(padRules)) || (padRules.length === 0 && synchronizedClass(trackRules)))
    // A lone spacing region takes precedence only for an entirely contained pair with no competing network bindings.
    const region = matchedRegions[0]
    const overridesPair = exactPair && !trackRules.length && !padRules.length && matchedRegions.length === 1 && region &&
      insideRegion(traceBox, region.box) && insideRegion(padBox, region.box)
    const options = [fallback]
    if (!overridesClass) options.push(...trackRules, ...padRules)
    if (!overridesPair) options.push(...matchedPairs.map(({ spacing }) => spacing))
    options.push(...matchedRegions.map(({ spacing }) => spacing))
    return options.reduce((strictest, current) => current.clearanceNm > strictest.clearanceNm ? current : strictest)
  }
}
