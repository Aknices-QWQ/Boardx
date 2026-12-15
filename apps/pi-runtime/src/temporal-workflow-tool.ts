import { Agent, request } from 'undici'
import { Type } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

const parameters = Type.Object({
  task: Type.String({ minLength: 1, maxLength: 16000, description: '要交给可恢复长程设计流程执行的完整硬件设计任务。' }),
})

const directDispatcher = new Agent()
const temporalApi = (process.env.TEMPORAL_HTTP_URL ?? 'http://127.0.0.1:4181').replace(/\/+$/, '')

export type LongDesignRequest = {
  task: string
  workspacePath: string
  edaProjectUuid?: string
}

export type LongDesignStarter = (input: LongDesignRequest) => Promise<{ workflowId: string }>

export function createLongDesignTool(
  context: { workspacePath: string; edaProjectUuid?: string; sendEvent: (event: Record<string, unknown>) => void },
  startWorkflow: LongDesignStarter = startTemporalWorkflow,
) {
  const tool: ToolDefinition<typeof parameters> = {
    name: 'start_long_design',
    label: '启动长程设计',
    description: '将需要多阶段推进的完整硬件设计交给 Boardx 可恢复设计流程。适用于从需求补全到器件选型、原理图、仿真、PCB 与审查的长任务；普通问答、局部分析和小修改留在当前聊天。只有收到启动成功回执后才能说工作流已启动。',
    promptSnippet: '对于用户明确要求完整、持续推进的硬件设计，或需要需求、选型、原理图、仿真与 PCB 等多个阶段协同的任务，调用 start_long_design。传入清晰完整的原始设计目标和约束。普通问答、单点分析和局部编辑不要调用。依据工具回执说明是否启动；失败时原样转述可读原因，不得声称已启动。',
    parameters,
    executionMode: 'sequential',
    async execute(_toolCallId, input, signal) {
      if (signal?.aborted) return { content: [{ type: 'text', text: '长程设计启动已取消。' }], details: { started: false }, isError: true }
      const task = input.task.trim()
      if (!task || task.length > 16000) {
        return { content: [{ type: 'text', text: '长程设计任务描述必须为 1 到 16000 个字符。' }], details: { started: false }, isError: true }
      }
      try {
        const started = await startWorkflow({
          task,
          workspacePath: context.workspacePath,
          ...(context.edaProjectUuid && { edaProjectUuid: context.edaProjectUuid }),
        })
        context.sendEvent({ type: 'workflow_started', workflowId: started.workflowId, task })
        return {
          content: [{ type: 'text', text: `长程设计工作流已启动。工作流 ID：${started.workflowId}` }],
          details: { started: true, workflowId: started.workflowId },
        }
      } catch (error) {
        const message = readableStartError(error)
        context.sendEvent({ type: 'workflow_start_failed', error: message })
        return { content: [{ type: 'text', text: message }], details: { started: false, error: message }, isError: true }
      }
    },
  }
  return tool
}

async function startTemporalWorkflow(input: LongDesignRequest) {
  let response
  try {
    response = await request(`${temporalApi}/workflows`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: input.task, workspacePath: input.workspacePath, edaProjectUuid: input.edaProjectUuid }),
      dispatcher: directDispatcher,
      headersTimeout: 12000,
      bodyTimeout: 12000,
    })
  } catch (error) {
    throw new Error(`无法确认长程设计工作流是否启动（${temporalApi}）。请确认 Temporal Server 和 Boardx Temporal Worker 正在运行，并检查工作流状态后再重试。${error instanceof Error ? `详情：${error.message}` : ''}`)
  }

  const body = await response.body.text()
  let result: { workflowId?: unknown; error?: unknown } = {}
  try {
    result = JSON.parse(body) as typeof result
  } catch {
    if (!response.statusCode.toString().startsWith('2')) {
      throw new Error(`长程设计服务返回 HTTP ${response.statusCode}：${body.slice(0, 800) || '无错误详情'}`)
    }
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    const detail = typeof result.error === 'string' ? result.error : body.slice(0, 800)
    throw new Error(`长程设计服务返回 HTTP ${response.statusCode}${detail ? `：${detail}` : ''}`)
  }
  if (typeof result.workflowId !== 'string' || !result.workflowId) {
    throw new Error('长程设计服务没有返回工作流 ID，任务未确认启动。')
  }
  return { workflowId: result.workflowId }
}

function readableStartError(error: unknown) {
  const message = error instanceof Error ? error.message : '未知错误。'
  return message.startsWith('长程设计服务') || message.startsWith('无法确认长程设计工作流') ? message : `长程设计启动失败：${message}`
}
