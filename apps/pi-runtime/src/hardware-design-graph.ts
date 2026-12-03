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

export type AgentPromptRunner = (prompt: string) => Promise<string>

export function buildHardwareDesignGraph(runAgent: AgentPromptRunner) {
  const graph = new StateGraph(DesignState)
    .addNode('requirements_agent', async (state) => ({
      requirements: await runAgent([
        '你是硬件系统架构师，负责提炼设计需求和可验证约束。',
        '输出输入/输出、电气范围、环境条件、接口、尺寸和待确认项。不要臆造缺失需求。',
        '只依据当前任务给出分析，不执行命令、不检索外部资料、不调用工具。',
        `设计任务：\n${state.task}`,
      ].join('\n\n')),
    }))
    .addNode('component_agent', async (state) => ({
      components: await runAgent([
        '你是器件选型工程师。根据需求提出候选器件和明确的选型依据。优先调用已连接的器件目录 MCP 工具；没有目录证据时标注为候选而非已确认供货。',
        '默认给出参数约束与候选系列，不执行命令、不检索外部资料、不调用工具。只有用户明确要求使用已连接的器件目录时才调用该 MCP 工具。',
        `原始任务：\n${state.task}`,
        `需求分析：\n${state.requirements}`,
      ].join('\n\n')),
    }))
    .addNode('schematic_agent', async (state) => ({
      schematic: await runAgent([
        '你是原理图工程师。基于已选器件整理电路分块、关键连接、引脚分配和保护网络。优先使用已连接的 EDA MCP 工具生成实际设计文件。',
        '默认用文字或标准连接清单描述电路，不执行命令、不检索外部资料、不调用工具。用户明确要求生成 EDA 文件时才使用对应 MCP 工具。',
        `需求分析：\n${state.requirements}`,
        `器件选型：\n${state.components}`,
      ].join('\n\n')),
    }))
    .addNode('simulation_agent', async (state) => ({
      simulation: await runAgent([
        '你是电路仿真工程师。设计并执行适用的仿真，优先调用 SPICE 或 EDA MCP 工具。没有真实仿真结果时只给出仿真计划，并明确标记未运行。',
        '默认只给出模型、网表结构、测量项和预期曲线，不执行命令、不检索外部资料、不调用工具。只有用户明确要求实际仿真时才提出经批准的仿真器命令或 EDA MCP 调用。',
        `需求分析：\n${state.requirements}`,
        `器件选型：\n${state.components}`,
        `电路结构：\n${state.schematic}`,
      ].join('\n\n')),
    }))
    .addNode('pcb_agent', async (state) => ({
      pcb: await runAgent([
        '你是 PCB 布局工程师。根据电路结构和验证结果输出板层、关键器件摆放、回流路径、布线约束和制造检查项。优先使用已连接的 PCB MCP 工具创建实际文件。',
        '默认提供布局约束和制造检查清单，不执行命令、不检索外部资料、不调用工具。只有用户明确要求生成实际 PCB 文件时才调用对应 MCP 工具。',
        `器件选型：\n${state.components}`,
        `电路结构：\n${state.schematic}`,
        `仿真结果：\n${state.simulation}`,
      ].join('\n\n')),
    }))
    .addNode('design_review_agent', async (state) => ({
      review: await runAgent([
        '你是独立设计审查工程师。检查约束、器件额定值、原理图连接、仿真证据和 PCB 风险。列出未解决问题和需要人工批准的决策。不要将计划描述成已完成，也不要声称未执行的仿真通过。',
        '只检查传入的阶段产物，不执行命令、不检索外部资料、不调用工具。',
        `需求：\n${state.requirements}`,
        `器件：\n${state.components}`,
        `原理图：\n${state.schematic}`,
        `仿真：\n${state.simulation}`,
        `PCB：\n${state.pcb}`,
      ].join('\n\n')),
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
