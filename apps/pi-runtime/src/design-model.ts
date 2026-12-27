// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { randomUUID } from 'node:crypto'
import { deviceIdentity, effectiveSpec, partLabel, sameDevice, selection, specSources, type Constraint, type Defaults, type Design, type Evidence, type Part, type Spec } from '../../../shared/design-memory.js'

export type Fields = Record<string, unknown>
export function object(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请提供对象。')
  return value as Fields
}
export function text(value: unknown, fallback?: string): string {
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'string' || !value.trim() || value.length > 8000) throw new Error('缺少有效的文本参数。')
  return value.trim()
}
export function list(value: unknown): unknown[] {
  if (!Array.isArray(value) || !value.length || value.length > 500) throw new Error('需要 1–500 项数据。')
  return value
}
export function spec(value: unknown): Spec {
  return Object.fromEntries(Object.entries(object(value)).map(([k, v]) => {
    if (!k.trim() || ['__proto__', 'constructor', 'prototype'].includes(k)) throw new Error('参数名无效。')
    return [k, typeof v === 'number' && Number.isFinite(v) ? String(v) : text(v)]
  }))
}
const aliases: Spec = { r: 'resistor', c: 'capacitor', l: 'inductor', 电阻: 'resistor', 电容: 'capacitor', 电感: 'inductor' }
export function partKind(raw: string) {
  const key = raw.toLowerCase()
  return Object.hasOwn(aliases, key) ? aliases[key] : key
}
export function normalizeValue(kind: string, raw: string) {
  const compact = raw.replace(/\s+/g, '').replace(/[μµ]/g, 'u')
  if (kind === 'resistor') return compact.replace(/(?:ohms?|Ω|R)$/i, '').replace(/K$/, 'k').replace(/^(\d+)[Rr](\d+)$/, '$1.$2')
  if (kind === 'capacitor') return compact.replace(/(\d)([pnuµm]?)f$/i, (_, n, scale) => n + scale + 'F')
  if (kind === 'inductor') return compact.replace(/h$/i, 'H')
  return raw
}
export function findPart(d: Design, selector: unknown, retired = false) {
  const key = text(selector)
  const exact = d.components.find(c => c.id === key)
  if (exact && (retired || exact.status !== 'retired')) return exact
  const candidates = d.components.filter(c => c.ref.toUpperCase() === key.toUpperCase() || c.role === key)
  const active = candidates.filter(c => c.status !== 'retired')
  const matches = active.length || !retired ? active : candidates
  if (matches.length !== 1) throw new Error(`${key}：器件不存在或不唯一，请提供稳定 ID。`)
  return matches[0]
}
function endpoint(d: Design, raw: unknown) {
  const [id, ...pins] = text(raw).split('.')
  return { id: findPart(d, id).id, pin: pins.join('.') }
}
export function related(d: Design, ids: Set<string>) {
  const constraints = d.constraints.filter(r => ids.has(r.subject) || (r.target && ids.has(r.target)))
  const connections = d.connections.filter(net => net.pins.some(pin => ids.has(pin.id)))
  const peers = new Set([...ids, ...constraints.flatMap(r => [r.subject, r.target]), ...connections.flatMap(n => n.pins.map(p => p.id))])
  return {
    labels: Object.fromEntries(d.components.filter(c => peers.has(c.id)).map(c => [c.id, partLabel(c)])), constraints, connections,
    notes: d.notes.filter(n => n.subject && ids.has(n.subject)), resources: d.resources.filter(r => ids.has(r.subject)),
  }
}
export function describe(d: Design, c: Part) {
  const effective = effectiveSpec(d, c)
  return { ...c, effective, sources: specSources(d, c), selection: selection(effective) }
}
function invalidate(d: Design, c: Part, replaced: boolean) {
  c.status = 'review'
  c.revision = d.version + 1
  const links = related(d, new Set([c.id]))
  for (const entry of [...links.connections, ...links.constraints, ...(replaced ? links.resources : [])]) entry.review = true
  return links
}
function getModule(d: Design, name: string) {
  let module = d.modules.find(m => m.name === name)
  if (!module) {
    module = { name, description: '', defaults: {}, interfaces: [], supplies: [] }
    d.modules.push(module)
  }
  return module
}
function defaults(value: unknown): Defaults {
  return Object.fromEntries(Object.entries(object(value)).map(([key, fields]) => {
    const values = spec(fields)
    if (values.mpn || values.value) throw new Error('型号与标称值应逐项指定。')
    return [partKind(key), values]
  }))
}
function evidence(d: Design, input: unknown): Evidence[] | undefined {
  if (input === undefined) return
  if (Array.isArray(input) && !input.length) return []
  return list(input).map(value => {
    const entry = object(value)
    const resourceId = text(entry.resourceId)
    const resource = d.resources.find(r => r.id === resourceId)
    if (!resource) throw new Error('依据引用的资料不存在。')
    const page = entry.page
    if (page !== undefined && (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1)) throw new Error('依据页码无效。')
    const resourceHash = entry.resourceHash === undefined ? undefined : text(entry.resourceHash)
    if (resourceHash && resourceHash !== resource.cache?.hash) throw new Error('资料版本已变更或尚未缓存，请重新阅读。')
    return { resourceId, page, resourceHash, location: entry.location === undefined ? undefined : text(entry.location),
      documentVersion: entry.documentVersion === undefined ? undefined : text(entry.documentVersion) }
  })
}
function setRule(d: Design, raw: Fields, source: 'user' | 'agent') {
  const subject = endpoint(d, raw.subject)
  const target = raw.target ? endpoint(d, raw.target) : undefined
  const type = text(raw.type, 'note')
  const distance = raw.maxDistanceMm
  if (distance !== undefined && (typeof distance !== 'number' || !Number.isFinite(distance) || distance <= 0 || !target || !['near', 'placement.near'].includes(type))) throw new Error('距离限值只用于靠近约束，需指定目标和正数毫米值。')
  if (['near', 'placement.near', 'same_side', 'opposite_side'].includes(type) && !target) throw new Error('缺少约束目标。')
  const priority = text(raw.priority, 'preferred') as Constraint['priority']
  if (!['required', 'preferred', 'advisory', 'informational'].includes(priority)) throw new Error('约束优先级无效。')
  const rule: Constraint = {
    id: raw.id ? text(raw.id) : randomUUID(), subject: subject.id, pin: subject.pin || undefined,
    target: target?.id, targetPin: target?.pin || undefined, type, stage: text(raw.stage, 'pcb_layout'), priority,
    text: text(raw.text ?? raw.description, type), maxDistanceMm: distance, source,
  }
  const i = d.constraints.findIndex(r => r.id === rule.id)
  if (raw.id && i < 0) throw new Error('约束记录不存在。')
  rule.evidence = evidence(d, raw.evidence) ?? d.constraints[i]?.evidence
  if (i >= 0) d.constraints[i] = rule
  else d.constraints.push(rule)
  return rule
}

const specKeys = ['value', 'mpn', 'manufacturer', 'package', 'tolerance', 'dielectric', 'voltage', 'power', 'tcr', 'current', 'lcsc', 'dcr', 'technology', 'frequency']
function upsert(d: Design, item: Fields, moduleName: unknown, replace: boolean) {
  const unknown = Object.keys(item).filter(k => ![...specKeys, 'id', 'kind', 'type', 'ref', 'role', 'module', 'spec', 'description', 'pcb', 'unsetSpec'].includes(k))
  if (unknown.length) throw new Error(`请把自定义参数 ${unknown.join(', ')} 放入 spec。`)
  const ref = item.ref === '' ? '' : text(item.ref, '')
  if (ref.includes('.')) throw new Error('位号不能包含引脚分隔符 .')
  const byRef = ref && d.components.find(p => p.status !== 'retired' && p.ref.toUpperCase() === ref.toUpperCase())
  const old = item.id || replace ? findPart(d, item.id ?? ref) : byRef || undefined
  if (byRef && old !== byRef) throw new Error(`位号 ${ref} 已被占用。`)
  const kind = partKind(text(item.kind ?? item.type, old?.kind ?? ref.match(/^[RCL](?=\d)/i)?.[0] ?? 'other'))
  const fields = { ...spec(item.spec ?? {}), ...spec(Object.fromEntries(specKeys.filter(k => item[k] !== undefined).map(k => [k, item[k]]))) }
  if (fields.value) fields.value = normalizeValue(kind, fields.value)
  if (replace && !Object.keys(fields).length) throw new Error('请提供新的规格或型号。')
  const module = item.module === '' ? '' : text(item.module ?? moduleName, old?.module ?? '')
  if (module) getModule(d, module)
  const c: Part = {
    id: old?.id ?? randomUUID(), ref: item.ref === undefined ? old?.ref ?? '' : ref, role: item.role === '' ? '' : text(item.role, old?.role ?? ''), kind, module,
    description: item.description === '' ? '' : text(item.description, old?.description ?? ''),
    spec: { ...old?.spec, ...fields }, revision: old?.revision ?? d.version + 1,
    bindings: old?.bindings ?? {}, status: old?.status ?? 'candidate', confirmation: old?.confirmation,
  }
  if (item.unsetSpec) for (const field of list(item.unsetSpec)) delete c.spec[text(field)]
  if (!c.ref && !c.role && !Object.keys(c.spec).length) throw new Error('请提供位号、功能角色或规格。')
  const changedModel = replace || Boolean(old && old.spec.mpn !== c.spec.mpn)
  if (changedModel) for (const key of ['manufacturer', 'mpn', 'lcsc']) if (!(key in fields)) delete c.spec[key]
  let impact
  if (old) {
    const changedDevice = !sameDevice(deviceIdentity(d, old), deviceIdentity(d, c))
    if (changedModel || old.module !== c.module || old.kind !== c.kind || JSON.stringify(old.spec) !== JSON.stringify(c.spec)) {
      impact = invalidate(d, c, changedModel || changedDevice)
    } else if (old.ref !== c.ref) {
      c.revision = d.version + 1
      impact = related(d, new Set([c.id]))
    }
    d.components[d.components.indexOf(old)] = c
  } else d.components.push(c)
  return { c, impact }
}

export function confirm(d: Design, parts: Part[]) {
  if (parts.length > 1 && parts.some(c => !['resistor', 'capacitor', 'inductor'].includes(c.kind) ||
    /钽|铝电解|功率电感|tantalum|electrolytic|power.inductor/i.test(JSON.stringify([c.description, c.spec, c.role])))) {
    throw new Error('特殊器件请单独确认；普通贴片阻容感可以批量确认。')
  }
  for (const c of parts) {
    const resolved = effectiveSpec(d, c)
    if ((!resolved.mpn && ['resistor', 'capacitor', 'inductor'].includes(c.kind) && !resolved.value) || !Object.keys(resolved).length) throw new Error(`${partLabel(c)} 缺少待确认的规格或标称值。`)
    c.status = 'confirmed'
  }
}

export function modify(d: Design, input: Fields, source: 'user' | 'agent', confirmations: Part[][], affected: Set<string>) {
  const action = text(input.action)
  const items = () => list(input.items).map(object)
  const track = (id: string) => { affected.add(id); return id }
  switch (action) {
    case 'upsert_components': case 'replace_component': {
      const rows = items()
      if (action === 'replace_component' && rows.length !== 1) throw new Error('一次更换一个器件。')
      const changes = rows.map(row => upsert(d, row, input.module, action === 'replace_component'))
      if (new Set(changes.map(x => x.c.id)).size !== rows.length) throw new Error('同一批次存在重复器件。')
      if (input.confirm === 'specification') confirmations.push(changes.map(x => x.c))
      return changes.map(({ c, impact }, i) => {
        track(c.id)
        if (rows[i].pcb) {
          const near = text(object(rows[i].pcb).near)
          const target = endpoint(d, near)
          if (!d.constraints.some(r => r.subject === c.id && r.target === target.id && (r.targetPin ?? '') === target.pin && r.type === 'placement.near')) {
            setRule(d, { subject: c.id, target: near, type: 'placement.near', text: `Close to ${near}` }, source)
            track(target.id)
          }
        }
        return { id: c.id, ref: c.ref, impact }
      })
    }
    case 'confirm_components': case 'remove_components': {
      const parts = list(input.refs).map(key => findPart(d, key))
      if (action === 'confirm_components') confirmations.push(parts)
      return parts.map(c => {
        track(c.id)
        if (action === 'confirm_components') return c.id
        const impact = invalidate(d, c, true)
        c.status = 'retired'
        return { id: c.id, impact }
      })
    }
    case 'set_defaults': case 'upsert_modules': {
      const before = d.components.map(c => JSON.stringify(effectiveSpec(d, c)))
      const devices = d.components.map(c => deviceIdentity(d, c))
      if (action === 'set_defaults') {
        const scope = input.module ? getModule(d, text(input.module)) : d
        scope.defaults = defaults(input.defaults)
      } else for (const row of items()) {
        const m = getModule(d, text(row.name))
        if (row.description) m.description = text(row.description)
        if (row.defaults) m.defaults = defaults(row.defaults)
        for (const key of ['interfaces', 'supplies'] as const) if (row[key]) m[key] = list(row[key]).map(v => text(v))
      }
      d.components.forEach((c, i) => {
        if (c.status !== 'retired' && before[i] !== JSON.stringify(effectiveSpec(d, c))) {
          invalidate(d, c, !sameDevice(devices[i], deviceIdentity(d, c)))
          track(c.id)
        }
      })
      return { affected: [...affected] }
    }
    case 'set_constraints': return items().map(row => {
      const rule = setRule(d, row, source)
      track(rule.subject); if (rule.target) track(rule.target)
      return rule
    })
    case 'set_connections': {
      const nets = items().map(row => ({ name: text(row.name), pins: list(row.pins).map(raw => {
        const pin = endpoint(d, raw)
        if (!pin.pin) throw new Error('请用 位号.引脚 指定连接。')
        track(pin.id)
        return pin
      }) }))
      const changed = new Set(nets.flatMap(n => n.pins.map(pin => pin.id)))
      for (const old of d.connections.filter(n => nets.some(x => x.name === n.name))) {
        for (const pin of old.pins) changed.add(pin.id)
      }
      for (const c of d.components.filter(part => changed.has(part.id))) {
        if (c.bindings.schematic) c.bindings.schematic = { ...c.bindings.schematic, revision: Math.min(c.bindings.schematic.revision, c.revision - 1) }
        track(c.id)
      }
      d.connections = [...d.connections.filter(n => !nets.some(x => x.name === n.name)), ...nets]
      const keys = d.connections.flatMap(net => net.pins.map(pin => `${pin.id}.${pin.pin}`))
      if (new Set(keys).size !== keys.length || new Set(nets.map(n => n.name)).size !== nets.length) throw new Error('网络重名或引脚重复，请在同一操作中调整有关网络。')
      return nets
    }
    case 'add_note': case 'record_decision': case 'record_finding': {
      const part = input.subject ? findPart(d, input.subject) : undefined
      const subject = part ? track(part.id) : undefined
      const citations = evidence(d, input.evidence)
      let finding
      if (action === 'record_finding') {
        if (!part) throw new Error('保存器件依据需指定器件。')
        const device = deviceIdentity(d, part)
        if (!device.mpn || !device.package) throw new Error('请先核对器件完整型号和封装。')
        if (!citations?.length || citations.some(e => !e.page || !e.documentVersion || !e.resourceHash ||
          !d.resources.some(r => r.id === e.resourceId && r.subject === part.id && !r.review))) {
          throw new Error('请提供该器件当前资料的页码、手册版本和缓存标识。')
        }
        finding = { question: text(input.query), conditions: text(input.conditions), device }
      }
      const note = { id: randomUUID(), kind: action === 'add_note' ? 'note' as const : 'decision' as const, text: text(input.text), subject,
        module: input.module ? getModule(d, text(input.module)).name : undefined, fields: spec(input.fields ?? {}), source, evidence: citations, finding }
      d.notes.push(note)
      return note
    }
    default: throw new Error(`不支持的设计记忆操作：${action}`)
  }
}
