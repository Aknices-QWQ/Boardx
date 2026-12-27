// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { Type, type Static } from '@sinclair/typebox'
import { invokeEasyedaCli } from './easyeda-cli.js'
import { querySourceScript, type QuerySource } from './schematic-query-source.js'
import { parseProtel2, pinKey } from './schematic-netlist.js'
import { DesignStore, digest } from './design-store.js'
import { definitions, readModel } from './spice-models.js'

export type Target = { projectUuid: string; sheetId: string }
const identifier = Type.String({ minLength: 1, maxLength: 120 })
const card = Type.String({ minLength: 1, maxLength: 500, pattern: '^[^\\r\\n]+$' })
export const hashSchema = Type.String({ pattern: '^[a-f0-9]{64}$' })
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
  const index = parseProtel2(page.netlist ?? '')
  if (index.status !== 'ok') throw new Error('Protel2 连接网表缺失或解析失败，不能确定电路连接。')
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
  const refs = new Set<string>()
  const parts = page.components.filter(c => c.componentType === 'part').map(c => {
    const ref = c.designator.toUpperCase()
    if (!ref || refs.has(ref) || index.duplicateRefs.has(ref)) throw new Error(`位号 ${ref} 为空或不唯一，无法确定引脚。`)
    refs.add(ref)
    const record = index.components.get(ref)?.properties
    if (record?.['Unique ID'] && record['Unique ID'] !== c.uniqueId) throw new Error(`${ref} 网表与器件 ID 不一致。`)
    const pins = (c.pins ?? []).map(pin => {
      const key = pinKey({ designator: ref, pinNumber: pin.number })
      const nets = index.byPin.get(key) ?? []
      if (nets.length > 1) throw new Error(`${ref}.${pin.number} 对应多个网络。`)
      const net = nets[0]
      return { pin: pin.number, name: pin.name, net: net?.name, node: node(net?.id ?? key, net?.name ?? `open_${ref}_${pin.number}`) }
    })
    return { ref, id: c.id, part: c.manufacturerPart || record?.['Manufacturer Part'], package: c.footprint?.name ?? record?.Package,
      value: String(c.properties?.Value ?? record?.Value ?? ''), pins }
  })
  if (!parts.length) throw new Error('图页没有可仿真的器件。')
  return { ...target, projectName: source.project.name, sheetName: page.name, parts, netlistHash: digest(JSON.stringify([target.projectUuid, target.sheetId, parts])) }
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
  const libraries = new Map<string, { source: string; text: string }>()
  const declarations = new Set<string>()
  const mappings = []
  const edits = []
  const bindings = bench.models ?? []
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
      mappings.push({ ref, source: 'ngspice ideal ' + ref[0], value, pins })
      continue
    }
    if (Object.hasOwn(changes, ref)) throw new Error(`${ref} 已绑定模型，不能同时修改理想元件值。`)
    if (!model.evidence.trim() || !model.part.trim() || (!model.replacement && model.part.toUpperCase() !== (part.part || part.value).toUpperCase())) {
      throw new Error(`${ref} 型号不匹配或缺少引脚映射依据。替代型号须标明 replacement。`)
    }
    if (!libraries.has(model.hash)) {
      const text = await readModel(store, model.source, model.hash)
      for (const def of definitions(text)) {
        const name = def.name.toLowerCase()
        if (declarations.has(name)) throw new Error(`存在同名模型 ${def.name}，无法确定实际使用的版本。`)
        declarations.add(name)
      }
      libraries.set(model.hash, { source: model.source, text })
    }
    const library = libraries.get(model.hash)!
    if (model.source !== library.source) throw new Error(`${ref} 模型来源与已核对的文件不一致。`)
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
      return { ...pin, terminal: def.pins[i] }
    })
    const prefix = def.type === 'SUBCKT' ? 'X' : def.type === 'D' ? 'D' : def.type.endsWith('MOS') ? 'M' : def.type.endsWith('JF') ? 'J' : 'Q'
    const element = `${prefix}_${ref}`
    elements.add(element)
    mappings.push({ ...model, pins: mapping, element, originalPart: part.part || part.value })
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
