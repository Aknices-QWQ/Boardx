// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { parseProtel2, pinKey } from './schematic-netlist.js'
import type { DocumentedRelation, Kind, Selector, Walk } from './schematic-query-schema.js'
import type { Bounds, Instance, QuerySource } from './schematic-query-source.js'

export type Node = { key: string; kind: Kind; data: Record<string, unknown>; evidence: string[] }
type Link = { edge: Walk['edge']; from: Node; to: Node; evidence: string[] }
const identity = (kind: Kind, ...parts: string[]) => JSON.stringify([kind, ...parts])

export function queryField(node: Node, field: string): unknown {
  if (field === 'kind') return node.kind
  if (field === 'key') return node.key
  if (field.startsWith('properties.')) {
    const properties = node.data.properties as Record<string, unknown> | undefined
    const key = field.slice('properties.'.length)
    return properties && Object.hasOwn(properties, key) ? properties[key] : undefined
  }
  return Object.hasOwn(node.data, field) ? node.data[field] : undefined
}

export function matches(node: Node, selector: Selector) {
  return node.kind === selector.kind && (selector.where ?? []).every(({ field, op, value }) => {
    const actual = queryField(node, field)
    if (op === 'contains') return typeof actual === 'string' && typeof value === 'string' && actual.toLowerCase().includes(value.toLowerCase())
    return op === 'in' ? Array.isArray(value) && value.some(item => item === actual) : actual === value
  })
}

function box(data: Record<string, unknown>): Bounds | undefined {
  if (data.bounds) return data.bounds as Bounds
  if (typeof data.x !== 'number' || typeof data.y !== 'number') return undefined
  return { minX: data.x, maxX: data.x, minY: data.y, maxY: data.y }
}

function distance(a: Bounds, b: Bounds) {
  return Math.hypot(Math.max(0, a.minX - b.maxX, b.minX - a.maxX), Math.max(0, a.minY - b.maxY, b.minY - a.maxY))
}

export function buildQueryGraph(source: QuerySource, documentedRelations: DocumentedRelation[] = []) {
  const nodes = new Map<string, Node>()
  const byKind = new Map<Kind, Node[]>()
  const links = new Map<string, Link[]>()
  const evidence = new Map<string, unknown>()
  const pinOwners = new Map<string, Node>()
  const componentsByRef = new Map<string, Node[]>()
  const netlist = parseProtel2(source.sheets.find(sheet => sheet.netlist)?.netlist ?? '')
  const issues = [...source.coverageIssues]
  const ambiguousPins = new Set<string>()
  const unmappedMembers = new Map<string, Node[]>()

  function add(kind: Kind, key: string, data: Node['data'], proof: string[] = []) {
    const node = { kind, key, data, evidence: proof }
    nodes.set(key, node)
    const siblings = byKind.get(kind) ?? []
    if (!byKind.has(kind)) byKind.set(kind, siblings)
    siblings.push(node)
    return node
  }

  function connect(edge: Link['edge'], from: Node, to: Node, proof = [...from.evidence, ...to.evidence]) {
    const link = { edge, from, to, evidence: [...new Set(proof)] }
    for (const node of [from, to]) {
      const items = links.get(node.key) ?? []
      if (!links.has(node.key)) links.set(node.key, items)
      items.push(link)
    }
  }

  function raw(key: string, item: unknown) {
    evidence.set(key, item)
    return key
  }

  const netlistSheet = source.sheets.find(sheet => sheet.netlist)?.uuid
  const netLine = (line: number) => raw(`netlist:${line}`, { kind: 'netlist', format: 'Protel2', sheetId: netlistSheet, line, text: netlist.lines[line - 1] })
  const project = add('project', identity('project', source.project.uuid), { id: source.project.uuid, name: source.project.name },
    [raw(`project:${source.project.uuid}`, source.project)])
  const schematic = add('schematic', identity('schematic', source.schematicUuid), { id: source.schematicUuid, name: source.schematicName },
    [raw(`schematic:${source.schematicUuid}`, { uuid: source.schematicUuid, name: source.schematicName })])
  connect('contains', project, schematic)

  function addPin(component: Node, pin: NonNullable<Instance['pins']>[number] | { number: string; name: string }, proof?: string) {
    const key = identity('pin', component.key, pin.number.toUpperCase())
    const existing = nodes.get(key)
    if (existing) return existing
    const node = add('pin', key, { id: `${component.data.id}:${pin.number}`, primitiveId: component.data.primitiveId, designator: component.data.designator,
      sheetId: component.data.sheetId, number: pin.number, name: pin.name, ...('x' in pin ? { x: pin.x, y: pin.y } : {}) }, proof ? [proof] : [])
    pinOwners.set(node.key, component)
    connect('has_pin', component, node)
    return node
  }

  for (const sheet of source.sheets) {
    const imageSource = raw(`image:${sheet.uuid}`, { kind: 'image_source', action: 'read_image', target: { projectUuid: source.project.uuid, sheetId: sheet.uuid } })
    const info = { id: sheet.uuid, sheetId: sheet.uuid, name: sheet.name, coordinateUnit: '10mil', imageSource }
    const sheetNode = add('sheet', identity('sheet', sheet.uuid), info, [raw(`sheet:${sheet.uuid}`, info), imageSource])
    connect('contains', schematic, sheetNode)
    for (const item of sheet.components ?? []) {
      const key = identity('component', sheet.uuid, item.id)
      const ref = item.designator.toUpperCase()
      const candidate = netlist.status === 'ok' && !netlist.duplicateRefs.has(ref) ? netlist.components.get(ref) : undefined
      const record = candidate?.properties['Unique ID'] && item.uniqueId !== candidate.properties['Unique ID'] ? undefined : candidate
      const properties = { ...record?.properties, ...item.properties }
      const manufacturerPart = item.manufacturerPart || properties['Manufacturer Part']
      const supplierPart = item.supplierPart || properties['Supplier Part']
      const component = add('component', key, {
        id: item.id, primitiveId: item.id, uniqueId: item.uniqueId, sheetId: sheet.uuid, name: properties.Name ?? item.name, designator: item.designator,
        componentType: item.componentType, subPartName: item.subPartName, model: manufacturerPart || record?.properties.PARTTYPE || item.device?.name,
        value: properties.Value, manufacturerPart, supplierPart, net: item.net,
        x: item.x, y: item.y, rotation: item.rotation, bounds: item.bounds, properties,
      }, [raw(`primitive:${sheet.uuid}:${item.id}`, { kind: 'component', sheetId: sheet.uuid, object: item })])
      if (record) component.evidence.push(raw(`record:${record.line}`, { kind: 'component_record', sheetId: netlistSheet, line: record.line, properties: record.properties }))
      connect('contains', sheetNode, component)
      if (item.designator && item.componentType === 'part') {
        if (!candidate?.properties['Unique ID'] || record) componentsByRef.set(ref, [...(componentsByRef.get(ref) ?? []), component])
        else component.data.netIdentityUnavailable = true
      }
      for (const [index, pin] of (item.pins ?? []).entries()) addPin(component, pin, raw(`pin:${sheet.uuid}:${item.id}:${index}`, { kind: 'pin', sheetId: sheet.uuid, primitiveId: item.id, ...pin }))
      for (const [type, itemLink] of [['device', item.device], ['symbol', item.symbol], ['footprint', item.footprint]] as const) {
        if (!itemLink?.uuid || !itemLink.libraryUuid) continue
        const libraryKey = identity('library_object', type, itemLink.libraryUuid, itemLink.uuid)
        const library = nodes.get(libraryKey) ?? add('library_object', libraryKey, { type, id: itemLink.uuid, libraryUuid: itemLink.libraryUuid, name: itemLink.name }, component.evidence.slice(0, 1))
        connect('library', component, library)
      }
      if (['netflag', 'netport', 'netFlag', 'netPort'].includes(item.componentType)) {
        const label = add('label', identity('label', sheet.uuid, item.id), component.data, component.evidence)
        connect('contains', sheetNode, label)
      }
    }
    for (const wire of sheet.wires ?? []) {
      const line = Array.isArray(wire.line) ? wire.line.flat() : []
      if (line.length < 2 || line.length % 2 || line.some(value => !Number.isFinite(value))) {
        issues.push(`geometry:${sheet.uuid}:wire:${wire.id}`)
        continue
      }
      const xs = line.filter((_, i) => i % 2 === 0), ys = line.filter((_, i) => i % 2 === 1)
      const stroke = Math.max(0, wire.width || 0) / 2
      const bounds = { minX: Math.min(...xs) - stroke, maxX: Math.max(...xs) + stroke, minY: Math.min(...ys) - stroke, maxY: Math.max(...ys) + stroke }
      const data = { ...wire, line, bounds, sheetId: sheet.uuid }
      const node = add('wire', identity('wire', sheet.uuid, wire.id), data, [raw(`primitive:${sheet.uuid}:${wire.id}`, { kind: 'wire', ...data })])
      connect('contains', sheetNode, node)
    }
    for (const item of sheet.obstacles ?? []) {
      const kind = item.type === 'text' ? 'label' : 'obstacle'
      const data = { ...item, sheetId: sheet.uuid }
      const node = add(kind, identity(kind, sheet.uuid, item.id), data, [raw(`primitive:${sheet.uuid}:${item.id}`, { kind, ...data })])
      connect('contains', sheetNode, node)
    }
  }

  for (const item of source.libraryObjects ?? []) {
    const key = identity('library_object', item.type, item.libraryUuid, item.id)
    const data = { ...item.object, id: item.id, libraryUuid: item.libraryUuid, type: item.type, status: item.status }
    const proof = raw(`library:${item.type}:${item.libraryUuid}:${item.id}`, { kind: 'library_object', ...data })
    const existing = nodes.get(key)
    if (existing) {
      Object.assign(existing.data, data)
      existing.evidence.push(proof)
    } else if (item.status !== 'not_found') add('library_object', key, data, [proof])
  }

  for (const [index, relation] of documentedRelations.entries()) {
    const key = identity('component', relation.sheetId, relation.componentId)
    const component = nodes.get(key)
    const from = nodes.get(identity('pin', key, relation.fromPin.toUpperCase()))
    const to = nodes.get(identity('pin', key, relation.toPin.toUpperCase()))
    if (component?.data.model !== relation.model || !from || !to || from === to) {
      issues.push(`documented_relation_unmapped:${index}`)
      continue
    }
    const proof = raw(`documented_function:${index}`, { kind: 'documented_function', attribution: 'caller', ...relation })
    connect('documented_function', from, to, [...from.evidence, ...to.evidence, proof])
  }

  if (netlist.status === 'ok') {
    for (const record of netlist.nets) {
      const net = add('net', record.id, { id: record.id, name: record.name }, [netLine(record.line)])
      const pages = new Set<string>()
      const unmapped: Node[] = []
      const connectedPins = new Set<string>()
      for (const member of record.members) {
        const model = netlist.components.get(member.designator.toUpperCase())?.properties.PARTTYPE
        const label = member.description.replace(/\s+\S+$/, '')
        const name = model && label.startsWith(`${model}-`) ? label.slice(model.length + 1) : label
        const proof = netLine(member.line)
        const candidates = componentsByRef.get(member.designator.toUpperCase()) ?? []
        const owners = candidates.length > 1 ? candidates.filter(component => nodes.has(identity('pin', component.key, member.pinNumber.toUpperCase()))) : candidates
        if (owners.length !== 1 || netlist.duplicateRefs.has(member.designator.toUpperCase())) {
          if (candidates.length > 1 || netlist.duplicateRefs.has(member.designator.toUpperCase())) ambiguousPins.add(pinKey(member))
          unmapped.push({ key: '', kind: 'pin', data: { designator: member.designator, number: member.pinNumber, name }, evidence: [proof] })
          continue
        }
        const component = owners[0]
        const pin = addPin(component, { number: member.pinNumber, name }, proof)
        if (!pin.evidence.includes(proof)) pin.evidence.push(proof)
        if (!connectedPins.has(pin.key)) connect('on_net', pin, net, [proof, ...net.evidence])
        connectedPins.add(pin.key)
        pages.add(String(component.data.sheetId))
      }
      net.data.sheetIds = [...pages].sort()
      net.data.memberCount = record.members.length
      net.data.unmappedMembers = unmapped.length
      unmappedMembers.set(net.key, unmapped)
      net.data.memberEvidence = record.members.map(member => `netlist:${member.line}`)
    }
    for (const pin of byKind.get('pin') ?? []) {
      const memberships = (links.get(pin.key) ?? []).filter(link => link.edge === 'on_net')
      const ambiguous = ambiguousPins.has(pinKey({ designator: String(pin.data.designator), pinNumber: String(pin.data.number) }))
      pin.data.status = ambiguous || memberships.length > 1 ? 'ambiguous' : pinOwners.get(pin.key)?.data.netIdentityUnavailable ? 'unavailable'
        : memberships.length ? 'connected' : 'disconnected'
      pin.data.nets = memberships.map(link => ({ id: link.to.key, name: link.to.data.name }))
    }
  } else if (source.capturesNetlist) {
    for (const pin of byKind.get('pin') ?? []) pin.data.status = netlist.status
  }

  function neighbors(node: Node, step: Walk): Array<{ node: Node; edge: Link['edge']; evidence: string[] }> {
    if (step.edge === 'match') return (byKind.get(step.to.kind) ?? []).map(item => ({ node: item, edge: step.edge, evidence: [] }))
    if (step.edge === 'other_pin') {
      const owner = pinOwners.get(node.key)
      return (owner ? links.get(owner.key) ?? [] : []).filter(link => link.edge === 'has_pin' && link.to !== node)
        .map(link => ({ node: link.to, edge: step.edge, evidence: [...new Set([...node.evidence, ...link.evidence])] }))
    }
    if (step.edge === 'nearby') {
      const anchors = node.kind === 'net' ? (links.get(node.key) ?? []).filter(link => link.edge === 'on_net').map(link => link.from) : [node]
      const regions = anchors.flatMap(anchor => {
        const bounds = box(anchor.data)
        return bounds && anchor.data.sheetId ? [{ bounds, sheetId: anchor.data.sheetId, evidence: anchor.evidence }] : []
      })
      return (byKind.get(step.to.kind) ?? []).filter(item => item !== node
        && !(node.kind === 'pin' && item.kind === 'component' && pinOwners.get(node.key) === item))
        .flatMap(item => {
          const candidate = box(item.data)
          const region = candidate && regions.find(region => region.sheetId === item.data.sheetId && distance(region.bounds, candidate) <= (step.radius ?? 100))
          return region ? [{ node: item, edge: step.edge, evidence: [...node.evidence, ...region.evidence, ...item.evidence] }] : []
        })
    }
    return (links.get(node.key) ?? []).flatMap(link => {
      if (link.edge !== step.edge) return []
      if (link.from === node && step.direction !== 'in') return [{ node: link.to, edge: link.edge, evidence: link.evidence }]
      if (link.to === node && (step.direction === 'in' || step.direction === 'both')) return [{ node: link.from, edge: link.edge, evidence: link.evidence }]
      return []
    })
  }

  const netIds = (node: Node) => node.kind === 'net' ? [node.key] : (links.get(node.key) ?? []).filter(link => link.edge === 'on_net').map(link => link.to.key)
  function hasUnmappedMembers(net: Node, selector: Selector) {
    if (selector.kind !== 'pin') return false
    return (unmappedMembers.get(net.key) ?? []).some(member => (selector.where ?? []).every(filter =>
      queryField(member, filter.field) === undefined || matches(member, { kind: 'pin', where: [filter] })))
  }
  function placement(anchor: Node | undefined, request: { width: number; height: number; clearance: number; distance?: number }) {
    const bounds = anchor && box(anchor.data)
    const sheetId = anchor?.data.sheetId
    if (!bounds || !sheetId) return { status: 'unavailable', candidates: [] }
    if (issues.some(issue => issue === `components:${sheetId}` || issue.startsWith(`bounds:${sheetId}:`) || issue.startsWith(`geometry:${sheetId}:`))) {
      return { status: 'partial', candidates: [] }
    }
    const occupied = ['component', 'wire', 'label', 'obstacle'].flatMap(kind => (byKind.get(kind as Kind) ?? [])
      .filter(node => node.data.sheetId === sheetId).map(node => box(node.data)).filter((item): item is Bounds => !!item))
    const { width, height, clearance } = request
    const gap = clearance + (request.distance ?? 20)
    const x = (bounds.minX + bounds.maxX) / 2, y = (bounds.minY + bounds.maxY) / 2
    const positions = [[bounds.minX - gap - width / 2, y], [bounds.maxX + gap + width / 2, y],
      [x, bounds.minY - gap - height / 2], [x, bounds.maxY + gap + height / 2]]
    const candidates = positions.flatMap(([x, y]) => {
      const bounds = { minX: x - width / 2, maxX: x + width / 2, minY: y - height / 2, maxY: y + height / 2 }
      return occupied.some(item => distance(bounds, item) <= clearance) ? [] : [{ x, y, bounds, sheetId }]
    })
    return { status: candidates.length ? 'ok' : 'not_found', candidates, coordinateUnit: '10mil' }
  }
  function inRegion(node: Node, region: Bounds & { sheetId: string }) {
    const bounds = box(node.data)
    return bounds && node.data.sheetId === region.sheetId && distance(bounds, region) === 0
  }
  return { byKind, evidence, netlist, neighbors, netIds, hasUnmappedMembers, placement, inRegion, issues: [...new Set(issues)] }
}

export type QueryGraph = ReturnType<typeof buildQueryGraph>
