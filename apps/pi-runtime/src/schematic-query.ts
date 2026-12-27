// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash, randomUUID } from 'node:crypto'
import { watch } from 'node:fs'
import { encode } from '@toon-format/toon'
import { Value } from '@sinclair/typebox/value'
import { buildQueryGraph, matches, queryField, type Node, type QueryGraph } from './schematic-query-graph.js'
import { graphRequestSchema, type GraphRequest, type Kind, type MatchStep, type Selector } from './schematic-query-schema.js'
import type { QuerySource, SourcePlan } from './schematic-query-source.js'

type OutputType = { kind: Kind; type: 'objects' | 'paths' }
type Exported = OutputType & { seeds: Seed[] }
type Entry = { source: QuerySource; graph: QueryGraph; plan: SourcePlan; capturedAt: number; digest: string; unsubscribe?: () => void }
type SourceFailure = { status: 'ambiguous' | 'not_found'; candidates?: unknown; edaApiCalls: number }
type Hop = { edge: string; node: Node; evidence: string[] }
type Seed = { node: Node; origin: Node; path: Hop[] }
type Binding = { nodes: Map<string, Node>; origin: Node; path: Hop[]; endpoints: Map<string, number> }
const ttlMs = 120_000
const budget = 12_000
const defaults = ['id', 'kind', 'sheetId', 'designator', 'number', 'name', 'model', 'value', 'status']
const netFields = ['nets', 'status']
const propertyFields = ['model', 'value', 'manufacturerPart', 'supplierPart', 'subPartName', 'properties']
const defaultLibraryFields = ['id', 'type', 'libraryUuid', 'status', 'name', 'description', 'pins', 'pinStatus']
const savedGeometryFields = new Set(['id', 'primitiveId', 'uniqueId', 'designator', 'componentType', 'kind', 'key', 'sheetId', 'number', 'x', 'y', 'rotation', 'line', 'width', 'net'])

function defaultLibrarySteps(): MatchStep[] {
  return [{ id: 'library', start: { kind: 'library_object' }, select: [{ from: 'start', as: 'libraryObjects', fields: defaultLibraryFields }] }]
}

function selectors(step: MatchStep): Selector[] {
  return [...(Array.isArray(step.start) ? step.start : 'from' in step.start ? [] : [step.start]), ...(step.walk ?? []).map(walk => walk.to)]
}

function planNearby(input: GraphRequest): SourcePlan['nearbyAnchors'] {
  const sheetIds = input.target?.sheetIds
  const [sheetId] = sheetIds ?? []
  if (sheetIds && sheetIds.length !== 1 || input.target?.sheetNames || input.crossSheet || input.documentedRelations || input.libraryObjects) return

  const anchors: NonNullable<SourcePlan['nearbyAnchors']> = []
  const values = (selector: Selector, field: string) => {
    const filter = selector.where?.find(item => item.field === field && (item.op === 'eq' || item.op === 'in'))
    if (!filter) return []
    return (Array.isArray(filter.value) ? filter.value : [filter.value]).filter((value): value is string => typeof value === 'string')
  }
  const refs = (selector: Selector) => values(selector, 'designator').map(value => value.toUpperCase())
  const pinReferences = (selector: Selector) => {
    if (selector.kind !== 'pin') return []
    return refs(selector).flatMap(designator => values(selector, 'number').map(pinNumber => `${designator}:${pinNumber.toUpperCase()}`))
  }
  const nearbySteps = (input.steps ?? []).filter(step => step.walk?.some(walk => walk.edge === 'nearby'))
  if (!nearbySteps.length) return

  // Keep local acquisition only when every requested start is covered by an exact nearby anchor.
  for (const step of input.steps ?? []) {
    if (step.placement || step.region || 'from' in step.start) return
    const starts = Array.isArray(step.start) ? step.start : [step.start]
    if (!step.walk?.length) {
      const requested = starts.flatMap(pinReferences)
      const anchored = new Set(nearbySteps.flatMap(nearby => (Array.isArray(nearby.start) ? nearby.start : 'from' in nearby.start ? [] : [nearby.start]).flatMap(pinReferences)))
      if (!requested.length || requested.some(reference => !anchored.has(reference))) return
      continue
    }
    const [walk] = step.walk
    if (step.walk.length !== 1 || walk.edge !== 'nearby' || (walk.repeat?.max ?? 1) > 1) return
    for (const selector of starts) {
      const designators = refs(selector)
      if (selector.kind === 'pin') {
        const numbers = values(selector, 'number')
        if (!designators.length || !numbers.length) return
        for (const designator of designators) for (const pinNumber of numbers) anchors.push({ ...(sheetId ? { sheetId } : {}), radius: walk.radius ?? 100, designator, pinNumber: pinNumber.toUpperCase() })
      } else if (selector.kind === 'component') {
        const ids = [...values(selector, 'id'), ...values(selector, 'primitiveId')]
        if (!designators.length && !ids.length) return
        for (const componentId of ids) anchors.push({ ...(sheetId ? { sheetId } : {}), radius: walk.radius ?? 100, componentId })
        for (const designator of designators) anchors.push({ ...(sheetId ? { sheetId } : {}), radius: walk.radius ?? 100, designator })
      } else return
    }
  }
  return anchors.length && anchors.length <= 100 ? anchors : undefined
}

function planSource(input: GraphRequest): SourcePlan {
  const steps = input.steps ?? []
  const filters = steps.flatMap(step => selectors(step).flatMap(selector => selector.where?.map(filter => filter.field) ?? []))
  const fields = [...filters, ...steps.flatMap(step => [...(step.select?.flatMap(projection => projection.fields ?? []) ?? []), ...(step.groupBy?.fields ?? [])])]
  const kinds = steps.flatMap(step => [...selectors(step).map(selector => selector.kind), ...('from' in step.start ? [step.start.kind] : [])])
  const edges = steps.flatMap(step => step.walk?.map(walk => walk.edge) ?? [])
  const documented = Boolean(input.documentedRelations)
  const placement = steps.some(step => step.placement)
  const geometry = placement || steps.some(step => step.region) || edges.includes('nearby') || fields.includes('bounds')
  const wireGeometry = placement || kinds.includes('wire')
  const graphicGeometry = placement || kinds.includes('label') || kinds.includes('obstacle')
  const netlist = kinds.includes('net') || edges.includes('on_net') || kinds.includes('pin') && fields.some(field => netFields.includes(field))
    || steps.some(step => step.where?.some(condition => condition.op.endsWith('_net')))
  const pinSteps = steps.filter(step => selectors(step).some(selector => selector.kind === 'pin') || ('from' in step.start && step.start.kind === 'pin'))
  const fullPinSteps = pinSteps.filter(step => !step.walk?.some(walk => walk.edge === 'on_net') || step.region || step.placement
    || step.walk.some(walk => walk.edge === 'nearby' || walk.optional)
    || selectors(step).some(selector => selector.kind === 'pin' && selector.where?.some(filter => ['x', 'y', ...netFields].includes(filter.field)))
    || step.select?.some(output => output.fields?.some(field => ['x', 'y', ...netFields].includes(field)))
    || step.groupBy?.fields.some(field => ['x', 'y', ...netFields].includes(field)))
  const netGeometry = geometry && kinds.includes('net') && edges.includes('nearby')
  const pins = documented || fullPinSteps.length > 0 || netGeometry
  const pinSelectors = fullPinSteps.flatMap(step => selectors(step).filter(selector => selector.kind === 'pin'))
  const pinRefs = pinSelectors.map(select => select.where?.find(filter => filter.field === 'designator' && ['eq', 'in'].includes(filter.op))?.value)
  const pinDesignators = !documented && !netGeometry && pinRefs.length && pinRefs.every(Boolean)
    && !fullPinSteps.some(step => !Array.isArray(step.start) && 'from' in step.start && step.start.kind === 'pin')
    ? [...new Set(pinRefs.flat().map(value => String(value).toUpperCase()))] : undefined
  const anchored = steps.flatMap(step => {
    const starts = Array.isArray(step.start) ? step.start : 'from' in step.start ? [] : [step.start]
    return starts.map(select => select.where?.find(filter => filter.field === 'designator' && ['eq', 'in'].includes(filter.op))?.value)
  })
  const designators = !documented && !geometry && !steps.some(step => 'from' in step.start) && !edges.some(edge => ['on_net', 'library', 'contains', 'match'].includes(edge)) && anchored.length && anchored.every(Boolean)
    ? [...new Set(anchored.flat().map(value => String(value).toUpperCase()))] : undefined
  const regions = !documented && !placement && !netlist && steps.length > 0 && steps.every(step => step.region && !step.walk?.length && !('from' in step.start)
    && selectors(step).every(selector => ['component', 'label', 'obstacle', 'wire'].includes(selector.kind))) ? steps.map(step => step.region!) : undefined
  const regionSheets = regions && !input.crossSheet && !input.target?.sheetIds && !input.target?.sheetNames ? [...new Set(regions.map(region => region.sheetId))] : undefined
  const savedGeometry = Boolean(!input.target?.sheetNames && !input.crossSheet
    && !input.libraryObjects && !documented && !geometry && !netlist && !graphicGeometry
    && kinds.length && kinds.every(kind => kind === 'component' || kind === 'pin' || kind === 'wire')
    && edges.every(edge => edge === 'has_pin' || edge === 'other_pin' || edge === 'match')
    && fields.every(field => savedGeometryFields.has(field))
    && steps.every(step => step.select?.length && step.select.every(projection => projection.fields?.length)))
  return { ...input.target, ...(regionSheets ? { sheetIds: regionSheets } : {}), allPages: input.crossSheet, geometry, wireGeometry, graphicGeometry, netlist, pins, pinDesignators, designators, regions, nearbyAnchors: planNearby(input),
    savedGeometry, savedFileOnly: input.source === 'saved_file', preferCanvas: input.source === 'canvas', preserveActiveSheet: input.preserveActiveSheet,
    libraryObjects: input.libraryObjects,
    components: documented || placement || kinds.some(kind => ['component', 'pin', 'net', 'label'].includes(kind)) || kinds.includes('library_object') && !input.libraryObjects,
    properties: documented || edges.includes('library') || kinds.includes('library_object') || fields.some(field => propertyFields.includes(field) || field.startsWith('properties.'))
      || steps.some(step => !step.select || step.select.some(output => !output.fields)) }
}

function validateSteps(steps: MatchStep[]) {
  const outputs = new Map<string, Map<string, OutputType>>()
  for (const step of steps) {
    if (outputs.has(step.id)) throw Error(`步骤 ID 重复：${step.id}`)
    if (step.region && (step.region.minX >= step.region.maxX || step.region.minY >= step.region.maxY)) throw Error(`步骤 ${step.id} 的图面范围无效。`)
    const start = step.start
    const firstKind = Array.isArray(start) ? undefined : start.kind
    const arrayKind = Array.isArray(start) && start.length > 0 && start.every(selector => selector.kind === start[0].kind) ? start[0].kind : undefined
    if ('from' in start) {
      const output = outputs.get(start.from)?.get(start.output)
      if (output?.kind !== start.kind || output.type !== (start.type ?? 'objects')) throw Error(`步骤 ${step.id} 的引用必须指向前序步骤中同类型的已声明输出。`)
    }
    const aliases = new Map<string, Kind | undefined>([['start', firstKind]])
    for (const walk of step.walk ?? []) {
      if (aliases.has(walk.as) || (walk.repeat && walk.repeat.min > walk.repeat.max)) throw Error(`步骤 ${step.id} 的遍历别名或步数无效。`)
      aliases.set(walk.as, walk.to.kind)
    }
    const resolve = (name: string): { declared: boolean; kind: Kind | undefined } => {
      if (aliases.has(name)) return { declared: true, kind: aliases.get(name) ?? (name === 'start' ? arrayKind : undefined) }
      if (name === step.id) return { declared: true, kind: arrayKind ?? firstKind }
      return { declared: false, kind: undefined }
    }
    const required = [...(step.select ?? []).map(item => item.from), ...(step.where ?? []).flatMap(item => [item.left, item.right]), ...(step.groupBy ? [step.groupBy.from] : []), ...(step.placement ? [step.placement.from] : [])]
    const missing = [...new Set(required.filter(name => !resolve(name).declared))]
    if (missing.length) throw Error(`步骤 ${step.id} 引用了未声明的别名：${missing.join('、')}（可用别名：start、遍历 as、本步骤 ID）。`)
    if (step.select?.some((item, index, list) => ['path', 'evidence', 'placement'].includes(item.as) || list.findIndex(other => other.as === item.as) !== index)) {
      throw Error(`步骤 ${step.id} 的返回字段名重复或保留。`)
    }
    const exports = new Map<string, OutputType>()
    for (const item of step.emit ?? []) {
      const target = resolve(item.from)
      if (!target.declared) throw Error(`步骤 ${step.id} 的导出 ${item.name} 引用了未声明的别名 ${item.from}（可用别名：start、遍历 as、本步骤 ID）。`)
      if (!target.kind) throw Error(`步骤 ${step.id} 的导出 ${item.name} 无法确定对象类型；请使用类型一致的 start 选择器或遍历别名。`)
      if (exports.has(item.name)) throw Error(`步骤 ${step.id} 的导出名称重复：${item.name}。`)
      exports.set(item.name, { kind: target.kind, type: item.type ?? 'objects' })
    }
    outputs.set(step.id, exports)
  }
  return outputs
}

function project(node: Node | undefined, fields = defaults) {
  return node ? Object.fromEntries(fields.flatMap(field => {
    const value = queryField(node, field)
    return value === undefined ? [] : [[field, value]]
  })) : null
}

function evaluate(graph: QueryGraph, step: MatchStep, previous: Map<string, Map<string, Exported>>, outputTypes: Map<string, OutputType>, evidence: boolean, meter: { remaining: number }) {
  const start = step.start
  const starts = Array.isArray(start) ? start : [start]
  const sources = starts.map(selector => {
    if ('from' in selector) {
      const output = previous.get(selector.from)?.get(selector.output)
      const seeds = output?.seeds.filter(({ node }) => !step.region || graph.inRegion(node, step.region)) ?? []
      return { seeds, status: !output ? 'skipped' : seeds.length ? 'ok' : 'not_found' }
    }
    const nodes = (graph.byKind.get(selector.kind) ?? []).filter(node => matches(node, selector) && (!step.region || graph.inRegion(node, step.region)))
    return { seeds: nodes.map(node => ({ node, origin: node, path: [] })), status: nodes.length > 1 && selector.unique ? 'ambiguous'
      : selector.kind === 'library_object' && nodes.length === 1 && nodes[0].data.status === 'unavailable' ? 'unavailable' : nodes.length ? 'ok' : 'not_found' }
  })
  const dependencyStatus = sources.every(source => source.status === 'skipped') ? 'skipped' : undefined
  const stepSelectors = selectors(step)
  const hasPin = stepSelectors.some(selector => selector.kind === 'pin') || ('from' in start && start.kind === 'pin')
  const requiresNet = stepSelectors.some(selector => selector.kind === 'net' || selector.kind === 'pin' && selector.where?.some(item => netFields.includes(item.field)))
    || step.walk?.some(walk => walk.edge === 'on_net') || step.where?.some(condition => condition.op.endsWith('_net'))
    || hasPin && (step.select?.some(output => output.fields?.includes('nets')) || step.groupBy?.fields.includes('nets'))
  const unavailable = dependencyStatus ?? (requiresNet && graph.netlist.status !== 'ok' ? graph.netlist.status : undefined)
  if (unavailable) {
    return { id: step.id, status: unavailable, matched: 0, items: sources.map((_, index) => ({ index, status: unavailable, matched: 0 })), rows: [],
      ...(unavailable === 'parse_error' ? { errorLine: 'errorLine' in graph.netlist ? graph.netlist.errorLine : undefined } : {}) }
  }
  const exports = new Map<string, Exported>()
  const paths: Binding[] = []
  let limited = false
  const aliasNode = (binding: Binding, name: string) => binding.nodes.get(name) ?? (name === step.id ? binding.nodes.get('start') : undefined)
  const aliasEndpoint = (binding: Binding, name: string) => binding.endpoints.get(name) ?? (name === step.id ? binding.endpoints.get('start') : undefined)
  const items = sources.map((source, index) => {
    const matched: Binding[] = []
    let ambiguous = false
    let incomplete = false
    const testPath = (binding: Binding) => (step.where ?? []).every(condition => {
      const left = aliasNode(binding, condition.left), right = aliasNode(binding, condition.right)
      if (!left || !right) return false
      switch (condition.op) {
        case 'same': return left === right
        case 'different': return left !== right
        case 'different_sheet': return !!left.data.sheetId && !!right.data.sheetId && left.data.sheetId !== right.data.sheetId
        case 'same_net':
        case 'different_net': {
          const a = graph.netIds(left), b = graph.netIds(right)
          return a.length === 1 && b.length === 1 && ((a[0] === b[0]) === (condition.op === 'same_net'))
        }
      }
    })
    function descend(node: Node, binding: Binding, current: number) {
      if (meter.remaining-- <= 0) { limited = true; return }
      const walk = step.walk?.[current]
      if (!walk) {
        if (testPath(binding)) matched.push(binding)
        return
      }
      const next: Array<{ node: Node; path: Binding['path'] }> = []
      if (walk.edge === 'on_net' && node.kind === 'net' && graph.hasUnmappedMembers(node, walk.to)) incomplete = true
      const follow = (from: Node, depth: number, path: Binding['path']) => {
        if (meter.remaining-- <= 0) { limited = true; return }
        if (walk.edge === 'on_net' && from.kind === 'pin' && from.data.status === 'ambiguous') { ambiguous = true; return }
        for (const hop of graph.neighbors(from, walk)) {
          if (meter.remaining-- <= 0) { limited = true; return }
          if (walk.edge !== 'match' && path.some(previous => previous.node === hop.node)) continue
          if (walk.edge === 'on_net' && hop.node.kind === 'pin' && hop.node.data.status === 'ambiguous') {
            if (matches(hop.node, walk.to) || depth < (walk.repeat?.max ?? 1)) ambiguous = true
            continue
          }
          const visited = [...path, hop]
          if (depth >= (walk.repeat?.min ?? 1) && matches(hop.node, walk.to)) next.push({ node: hop.node, path: visited.slice(1) })
          if (depth < (walk.repeat?.max ?? 1)) follow(hop.node, depth + 1, visited)
          if (limited) break
        }
      }
      follow(node, 1, [{ node, edge: '', evidence: [] }])
      if (walk.to.unique && new Set(next.map(item => item.node.key)).size > 1) { ambiguous = true; return }
      if (!next.length && walk.optional) descend(node, binding, current + 1)
      for (const item of next) {
        const path = [...binding.path, ...item.path]
        descend(item.node, { origin: binding.origin, nodes: new Map([...binding.nodes, [walk.as, item.node]]), path,
          endpoints: new Map([...binding.endpoints, [walk.as, path.length]]) }, current + 1)
        if (limited) break
      }
    }
    if (source.status === 'ok') for (const { node, origin, path } of source.seeds) {
      descend(node, { origin, nodes: new Map([['start', node]]), path, endpoints: new Map([['start', path.length]]) }, 0)
      if (limited) break
    }
    const rowOffset = paths.length
    paths.push(...matched)
    const status = source.status !== 'ok' ? source.status : ambiguous ? 'ambiguous' : limited || incomplete ? 'partial' : matched.length ? 'ok' : 'not_found'
    return { index, status, matched: matched.length, ...(matched.length ? { rowOffset } : {}),
      ...(source.status === 'ambiguous' ? { candidates: source.seeds.slice(0, 20).map(({ node }) => project(node)) } : {}) }
  })
  const itemStatuses = new Set(items.map(item => item.status))
  const status = itemStatuses.size === 1 ? items[0].status : 'partial'
  const offset = step.offset ?? 0
  const rows = paths.slice(offset, offset + (step.limit ?? 20)).map(binding => {
    const last = binding.path.at(-1)?.node ?? binding.nodes.get('start')
    const selected = step.select ? Object.fromEntries(step.select.map(item => [item.as, project(aliasNode(binding, item.from), item.fields)])) : { match: project(last) }
    const refs = [...new Set([...binding.nodes.values(), binding.origin].flatMap(node => node.evidence).concat(binding.path.flatMap(hop => hop.evidence)))]
    return {
      ...selected,
      ...(step.placement ? { placement: graph.placement(aliasNode(binding, step.placement.from), step.placement) } : {}),
      ...(step.includePath ? { path: [{ node: project(binding.origin) }, ...binding.path.map(hop => ({ edge: hop.edge, node: project(hop.node) }))] } : {}),
      ...(evidence && refs.length ? { evidence: refs } : {}),
    }
  })
  if (status === 'ok') for (const item of step.emit ?? []) {
    const output = outputTypes.get(item.name)!
    const seeds = paths.flatMap(binding => {
      const node = aliasNode(binding, item.from)
      if (!node) return []
      return output.type === 'paths' ? [{ node, origin: binding.origin, path: binding.path.slice(0, aliasEndpoint(binding, item.from)) }]
        : [{ node, origin: node, path: [] }]
    })
    exports.set(item.name, { ...output, seeds: output.type === 'paths' ? seeds : [...new Map(seeds.map(seed => [seed.node.key, seed])).values()] })
  }
  if (status === 'ok') previous.set(step.id, exports)
  const groups = new Map<string, { values: Record<string, unknown> | null; count: number }>()
  if (step.groupBy) for (const binding of paths) {
    const values = project(aliasNode(binding, step.groupBy.from), step.groupBy.fields)
    const key = JSON.stringify(values)
    const group = groups.get(key) ?? { values, count: 0 }
    group.count++
    groups.set(key, group)
  }
  return { id: step.id, status, items, matched: paths.length, rows,
    ...(offset + rows.length < paths.length ? { nextOffset: offset + rows.length } : {}),
    ...(step.groupBy ? { groupCount: groups.size, groups: [...groups.values()].slice(0, step.limit ?? 20) } : {}),
    ...(exports.size ? { exports: Object.fromEntries([...exports].map(([name, value]) => [name, { kind: value.kind, type: value.type, count: value.seeds.length }])) } : {}),
  }
}

export function createGraphQuery(load: (plan: SourcePlan, onCommand: () => void, signal?: AbortSignal) => Promise<QuerySource | SourceFailure>) {
  const cache = new Map<string, Entry>()
  let generation = 0
  const remove = (id: string) => {
    cache.get(id)?.unsubscribe?.()
    cache.delete(id)
  }
  return {
    invalidate(target?: { projectUuid: string; sheetId: string }) {
      generation++
      for (const [id, { source, plan }] of cache) {
        if (!target || source.project.uuid === target.projectUuid &&
            (plan.netlist || plan.allPages || source.sheets.some(sheet => sheet.uuid === target.sheetId))) remove(id)
      }
    },
    async execute(input: GraphRequest, signal?: AbortSignal) {
      if (!Value.Check(graphRequestSchema, input)) throw Error('原理图查询参数无效。')
      const steps = input.steps ?? (input.libraryObjects?.length ? defaultLibrarySteps() : [])
      if (!steps.length && !input.evidenceRefs) throw Error('请提供步骤或证据引用。')
      if (input.evidenceRefs && !input.snapshotId) throw Error('回查证据必须指定 snapshotId。')
      if (input.snapshotId && input.documentedRelations) throw Error('器件资料关系只能随新快照提供。')
      const types = validateSteps(steps)
      const plan = planSource({ ...input, steps })
      const stats = { toolCalls: 1, cacheHits: 0, cliCalls: 0, edaApiCalls: 0 as number | null }
      const schema = 'boardx.schematic.query/1'
      const now = Date.now()
      for (const [key, entry] of cache) if (now - entry.capturedAt >= ttlMs) remove(key)
      let id = input.snapshotId
      let entry = id ? cache.get(id) : undefined
      const stale = (reason: string) => ({ schema, status: 'stale', reason, stats })
      if (id) {
        if (!entry) return stale('snapshot_expired_or_invalidated')
        const { source, plan: cachedPlan } = entry
        if (plan.savedFileOnly && source.source !== 'saved_file' || plan.preferCanvas && source.source === 'saved_file') return stale('snapshot_source_mismatch')
        if (steps.length && source.source === 'saved_file' && !plan.savedGeometry) return stale('snapshot_missing_data')
        const selected = source.sheets.filter(sheet => plan.sheetIds?.includes(sheet.uuid) || plan.sheetNames?.includes(sheet.name))
        const fullScope = cachedPlan.allPages
        const missingAnchor = plan.sheetIds?.some(id => !selected.some(sheet => sheet.uuid === id))
          || plan.sheetNames?.some(name => selected.filter(sheet => sheet.name === name).length !== 1)
        const narrowerScope = !plan.allPages && (plan.sheetIds || plan.sheetNames) && selected.length !== source.sheets.length
        const implicitlyNarrowed = steps.length && (fullScope || (cachedPlan.sheetIds?.length ?? 0) > 1 || (cachedPlan.sheetNames?.length ?? 0) > 1)
          && !plan.allPages && !plan.sheetIds && !plan.sheetNames
        if ((plan.projectUuid && plan.projectUuid !== source.project.uuid) || (plan.schematicUuid && plan.schematicUuid !== source.schematicUuid)
          || missingAnchor || narrowerScope || (plan.allPages && !fullScope) || implicitlyNarrowed) return stale('snapshot_scope_mismatch')
        const flags = ['components', 'netlist', 'pins', 'geometry', 'wireGeometry', 'graphicGeometry', 'properties'] as const
        if (flags.some(flag => plan[flag] && !cachedPlan[flag]) || (plan.components && cachedPlan.designators && !plan.designators?.every(ref => cachedPlan.designators!.includes(ref)))
          || (plan.pins && cachedPlan.pinDesignators && !plan.pinDesignators?.every(ref => cachedPlan.pinDesignators!.includes(ref)))) {
          return stale('snapshot_missing_data')
        }
        if (cachedPlan.regions && (plan.components || plan.wireGeometry || plan.graphicGeometry) && !plan.regions?.every(region => cachedPlan.regions!.some(cached =>
          cached.sheetId === region.sheetId && cached.minX <= region.minX && cached.maxX >= region.maxX && cached.minY <= region.minY && cached.maxY >= region.maxY))) {
          return stale('snapshot_missing_data')
        }
        if (steps.length && cachedPlan.nearbyAnchors && !plan.nearbyAnchors?.every(anchor => cachedPlan.nearbyAnchors!.some(cached => cached.sheetId === anchor.sheetId
          && cached.designator === anchor.designator && cached.componentId === anchor.componentId && cached.pinNumber === anchor.pinNumber && cached.radius >= anchor.radius))) {
          return stale('snapshot_missing_data')
        }
        if (steps.length && cachedPlan.regions && !plan.regions?.every(region => cachedPlan.regions!.some(cached => cached.sheetId === region.sheetId
          && cached.minX <= region.minX && cached.maxX >= region.maxX && cached.minY <= region.minY && cached.maxY >= region.maxY))) {
          return stale('snapshot_missing_data')
        }
        if ((plan.geometry || plan.wireGeometry || plan.graphicGeometry) && cachedPlan.nearbyAnchors) {
          const covers = plan.nearbyAnchors?.every(anchor => cachedPlan.nearbyAnchors!.some(cached => cached.sheetId === anchor.sheetId
            && cached.designator === anchor.designator && cached.componentId === anchor.componentId && cached.pinNumber === anchor.pinNumber && cached.radius >= anchor.radius))
          if (!covers) return stale('snapshot_missing_data')
        }
        if (plan.libraryObjects?.some(item => !cachedPlan.libraryObjects?.some(cached => cached.id === item.id && cached.libraryUuid === item.libraryUuid && cached.type === item.type && (!item.pins || cached.pins)))) return stale('snapshot_missing_data')
        stats.cacheHits++
      } else {
        signal?.throwIfAborted()
        const readGeneration = generation
        let source: QuerySource | SourceFailure
        try { source = await load(plan, () => { stats.cliCalls++ }, signal) } catch (error) {
          signal?.throwIfAborted()
          stats.edaApiCalls = null
          return { schema, status: 'unavailable', message: error instanceof Error ? error.message : String(error), stats }
        }
        signal?.throwIfAborted()
        stats.edaApiCalls = source.edaApiCalls
        if (readGeneration !== generation) return stale('snapshot_changed_during_read')
        if ('status' in source) return { schema, ...source, stats }
        entry = { source, graph: buildQueryGraph(source, input.documentedRelations), plan, capturedAt: Date.now(),
          digest: createHash('sha256').update(JSON.stringify({ ...source, sourcePath: undefined, documentedRelations: input.documentedRelations, edaApiCalls: undefined })).digest('hex') }
        id = randomUUID()
        if (source.sourcePath) {
          const snapshotId = id
          const changed = () => remove(snapshotId)
          try {
            const listener = watch(source.sourcePath, { persistent: false }, changed)
            listener.on('error', changed)
            entry.unsubscribe = () => listener.close()
          } catch {
            return stale('snapshot_file_unavailable')
          }
        }
        if (cache.size >= 6) remove(cache.keys().next().value!)
        cache.set(id, entry)
      }
      const graph = entry!.graph
      const previous = new Map<string, Map<string, Exported>>()
      const meter = { remaining: budget }
      const results = steps.map(step => evaluate(graph, step, previous, types.get(step.id)!, input.evidence !== 'none', meter))
      const proof = input.evidenceRefs?.map(ref => graph.evidence.has(ref) ? { ref, status: 'ok', source: graph.evidence.get(ref) } : { ref, status: 'not_found' })
      const statuses = [...results, ...(proof ?? [])].map(result => result.status)
      const status = statuses.every(item => item === 'ok') && !graph.issues.length ? 'ok'
        : new Set(statuses).size === 1 && statuses[0] !== 'ok' ? statuses[0] : 'partial'
      return { schema, status, snapshot: { id, hash: entry!.digest, capturedAt: new Date(entry!.capturedAt).toISOString(), expiresAt: new Date(entry!.capturedAt + ttlMs).toISOString(),
        projectUuid: entry!.source.project.uuid, schematicUuid: entry!.source.schematicUuid, sheetIds: entry!.source.sheets.map(sheet => sheet.uuid),
        source: entry!.source.source ?? 'canvas', ...(entry!.source.sourceRevision ? { sourceRevision: entry!.source.sourceRevision } : {}),
        ...(entry!.plan.netlist ? { netlistStatus: graph.netlist.status } : {}) },
        steps: results, ...(proof ? { evidence: proof } : {}), ...(graph.issues.length ? { coverage: { total: graph.issues.length, examples: graph.issues.slice(0, 12) } } : {}),
        ...(meter.remaining <= 0 ? { warning: 'traversal_budget_exceeded' } : {}), stats }
    },
  }
}

export function normalizeQueryGraphToolInput(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const input = value as Record<string, unknown>
  if (input.action !== 'query_graph') return value
  const raw = input.graph
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return value
  const graph = { ...(raw as Record<string, unknown>) }
  let changed = false
  if (graph.version === undefined) {
    const version = input.version ?? 1
    if (version === 1 || version === '1') {
      graph.version = 1
      changed = true
    }
  }
  if (graph.steps === undefined && graph.start !== undefined) {
    const step: Record<string, unknown> = { id: typeof graph.id === 'string' && graph.id ? graph.id : 'query' }
    for (const key of ['start', 'walk', 'where', 'select', 'emit', 'groupBy', 'placement', 'region', 'includePath', 'limit', 'offset']) {
      if (key in graph) {
        step[key] = graph[key]
        delete graph[key]
        changed = true
      }
    }
    if ('id' in graph) {
      delete graph.id
      changed = true
    }
    graph.steps = [step]
    changed = true
  }
  return changed ? { ...input, graph } : value
}

export async function graphToolResult(raw: Awaited<ReturnType<ReturnType<typeof createGraphQuery>['execute']>>, input: GraphRequest) {
  const data = JSON.parse(JSON.stringify(raw))
  const json = JSON.stringify(data)
  const toon = input.format === 'toon' || input.measure ? encode(data) : undefined
  const text = input.format === 'toon' ? toon! : json
  const details = { ...data, metrics: { bytes: Buffer.byteLength(text), ...(input.measure ? await measure(json, toon!) : {}) } }
  return { content: [{ type: 'text' as const, text }], details, isError: ['unavailable', 'parse_error', 'stale'].includes(data.status) }
}

let tokenEncodings: Promise<Array<ReturnType<typeof import('js-tiktoken')['getEncoding']>>> | undefined

async function measure(json: string, toon: string) {
  tokenEncodings ??= import('js-tiktoken').then(({ getEncoding }) => [getEncoding('o200k_base'), getEncoding('cl100k_base')])
  const [o200k, cl100k] = await tokenEncodings
  return Object.fromEntries(Object.entries({ json, toon }).map(([format, text]) => [format, {
    bytes: Buffer.byteLength(text), o200k_base: o200k.encode(text, [], []).length, cl100k_base: cl100k.encode(text, [], []).length,
  }]))
}
