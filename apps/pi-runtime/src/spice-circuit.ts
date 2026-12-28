// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { Type, type Static } from '@sinclair/typebox'
import { invokeEasyedaCli } from './easyeda-cli.js'
import { querySourceScript, type QuerySource } from './schematic-query-source.js'
import { parseProtel2, pinKey } from './schematic-netlist.js'
import { DesignStore, digest } from './design-store.js'
import { definitions, getRegisteredSpiceModel, readModel, type SpiceModelRecord } from './spice-models.js'

export type Target = { projectUuid: string; sheetId: string }
const identifier = Type.String({ minLength: 1, maxLength: 120 })
const card = Type.String({ minLength: 1, maxLength: 500, pattern: '^[^\\r\\n]+$' })
export const hashSchema = Type.String({ pattern: '^[a-f0-9]{64}$' })
const modelApplicability = Type.Object({
  kind: Type.Union([Type.Literal('vendor'), Type.Literal('behavioral'), Type.Literal('approximate'), Type.Literal('ideal'), Type.Literal('unverified')]),
  manufacturer: Type.Optional(identifier), version: Type.Optional(identifier),
  simulator: Type.Optional(Type.Literal('ngspice')),
  analyses: Type.Optional(Type.Array(Type.String({ pattern: '^(?:op|dc|ac|tran|noise|tf)$' }), { minItems: 1, maxItems: 6, uniqueItems: true })),
  operatingConditions: Type.Optional(Type.String({ maxLength: 500 })),
  limitations: Type.Optional(Type.String({ maxLength: 500 })),
}, { additionalProperties: false })
export const benchSchema = Type.Object({
  refs: Type.Optional(Type.Array(identifier, { minItems: 1, maxItems: 200, uniqueItems: true, description: 'Only these components are in scope. Omit for the entire page.' })),
  ground: identifier,
  sources: Type.Array(card, { maxItems: 40, description: 'V/I test sources or R/C/L loads, using inspect node names and 0 for chosen ground.' }),
  analysis: Type.Array(card, { minItems: 1, maxItems: 30, description: 'Analysis and measurement cards e.g. [".op"] or [".tran 1u 1m", ".meas tran peak MAX v(out)"].' }),
  models: Type.Optional(Type.Array(Type.Object({
    ref: identifier, name: identifier, source: Type.String({ minLength: 1, maxLength: 2000 }), hash: hashSchema,
    part: identifier, pins: Type.Array(identifier, { minItems: 1, maxItems: 200, uniqueItems: true, description: 'EDA pin numbers in model terminal order.' }),
    evidence: Type.String({ minLength: 1, maxLength: 1000, description: 'Source and pin mapping evidence including package. Never infer from pin count.' }),
    replacement: Type.Optional(Type.Boolean({ description: 'Explicitly simulate a different part as an isolated candidate.' })),
    applicability: Type.Optional(modelApplicability),
  }), { maxItems: 100 })),
})
export type Bench = Static<typeof benchSchema>
export type Changes = Record<string, string>

export async function readCircuit(target: Target) {
  const plan = { projectUuid: target.projectUuid, sheetIds: [target.sheetId], netlist: true, components: true, pins: true, properties: true }
  const source = await invokeEasyedaCli<QuerySource>(querySourceScript(plan), target, { verifiesProject: true })
  return circuitFromSheet(source, target)
}

export function circuitFromSheet(source: QuerySource, target: Target) {
  const page = source.sheets?.[0]
  if (source.project?.uuid !== target.projectUuid || source.sheets.length !== 1 || page?.uuid !== target.sheetId || !page.components || source.coverageIssues.length) {
    throw new Error('工程、图页或引脚数据不完整，无法构建仿真输入。')
  }
  return compileCircuit(source, target, page.netlist ?? '')
}

export type AttestedPowerPin = { sheetId: string; instanceId: string; number: string; name: string; evidence: string }

export function compileCircuit(source: QuerySource, target: Target, protel2: string,
  offline?: { snapshotHash: string; hiddenPower: AttestedPowerPin[]; nativeRefs?: ReadonlyMap<string, string> }) {
  const index = parseProtel2(protel2)
  if (index.status !== 'ok') throw new Error('Protel2 连接网表缺失或解析失败，不能确定电路连接。')
  const connectedPins = new Map<string, Set<string>>()
  for (const net of index.nets) for (const member of net.members) {
    const ref = member.designator.toUpperCase()
    let pins = connectedPins.get(ref)
    if (!pins) connectedPins.set(ref, pins = new Set())
    pins.add(member.pinNumber.toUpperCase())
  }
  const nodes = new Map<string, string>()
  const used = new Set(['0', 'GND'])
  function node(key: string, proposed: string) {
    if (!nodes.has(key)) {
      let name = /^[a-z][\w]*$/i.test(proposed) ? proposed : `n${nodes.size + 1}`
      while (used.has(name.toUpperCase())) name = `n_${name}`
      used.add(name.toUpperCase())
      nodes.set(key, name)
    }
    return nodes.get(key)!
  }
  const power = new Map<string, Map<string, AttestedPowerPin>>()
  for (const pin of offline?.hiddenPower ?? []) {
    const key = JSON.stringify([pin.sheetId, pin.instanceId])
    const pins = power.get(key) ?? new Map<string, AttestedPowerPin>()
    if (pins.has(pin.number.toUpperCase())) throw new Error('隐藏电源引脚证据重复。')
    pins.set(pin.number.toUpperCase(), pin)
    power.set(key, pins)
  }
  const refs = new Set<string>()
  const nativeRefs = new Set<string>()
  const usedPower = new Set<AttestedPowerPin>()
  const parts = source.sheets.flatMap(page => (page.components ?? []).filter(c => c.componentType === 'part').map(c => {
    const ref = c.designator.toUpperCase()
    const nativeRef = offline?.nativeRefs?.get(ref)
    const exportRef = nativeRef?.toUpperCase() ?? ref
    if (!ref || refs.has(ref) || nativeRefs.has(exportRef) || index.duplicateRefs.has(exportRef)) throw new Error(`位号 ${ref} 为空或不唯一，无法确定引脚。`)
    refs.add(ref)
    nativeRefs.add(exportRef)
    const record = index.components.get(exportRef)?.properties
    if (record?.['Unique ID'] && record['Unique ID'] !== c.uniqueId) throw new Error(`${ref} 网表与器件 ID 不一致。`)
    const canvasPins = (c.pins ?? []).map(({ number, name }) => ({ number, name }))
    const inventory = new Set(canvasPins.map(pin => pin.number.toUpperCase()))
    if (offline && inventory.size !== canvasPins.length) throw new Error(`${ref} 含重复的画布引脚。`)
    const hidden = Array.from(power.get(JSON.stringify([page.uuid, c.id]))?.values() ?? [])
    for (const pin of hidden) {
      const number = pin.number.toUpperCase()
      if (inventory.has(number) || !connectedPins.get(exportRef)?.has(number)) throw new Error(`${ref}.${pin.number} 的隐藏电源引脚与快照证据不符。`)
      inventory.add(number)
      usedPower.add(pin)
    }
    const pins = [...canvasPins, ...hidden].map(pin => {
      const key = pinKey({ designator: exportRef, pinNumber: pin.number })
      const nets = index.byPin.get(key) ?? []
      if (nets.length > 1) throw new Error(`${ref}.${pin.number} 对应多个网络。`)
      const net = nets[0]
      return { pin: pin.number, name: pin.name, net: net?.name, node: node(net?.id ?? key, net?.name ?? `open_${ref}_${pin.number}`),
        ...(offline && { netId: net?.id, origin: 'evidence' in pin ? 'hidden_power' as const : nativeRef ? 'template_canvas' as const : 'canvas' as const }),
        ...('evidence' in pin && { evidence: pin.evidence }) }
    })
    const missingPins = [...(connectedPins.get(exportRef) ?? [])].filter(number => !inventory.has(number))
    if (missingPins.length) throw new Error(`${ref} 存在网表已连接但当前实例未核对的引脚：${missingPins.join('、')}。请检查隐藏电源或多单元映射。`)
    return { ref, id: c.id, part: c.manufacturerPart || record?.['Manufacturer Part'], package: c.footprint?.name ?? record?.Package,
      value: String(c.properties?.Value ?? record?.Value ?? ''), pins, ...(offline && { sheetId: page.uuid }), ...(nativeRef && { nativeRef }) }
  }))
  if (!parts.length) throw new Error('图页没有可仿真的器件。')
  if (offline && (usedPower.size !== offline.hiddenPower.length || [...connectedPins.keys()].some(ref => !nativeRefs.has(ref)) ||
    [...index.components.keys()].some(ref => !nativeRefs.has(ref)))) throw new Error('离线快照中的图页成员、网表位号或隐藏引脚身份未完全对应。')
  const sheetName = source.sheets.find(page => page.uuid === target.sheetId)!.name
  const identity = [target.projectUuid, target.sheetId, parts]
  if (offline) identity.push(offline.snapshotHash)
  return { ...target, projectName: source.project.name, sheetName, parts, netlistHash: digest(JSON.stringify(identity)),
    ...(offline && { snapshotHash: offline.snapshotHash, sheetIds: source.sheets.map(page => page.uuid) }) }
}
export type Circuit = ReturnType<typeof circuitFromSheet>

function passiveValue(ref: string, value: string) {
  const unit = ref[0] === 'R' ? /(?:Ω|ohms?|R)$/i : ref[0] === 'C' ? /F$|(?<=[a-zA-Zµμ])f$/ : /H$/i
  const normalized = value.trim().replace(unit, '').trim().replace(/[µμ]/g, 'u').replace(/M$/, 'Meg')
    .replace(/^(\d+)[rR](\d+)$/, '$1.$2')
  if (!/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+|meg|[tpnumkfg])?$/i.test(normalized)) throw new Error(`${ref} 器件值 ${value} 无法转换为 SPICE 数值。`)
  return normalized
}

function terminalRole(label: string) {
  const roles: Record<string, string> = { A: 'A', ANODE: 'A', K: 'K', CATHODE: 'K', G: 'G', GATE: 'G', D: 'D', DRAIN: 'D', S: 'S', SOURCE: 'S',
    C: 'C', COLLECTOR: 'C', E: 'E', EMITTER: 'E', B: 'B', BASE: 'B', IN: 'IN', OUT: 'OUT', GND: 'GND', VCC: 'VCC' }
  return roles[label.trim().toUpperCase()]
}

export async function buildDeck(store: DesignStore, circuit: Circuit, bench: Bench, changes: Changes) {
  const parts = bench.refs ? circuit.parts.filter(p => bench.refs!.includes(p.ref)) : circuit.parts
  if (!parts.length || (bench.refs && parts.length !== bench.refs.length)) throw new Error('仿真范围包含未知或重复位号。')
  const pins = parts.flatMap(p => p.pins)
  if (!pins.some(p => p.node === bench.ground)) throw new Error('请从 inspect 返回的节点中明确选择参考地。')
  const toNode = (pin: typeof pins[number]) => pin.node === bench.ground ? '0' : pin.node
  const names = new Set(pins.map(toNode))
  const elements = new Set<string>()
  const used = new Set<string>()
  const cards: string[] = ['Boardx isolated simulation']
  const libraries = new Map<string, { source: string; text: string; registration?: SpiceModelRecord }>()
  const declarations = new Set<string>()
  const mappings = []
  const edits = []
  let libraryBytes = 0
  const bindings = bench.models ?? []
  const analyses = bench.analysis.flatMap(line => /^\.(op|ac|dc|tran|noise|tf)\b/i.exec(line)?.[1].toLowerCase() ?? [])
  const byRef = new Map(bindings.map(m => [m.ref, m]))
  if (byRef.size !== bindings.length || [...byRef.keys(), ...Object.keys(changes)].some(ref => !parts.some(p => p.ref === ref))) throw new Error('模型或改值位号重复或不在仿真范围。')
  for (const part of parts) {
    const { ref, pins } = part
    if (!/^[A-Z][A-Z0-9_]*$/.test(ref) || !pins.length || new Set(pins.map(p => p.pin)).size !== pins.length) throw new Error(`${ref} 位号或引脚不完整。`)
    const model = byRef.get(ref)
    if (!model) {
      if (!/^[RCL]\d/.test(ref) || pins.length !== 2) throw new Error(`${ref} 需要查找 SPICE 模型并核对引脚。`)
      const value = changes[ref] ?? part.value
      if (value !== part.value) edits.push({ ref, id: part.id, before: part.value, value })
      cards.push(`${ref} ${pins.map(toNode).join(' ')} ${passiveValue(ref, value)}`)
      elements.add(ref)
      mappings.push({ ref, nativeRef: part.nativeRef, source: 'ngspice ideal ' + ref[0], value, sheetId: part.sheetId, instanceId: part.id,
        pins: pins.map(pin => ({ ...pin, spiceNode: toNode(pin) })) })
      continue
    }
    if (Object.hasOwn(changes, ref)) throw new Error(`${ref} 已绑定模型，不能同时修改理想元件值。`)
    if (!model.evidence.trim() || !model.part.trim() || (!model.replacement && model.part.toUpperCase() !== (part.part || part.value).toUpperCase())) {
      throw new Error(`${ref} 型号不匹配或缺少引脚映射依据。替代型号须标明 replacement。`)
    }
    if (model.applicability?.analyses && analyses.some(analysis => !model.applicability!.analyses!.includes(analysis))) {
      throw new Error(`${ref} 的模型未声明支持所选分析。`)
    }
    if (!libraries.has(model.hash)) {
      const text = await readModel(store, model.source, model.hash)
      libraryBytes += Buffer.byteLength(text)
      if (libraryBytes > 1_000_000) throw new Error('候选模型正文超过 1 MB，请缩小仿真范围。')
      const registration = model.source.startsWith('boardx:model:') ? await getRegisteredSpiceModel(store, model.hash) : undefined
      for (const def of definitions(text)) {
        const name = def.name.toLowerCase()
        if (declarations.has(name)) throw new Error(`存在同名模型 ${def.name}，无法确定实际使用的版本。`)
        declarations.add(name)
      }
      libraries.set(model.hash, { source: model.source, text, registration })
    }
    const library = libraries.get(model.hash)!
    if (model.source !== library.source) throw new Error(`${ref} 模型来源与已核对的文件不一致。`)
    const registration = library.registration
    if (registration && (registration.part.toUpperCase() !== model.part.toUpperCase() ||
      model.applicability && registration.kind !== model.applicability.kind)) throw new Error(`${ref} 的模型绑定与项目登记料号或模型类别不一致。`)
    const matches = definitions(library.text).filter(d => d.name.toLowerCase() === model.name.toLowerCase())
    const def = matches[0]
    if (matches.length !== 1 || def.pins.length !== model.pins.length || pins.length !== model.pins.length || new Set(model.pins).size !== pins.length) {
      throw new Error(`${ref} 模型不唯一、类型不支持或端口数量不匹配。`)
    }
    const mapping = model.pins.map((number, i) => {
      const pin = pins.find(p => p.pin === number)
      if (!pin) throw new Error(`${ref} 不存在引脚 ${number}。`)
      const role = terminalRole(pin.name)
      const terminal = terminalRole(def.pins[i])
      if (role && terminal && role !== terminal) throw new Error(`${ref}.${number} 引脚 ${pin.name} 与模型端口 ${def.pins[i]} 冲突。`)
      return { ...pin, terminal: def.pins[i], spiceNode: toNode(pin) }
    })
    const prefix = def.type === 'SUBCKT' ? 'X' : def.type === 'D' ? 'D' : def.type.endsWith('MOS') ? 'M' : def.type.endsWith('JF') ? 'J' : 'Q'
    const element = `${prefix}_${ref}`
    elements.add(element)
    mappings.push({ ...model, nativeRef: part.nativeRef, applicability: model.applicability ?? (registration ? { kind: registration.kind, manufacturer: registration.manufacturer,
      version: registration.version, simulator: registration.simulator, limitations: registration.limitations } : { kind: 'unverified' }),
      ...(registration && { registeredSource: registration.source, registeredReference: registration.reference, registeredLicense: registration.license }),
      pins: mapping, sheetId: part.sheetId, instanceId: part.id, element, originalPart: part.part || part.value })
    cards.push(`${element} ${mapping.map(toNode).join(' ')} ${def.name}`)
  }
  for (const source of bench.sources) {
    const [id, a, b, ...args] = source.trim().split(/\s+/)
    if (!/^[vircl]\w+$/i.test(id) || elements.has(id.toUpperCase()) || !names.has(a) || !names.has(b) || a === b || !args.length || /[\r\n]/.test(source)) {
      throw new Error(`测试源或负载无效，请用 inspect 节点并将参考地写作 0：${source}`)
    }
    elements.add(id.toUpperCase()); used.add(a); used.add(b)
    cards.push(source)
  }
  for (const pin of pins) if (!pin.net && toNode(pin) !== '0' && !used.has(pin.node)) throw new Error(`未连接的 ${pin.node} 缺少测试边界条件。`)
  if (!bench.analysis.length || bench.analysis.some(line => !/^\.(?:op|ac|dc|tran|noise|tf|meas(?:ure)?|print|temp|ic)\b/i.test(line) || /[\r\n]/.test(line))) throw new Error('请给出有效分析和测量指令。')
  return { netlist: [...cards, ...Array.from(libraries.values(), l => l.text), ...bench.analysis, '.end'].join('\n'), mappings, edits }
}
