// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { Type, type Static } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { schematicWritesEnabled } from '../../../shared/schematic-review.js'
import type { createUserQuestionTool } from './ask-user.js'
import { getSchematicSimulationNetlist, type createSchematicWriteTool } from './easyeda-schematic.js'
import { DesignStore, digest } from './design-store.js'
import { simulate, MAX_NETLIST_LENGTH } from './ngspice-engine.js'
import { benchSchema, hashSchema, buildDeck, readCircuit, type Target } from './spice-circuit.js'
import { definitions, findModels, listRegisteredSpiceModels, registerSpiceModel } from './spice-models.js'

const short = Type.String({ minLength: 1, maxLength: 120 })
const modelRegistration = Type.Object({
  hash: hashSchema, manufacturer: short, part: short, version: short,
  kind: Type.Union([Type.Literal('vendor'), Type.Literal('behavioral'), Type.Literal('approximate'), Type.Literal('ideal'), Type.Literal('unverified')]),
  reference: Type.Optional(Type.String({ maxLength: 500 })), limitations: Type.Optional(Type.String({ maxLength: 500 })),
  license: Type.Optional(Type.String({ maxLength: 240 })),
}, { additionalProperties: false })
const parameters = Type.Object({
  target: Type.Object({ projectUuid: short, sheetId: short }),
  action: Type.Optional(Type.Union([Type.Literal('inspect'), Type.Literal('find_models'), Type.Literal('register_model'), Type.Literal('run'), Type.Literal('history'), Type.Literal('apply')])),
  query: Type.Optional(short), source: Type.Optional(Type.String({ maxLength: 2000 })),
  registration: Type.Optional(modelRegistration),
  baseNetlistHash: Type.Optional(hashSchema),
  candidateNetlist: Type.Optional(Type.String({ maxLength: MAX_NETLIST_LENGTH })),
  bench: Type.Optional(benchSchema),
  changes: Type.Optional(Type.Record(Type.String(), short, { maxProperties: 50, description: 'Absolute R/C/L values by ref, relative to the schematic (not the previous run).' })),
  goal: Type.Optional(Type.String({ maxLength: 1000 })),
  metric: Type.Optional(Type.Object({ name: short, min: Type.Optional(Type.Number()), max: Type.Optional(Type.Number()) },
    { description: 'Check v(node) for .op or the name of a .meas against bounds in SI units.' })),
  runId: Type.Optional(short),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
}, { additionalProperties: false })
type Input = Static<typeof parameters>
type Write = ReturnType<typeof createSchematicWriteTool>
type Ask = ReturnType<typeof createUserQuestionTool>['ask']
type Options = {
  project?: string; ask?: Ask; write?: Write; read?: typeof readCircuit; exportNetlist?: typeof getSchematicSimulationNetlist
  onSimulation?: (target: Target) => void
}
function response(details: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(details, null, 2) }], details, isError }
}

function assertBase(actual: string, expected?: string) {
  if (actual !== expected) throw new Error('原理图已变化或缺少基准哈希，请重新 inspect 或读取仿真网表。')
}

async function prepare(input: Input, store: DesignStore, options: Options) {
  const { target, bench, changes = {}, baseNetlistHash, candidateNetlist } = input
  if (bench) {
    if (candidateNetlist !== undefined) throw new Error('bench 与完整候选网表不能同时使用。')
    const circuit = await (options.read ?? readCircuit)(target)
    assertBase(circuit.netlistHash, baseNetlistHash)
    const deck = await buildDeck(store, circuit, bench, changes)
    return { ...deck, projectName: circuit.projectName, sheetName: circuit.sheetName, netlistHash: circuit.netlistHash,
      candidateNetlist: !!deck.edits.length || !!bench.models?.some(m => m.replacement) }
  }
  if (Object.keys(changes).length) throw new Error('按位号改值请先 inspect 并提供 bench。')
  const exported = await (options.exportNetlist ?? getSchematicSimulationNetlist)(target)
  if (candidateNetlist !== undefined || baseNetlistHash) assertBase(exported.netlistHash, baseNetlistHash)
  const netlist = candidateNetlist ?? exported.netlist
  const mappings = definitions(netlist).map(def => ({ ...def, source: candidateNetlist === undefined ? 'EDA Ngspice' : '候选网表，型号与映射待核验' }))
  return { ...exported, netlist, mappings, edits: [], candidateNetlist: candidateNetlist !== undefined }
}

async function run(input: Input, store: DesignStore, options: Options, signal?: AbortSignal) {
  const { metric, goal, bench, target, changes } = input
  if (metric && ((metric.min === undefined && metric.max === undefined) || (metric.min ?? -Infinity) > (metric.max ?? Infinity))) throw new Error('请给出有效的指标上下限。')
  const deck = await prepare(input, store, options)
  const result = await simulate(deck.netlist, signal)
  const value = metric && result.metrics[metric.name.toLowerCase()]
  const missing = !!metric && result.status === 'completed' && value === undefined
  const met = metric && value !== undefined ? value >= (metric.min ?? -Infinity) && value <= (metric.max ?? Infinity) : undefined
  const scenario = bench && digest(JSON.stringify([deck.netlistHash, bench.refs, bench.ground, bench.sources, bench.analysis]))
  return { target, goal, metric, value, met, scenario, bench, changes, ...deck, ...result,
    status: missing ? 'unavailable' : result.status, error: missing ? `没有取得指标 ${metric.name}。请核对节点或 .meas 名称。` : result.error }
}
type Run = Awaited<ReturnType<typeof run>>

async function load(store: DesignStore, target: Target, id: string): Promise<Run> {
  const record: Run = JSON.parse(await store.simulation(target.sheetId, id))
  if (record.target.projectUuid !== target.projectUuid || record.target.sheetId !== target.sheetId) throw new Error('仿真记录与目标不匹配。')
  return record
}

async function history(store: DesignStore, target: Target, offset = 0) {
  const ids = await store.simulationIds(target.sheetId)
  const rounds = []
  for (const runId of ids.slice(offset, offset + 10)) {
    const r = await load(store, target, runId)
    rounds.push({ runId, status: r.status, error: r.error, scenario: r.scenario, goal: r.goal, metric: r.metric, value: r.value, met: r.met,
      changes: r.changes, models: r.bench?.models, metrics: r.metrics, candidateNetlist: r.candidateNetlist })
  }
  return { total: ids.length, rounds }
}

async function executeRun(input: Input, store: DesignStore, options: Options, signal?: AbortSignal) {
  const { netlist, ...summary } = await run(input, store, options, signal)
  const previous = summary.scenario && summary.status === 'completed' ? (await history(store, input.target)).rounds
    .find(r => r.status === 'completed' && r.scenario === summary.scenario) : undefined
  const comparison = previous && { previousRunId: previous.runId, previousChanges: previous.changes, previousModels: previous.models, previousMetrics: previous.metrics,
    delta: Object.fromEntries(Object.entries(summary.metrics).filter(([key]) => Object.hasOwn(previous.metrics, key))
      .map(([key, value]) => [key, value - previous.metrics[key]])) }
  const record = { comparison, ...summary, at: new Date().toISOString(), applied: false }
  const runId = await store.saveSimulation(input.target.sheetId, JSON.stringify({ ...record, netlist }))
  return response({ runId, ...record }, summary.status !== 'completed')
}

async function confirmCandidate(store: DesignStore, input: Input, options: Options, signal?: AbortSignal) {
  const { target, runId } = input
  if (!runId || !options.ask || !options.write || !schematicWritesEnabled) throw new Error('请选择已运行候选，并在可交互的聊天中确认写回。')
  const record = await load(store, target, runId)
  if (record.status !== 'completed' || !record.bench || !record.edits.length || record.bench.models?.some(m => m.replacement)) {
    throw new Error('仅支持已成功仿真的 bench 改值候选写回。替代型号或完整网表不能直接转成原理图改动。')
  }
  const label = record.edits.map(e => `${e.ref}: ${e.before} → ${e.value}`).join('，')
  const choice = `选择候选 ${runId.slice(-12)}`
  const title = `${record.projectName} / ${record.sheetName}：${label}${record.metric ? `（${record.metric.name}=${record.value}，${record.met ? '达标' : '未达标'}）` : ''}`
  if (title.length > 240) throw new Error('无法完整展示候选差异，请缩小单轮改动范围。')
  const answer = await options.ask([
    { title, type: 'single', options: [choice, '不选择'] },
    { title: `确认将候选 ${runId.slice(-12)} 的上述改值写入原理图、核验并保存？测试源和负载不写入。`, type: 'single', options: ['确认写入', '仅保留仿真结果'] },
  ], signal)
  const selected = answer?.answers.map(({ answer }) => typeof answer === 'object' ? answer.selected[0] : undefined)
  if (signal?.aborted || selected?.[0] !== choice || selected[1] !== '确认写入' || answer?.supplement.trim()) return
  const rebuilt = await prepare({ target, bench: record.bench, changes: record.changes, baseNetlistHash: record.netlistHash }, store, options)
  if (rebuilt.netlist !== record.netlist || JSON.stringify(rebuilt.edits) !== JSON.stringify(record.edits)) throw new Error('候选或模型已变化，请重新仿真。')
  signal?.throwIfAborted()
  return { target, operations: rebuilt.edits.map(e => ({ type: 'modifyObject' as const, objectType: 'component' as const, objectId: e.id, patch: { value: e.value } })) }
}

export function createNgspiceTool(options: Options = {}): ToolDefinition<typeof parameters> {
  return {
    name: 'ngspice_simulate', label: '原理图仿真', parameters, executionMode: 'sequential',
    description: 'inspect reads page parts/pins/netlistHash. find_models searches registered/project SPICE models or checks source. register_model snapshots a checked local or already cached SPICE file and records manufacturer/part/version. run uses inspect hash+bench or a checked EDA export. history retrieves runs. apply asks for user confirmation before writing an eligible candidate.',
    promptSnippet: 'Explicit simulation requests always take priority. Use ngspice_simulate inspect, find_models and run independently of design workflow. Iterate isolated changes against actual metrics. Never write simulation candidates via direct schematic_write. Only apply with runId when requested; cancellation ends writeback.',
    async execute(id, input, signal, update, context) {
      try {
        signal?.throwIfAborted()
        const { target, action = 'run' } = input
        if (!target.projectUuid.trim() || !target.sheetId.trim() || (options.project && options.project !== target.projectUuid)) throw new Error('请指定当前项目的真实工程和图页 ID。')
        const store = new DesignStore(context.cwd, target.projectUuid)
        options.onSimulation?.(target)
        if (action === 'inspect') return response({ status: 'inspected', ...await (options.read ?? readCircuit)(target),
          note: 'node 是仿真节点，net 是原图网络；无 net 表示未连接。明确选择 ground，并为未连接端提供测试边界。理想 R/C/L 默认按图面值，其他器件需核对模型。' })
        if (action === 'find_models') {
          const result = await findModels(store, input.query, input.source, signal)
          const registered = input.source ? [] : await listRegisteredSpiceModels(store, input.query, signal)
          return response({ ...result, status: registered.length ? 'candidates' : result.status, registered }, !registered.length && result.status === 'unavailable')
        }
        if (action === 'register_model') {
          if (!input.source || !input.registration) throw new Error('请提供已核对的相对文件路径或缓存直链与 registration。')
          const { hash, ...metadata } = input.registration
          const registration = await registerSpiceModel(store, input.source, hash, metadata)
          return response({ status: 'registered', ...registration, models: registration.models.slice(0, 40) })
        }
        if (action === 'history') {
          if (!input.runId) return response(await history(store, target, input.offset))
          const { netlist, ...record } = await load(store, target, input.runId)
          return response({ runId: input.runId, ...record, netlist: netlist.slice(0, 16000), netlistTruncated: netlist.length > 16000 })
        }
        if (action === 'apply') {
          const write = await confirmCandidate(store, input, options, signal)
          if (!write) return response({ status: 'cancelled', applied: false, reason: '用户未明确选择并确认，或补充了新条件。请停止写回。' })
          return await options.write!.execute(id, write, signal, update, context)
        }
        return await executeRun(input, store, options, signal)
      } catch (error) {
        return response({ status: signal?.aborted ? 'cancelled' : 'failed', error: error instanceof Error ? error.message : '仿真请求失败。' }, true)
      }
    },
  }
}

// A later turn can reference an earlier candidate without calling history first.
function repeatsCandidate([, input, , , context]: Parameters<Write['execute']>) {
  const edits = input.operations.flatMap(op => op.type === 'modifyObject' && op.objectType === 'component' && typeof op.patch.value === 'string'
    ? [{ id: op.objectId, value: op.patch.value }] : [])
  if (!edits.length) return false
  return context?.sessionManager?.getBranch().some(entry => {
    if (entry.type !== 'message' || entry.message.role !== 'toolResult' || entry.message.toolName !== 'ngspice_simulate') return false
    const record = entry.message.details as Partial<Run> | undefined
    return record?.target?.projectUuid === input.target.projectUuid && record.target.sheetId === input.target.sheetId &&
      Array.isArray(record.edits) && record.edits.some(e => edits.some(op => op.id === e.id && op.value === e.value))
  })
}

// Each chat reply has its own tools. Only the confirmation path gets the original
// writer, including its existing project constraints, snapshots and verification.
export function simulationSession(writer: Write, ask?: Ask, project?: string) {
  const simulated = new Set<string>()
  const key = (target: Target) => JSON.stringify([target.projectUuid, target.sheetId])
  const markCandidateTarget = (target: Target) => simulated.add(key(target))
  const simulation = createNgspiceTool({ ask, project, write: writer, onSimulation: markCandidateTarget })
  const write: Write = { ...writer, executionMode: 'sequential', execute: async (...args) => {
    if (simulated.has(key(args[1].target)) || repeatsCandidate(args)) return response({ notWritten: true, error: '当前改动涉及仿真。请使用 ngspice_simulate apply 指定候选并等待用户选择和确认。' }, true)
    return writer.execute(...args)
  } }
  return { simulation, write, markCandidateTarget }
}
