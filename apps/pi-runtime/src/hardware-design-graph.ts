import { Annotation, END, START, StateGraph } from '@langchain/langgraph'

const DesignState = Annotation.Root({
  task: Annotation<string>,
  requirements: Annotation<string>({ reducer: (_previous, next) => next, default: () => '' }),
  components: Annotation<string>({ reducer: (_previous, next) => next, default: () => '' }),
  schematic: Annotation<string>({ reducer: (_previous, next) => next, default: () => '' }),
  simulation: Annotation<string>({ reducer: (_previous, next) => next, default: () => '' }),
  pcb: Annotation<string>({ reducer: (_previous, next) => next, default: () => '' }),
  review: Annotation<string>({ reducer: (_previous, next) => next, default: () => '' }),
})

export type AgentPromptRunner = (prompt: string, onEvent?: (event: unknown) => void) => Promise<string>

type GraphNodeConfig = { configurable?: Record<string, unknown> }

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
        '你是原理图工程师。基于已选器件整理电路分块、关键连接、引脚分配和保护网络。优先使用已连接的 EDA MCP 工具生成实际设计文件。',
        '默认用文字或标准连接清单描述电路，不执行命令、不检索外部资料、不调用工具。用户明确要求生成 EDA 文件时才使用对应 MCP 工具。',
        `需求分析：\n${state.requirements}`,
        `器件选型：\n${state.components}`,
      ].join('\n\n'), observeStage(config, '原理图')),
    }))
    .addNode('simulation_agent', async (state, config) => ({
      simulation: await runAgent([
        '你是电路仿真工程师。根据电路来源和用户目标判断是否需要仿真。成熟且未修改的电路若直接采用数据手册或可信来源，可跳过仿真并说明依据。',
        '需要验证的电路应读取 Boardx 原理图上下文和 Ngspice 仿真网表，再调用 ngspice_simulate 运行实际仿真。用户要求改进且没有成熟参考电路时，依据明确目标迭代候选网表，比较实际结果。选定候选写回原理图前，使用 schematic_operations 创建 Review，并等待批准。',
        '如果原理图、仿真网表、器件模型或可量化目标缺失，说明具体缺项；没有真实运行结果时不得声称仿真已通过。',
        `需求分析：\n${state.requirements}`,
        `器件选型：\n${state.components}`,
        `电路结构：\n${state.schematic}`,
      ].join('\n\n'), observeStage(config, '仿真验证')),
    }))
    .addNode('pcb_agent', async (state, config) => ({
      pcb: await runAgent([
        '你是 PCB 布局工程师。根据电路结构和验证结果输出板层、关键器件摆放、回流路径、布线约束和制造检查项。优先使用已连接的 PCB MCP 工具创建实际文件。',
        '默认提供布局约束和制造检查清单，不执行命令、不检索外部资料、不调用工具。只有用户明确要求生成实际 PCB 文件时才调用对应 MCP 工具。',
        `器件选型：\n${state.components}`,
        `电路结构：\n${state.schematic}`,
        `仿真结果：\n${state.simulation}`,
      ].join('\n\n'), observeStage(config, 'PCB 布局')),
    }))
    .addNode('design_review_agent', async (state, config) => ({
      review: await runAgent([
        '你是独立设计审查工程师。检查约束、器件额定值、原理图连接、仿真证据和 PCB 风险。列出未解决问题和需要人工批准的决策。不要将计划描述成已完成，也不要声称未执行的仿真通过。',
        '只检查传入的阶段产物，不执行命令、不检索外部资料、不调用工具。',
        `需求：\n${state.requirements}`,
        `器件：\n${state.components}`,
        `原理图：\n${state.schematic}`,
        `仿真：\n${state.simulation}`,
        `PCB：\n${state.pcb}`,
      ].join('\n\n'), observeStage(config, '设计审查')),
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
