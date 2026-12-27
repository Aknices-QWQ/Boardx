// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { Type } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { effectiveSpec, findingNeedsReview, partLabel, type Design, type Part } from '../../../shared/design-memory.js'
import { associate, capture, compare, inspectRule, type Capture } from './design-eda.js'
import { confirm, describe, findPart, list, modify, object, related, text, type Fields } from './design-model.js'
import { readResource, resourceById, resourceCitation, resumePrefetch, saveResource, searchResources } from './design-resources.js'
import { imagePdf, pdfRegion } from './design-pdf.js'
import { DesignStore, VersionConflict } from './design-store.js'
import type { createUserQuestionTool } from './ask-user.js'

const actions = ['get_context', 'query', 'get_impact', 'batch', 'upsert_components', 'confirm_components', 'replace_component', 'remove_components',
  'set_defaults', 'upsert_modules', 'set_connections', 'set_constraints', 'add_note', 'record_decision', 'bind_resource', 'download_resource',
  'find_resources', 'search_resources', 'read_resource', 'view_resource', 'record_finding', 'bind_eda', 'import_eda', 'compare_eda', 'check_constraints', 'history'] as const
const optional = Type.Optional(Type.String())
const fields = Type.Record(Type.String(), Type.Unknown())
const params = Type.Object({
  action: Type.Unsafe<(typeof actions)[number]>({ anyOf: actions.map(a => Type.Literal(a)) }),
  refs: Type.Optional(Type.Array(Type.String())), items: Type.Optional(Type.Array(fields)), module: optional, query: optional,
  confirm: Type.Optional(Type.Literal('specification')), defaults: Type.Optional(fields), subject: optional, text: optional, fields: Type.Optional(fields),
  title: optional, url: optional, productCode: optional, download: Type.Optional(Type.Boolean()), prefetch: Type.Optional(Type.Boolean()), refresh: Type.Optional(Type.Boolean()), resourceId: optional,
  evidence: Type.Optional(Type.Array(fields)),
  conditions: optional, verifiedForDevice: Type.Optional(Type.Boolean()),
  region: Type.Optional(Type.Array(Type.Number({ minimum: 0, maximum: 1 }), { minItems: 4, maxItems: 4 })),
  page: Type.Optional(Type.Integer({ minimum: 1 })), domain: Type.Optional(Type.Union([Type.Literal('schematic'), Type.Literal('pcb')])),
  documentId: optional, version: Type.Optional(Type.Integer({ minimum: 0 })),
}, { additionalProperties: false })

function select(d: Design, input: Fields) {
  if (input.refs) return list(input.refs).map(key => findPart(d, key, true))
  const query = text(input.query, '').toLowerCase()
  return d.components.filter(c => (!input.module || c.module === input.module) && (query ? JSON.stringify(describe(d, c)).toLowerCase().includes(query) : c.status !== 'retired'))
}

function context(d: Design, input: Fields, page: number) {
  const found = select(d, input)
  const parts = found.slice((page - 1) * 40, page * 40)
  const links = related(d, new Set(parts.map(c => c.id)))
  const query = text(input.query, '').toLowerCase()
  const extra = d.notes.filter(n => !links.notes.includes(n) && (!n.subject || query) && (!input.module || n.module === input.module) && JSON.stringify(n).toLowerCase().includes(query)).slice(-40)
  return { ...links, notes: [...links.notes, ...extra].map(n => n.finding ? { ...n, review: findingNeedsReview(d, n) } : n), defaults: d.defaults, modules: d.modules.filter(m => !input.module || m.name === input.module),
    matches: found.length, page, components: parts.map(c => describe(d, c)),
    otherMatches: query ? [...d.constraints, ...d.resources, ...d.connections].filter(record => JSON.stringify(record).toLowerCase().includes(query)).slice(0, 40) : undefined }
}

function pinComponents(d: Design, rules: Design['constraints'], documentId?: string) {
  const pinParts = new Set(rules.flatMap(r => [r.pin && r.subject, r.targetPin && r.target]).filter(Boolean))
  return d.components.flatMap(c => {
    const link = c.bindings.pcb
    return link && (!documentId || link.documentId === documentId) && pinParts.has(c.id) ? [link.instanceId] : []
  })
}

export function summarize(d: Design, prompt: string) {
  const search = prompt.toLowerCase()
  const mentioned = d.components.filter(c => c.status !== 'retired' && [c.ref, c.module, c.role, c.spec.mpn].some(k => k && search.includes(k.toLowerCase())))
  const ids = new Set(mentioned.map(c => c.id))
  const focus = (id?: string) => !!id && ids.has(id)
  const labels = new Map(d.components.map(c => [c.id, partLabel(c)]))
  const rules = d.constraints.toSorted((a, b) => Number(focus(b.subject) || focus(b.target)) - Number(focus(a.subject) || focus(a.target)))
  const links = related(d, ids)
  const data = { version: d.version, counts: { parts: d.components.length, rules: rules.length, nets: d.connections.length, review: d.components.filter(c => c.status === 'review').length },
    modules: d.modules.map(m => m.name), defaults: d.defaults,
    constraints: rules.slice(0, 30).map(r => ({ ...r, subject: labels.get(r.subject), target: r.target && labels.get(r.target) })),
    parts: (mentioned.length ? mentioned : d.components.filter(c => c.status !== 'retired')).slice(0, 16).map(c => ({ name: partLabel(c), spec: effectiveSpec(d, c), status: c.status, description: c.description })),
    nets: links.connections.slice(0, 8).map(n => ({ ...n, pins: n.pins.map(p => `${labels.get(p.id)}.${p.pin}`) })),
    resources: links.resources.slice(0, 8).map(r => ({ id: r.id, title: r.title, subject: labels.get(r.subject), cached: Boolean(r.cache), review: r.review })),
    notes: d.notes.filter(n => !n.subject || focus(n.subject)).slice(-6).map(n => n.finding ? { ...n, review: findingNeedsReview(d, n) } : n),
  }
  const value = JSON.stringify(data)
  return value.length <= 9000 ? value : value.slice(0, 9000) + '…（摘要不全，用 design_memory 查询）'
}

type Ask = ReturnType<typeof createUserQuestionTool>['ask']
type Lookup = (productCode: string, signal?: AbortSignal) => Promise<unknown>
type Access = { actor: 'user' | 'agent'; ask?: Ask; signal?: AbortSignal; lookup?: Lookup }
type Result = { version: number; data: unknown }

export async function executeMemory(store: DesignStore, input: Fields, access: Access, expected?: number): Promise<Result> {
  const d = await store.read()
  resumePrefetch(store, d)
  const action = text(input.action)
  const result = (data: unknown) => ({ version: d.version, data })
  const page = input.page === undefined ? 1 : Number(input.page)
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('页码无效。')
  if (action === 'snapshot' && access.actor === 'user') return result(d)
  if (['get_context', 'query', 'get_impact'].includes(action)) return result(context(d, input, page))
  if (action === 'history') {
    if (typeof input.version === 'number') return result(await store.read(input.version))
    const last = d.version - (page - 1) * 15
    return result(await Promise.all(Array.from({ length: Math.min(last, 15) }, async (_, i) => {
      const snapshot = await store.read(last - i)
      return { version: snapshot.version, ...snapshot.change }
    })))
  }
  if (action === 'read_resource') {
    const resource = resourceById(d, input.resourceId)
    return result({ ...resourceCitation(resource), review: resource.review, ...await readResource(store, resource, page) })
  }
  if (action === 'search_resources') return result(await searchResources(store, d, input, access.signal))
  if (action === 'find_resources') {
    const fromPart = input.subject ? effectiveSpec(d, findPart(d, input.subject)).lcsc : undefined
    const code = text(input.productCode ?? fromPart, '').toUpperCase()
    if (!/^C\d{1,12}$/.test(code)) throw new Error('请提供立创商城编号；也可从厂家资料查找后绑定直链。')
    if (!access.lookup) throw new Error('立创商城数据手册服务不可用。')
    return result(await access.lookup(code, access.signal))
  }
  const readEda = async () => {
    const domain = input.domain ?? (action === 'check_constraints' ? 'pcb' : 'schematic')
    if (domain !== 'pcb' && domain !== 'schematic') throw new Error('请选择 schematic 或 pcb。')
    const documentId = input.documentId ? text(input.documentId) : undefined
    const relatedRules = ['compare_eda', 'check_constraints'].includes(action) ? related(d, new Set(select(d, input).map(c => c.id))).constraints : []
    return capture(d.project, domain, documentId, domain === 'pcb' ? pinComponents(d, relatedRules, documentId) : undefined)
  }
  if (action === 'compare_eda' || action === 'check_constraints') return result(compare(d, await readEda(), select(d, input)))
  if (d.version !== expected) throw new VersionConflict()
  const affected = new Set<string>()
  const confirmations: Part[][] = []
  const operations = action === 'batch' ? list(input.items).map(object) : [input]
  const results: unknown[] = []
  for (const op of operations) {
    access.signal?.throwIfAborted()
    if (op.action === 'import_eda' || op.action === 'bind_eda') {
      if (action === 'batch') throw new Error('EDA 读取和关联请单独调用。')
      results.push(associate(d, await readEda(), op, affected))
    } else if (op.action === 'bind_resource' || op.action === 'download_resource') {
      const resource = await saveResource(store, d, op, access.signal)
      affected.add(resource.subject)
      results.push(resource)
    } else results.push(modify(d, op, access.actor, confirmations, affected))
  }
  const groups = confirmations.map(group => group.map(c => findPart(d, c.id)))
  for (const group of groups) confirm(d, group)
  if (groups.length && access.actor === 'agent') {
    const names = [...new Set(groups.flat())].map(c => `${partLabel(c)} ${Object.entries(effectiveSpec(d, c)).map(([k, v]) => `${k}:${v}`).join(' ')}`)
    const titles = ['确认以下设计规格（不改图）？']
    for (const name of names) {
      if (name.length > 220) throw new Error('请先保存候选，再到设计记忆中勾选确认。')
      if (titles.at(-1)!.length + name.length + 1 > 240) titles.push('继续确认以下规格？')
      titles[titles.length - 1] += `\n${name}`
    }
    if (!access.ask || titles.length > 8) throw new Error('请先保存候选，再到设计记忆中勾选批量确认。')
    const answers = (await access.ask(titles.map(title => ({ type: 'single', title, options: ['确认规格', '取消'] })), access.signal))?.answers
    if (answers?.length !== titles.length || answers.some(({ answer }) => typeof answer === 'string' || answer.selected[0] !== '确认规格')) throw new Error('未确认，本次提交已取消。')
  }
  access.signal?.throwIfAborted()
  for (const c of groups.flat()) c.confirmation = { via: access.actor === 'user' ? 'user-interface' : 'ask_user', version: d.version + 1 }
  const saved = await store.commit(d, { at: new Date().toISOString(), actor: access.actor,
    actions: operations.map(op => text(op.action)), affected: [...affected] })
  resumePrefetch(store, saved)
  return { version: saved.version, data: action === 'batch' ? results : results[0] }
}

function toolResult(details: unknown, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(details) }], details, isError }
}

export async function memorySession(store: DesignStore, prompt: string, ask?: Ask, readEda = capture, lookup?: Lookup) {
  const initial = await store.read()
  resumePrefetch(store, initial)
  let version = initial.version
  let supportsImages = () => false
  const seen = new Set<string>()
  const tool: ToolDefinition<typeof params> = {
    name: 'design_memory', label: '设计记忆', executionMode: 'sequential', parameters: params,
    description: '项目设计记忆，不写 EDA。get_context/query/get_impact 按 refs(位号、角色、ID)、module、query 检索双向关系，每页40项。history 可取 version 快照。batch.items 为修改请求数组，原子提交。' +
      'upsert_components.items=[{ref,role,kind,module,description,value,mpn,spec:{package,dielectric,...},pcb:{near:"U1.VDD"}}]，字段可选，更新无位号对象用 id；特殊件明确 kind。replace_component.items 单条。普通阻容感可批量。confirm_components/remove_components 用 refs；明确要求确认可传 confirm:specification，用户确认后才生效。' +
      'upsert_modules.items=[{name,description,interfaces:[],supplies:[],defaults}]。set_defaults 替换项目或 module 的 defaults:{resistor:{package:"0603"}}。set_connections.items=[{name,pins:["U1.VDD","C1.1"]}] 替换同名网。set_constraints.items=[{subject:"C1",type:"placement.near",target:"U1",stage:"pcb_layout",priority:"preferred",text,maxDistanceMm?}]，用 id 更新。' +
      'add_note/record_decision: text,subject?,module?,fields?,evidence:[{resourceId,page?,location?}]；约束条目也可关联 evidence。' +
      'search_resources: subject(位号/角色/ID) 或 resourceId，加 query、conditions?，先查保存的结论和本地 PDF，返回相关原文、标题、页码和 region。' +
      'view_resource: resourceId,page,region?，向视觉模型提供图像；region=[左,上,右,下] 为页内 0–1 比例，可复用搜索结果或按图页缩小。read_resource: resourceId,page?，读原页文字。' +
      'record_finding: subject,query,text(核对过的结论),conditions,fields?,evidence:[{resourceId,resourceHash,page,documentVersion,location?}]。版本取手册上标注，未标注填「未标注」，并用缓存标识保留具体文件。' +
      'find_resources: subject 或 productCode，查商城 PDF 直链。bind_resource: subject,title,url,prefetch?,download?,verifiedForDevice?，核对手册覆盖当前型号和封装后可清除待复核。download_resource: resourceId,prefetch?，默认同步等待。' +
      'import_eda 只从现图导入未占用位号；bind_eda.items=[{ref,instanceId}]；compare_eda/check_constraints：domain=schematic|pcb,documentId?。',
    async execute(_id, input, signal) {
      try {
        const action = text(input.action)
        if (action === 'view_resource') {
          if (!supportsImages()) throw new Error('当前模型不支持图像。可用 read_resource 读取文字，或在资料页打开 PDF 核对图表。')
          const d = await store.read()
          const resource = resourceById(d, input.resourceId)
          if (resource.cache?.mime !== 'application/pdf') throw new Error('请先缓存 PDF。')
          if (!Number.isSafeInteger(input.page) || !input.page || input.page < 1) throw new Error('请选择有效页码。')
          const region = pdfRegion(input.region)
          const image = await imagePdf(store, resource.cache.hash, input.page, region, signal)
          const details = { version: d.version, data: { ...resourceCitation(resource), review: resource.review, page: input.page, region } }
          const result = toolResult(details)
          return { ...result, content: [...result.content, { type: 'image' as const, data: image.toString('base64'), mimeType: 'image/png' }] }
        }
        const res = await executeMemory(store, input, { actor: 'agent', ask, signal, lookup }, version)
        if (action !== 'history' && action !== 'read_resource') {
          if (version !== res.version) seen.clear()
          version = res.version
        }
        if (['query', 'get_context', 'get_impact', 'check_constraints', 'compare_eda'].includes(action)) {
          const data = object(res.data)
          if (Array.isArray(data.constraints)) for (const r of data.constraints) {
            const id = (r.rule ?? r).id
            if (typeof id === 'string') seen.add(id)
          }
        }
        return toolResult(res)
      } catch (error) { return toolResult({ error: error instanceof Error ? error.message : String(error) }, true) }
    },
  }

  // Provide the model with relevant constraints before a dependent write, even
  // if the session was resumed or the user referred only to the target component.
  function pcbParts(d: Design, target: Fields, op?: Fields) {
    if (op?.type === 'moveComponent') return d.components.filter(c => c.bindings.pcb?.documentId === target.pcbUuid && c.bindings.pcb?.instanceId === op.primitiveId)
    if (op?.type === 'route') {
      const ids = new Set(d.connections.find(n => n.name === op.net)?.pins.map(p => p.id))
      return d.components.filter(c => ids.has(c.id))
    }
    return []
  }
  async function guard(input: Fields, domain: 'schematic' | 'pcb') {
    const d = await store.read()
    const target = object(input.target)
    if (target.projectUuid !== d.project) throw new Error('EDA 写入目标不属于当前设计项目。')
    if (version !== d.version) throw new VersionConflict()
    const op = domain === 'pcb' && input.operation ? object(input.operation) : undefined
    const refs = pcbParts(d, target, op)
    const rules = d.constraints.filter(r => (domain === 'pcb' ? r.stage.startsWith('pcb') : r.stage.startsWith('schematic')) &&
      (!refs.length || refs.some(c => c.id === r.subject || c.id === r.target)))
    const unseen = rules.filter(r => !seen.has(r.id))
    if (unseen.length) {
      const ids = new Set(unseen.flatMap(r => [r.subject, r.target]))
      const labels = Object.fromEntries(d.components.filter(c => ids.has(c.id)).map(c => [c.id, partLabel(c)]))
      unseen.forEach(r => seen.add(r.id))
      return { notWritten: true, reason: '请先结合以下设计要求调整计划，再调用写入工具。', labels, constraints: unseen }
    }
    if (op?.type === 'moveComponent' && refs.length && rules.some(r => r.priority === 'required')) {
      const documentId = text(target.pcbUuid)
      const board = await readEda(d.project, 'pcb', documentId, pinComponents(d, rules, documentId))
      const proposed = board.instances.find(i => i.id === op.primitiveId)
      if (!proposed) throw new Error('目标器件不存在。')
      const dx = typeof op.x === 'number' ? op.x - (proposed.x ?? NaN) : 0
      const dy = typeof op.y === 'number' ? op.y - (proposed.y ?? NaN) : 0
      if ((op.layer !== undefined && op.layer !== proposed.layer) || (op.rotation !== undefined && op.rotation !== proposed.rotation)) proposed.pads = undefined
      else proposed.pads = proposed.pads?.map(pin => ({ ...pin, x: pin.x + dx, y: pin.y + dy }))
      for (const key of ['x', 'y', 'layer'] as const) if (typeof op[key] === 'number') proposed[key] = op[key]
      const conflicts = rules.filter(r => r.priority === 'required').map(r => inspectRule(d, r, board)).filter(check => check.status === '未满足')
      if (conflicts.length) return { notWritten: true, reason: '目标位置违反强制约束。', conflicts }
    }
  }

  async function afterPcb(pcbUuid: string, op: Fields) {
    const d = await store.read()
    if (!d.constraints.length) return
    const parts = pcbParts(d, { pcbUuid }, op)
    if (!parts.length) return { status: '未关联设计对象，需核对约束。新放器件可用实际实例 ID 关联后检查。' }
    const rules = related(d, new Set(parts.map(p => p.id))).constraints.filter(r => r.stage.startsWith('pcb'))
    if (!rules.length) return
    const board: Capture = await readEda(d.project, 'pcb', pcbUuid, pinComponents(d, rules, pcbUuid))
    return rules.map(rule => inspectRule(d, rule, board))
  }
  return { tool, summary: summarize(initial, prompt), guard, afterPcb, setImageSupport: (check: () => boolean) => { supportsImages = check } }
}
