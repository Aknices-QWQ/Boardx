// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import type { Binding, Constraint, Design, Domain, Part, Spec } from '../../../shared/design-memory.js'
import { effectiveSpec, partLabel } from '../../../shared/design-memory.js'
import { readDesignBoard } from './easyeda-pcb.js'
import { readDesignSheet } from './easyeda-schematic.js'
import { parseProtel2 } from './schematic-netlist.js'
import { findPart, list, modify, normalizeValue, object, text, type Fields } from './design-model.js'

type Position = { x: number; y: number }
type Instance = { id: string; ref: string; uniqueId?: string; spec: Spec; x?: number; y?: number; rotation?: number; layer?: number; pads?: (Position & { number: string })[] }
export type Capture = {
  domain: Domain; documentId: string; instances: Instance[]
  nets?: { name: string; members: { designator: string; pinNumber: string }[] }[]
}

export async function capture(project: string, domain: Domain, documentId?: string, pinIds?: string[]): Promise<Capture> {
  if (domain === 'pcb') {
    const board = await readDesignBoard(project, documentId, pinIds)
    return { domain, documentId: board.documentId, instances: board.components.map((c): Instance => ({
      id: c.id, ref: c.designator ?? '', x: c.x, y: c.y, rotation: c.rotation, layer: c.layer, pads: c.pads,
      spec: c.footprint?.name ? { package: c.footprint.name } : {},
    })) }
  }
  const source = await readDesignSheet(project, documentId)
  const page = source.sheets?.[0]
  if (source.project?.uuid !== project || !page?.components || source.sheets.length !== 1 ||
    (documentId && page.uuid !== documentId) || source.coverageIssues.includes(`components:${page.uuid}`)) {
    throw new Error('原理图页不存在、读取不全或目标不唯一，请指定 documentId。')
  }
  const index = parseProtel2(page.netlist ?? '')
  const instances = page.components.filter(c => c.componentType === 'part').map(c => {
    const key = c.designator.toUpperCase()
    const record = index.status === 'ok' && !index.duplicateRefs.has(key) ? index.components.get(key) : undefined
    const props = { ...(!record?.properties['Unique ID'] || record.properties['Unique ID'] === c.uniqueId ? record?.properties : {}), ...c.properties }
    const fields = { value: props.Value, mpn: c.manufacturerPart || props['Manufacturer Part'], package: props.Package || c.footprint?.name, lcsc: c.supplierPart || props['Supplier Part'] }
    const spec = Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !!entry[1].trim()))
    return { id: c.id, ref: c.designator, uniqueId: c.uniqueId, spec }
  })
  return { domain, documentId: page.uuid, instances, nets: index.status === 'ok' && !index.duplicateRefs.size ? index.nets : undefined }
}

function match(snapshot: Capture, link?: Binding) {
  if (!link || snapshot.documentId !== link.documentId) return
  const matches = snapshot.instances.filter(i => i.id === link.instanceId && (!link.uniqueId || i.uniqueId === link.uniqueId))
  return matches.length === 1 ? matches[0] : undefined
}

function inspect(part: Part, d: Design, snapshot: Capture) {
  const link = part.bindings[snapshot.domain]
  const actual = match(snapshot, link)
  const base = { id: part.id, ref: partLabel(part), actual }
  if (!link) return { ...base, status: '未关联' }
  if (!actual) return { ...base, status: snapshot.documentId === link.documentId ? '待重新关联' : '其他文档' }
  const expected = effectiveSpec(d, part)
  const missing: string[] = [], differences: string[] = []
  if (part.ref && actual.ref !== part.ref) differences.push('ref')
  for (const [field, value] of Object.entries(expected)) {
    const read = actual.spec[field]
    if (!read) missing.push(field)
    else if ((field === 'value' ? normalizeValue(part.kind, read) : read) !== value) differences.push(field)
  }
  if (snapshot.domain === 'schematic') for (const net of d.connections) {
    for (const endpoint of net.pins.filter(p => p.id === part.id)) {
      const key = `${endpoint.pin} → ${net.name}`
      if (!snapshot.nets) missing.push(key)
      else if (!snapshot.nets.some(n => n.name === net.name && n.members.some(m => m.designator.toUpperCase() === actual.ref.toUpperCase() && m.pinNumber === endpoint.pin))) {
        if (/^\d+$/.test(endpoint.pin)) differences.push(key)
        else missing.push(key)
      }
    }
  }
  const status = differences.length ? '存在差异' : missing.length ? '部分字段无法验证' : snapshot.domain === 'pcb' ? '已放置' : '已同步'
  return { ...base, differences, missing, status }
}

type RuleCheck = { rule: Constraint; subject?: string; target?: string; status: string; distanceMm?: number; measurement?: string }
export function inspectRule(d: Design, rule: Constraint, snapshot: Capture): RuleCheck {
  const subject = d.components.find(c => c.id === rule.subject)
  const target = d.components.find(c => c.id === rule.target)
  const a = match(snapshot, subject?.bindings[snapshot.domain])
  const b = match(snapshot, target?.bindings[snapshot.domain])
  const base = { rule, subject: subject && partLabel(subject), target: target && partLabel(target) }
  if (rule.review || subject?.status === 'retired' || target?.status === 'retired') return { ...base, status: '待复核' }
  if (!a || (rule.target && !b)) return { ...base, status: '待实施或未关联' }
  if (snapshot.domain !== 'pcb' || !b || !rule.stage.startsWith('pcb')) return { ...base, status: '无法自动验证' }
  if (['same_side', 'opposite_side'].includes(rule.type)) {
    if (![a.layer, b.layer].every(layer => layer === 1 || layer === 2)) return { ...base, status: '无法验证图层' }
    const ok = (a.layer === b.layer) === (rule.type === 'same_side')
    return { ...base, status: ok ? '已满足' : '未满足' }
  }
  if (!['near', 'placement.near'].includes(rule.type)) return { ...base, status: '定性要求，待复核' }
  const point = (item: Instance, pin?: string) => {
    if (!pin) return item
    const pads = item.pads?.filter(p => p.number === pin)
    return pads?.length === 1 ? pads[0] : undefined
  }
  const start = point(a, rule.pin), end = point(b, rule.targetPin)
  if (!start || !end) return { ...base, status: '需核对焊盘位置' }
  if (![start.x, start.y, end.x, end.y].every(Number.isFinite)) return { ...base, status: '无法验证位置' }
  // JLCEDA Pro PCB coordinates use mil. Component anchors are not pad centres.
  const distanceMm = Math.hypot(start.x! - end.x!, start.y! - end.y!) * 0.0254
  const measurement = rule.pin && rule.targetPin ? '焊盘中心到焊盘中心' : rule.pin || rule.targetPin ? '器件锚点到焊盘中心' : '器件锚点到器件锚点'
  return { ...base, distanceMm, measurement, status: rule.maxDistanceMm === undefined ? '定性要求，待复核' : distanceMm <= rule.maxDistanceMm ? '已满足' : '未满足' }
}

export function compare(d: Design, snapshot: Capture, parts: Part[]) {
  const ids = new Set(parts.map(p => p.id))
  return { domain: snapshot.domain, documentId: snapshot.documentId, components: parts.map(p => inspect(p, d, snapshot)),
    constraints: d.constraints.filter(r => ids.has(r.subject) || (r.target && ids.has(r.target))).map(r => inspectRule(d, r, snapshot)),
    unbound: snapshot.instances.filter(i => !d.components.some(c => {
      const link = c.bindings[snapshot.domain]
      return link?.documentId === snapshot.documentId && link.instanceId === i.id && (!link.uniqueId || link.uniqueId === i.uniqueId)
    })),
  }
}

export function associate(d: Design, snapshot: Capture, input: Fields, affected: Set<string>) {
  const { domain, documentId, instances } = snapshot
  const rows = input.action === 'import_eda' ? instances.map(i => ({ instanceId: i.id } as Fields)) : list(input.items).map(object)
  const skipped: string[] = []
  const imported = new Map<string, Part>()
  const selected: Part[] = []
  for (const row of rows) {
    const found = instances.filter(i => i.id === text(row.instanceId))
    if (found.length !== 1) throw new Error('实际器件不存在或不唯一。')
    const instance = found[0]
    const owners = d.components.filter(c => match(snapshot, c.bindings[domain]) === instance)
    if (owners.length > 1) throw new Error('实例已存在多个绑定，请先核对设计记忆。')
    const owner = owners[0]
    let c: Part
    if (input.action === 'import_eda') {
      const ref = instance.ref.toUpperCase()
      if (owner || !ref || instances.filter(i => i.ref.toUpperCase() === ref).length !== 1 || d.components.some(p => p.ref.toUpperCase() === ref)) {
        skipped.push(instance.ref || instance.id); continue
      }
      modify(d, { action: 'upsert_components', module: input.module, items: [{ ref: instance.ref, spec: instance.spec }] }, 'agent', [], affected)
      c = findPart(d, instance.ref)
      imported.set(ref, c)
    } else {
      c = findPart(d, row.id ?? row.ref)
      if (owner && owner !== c) throw new Error('此实例已关联其他器件。')
      if (c.bindings[domain] && owner !== c && row.rebind !== true) throw new Error('原绑定与目标不同，请核对后指定 rebind。')
    }
    c.bindings[domain] = { documentId, instanceId: instance.id, uniqueId: instance.uniqueId, ref: instance.ref, revision: d.version + 1 }
    affected.add(c.id)
    selected.push(c)
  }
  const skippedNets: string[] = []
  const occupiedPins = new Set(d.connections.flatMap(net => net.pins.map(pin => `${pin.id}.${pin.pin}`)))
  if (input.action === 'import_eda') for (const net of snapshot.nets ?? []) {
    const pins = net.members.flatMap(m => {
      const c = imported.get(m.designator.toUpperCase())
      return c ? [{ id: c.id, pin: m.pinNumber }] : []
    })
    if (!pins.length) continue
    const pinKeys = new Set(pins.map(p => `${p.id}.${p.pin}`))
    if (pins.length !== net.members.length || pinKeys.size !== pins.length || [...pinKeys].some(key => occupiedPins.has(key)) ||
      snapshot.nets?.filter(n => n.name === net.name).length !== 1 || d.connections.some(n => n.name === net.name)) {
      skippedNets.push(net.name)
      continue
    }
    d.connections.push({ name: net.name, pins })
    for (const key of pinKeys) occupiedPins.add(key)
  }
  return { ...compare(d, snapshot, selected), skipped, skippedNets, netlistAvailable: !!snapshot.nets }
}
