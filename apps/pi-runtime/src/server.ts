import 'dotenv/config'
import cors from 'cors'
import express from 'express'
import { createAgentSession, ModelRuntime } from '@earendil-works/pi-coding-agent'
import { ProxyAgent, setGlobalDispatcher } from 'undici'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectMcpTools } from './mcp-tools.js'
import { buildHardwareDesignGraph } from './hardware-design-graph.js'
import { createCommandTool, getApprovalMode, listPendingCommands, resolveCommand, setApprovalMode, type CommandExecutionResult } from './command-harness.js'
import {
  DuckDuckGoResearchProvider,
  TavilyResearchProvider,
  parseResearchPlan,
  type ResearchFetcher,
  type ResearchPlan,
  type ResearchPlanner,
  type ResearchQuery,
} from './research.js'

const app = express()
const port = Number(process.env.PI_RUNTIME_PORT ?? 4180)
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const workspace = resolve(process.env.AGENT_WORKSPACE ?? projectRoot)
const proxyUrl = process.env.PI_HTTP_PROXY
const mcp = await connectMcpTools(resolve(process.env.PI_MCP_CONFIG ?? projectRoot, '.mcp.json'), workspace)
const commandTool = createCommandTool(workspace)

if (proxyUrl) setGlobalDispatcher(new ProxyAgent(proxyUrl))

async function createSession() {
  const baseUrl = process.env.PI_API_BASE_URL
  const apiKey = process.env.PI_API_KEY
  const modelId = process.env.PI_MODEL_ID
  if (!baseUrl || !apiKey || !modelId) {
    return createAgentSession({ cwd: workspace, customTools: [...mcp.tools, commandTool], excludeTools: ['bash', 'powershell'] })
  }

  const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false })
  modelRuntime.registerProvider('custom-openai', {
    name: 'OpenAI compatible endpoint',
    baseUrl,
    apiKey,
    api: 'openai-responses',
    headers: {
      'x-openai-actor-authorization': process.env.PI_ACTOR_HEADER_VALUE ?? 'local-image-extension',
    },
    models: [{
      id: modelId,
      name: modelId,
      api: 'openai-responses',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: true,
      contextWindow: 128000,
      maxTokens: 8192,
    }],
  })
  const model = modelRuntime.getModel('custom-openai', modelId)
  if (!model) throw new Error('无法注册配置的 Pi 模型。')
  return createAgentSession({ cwd: workspace, modelRuntime, model, customTools: [...mcp.tools, commandTool], excludeTools: ['bash', 'powershell'] })
}

async function runAgentPrompt(prompt: string) {
  const { session } = await createSession()
  try {
    await session.prompt(prompt)
    const text = session.getLastAssistantText()
    if (!text) throw new Error('Pi completed without returning assistant text.')
    return text
  } finally {
    session.dispose()
  }
}

const hardwareDesignGraph = buildHardwareDesignGraph(runAgentPrompt)

app.use(cors({
  origin: ['http://127.0.0.1:1420', 'http://localhost:1420', 'tauri://localhost', 'http://tauri.localhost'],
}))
app.use(express.json({ limit: '128kb' }))

const tavilyProvider = process.env.TAVILY_API_KEY ? new TavilyResearchProvider(process.env.TAVILY_API_KEY) : undefined
const researchProvider = tavilyProvider ?? new DuckDuckGoResearchProvider()
const researchFetcher: ResearchFetcher | undefined = tavilyProvider

app.get('/api/research/status', (_request, response) => {
  response.json({
    provider: researchProvider.id,
    fetchProvider: researchFetcher?.id ?? null,
    fetchAvailable: Boolean(researchFetcher),
  })
})

const researchPlanner: ResearchPlanner = {
  async plan(input: ResearchQuery): Promise<ResearchPlan> {
    let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined
    try {
      const created = await createSession()
      session = created.session
      await session.prompt([
        '为器件资料检索规划公开网站和搜索词，不要回答器件规格，也不要调用工具。',
        '优先选择器件制造商官网、数据手册来源和授权分销商。最多规划 3 个不同网站。',
        '只输出 JSON 对象，格式为 {"targets":[{"domain":"vendor.example","query":"part number datasheet","reason":"why this source is relevant"}]}。',
        'domain 只填主机名，不要协议、路径、通配符或端口。查询词必须包含器件型号。',
        `器件型号或关键词：${input.query}`,
        `制造商：${input.manufacturer || '未指定'}`,
      ].join('\n'))
      const targets = parseResearchPlan(session.getLastAssistantText() ?? '')
      if (targets.length) return { planner: 'pi', targets }
    } catch {
      // Pi is optional for search availability. The provider still runs a broad public search.
    } finally {
      session?.dispose()
    }
    return { planner: 'fallback', targets: [] }
  },
}

app.get('/health', (_request, response) => {
  response.json({ status: 'ready', runtime: 'pi', workspace, mcpServers: mcp.statuses, commandApproval: getApprovalMode() })
})

app.get('/api/commands/settings', (_request, response) => {
  response.json({ approvalMode: getApprovalMode() })
})

app.put('/api/commands/settings', (request, response) => {
  if (!setApprovalMode(request.body?.approvalMode)) {
    response.status(400).json({ error: '未知的命令审批模式。' })
    return
  }
  response.json({ approvalMode: getApprovalMode() })
})

app.get('/api/commands/pending', (_request, response) => {
  response.json({ commands: listPendingCommands() })
})

app.post('/api/commands/:id/resolve', (request, response) => {
  const decision = request.body?.decision
  if (decision === 'deny') {
    response.json({ resolved: resolveCommand(request.params.id, { error: 'Command denied by user.' }) })
    return
  }
  if (decision !== 'approve' || !isCommandExecutionResult(request.body?.result)) {
    response.status(400).json({ error: '审批结果无效。' })
    return
  }
  response.json({ resolved: resolveCommand(request.params.id, { result: request.body.result }) })
})

app.get('/api/research/search', async (request, response) => {
  const query = typeof request.query.q === 'string' ? request.query.q.trim() : ''
  const manufacturer = typeof request.query.manufacturer === 'string' ? request.query.manufacturer.trim() : ''
  if (query.length < 2 || query.length > 160) {
    response.status(400).json({ error: '请输入 2 到 160 个字符的器件型号或检索词。' })
    return
  }
  if (manufacturer.length > 80) {
    response.status(400).json({ error: '制造商名称不能超过 80 个字符。' })
    return
  }

  try {
    const input = { query, manufacturer }
    const plan = await researchPlanner.plan(input)
    let results = await researchProvider.search({ ...input, targets: plan.targets })
    if (!results.length && plan.targets.length) results = await researchProvider.search(input)
    response.json({ provider: researchProvider.id, fetchAvailable: Boolean(researchFetcher), plan, query, results })
  } catch (error) {
    const accessRequired = error instanceof Error && /401|403|captcha|login|sign in|verify|forbidden|restricted|paywall/i.test(error.message)
    const message = tavilyProvider
      ? 'Tavily 检索失败。请检查本地 TAVILY_API_KEY 配置和网络连接。'
      : error instanceof Error ? error.message : '资料检索暂时不可用。'
    response.status(502).json({ error: message, accessRequired })
  }
})

app.post('/api/research/fetch', async (request, response) => {
  const rawUrl = typeof request.body?.url === 'string' ? request.body.url.trim() : ''
  const query = typeof request.body?.query === 'string' ? request.body.query.trim() : ''
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    response.status(400).json({ error: '请输入有效的网页地址。' })
    return
  }
  if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password || rawUrl.length > 2048) {
    response.status(400).json({ error: '只支持不包含账号信息的 HTTP 或 HTTPS 网页。' })
    return
  }
  if (query.length > 400) {
    response.status(400).json({ error: '网页抓取的关注内容不能超过 400 个字符。' })
    return
  }
  if (!researchFetcher) {
    response.status(503).json({ error: '网页抓取尚未配置。请在 Pi Runtime 环境中设置 TAVILY_API_KEY。', fetchAvailable: false })
    return
  }

  try {
    const result = await researchFetcher.fetch({ url: url.href, query: query || undefined })
    response.json({ provider: researchFetcher.id, result })
  } catch (error) {
    const accessRequired = error instanceof Error && /401|403|captcha|login|sign in|verify|forbidden|restricted|paywall/i.test(error.message)
    const message = error instanceof Error && !tavilyProvider ? error.message : 'Tavily 网页抓取失败。请检查本地配置和网络连接。'
    response.status(502).json({ error: message, accessRequired })
  }
})

app.post('/api/tasks', async (request, response) => {
  const prompt = typeof request.body?.prompt === 'string' ? request.body.prompt.trim() : ''
  if (!prompt) {
    response.status(400).json({ error: '任务描述不能为空。' })
    return
  }
  if (prompt.length > 16000) {
    response.status(413).json({ error: '任务描述不能超过 16000 个字符。' })
    return
  }

  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined
  let unsubscribe: (() => void) | undefined
  try {
    const created = await createSession()
    session = created.session
    let streamedText = ''
    const eventTypes = new Set<string>()
    unsubscribe = session.subscribe((event) => {
      eventTypes.add(event.type)
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        eventTypes.add(event.assistantMessageEvent.type)
        streamedText += event.assistantMessageEvent.delta
      }
    })
    await session.prompt([
      '你是 Forge Lab 的自主硬件设计工程师。请根据任务在当前工作区内完成可验证的工作，能创建或修改文件时直接执行。',
      '涉及电气安全、器件额定值或仿真结果时，明确区分已验证事实与待验证假设，不得声称未运行的仿真已经通过。',
      '可使用 Pi 文件工具、必须经用户批准的 exec_command 工具，以及当前已连接的 MCP 工具。LangGraph 多 Agent 编排和 Temporal 长周期工作流仍在接入中。',
      '',
      '用户任务：',
      prompt,
    ].join('\n'))
    const text = session.getLastAssistantText() || streamedText
    if (!text) {
      const lastAssistant = [...session.messages].reverse().find((message) => message.role === 'assistant')
      console.error('Pi returned no text.', {
        events: [...eventTypes],
        stopReason: lastAssistant?.role === 'assistant' ? lastAssistant.stopReason : undefined,
        errorMessage: lastAssistant?.role === 'assistant' ? lastAssistant.errorMessage : undefined,
      })
      throw new Error('Pi completed without returning assistant text.')
    }
    response.json({ text, workspace })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Pi Runtime 执行失败。'
    response.status(502).json({ error: message })
  } finally {
    unsubscribe?.()
    session?.dispose()
  }
})

app.post('/api/designs', async (request, response) => {
  const task = typeof request.body?.prompt === 'string' ? request.body.prompt.trim() : ''
  if (!task) {
    response.status(400).json({ error: '设计任务描述不能为空。' })
    return
  }
  if (task.length > 16000) {
    response.status(413).json({ error: '设计任务描述不能超过 16000 个字符。' })
    return
  }

  try {
    const result = await hardwareDesignGraph.invoke({ task })
    response.json({
      text: result.review,
      stages: {
        requirements: result.requirements,
        components: result.components,
        schematic: result.schematic,
        simulation: result.simulation,
        pcb: result.pcb,
      },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : '多 Agent 设计流程执行失败。'
    response.status(502).json({ error: message })
  }
})

app.listen(port, '127.0.0.1', () => {
  console.log(`Pi Runtime listening on http://127.0.0.1:${port}`)
  console.log(`Workspace: ${workspace}`)
})

function isCommandExecutionResult(value: unknown): value is CommandExecutionResult {
  if (!value || typeof value !== 'object') return false
  const result = value as Record<string, unknown>
  return (typeof result.exitCode === 'number' || result.exitCode === null)
    && typeof result.stdout === 'string'
    && typeof result.stderr === 'string'
    && typeof result.timedOut === 'boolean'
    && result.stdout.length <= 16 * 1024
    && result.stderr.length <= 16 * 1024
}
