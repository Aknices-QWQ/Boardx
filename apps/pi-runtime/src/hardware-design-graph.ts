// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { Annotation, END, START, StateGraph } from '@langchain/langgraph'
import { schematicDrawingGuide } from './agent-policy.js'

const DesignState = Annotation.Root({
  task: Annotation<string>,
  requirements: Annotation<string>({ reducer: (_previous, next) => next, default: () => '' }),
  components: Annotation<string>({ reducer: (_previous, next) => next, default: () => '' }),
  schematic: Annotation<string>({ reducer: (_previous, next) => next, default: () => '' }),
  simulation: Annotation<string>({ reducer: (_previous, next) => next, default: () => '' }),
  pcb: Annotation<string>({ reducer: (_previous, next) => next, default: () => '' }),
  review: Annotation<string>({ reducer: (_previous, next) => next, default: () => '' }),
})

export type AgentPromptRunner = (prompt: string, onEvent?: (event: unknown) => void, options?: { allowedTools?: string[]; maxToolCalls?: number }) => Promise<string>

export const designStageOrder = ['requirements', 'components', 'schematic', 'simulation', 'pcb', 'review'] as const
export type DesignStageId = typeof designStageOrder[number]
export type DesignArtifactSet = Partial<Record<DesignStageId, string>>

export type DesignWorkItem = {
  id: string
  stage: DesignStageId | 'planning'
  role: 'fast' | 'quality'
  input: { task: string; artifacts: DesignArtifactSet }
  dependencies: string[]
  outputRequirements: string[]
  maxOutputChars: number
  allowedTools: string[]
  maxToolCalls: number
  acceptanceCriteria: string[]
  maxRetries: number
}

export type DesignModelMetrics = {
  role: 'fast' | 'quality'
  candidate: string
  providerId: string
  modelId: string
  durationMs: number
  modelCalls: number
  toolCalls: number
  toolDurationMs: number
  error?: string
}

export type DesignAgentResult = { text: string; metrics: DesignModelMetrics; error?: string }
export type DesignWorkItemRunner = (
  prompt: string,
  onEvent: (event: unknown) => void,
  role: 'fast' | 'quality',
  allowedTools: string[],
  maxToolCalls: number,
) => Promise<DesignAgentResult>

type GraphNodeConfig = { configurable?: Record<string, unknown> }

const stageContracts: Record<DesignStageId, { dependencies: string[]; output: string[]; acceptance: string[]; tools: string[]; maxToolCalls: number }> = {
  requirements: {
    dependencies: ['planning'],
    output: ['可验证的功能与电气规格', '明确假设和仍缺失的关键规格', '是否需要用户确认'],
    acceptance: ['不得臆造输入/输出范围、负载、环境或安全约束', '区分已知事实、假设与待确认项', '关键规格缺失时先通过 ask_user 询问'],
    tools: ['ask_user'],
    maxToolCalls: 4,
  },
  components: {
    dependencies: ['requirements'],
    output: ['关键器件及其选择依据', '额定值与约束核对', '资料/目录依据或明确的待核验项'],
    acceptance: ['候选与已确认供货状态必须区分', '关键额定值应覆盖需求并说明余量', '不把无来源的器件参数写成已验证事实'],
    tools: ['ask_user', 'lcsc_catalog', 'lcsc_', 'research', 'pdf'],
    maxToolCalls: 16,
  },
  schematic: {
    dependencies: ['components'],
    output: ['功能分块和连接关系', '关键引脚/网络及保护连接', '实际写入时的工具回执和核验状态'],
    acceptance: ['必须与需求和选定器件一致', '不可声称未执行的原理图写入已完成', '写入仅允许使用 Boardx 提供的原理图工具', '实际绘图须分别报告最终网表和原生图审查证据，覆盖功能分区、横纵间距、文字避让和重复标注。缺少图片时明确视觉审查未完成，不得凭几何或保存回执判定视觉通过'],
    tools: ['ask_user', 'schematic_operations', 'schematic_sdk_run', 'schematic_write', 'schematic_review', 'research', 'pdf'],
    maxToolCalls: 24,
  },
  simulation: {
    dependencies: ['schematic'],
    output: ['仿真是否必要及其依据', '测试边界、实际结果和限制', '对失败/跳过的明确说明'],
    acceptance: ['没有真实工具回执时不得声称仿真通过', '仿真候选与原设计区分', '修改写回必须有用户确认'],
    tools: ['ask_user', 'schematic_operations', 'ngspice_simulate', 'simulation_experiment', 'research', 'pdf'],
    maxToolCalls: 16,
  },
  pcb: {
    dependencies: ['simulation'],
    output: ['板层与关键器件布局原则', '回流/布线约束和制造检查项', '实际写入、回读核验及保存回执'],
    acceptance: ['计划必须与原理图和实际验证结果一致', 'pcb_sdk_run 及 trial 只提供规划或隔离副本结果，不能称作用户 PCB 已修改', '实际 PCB 写入仅使用 pcb_operations 并如实报告回执', '超时或状态未知先用 pcb_history 核对，不能改用其他入口重发'],
    tools: ['ask_user', 'schematic_operations', 'pcb_inspect', 'pcb_sipi', 'pcb_sdk_run', 'pcb_history', 'pcb_operations', 'research', 'pdf'],
    maxToolCalls: 24,
  },
  review: {
    dependencies: ['requirements', 'components', 'schematic', 'simulation', 'pcb'],
    output: ['最终设计状态及阶段证据', '未解决问题和残余风险', '工具写入、回读和保存状态'],
    acceptance: ['只依据阶段产物与工具回执', '明确区分已完成、部分完成和计划事项', '不得声称未执行的仿真或 EDA 操作通过', '首行必须以 PASS 或 REVISE 标记最终审查结论'],
    tools: [],
    maxToolCalls: 0,
  },
}

export function createDesignWorkItem(id: string, stage: DesignStageId | 'planning', task: string, artifacts: DesignArtifactSet): DesignWorkItem {
  if (stage === 'planning') return {
    id,
    stage,
    role: 'quality',
    input: { task, artifacts },
    dependencies: [],
    outputRequirements: ['依赖有向无环的阶段计划', '关键决策点和阶段完成证据', '可能阻塞任务的待确认规格'],
    maxOutputChars: 12000,
    allowedTools: [],
    maxToolCalls: 0,
    acceptanceCriteria: ['计划覆盖需求、器件、原理图、必要仿真、PCB 和最终审查', '不得将计划表述为已执行结果'],
    maxRetries: 0,
  }

  const contract = stageContracts[stage]
  return {
    id,
    stage,
    role: stage === 'review' ? 'quality' : 'fast',
    input: { task, artifacts },
    dependencies: contract.dependencies,
    outputRequirements: contract.output,
    maxOutputChars: 12000,
    allowedTools: contract.tools,
    maxToolCalls: contract.maxToolCalls,
    acceptanceCriteria: contract.acceptance,
    maxRetries: stage === 'review' ? 0 : 1,
  }
}

export function selectDesignTools(workItem: DesignWorkItem, availableToolNames: string[], readOnly = false) {
  return availableToolNames.filter((name) => {
    if (!workItem.allowedTools.some((allowed) => allowed.endsWith('_') ? name.startsWith(allowed) : name === allowed)) return false
    if (readOnly && ['schematic_write', 'schematic_review', 'pcb_operations', 'ngspice_simulate', 'simulation_experiment'].includes(name)) return false
    return true
  })
}

export function buildDesignWorkItemPrompt(workItem: DesignWorkItem, feedback?: string, recoveryReceipts?: unknown[]) {
  const sections = [
    '你正在执行一个有界硬件设计工作项。只处理本工作项中的输入、输出、工具和验收条件。',
    `工作项 ID：${workItem.id}`,
    `阶段：${workItem.stage}`,
    `角色：${workItem.role === 'fast' ? '快速执行' : '质量决策/审查'}`,
    `输入：\n${JSON.stringify(workItem.input, null, 2)}`,
    `阶段依赖：${workItem.dependencies.length ? workItem.dependencies.join(', ') : '无'}`,
    `输出要求：\n${workItem.outputRequirements.map((item) => `- ${item}`).join('\n')}`,
    `输出长度上限：${workItem.maxOutputChars} 个字符`,
    `允许工具：${workItem.allowedTools.length ? workItem.allowedTools.join(', ') : '无'}`,
    `最大工具调用次数：${workItem.maxToolCalls}`,
    `验收条件：\n${workItem.acceptanceCriteria.map((item) => `- ${item}`).join('\n')}`,
    `最大重试次数：${workItem.maxRetries}`,
  ]
  if (workItem.stage === 'schematic') sections.push(schematicDrawingGuide)
  if (feedback) sections.push(`质量模型要求修订：\n${feedback}`)
  if (recoveryReceipts?.length) {
    sections.push([
      '恢复说明：本阶段此前可能已经触发外部副作用。以下是持久化回执。不得重新执行任何写入；只能回读当前状态、核对回执并报告实际结果。',
      JSON.stringify(recoveryReceipts, null, 2),
    ].join('\n'))
    const priorAnswers = recoveryReceipts.filter((receipt) => receipt && typeof receipt === 'object'
      && (receipt as Record<string, unknown>).kind === 'user_answer')
    if (priorAnswers.length) sections.push([
      '这些持久化记录包含用户已经提交的答复。将其作为当前任务的用户输入继续使用，不要重复提出相同问题。',
      JSON.stringify(priorAnswers, null, 2),
    ].join('\n'))
  }
  return sections.join('\n\n')
}

export function buildDesignQualityGatePrompt(workItem: DesignWorkItem, artifact: string, recoveryReceipts?: unknown[]) {
  const qualityInspection = workItem.stage === 'schematic' && workItem.allowedTools.includes('schematic_operations')
    ? '按写入回执中的 target 用只读 schematic_operations 的 read_image 读取本次图页，传 preserveActiveSheet: true；需要时按位号查看热点。检查主路径是否易追踪、相关器件距离、折返交叉、接口文字与元件属性是否遮挡；退回时指出图页、具体位置及问题。另查实际网表。若模型不支持图片、目标页未激活或截图失败，明确视觉审查未完成，可继续核对已有网表证据。'
    : workItem.stage === 'schematic' ? '仅核对已有证据。实际绘图缺少原生图时明确视觉审查未完成。' : ''
  return [
    '你是本阶段独立质量把关模型。核对输入、工作项验收条件、产物和工具回执。',
    '对器件选型、关键额定值、电气拓扑、安全边界及布局取舍作独立判断；必要时明确选择或否决候选并说明依据。若出现关键规格错误、依据不足、目标副作用未核验或产物违反验收条件，第一行输出 `REVISE:`，并给出具体纠正决定及必须补齐的证据。否则第一行输出 `PASS`，随后简述依据。不要因为措辞或格式偏好拒绝。',
    qualityInspection,
    `工作项：\n${JSON.stringify(workItem, null, 2)}`,
    `阶段产物：\n${artifact}`,
    `工具回执：\n${JSON.stringify(recoveryReceipts ?? [], null, 2)}`,
  ].join('\n\n')
}

function buildDesignFailureEscalationPrompt(workItem: DesignWorkItem, reason: string, recoveryReceipts?: unknown[]) {
  return [
    '你负责对快速执行模型的失败进行升级判断。结合工作项约束、失败信息和已保存回执，判断当前检查点是否可安全继续。',
    '输出应说明失败影响、已知副作用及证据、是否需要用户介入，以及安全的下一步。不得建议重放未核验的写入。',
    `工作项：\n${JSON.stringify(workItem, null, 2)}`,
    `失败信息：\n${reason}`,
    `持久化回执：\n${JSON.stringify(recoveryReceipts ?? [], null, 2)}`,
  ].join('\n\n')
}

export async function runDesignWorkItem(
  workItem: DesignWorkItem,
  runner: DesignWorkItemRunner,
  onEvent: (event: unknown) => void = () => undefined,
  options: { recoveryReceipts?: unknown[]; availableTools?: string[]; recovering?: boolean } = {},
) {
  const metrics: DesignModelMetrics[] = []
  let feedback: string | undefined
  const recovering = options.recovering === true || Boolean(options.recoveryReceipts?.length)
  let artifact = ''
  let remainingToolCalls = workItem.maxToolCalls
  const escalate = async (reason: string, item = workItem) => {
    try {
      const review = await runner(buildDesignFailureEscalationPrompt(item, reason, options.recoveryReceipts), onEvent, 'quality', [], 0)
      metrics.push(review.metrics)
      return review.error ?? review.text.trim()
    } catch (error) {
      return error instanceof Error ? error.message : '质量模型升级审查失败。'
    }
  }

  for (let attempt = 0; attempt <= workItem.maxRetries; attempt += 1) {
    const allowReadOnly = recovering || attempt > 0
    const tools = remainingToolCalls > 0
      ? selectDesignTools(workItem, options.availableTools ?? workItem.allowedTools, allowReadOnly)
      : []
    const boundedWorkItem = {
      ...workItem,
      allowedTools: tools,
      maxToolCalls: allowReadOnly ? Math.min(remainingToolCalls, 8) : remainingToolCalls,
    }
    const executionPrompt = buildDesignWorkItemPrompt(boundedWorkItem, feedback, options.recoveryReceipts)
    const result = await runner(executionPrompt, onEvent, workItem.role, tools, boundedWorkItem.maxToolCalls)
    metrics.push(result.metrics)
    remainingToolCalls = Math.max(0, remainingToolCalls - Math.max(0, Math.floor(result.metrics.toolCalls)))
    if (result.error) {
      feedback = `上次执行失败：${result.error}`
      if (attempt < workItem.maxRetries) continue
      const escalation = await escalate(result.error)
      return { artifact, metrics, retryCount: attempt, passed: false, verification: { status: 'failed', reason: result.error, escalation } }
    }
    artifact = result.text.trim()
    if (!artifact) {
      feedback = '上次没有返回可验收的阶段产物，请补齐输出要求。'
      if (attempt < workItem.maxRetries) continue
      const escalation = await escalate(feedback)
      return { artifact, metrics, retryCount: attempt, passed: false, verification: { status: 'failed', reason: 'empty_artifact', escalation } }
    }
    if (artifact.length > workItem.maxOutputChars) {
      feedback = `阶段产物有 ${artifact.length} 个字符，超过 ${workItem.maxOutputChars} 字符上限；请压缩为可交接的依据和结果。`
      if (attempt < workItem.maxRetries) continue
      const escalation = await escalate(feedback, boundedWorkItem)
      return { artifact: artifact.slice(0, workItem.maxOutputChars), metrics, retryCount: attempt, passed: false, verification: { status: 'failed', reason: 'artifact_too_long', escalation } }
    }

    if (workItem.stage === 'planning') {
      return { artifact, metrics, retryCount: attempt, passed: true, verification: { status: 'passed', method: 'quality_model_review' } }
    }
    if (workItem.stage === 'review') {
      if (/^\s*PASS\b/i.test(artifact)) {
        return { artifact, metrics, retryCount: attempt, passed: true, verification: { status: 'passed', method: 'quality_model_review' } }
      }
      const reason = /^\s*REVISE\b/i.test(artifact)
        ? artifact
        : '最终审查没有明确输出 PASS；无法将设计标记为完成。'
      const escalation = await escalate(reason, boundedWorkItem)
      return { artifact, metrics, retryCount: attempt, passed: false, verification: { status: 'failed', method: 'quality_model_review', result: reason, escalation } }
    }

    const hasDrawing = options.recoveryReceipts?.some(item => {
      const receipt = item as { toolName?: string; isError?: boolean; target?: { projectUuid?: string; sheetId?: string }; saved?: boolean; verified?: boolean }
      return receipt?.toolName === 'schematic_write' && !receipt.isError && receipt.saved === true && receipt.verified === true && receipt.target?.projectUuid && receipt.target.sheetId
    })
    const gateBudget = hasDrawing && workItem.stage === 'schematic' && tools.includes('schematic_operations') ? Math.min(2, remainingToolCalls) : 0
    const gateTools = gateBudget ? ['schematic_operations'] : []
    const gateItem = { ...boundedWorkItem, allowedTools: gateTools, maxToolCalls: gateBudget }
    const gate = await runner(buildDesignQualityGatePrompt(gateItem, artifact, options.recoveryReceipts), onEvent, 'quality', gateTools, gateBudget)
    metrics.push(gate.metrics)
    remainingToolCalls = Math.max(0, remainingToolCalls - Math.max(0, Math.floor(gate.metrics.toolCalls)))
    if (!gate.error && /^\s*PASS\b/i.test(gate.text)) {
      return { artifact, metrics, retryCount: attempt, passed: true, verification: { status: 'passed', method: 'quality_model_gate', result: gate.text.trim() } }
    }
    feedback = gate.error ? `质量把关调用失败：${gate.error}` : gate.text.trim() || '质量把关没有提供结论。'
    if (attempt === workItem.maxRetries) {
      const escalation = await escalate(`阶段质量门在 ${attempt + 1} 次执行后仍未通过：${feedback}`, boundedWorkItem)
      return { artifact, metrics, retryCount: attempt, passed: false, verification: { status: 'failed', method: 'quality_model_gate', result: feedback, escalation } }
    }
  }

  return { artifact, metrics, retryCount: workItem.maxRetries, passed: false, verification: { status: 'failed', reason: 'retry_limit_reached' } }
}

function observeStage(config: GraphNodeConfig, stage: string) {
  const observer = config.configurable?.agentEventObserver
  if (typeof observer !== 'function') return undefined
  return (event: unknown) => (observer as (stage: string, event: unknown) => void)(stage, event)
}

export function buildHardwareDesignGraph(runAgent: AgentPromptRunner) {
  const graph = new StateGraph(DesignState)
    .addNode('requirements_agent', async (state, config) => ({
      requirements: await runAgent([
        '你是硬件系统架构师，负责提炼设计需求和可验证约束。',
        '输出输入/输出、电气范围、环境条件、接口、尺寸和待确认项。不要臆造缺失需求。',
        '只依据当前任务给出分析，不执行命令、不检索外部资料、不调用工具。',
        `设计任务：\n${state.task}`,
      ].join('\n\n'), observeStage(config, '需求分析')),
    }))
    .addNode('component_agent', async (state, config) => ({
      components: await runAgent([
        '你是器件选型工程师。根据需求提出候选器件和明确的选型依据。优先调用已连接的器件目录 MCP 工具；没有目录证据时标注为候选而非已确认供货。',
        '默认给出参数约束与候选系列，不执行命令、不检索外部资料、不调用工具。只有用户明确要求使用已连接的器件目录时才调用该 MCP 工具。',
        `原始任务：\n${state.task}`,
        `需求分析：\n${state.requirements}`,
      ].join('\n\n'), observeStage(config, '器件选型')),
    }))
    .addNode('schematic_agent', async (state, config) => ({
      schematic: await runAgent([
        '你是原理图工程师。基于已选器件整理电路分块、关键连接、引脚分配和保护网络。EDA 操作仅使用 Boardx 提供的嘉立创 EDA 接口，不连接其他 EDA，也不用自绘图片代替真实原理图成果。',
        '默认用文字或标准连接清单描述候选电路，不执行命令、不检索外部资料、不调用工具。只有工作项和本次用户任务均明确要求实际改图时，才可使用 schematic_write；不因进入原理图阶段而自动写图。',
        schematicDrawingGuide,
        `需求分析：\n${state.requirements}`,
        `器件选型：\n${state.components}`,
      ].join('\n\n'), observeStage(config, '原理图')),
    }))
    .addNode('simulation_agent', async (state, config) => ({
      simulation: await runAgent([
        '你是电路仿真工程师。明确要求仿真时必须尝试执行；否则成熟且未修改的可信参考电路默认跳过并说明依据。',
        '读取原理图，规划测试边界及指标，用 ngspice_simulate inspect、find_models 查验连接和模型。用 simulation_experiment 运行单次或批量、查询波形和终态；现有 ngspice_simulate run 可做 .meas 标量对照。报告运行 ID、变化、依据、指标及限制。本阶段不写回；须在交互聊天中由用户选择并确认。',
        `原始任务：\n${state.task}`,
        '如果原理图、仿真网表、器件模型或可量化目标缺失，说明具体缺项；没有真实运行结果时不得声称仿真已通过。',
        `需求分析：\n${state.requirements}`,
        `器件选型：\n${state.components}`,
        `电路结构：\n${state.schematic}`,
      ].join('\n\n'), observeStage(config, '仿真验证'), { allowedTools: stageContracts.simulation.tools, maxToolCalls: stageContracts.simulation.maxToolCalls }),
    }))
    .addNode('pcb_agent', async (state, config) => ({
      pcb: await runAgent([
        '你是 PCB 布局工程师。根据电路结构和验证结果输出板层、关键器件摆放、回流路径、布线约束和制造检查项。EDA 操作仅使用 Boardx 提供的嘉立创 EDA 接口，不连接其他 EDA。',
        '默认提供布局约束和制造检查清单。用户明确要求实际 PCB 成果时，调用 pcb_operations 经嘉立创 EDA 官方接口读取或写入；写入直接执行、不经 Review，之后醒目报告目标 PCB、实际写入对象/走线段、回读核验和保存状态。目录回读通过不代表已保存；只有工具明确 verified 与 saved 成功时才报告已保存；部分写入须回读并区分已完成部分与失败部分。',
        `器件选型：\n${state.components}`,
        `电路结构：\n${state.schematic}`,
        `仿真结果：\n${state.simulation}`,
      ].join('\n\n'), observeStage(config, 'PCB 布局')),
    }))
    .addNode('design_review_agent', async (state, config) => ({
      review: await runAgent([
        '你是独立设计审查工程师。检查约束、器件额定值、原理图连接和图面审查证据、仿真证据和 PCB 风险。分别说明电气与视觉检查的覆盖范围，未见原生图不得声称已看图。列出未解决问题和需要人工批准的决策。不要将计划描述成已完成，也不要声称未执行的仿真通过。',
        '只检查传入的阶段产物和工具回执，不执行命令、不检索外部资料、不写入图纸。若原理图阶段产物缺少本轮原生图审查结果，标记视觉检查未完成。',
        `需求：\n${state.requirements}`,
        `器件：\n${state.components}`,
        `原理图：\n${state.schematic}`,
        `仿真：\n${state.simulation}`,
        `PCB：\n${state.pcb}`,
      ].join('\n\n'), observeStage(config, '设计审查'), { allowedTools: [], maxToolCalls: 0 }),
    }))
    .addEdge(START, 'requirements_agent')
    .addEdge('requirements_agent', 'component_agent')
    .addEdge('component_agent', 'schematic_agent')
    .addEdge('schematic_agent', 'simulation_agent')
    .addEdge('simulation_agent', 'pcb_agent')
    .addEdge('pcb_agent', 'design_review_agent')
    .addEdge('design_review_agent', END)

  return graph.compile()
}
