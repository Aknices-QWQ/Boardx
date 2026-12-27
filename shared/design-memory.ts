// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

export type Spec = Record<string, string>
export type Defaults = Record<string, Spec>
export type Domain = 'schematic' | 'pcb'
export type Binding = { documentId: string; instanceId: string; uniqueId?: string; ref: string; revision: number }
export type Part = {
  id: string; ref: string; role: string; kind: string; module: string; description: string; spec: Spec
  status: 'candidate' | 'confirmed' | 'review' | 'retired'; revision: number
  confirmation?: { via: 'user-interface' | 'ask_user'; version: number }
  bindings: Partial<Record<Domain, Binding>>
}
export type DesignModule = { name: string; description: string; defaults: Defaults; interfaces: string[]; supplies: string[] }
export type Pin = { id: string; pin: string }
export type Net = { name: string; pins: Pin[]; review?: boolean }
export type Constraint = {
  id: string; subject: string; target?: string; pin?: string; targetPin?: string; type: string; stage: string
  priority: 'required' | 'preferred' | 'advisory' | 'informational'; text: string; maxDistanceMm?: number
  source: 'user' | 'agent'; review?: boolean; evidence?: Evidence[]
}
export type DeviceIdentity = { mpn: string; package: string; manufacturer: string }
export type Evidence = { resourceId: string; page?: number; location?: string; documentVersion?: string; resourceHash?: string }
export type Note = { id: string; subject?: string; module?: string; kind: 'note' | 'decision'; text: string; source: 'user' | 'agent'; fields: Spec; evidence?: Evidence[]
  finding?: { question: string; conditions: string; device: DeviceIdentity } }
export type Resource = {
  id: string; subject: string; title: string; url: string; review?: boolean
  cache?: { hash: string; size: number; mime: string; date: string }; error?: string; pending?: boolean
}
export type Design = {
  schema: 1; project: string; version: number; defaults: Defaults; modules: DesignModule[]; components: Part[]
  connections: Net[]; constraints: Constraint[]; notes: Note[]; resources: Resource[]
  change?: { at: string; actor: string; actions: string[]; affected: string[] }
}

export function specSources(design: Design, part: Part): Record<string, { value: string; source: string }> {
  const local = design.modules.find(m => m.name === part.module)
  const fields = (defaults?: Defaults) => defaults && Object.hasOwn(defaults, part.kind) ? defaults[part.kind] : {}
  return Object.fromEntries([
    ...Object.entries(fields(design.defaults)).map(([key, value]) => [key, { value, source: '项目默认' }] as const),
    ...Object.entries(fields(local?.defaults)).map(([key, value]) => [key, { value, source: `模块：${local!.name}` }] as const),
    ...Object.entries(part.spec).map(([key, value]) => [key, { value, source: '器件' }] as const),
  ])
}

export function effectiveSpec(design: Design, part: Part): Spec {
  return Object.fromEntries(Object.entries(specSources(design, part)).map(([key, { value }]) => [key, value]))
}

export function deviceIdentity(design: Design, part: Part): DeviceIdentity {
  const { mpn = '', package: footprint = '', manufacturer = '' } = effectiveSpec(design, part)
  return { mpn, package: footprint, manufacturer }
}

export function sameDevice(a: DeviceIdentity, b: DeviceIdentity) {
  return a.mpn === b.mpn && a.package === b.package && a.manufacturer === b.manufacturer
}

export function findingNeedsReview(design: Design, note: Note) {
  if (!note.finding) return false
  const part = design.components.find(c => c.id === note.subject && c.status !== 'retired')
  return !part || !sameDevice(note.finding.device, deviceIdentity(design, part)) || note.evidence?.some(e => {
    const resource = design.resources.find(r => r.id === e.resourceId)
    return !resource || resource.review || resource.cache?.hash !== e.resourceHash
  }) === true
}

export function partLabel(part: Part) { return part.ref || part.role || part.id }

export function selection(spec: Spec) {
  return spec.mpn ? '指定型号' : Object.keys(spec).some(k => k !== 'value') ? '参数化规格' : '通用规格'
}

export function bindingLabel(part: Part, domain: Domain) {
  const link = part.bindings[domain]
  return !link ? '未关联' : part.revision > link.revision ? '待同步' : '已关联 · 待核验'
}
