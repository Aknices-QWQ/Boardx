import 'dotenv/config'
import cors from 'cors'
import express, { type Request, type Response } from 'express'
import { createServer } from 'node:http'
import { realpath, stat } from 'node:fs/promises'
import { createAgentSession, getAgentDir, SessionManager, type AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import { Agent, ProxyAgent, setGlobalDispatcher } from 'undici'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectMcpTools } from './mcp-tools.js'
import { buildHardwareDesignGraph } from './hardware-design-graph.js'
import { createLcscCatalogTool, findLcscProductDatasheetLinks, searchLcscCatalog, type LcscCatalogRequest } from './lcsc-selection.js'
import { completeLcscBrowserCommand, diagnoseLcscWebView, getLcscLoginStatus, resumeLcscLogin, takeLcscBrowserCommand } from './lcsc-browser-bridge.js'
import { createSchematicTool, getSchematicEditResult, listSchematicReviews, resolveSchematicReview } from './easyeda-schematic.js'
import { createNgspiceTool } from './ngspice.js'
import { getModelProxySettings, getModelSettings, listCompatibleModels, removeManagedProvider, resolveActiveModel, saveManagedProvider, setActiveModel, setModelProxySettings, type CompatibleApi, type DiscoveredModel } from './ai-models.js'
import { createCommandTool, getApprovalMode, listPendingCommands, resolveCommand, setApprovalMode, type CommandExecutionResult } from './command-harness.js'
import {
  DuckDuckGoResearchProvider,
  TavilyResearchProvider,
  parseResearchPlan,
  type ResearchFetcher,
  type ResearchPlan,
  type ResearchPlanner,
  type ResearchQuery,
  type ResearchResult,
} from './research.js'

const app = express()
const port = Number(process.env.PI_RUNTIME_PORT ?? 4180)
const httpServer = createServer(app)
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const workspace = resolve(process.env.AGENT_WORKSPACE ?? projectRoot)
const environmentProxyUrl = process.env.PI_HTTP_PROXY
let activeDispatcher: Agent | ProxyAgent | undefined

function applyModelProxy(useSystemProxy: boolean, systemProxyUrl: string | null) {
  const proxyUrl = useSystemProxy ? systemProxyUrl : environmentProxyUrl
  activeDispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : new Agent()
  setGlobalDispatcher(activeDispatcher)
}

const initialProxySettings = await getModelProxySettings()
applyModelProxy(initialProxySettings.useSystemProxy, initialProxySettings.systemProxyUrl)
const mcp = await connectMcpTools(resolve(process.env.PI_MCP_CONFIG ?? projectRoot, '.mcp.json'), workspace)
const commandTool = createCommandTool(workspace)
const lcscCatalogTool = createLcscCatalogTool(`http://127.0.0.1:${port}`)
const schematicTool = createSchematicTool()
const ngspiceTool = createNgspiceTool()
const toolLabels = new Map([...mcp.tools, commandTool, lcscCatalogTool, schematicTool, ngspiceTool].map((tool) => [tool.name, tool.label]))

async function createSession(agentWorkspace = workspace, sessionManager?: SessionManager) {
  const commandTool = createCommandTool(agentWorkspace)
  const sessionTools = [...mcp.tools, commandTool, lcscCatalogTool, schematicTool, ngspiceTool]
  const selected = await resolveActiveModel()
  if (!selected) {
    return createAgentSession({ cwd: agentWorkspace, sessionManager, customTools: sessionTools, excludeTools: ['bash', 'powershell'] })
  }
  return createAgentSession({ cwd: agentWorkspace, sessionManager, modelRuntime: selected.modelRuntime, model: selected.model, customTools: sessionTools, excludeTools: ['bash', 'powershell'] })
}

async function runAgentPrompt(prompt: string, agentWorkspace = workspace, onEvent?: (event: unknown) => void) {
  const { session } = await createSession(agentWorkspace)
  const unsubscribe = onEvent ? session.subscribe((event) => onEvent(event)) : undefined
  try {
    await session.prompt(prompt)
    const text = session.getLastAssistantText()
    if (!text) throw new Error('Pi completed without returning assistant text.')
    return text
  } finally {
    unsubscribe?.()
    session.dispose()
  }
}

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

app.get('/api/models/providers', async (_request, response) => {
  try {
    response.json(await getModelSettings())
  } catch (error) {
    response.status(500).json({ error: error instanceof Error ? error.message : '无法读取模型服务设置。' })
  }
})

app.put('/api/models/proxy', async (request, response) => {
  const enabled = request.body?.useSystemProxy
  const proxyUrl = request.body?.proxyUrl
  if (typeof enabled !== 'boolean' || (proxyUrl !== null && proxyUrl !== undefined && typeof proxyUrl !== 'string')) {
    response.status(400).json({ error: '系统代理设置格式无效。' })
    return
  }
  try {
    const settings = await setModelProxySettings(enabled, typeof proxyUrl === 'string' ? proxyUrl : null)
    applyModelProxy(settings.useSystemProxy, enabled ? (typeof proxyUrl === 'string' ? proxyUrl : null) : null)
    response.json(settings)
  } catch (error) {
    response.status(400).json({ error: error instanceof Error ? error.message : '无法保存系统代理设置。' })
  }
})

app.post('/api/models/discover', async (request, response) => {
  const baseUrl = typeof request.body?.baseUrl === 'string' ? request.body.baseUrl : ''
  const apiKey = typeof request.body?.apiKey === 'string' ? request.body.apiKey : ''
  try {
    const models = await listCompatibleModels(baseUrl, apiKey)
    response.json({ models })
  } catch (error) {
    response.status(502).json({ error: error instanceof Error ? error.message : '无法获取模型列表。' })
  }
})

app.put('/api/models/providers', async (request, response) => {
  const body = request.body as {
    id?: unknown
    name?: unknown
    baseUrl?: unknown
    api?: unknown
    apiKey?: unknown
    models?: unknown
    activeModelId?: unknown
  }
  if (typeof body?.name !== 'string'
    || typeof body.baseUrl !== 'string'
    || (body.api !== 'openai-completions' && body.api !== 'openai-responses')
    || !Array.isArray(body.models)
    || typeof body.activeModelId !== 'string'
    || (body.id !== undefined && typeof body.id !== 'string')
    || (body.apiKey !== undefined && typeof body.apiKey !== 'string')) {
    response.status(400).json({ error: '模型服务设置格式无效。' })
    return
  }
  try {
    const settings = await saveManagedProvider({
      id: body.id as string | undefined,
      name: body.name,
      baseUrl: body.baseUrl,
      api: body.api as CompatibleApi,
      apiKey: body.apiKey as string | undefined,
      models: body.models as DiscoveredModel[],
      activeModelId: body.activeModelId,
    })
    response.json(settings)
  } catch (error) {
    response.status(400).json({ error: error instanceof Error ? error.message : '无法保存模型服务。' })
  }
})

app.put('/api/models/active', async (request, response) => {
  const providerId = typeof request.body?.providerId === 'string' ? request.body.providerId : ''
  const modelId = typeof request.body?.modelId === 'string' ? request.body.modelId : ''
  try {
    response.json(await setActiveModel(providerId, modelId))
  } catch (error) {
    response.status(400).json({ error: error instanceof Error ? error.message : '无法切换活动模型。' })
  }
})

app.delete('/api/models/providers/:id', async (request, response) => {
  try {
    response.json(await removeManagedProvider(request.params.id))
  } catch (error) {
    response.status(400).json({ error: error instanceof Error ? error.message : '无法删除模型服务。' })
  }
})

app.get('/api/commands/pending', (_request, response) => {
  response.json({ commands: listPendingCommands() })
})

app.get('/api/selection/lcsc/commands', (_request, response) => {
  response.json({ command: takeLcscBrowserCommand() })
})

app.post('/api/selection/lcsc/commands/:id/result', (request, response) => {
  const error = typeof request.body?.error === 'string' ? request.body.error : undefined
  const completed = completeLcscBrowserCommand(request.params.id, request.body?.result, error)
  response.json({ completed })
})

app.get('/api/selection/lcsc/login-status', (_request, response) => {
  response.json(getLcscLoginStatus())
})

app.get('/api/debug/lcsc-webview', async (_request, response) => {
  try {
    response.setHeader('Cache-Control', 'no-store')
    response.json(await diagnoseLcscWebView())
  } catch (error) {
    response.status(503).json({
      error: error instanceof Error ? error.message : '无法读取立创商城 WebView2 状态。',
      loginTaskWaiting: getLcscLoginStatus().required,
    })
  }
})

app.post('/api/selection/lcsc/resume-login', (_request, response) => {
  response.json({ resumed: resumeLcscLogin() })
})

app.post('/api/selection/lcsc', async (request, response) => {
  if (!isLcscCatalogRequest(request.body)) {
    response.status(400).json({ error: '立创商城分类请求格式无效。' })
    return
  }

  try {
    response.json({ result: await searchLcscCatalog(request.body) })
  } catch (error) {
    response.status(502).json({ error: error instanceof Error ? error.message : '立创商城分类检索失败。' })
  }
})

app.post('/api/selection/lcsc/datasheets', async (request, response) => {
  const model = typeof request.body?.model === 'string' ? request.body.model.trim() : ''
  const manufacturer = typeof request.body?.manufacturer === 'string' ? request.body.manufacturer.trim() : ''
  const rawProductUrl = typeof request.body?.productUrl === 'string' ? request.body.productUrl.trim() : ''
  let productUrl: URL
  try {
    productUrl = new URL(rawProductUrl)
  } catch {
    response.status(400).json({ error: '器件商品页地址无效。' })
    return
  }
  if (!model || model.length > 160 || manufacturer.length > 120
    || productUrl.protocol !== 'https:' || productUrl.hostname !== 'item.szlcsc.com'
    || !/^\/\d+\.html$/.test(productUrl.pathname) || productUrl.username || productUrl.password || productUrl.port) {
    response.status(400).json({ error: '数据手册查询参数无效。' })
    return
  }

  let productLinks: Awaited<ReturnType<typeof findLcscProductDatasheetLinks>> = []
  let productPageError = ''
  try {
    productLinks = await findLcscProductDatasheetLinks(productUrl.href, model)
  } catch (error) {
    productPageError = error instanceof Error ? error.message : '无法读取立创商城商品页资料。'
  }

  let searchResults: ResearchResult[] = []
  let searchError = ''
  if (!productLinks.length) {
    try {
      searchResults = await researchProvider.search({
        query: model + ' datasheet PDF',
        manufacturer: manufacturer || undefined,
      })
      searchResults = searchResults.filter(result =>
        /datasheet|data[- ]?sheet|规格书|数据手册|\\.pdf(?:[?#]|$)/i.test(
          result.title + ' ' + result.url + ' ' + result.snippet,
        ))
    } catch (error) {
      searchError = error instanceof Error ? error.message : '数据手册搜索暂时不可用。'
    }
  }
  response.json({
    productLinks,
    searchResults,
    productPageError,
    searchError,
    fetchAvailable: Boolean(researchFetcher),
  })
})

app.get('/api/schematic/reviews', (_request, response) => {
  response.json({ reviews: listSchematicReviews() })
})

app.post('/api/schematic/direct', async (request, response) => {
  if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
    response.status(400).json({ error: '原理图操作参数必须为 JSON 对象。' })
    return
  }
  try {
    const result = await schematicTool.execute('direct-l2-operation', request.body, new AbortController().signal, undefined, undefined as never)
    const details = result.details as unknown
    response.status(result.isError ? 400 : 200).json({ result: details, content: result.content })
  } catch (error) {
    response.status(400).json({ error: error instanceof Error ? error.message : 'L2 原理图操作失败。' })
  }
})

app.get('/api/schematic/requests/:requestId', (request, response) => {
  const result = getSchematicEditResult(request.params.requestId)
  if (!result) {
    response.status(404).json({ error: '找不到该原理图提交结果。' })
    return
  }
  response.json({ result })
})

app.post('/api/schematic/reviews/:reviewId/:decision', async (request, response) => {
  const decision = request.params.decision
  if (decision !== 'approve' && decision !== 'reject') {
    response.status(404).json({ error: '未知的 Review 操作。' })
    return
  }
  try {
    response.json({ review: await resolveSchematicReview(request.params.reviewId, decision) })
  } catch (error) {
    response.status(409).json({ error: error instanceof Error ? error.message : '无法处理原理图 Review。' })
  }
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
  await runPiTask(request, response, false)
})

app.post('/api/tasks/stream', async (request, response) => {
  await runPiTask(request, response, true)
})

type ActiveReply = {
  conversationId: string
  session?: Awaited<ReturnType<typeof createSession>>['session']
  stopRequested: boolean
}
const activeReplies = new Map<string, ActiveReply>()
const chatIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/

function stopReply(reply: ActiveReply) {
  reply.stopRequested = true
  void reply.session?.abort().catch((error: unknown) => console.error('Pi abort failed:', error))
}

app.post('/api/chat/replies/:id/stop', (request, response) => {
  const reply = activeReplies.get(request.params.id)
  if (!reply) {
    response.status(404).json({ error: '当前回复已结束。' })
    return
  }
  if (!reply.stopRequested) stopReply(reply)
  response.status(202).end()
})

app.post('/api/chat/replies/:id/insert', async (request, response) => {
  const text = typeof request.body?.text === 'string' ? request.body.text.trim() : ''
  if (!text || text.length > 16000) {
    response.status(400).json({ error: '插入消息需要包含 1 至 16000 个字符。' })
    return
  }
  const reply = activeReplies.get(request.params.id)
  if (!reply?.session?.isStreaming || reply.stopRequested) {
    response.status(409).json({ error: '当前回复已结束或正在停止，可以直接发送这条消息。' })
    return
  }
  try {
    const disposition = await reply.session.steer(text)
    if (disposition !== 'queued' || reply.stopRequested || activeReplies.get(request.params.id) !== reply) {
      response.status(409).json({ error: '这条消息未能插入当前回复。' })
      return
    }
    response.status(202).end()
  } catch (error) {
    response.status(422).json({ error: error instanceof Error ? error.message : '插入消息失败。' })
  }
})

async function runPiTask(request: Request, response: Response, streaming: boolean) {
  const prompt = typeof request.body?.prompt === 'string' ? request.body.prompt.trim() : ''
  if (!prompt) {
    response.status(400).json({ error: '任务描述不能为空。' })
    return
  }
  if (prompt.length > 16000) {
    response.status(413).json({ error: '任务描述不能超过 16000 个字符。' })
    return
  }

  const { conversationId, replyId, previousConversation } = request.body ?? {}
  let reply: ActiveReply | undefined
  if (streaming && (conversationId !== undefined || replyId !== undefined)) {
    if (typeof conversationId !== 'string' || !chatIdPattern.test(conversationId) || typeof replyId !== 'string' || !chatIdPattern.test(replyId)) {
      response.status(400).json({ error: '无效的聊天会话或回复 ID。' })
      return
    }
    if (activeReplies.has(replyId) || [...activeReplies.values()].some((active) => active.conversationId === conversationId)) {
      response.status(409).json({ error: '这个会话已经有一条回复正在生成。' })
      return
    }
    reply = { conversationId, stopRequested: false }
    activeReplies.set(replyId, reply)
  }

  let session: ActiveReply['session']
  let unsubscribe: (() => void) | undefined
  let responseFinished = false
  let clientDisconnected = false
  const sendEvent = (event: Record<string, unknown>) => {
    if (streaming && !responseFinished && !clientDisconnected) response.write(`${JSON.stringify(event)}\n`)
  }

  if (streaming) response.on('close', () => {
    if (responseFinished) return
    clientDisconnected = true
    if (reply) stopReply(reply)
    else void session?.abort().catch((error: unknown) => console.error('Pi abort failed:', error))
  })

  try {
    const agentWorkspace = await resolveAgentWorkspace(request.body?.workspacePath, response)
    if (!agentWorkspace || clientDisconnected) return
    let streamedText = ''
    if (streaming) {
      response.status(200)
      response.set({
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
      })
      response.flushHeaders()
      sendEvent({ type: 'started', workspace: agentWorkspace })
    }

    if (!reply?.stopRequested) {
      const chatDirectory = resolve(getAgentDir(), 'boardx-chats')
      const sessionManager = reply ? SessionManager.open(resolve(chatDirectory, `${reply.conversationId}.jsonl`), chatDirectory, agentWorkspace) : undefined
      const hasContext = sessionManager?.getEntries().some((entry) => entry.type === 'message')
      const { session: createdSession } = await createSession(agentWorkspace, sessionManager)
      session = createdSession
      if (clientDisconnected) return
      if (reply) reply.session = session
      let initialMessageSeen = false
      let assistantText = ''
      const forwardEvent = createAgentEventForwarder(sendEvent, toolLabels)
      unsubscribe = session.subscribe((event) => {
        if (event.type === 'agent_start' && reply) {
          if (reply.stopRequested) stopReply(reply)
          else sendEvent({ type: 'agent_ready' })
        }
        if (event.type === 'message_start' && event.message.role === 'user' && reply) {
          if (initialMessageSeen) {
            const text = typeof event.message.content === 'string' ? event.message.content : event.message.content
              .flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')
            sendEvent({ type: 'inserted', text })
          }
          initialMessageSeen = true
        }
        if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
          streamedText += event.assistantMessageEvent.delta
        }
        if (event.type === 'message_end' && event.message.role === 'assistant') {
          assistantText = event.message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')
        }
        forwardEvent(event)
      })

      const history = reply && !hasContext && typeof previousConversation === 'string' ? previousConversation.slice(-20000) : ''
      if (!reply?.stopRequested) {
        try {
          await session.prompt(hasContext ? prompt : [
            `你是 Boardx 的硬件设计助手。根据用户需求在当前工作区内完成可验证的工作。当前项目工作路径为：${agentWorkspace}`,
            '涉及电气安全、器件额定值或仿真结果时，明确区分已验证事实与待验证假设，不得声称未运行的仿真已经通过。',
            '可使用 Pi 文件工具、经用户批准的 exec_command 工具，以及当前已连接的 MCP 工具。',
            '调用工具前先用一句简短中文说明接下来要做什么，再调用工具。不要输出内部推理。',
            history ? `以下是本会话中已经发生的旧对话，供继续交流时参考：\n${history}\n` : '',
            `用户消息：\n${prompt}`,
          ].join('\n'))
        } catch (error) {
          if (!reply?.stopRequested) throw error
        }
      }
      const lastAssistant = session.messages.findLast((message) => message.role === 'assistant')
      if (reply?.stopRequested && lastAssistant?.stopReason === 'aborted' && assistantText) {
        // Pi omits aborted assistant messages from the next model request.
        // Keep the text the user saw in context without replaying incomplete tool calls.
        sessionManager?.appendMessage({
          ...lastAssistant,
          content: lastAssistant.content.filter((part) => part.type === 'text'),
          stopReason: 'stop',
          errorMessage: undefined,
        })
      }
      if (clientDisconnected) return
      if (!reply?.stopRequested && (lastAssistant?.stopReason === 'error' || (!assistantText && !streamedText))) {
        const errorMessage = lastAssistant?.errorMessage
        throw new Error(errorMessage ? `Pi 模型请求失败：${errorMessage}` : 'Pi completed without returning assistant text.')
      }
      if (!streamedText) streamedText = assistantText
    }
    if (streaming) {
      sendEvent({ type: 'done', text: streamedText, workspace: agentWorkspace, stopped: reply?.stopRequested })
      responseFinished = true
      response.end()
    } else {
      response.json({ text: streamedText, workspace: agentWorkspace })
    }
  } catch (error) {
    if (clientDisconnected) return
    const message = error instanceof Error ? error.message : 'Pi Runtime 执行失败。'
    if (streaming && response.headersSent) {
      sendEvent({ type: 'error', error: message })
      responseFinished = true
      response.end()
    } else {
      response.status(502).json({ error: message })
    }
  } finally {
    unsubscribe?.()
    session?.dispose()
    if (reply) activeReplies.delete(replyId)
  }
}

function summarizeToolCommentary(commentary: string, toolName: string) {
  const sentences = commentary.trim().split(/(?<=[。！？.!?])\s*/).filter(Boolean)
  const summary = (sentences.at(-1) ?? '').replace(/\s+/g, ' ').trim().slice(0, 180)
  return summary || `正在调用${toolName}`
}

function createAgentEventForwarder(sendEvent: (event: Record<string, unknown>) => void, labels: Map<string, string>, stage = '') {
  let commentaryBuffer = ''
  const toolCalls = new Map<string, { name: string; kind: 'tool' | 'command'; summary: string; args: unknown }>()

  return (event: AgentSessionEvent) => {
    if (event.type === 'message_start' && event.message.role === 'user') commentaryBuffer = ''
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      const delta = event.assistantMessageEvent.delta
      commentaryBuffer += delta
      sendEvent({ type: 'text_delta', delta })
    }
    if (event.type === 'tool_execution_start') {
      const baseName = labels.get(event.toolName) ?? event.toolName
      const name = stage ? `${stage} · ${baseName}` : baseName
      const activity = {
        id: event.toolCallId,
        name,
        kind: event.toolName === 'exec_command' ? 'command' : 'tool',
        summary: summarizeToolCommentary(commentaryBuffer, baseName),
        args: event.args,
      } as const
      commentaryBuffer = ''
      toolCalls.set(event.toolCallId, activity)
      sendEvent({ type: 'tool_start', activity: { ...activity, status: 'running' } })
    }
    if (event.type === 'tool_execution_update') {
      if (toolCalls.has(event.toolCallId)) sendEvent({
        type: 'tool_update',
        id: event.toolCallId,
        result: formatToolResult(event.partialResult),
      })
    }
    if (event.type === 'tool_execution_end') {
      const activity = toolCalls.get(event.toolCallId)
      if (activity) sendEvent({
        type: 'tool_end',
        activity: {
          ...activity,
          status: event.isError ? 'failed' : 'completed',
          result: formatToolResult(event.result),
          durationMs: event.durationMs,
        },
      })
    }
  }
}

function formatToolResult(value: unknown) {
  let result: string
  try {
    result = JSON.stringify(value, (_key, item) => {
      if (item?.type === 'image' && typeof item.data === 'string') {
        return { type: item.type, mimeType: item.mimeType }
      }
      return item
    }, 2)
  } catch {
    result = String(value)
  }
  const maxLength = 12000
  return result.length > maxLength ? `${result.slice(0, maxLength)}\n…（详情已截断）` : result
}

app.post('/api/designs', async (request, response) => {
  await runDesignTask(request, response, false)
})

app.post('/api/designs/stream', async (request, response) => {
  await runDesignTask(request, response, true)
})

async function runDesignTask(request: Request, response: Response, streaming: boolean) {
  const task = typeof request.body?.prompt === 'string' ? request.body.prompt.trim() : ''
  if (!task) {
    response.status(400).json({ error: '设计任务描述不能为空。' })
    return
  }
  if (task.length > 16000) {
    response.status(413).json({ error: '设计任务描述不能超过 16000 个字符。' })
    return
  }

  const agentWorkspace = await resolveAgentWorkspace(request.body?.workspacePath, response)
  if (!agentWorkspace) return

  let responseFinished = false
  let clientDisconnected = false
  const sendEvent = (event: Record<string, unknown>) => {
    if (streaming && !responseFinished && !clientDisconnected) response.write(`${JSON.stringify(event)}\n`)
  }

  try {
    if (streaming) {
      response.status(200)
      response.set({
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
      })
      response.flushHeaders()
      sendEvent({ type: 'started', workspace: agentWorkspace })
      response.on('close', () => {
        if (!responseFinished) clientDisconnected = true
      })
    }

    const stageForwarders = new Map<string, (event: AgentSessionEvent) => void>()
    const config = streaming ? {
      configurable: {
        agentEventObserver: (stage: string, event: unknown) => {
          let forwardEvent = stageForwarders.get(stage)
          if (!forwardEvent) {
            forwardEvent = createAgentEventForwarder(sendEvent, toolLabels, stage)
            stageForwarders.set(stage, forwardEvent)
          }
          forwardEvent(event as AgentSessionEvent)
        },
      },
    } : undefined
    const result = await buildHardwareDesignGraph((prompt, onEvent) => runAgentPrompt(prompt, agentWorkspace, onEvent)).invoke({ task }, config)
    const responseBody = {
      text: result.review,
      stages: {
        requirements: result.requirements,
        components: result.components,
        schematic: result.schematic,
        simulation: result.simulation,
        pcb: result.pcb,
      },
    }
    if (streaming) {
      sendEvent({ type: 'done', ...responseBody, workspace: agentWorkspace })
      responseFinished = true
      response.end()
    } else {
      response.json(responseBody)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '多 Agent 设计流程执行失败。'
    if (streaming && response.headersSent) {
      sendEvent({ type: 'error', error: message })
      responseFinished = true
      response.end()
    } else {
      response.status(502).json({ error: message })
    }
  }
}

async function resolveAgentWorkspace(value: unknown, response: Response) {
  try {
    const requestedPath = typeof value === 'string' && value.trim() ? value : workspace
    const path = await realpath(requestedPath)
    if (!(await stat(path)).isDirectory()) throw new Error('目标不是文件夹')
    return path
  } catch {
    response.status(400).json({ error: '当前项目的 AI 工作路径不可用，请在项目菜单中重新设置。' })
    return undefined
  }
}

httpServer.listen(port, '127.0.0.1', () => {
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

function isLcscCatalogRequest(value: unknown): value is LcscCatalogRequest {
  if (!value || typeof value !== 'object') return false
  const request = value as Record<string, unknown>
  if (!['list_categories', 'open_category', 'search'].includes(String(request.action))) return false
  if (request.category !== undefined && (typeof request.category !== 'string' || request.category.length > 120)) return false
  if (request.query !== undefined && (typeof request.query !== 'string' || request.query.length > 160)) return false
  if (request.maxResults !== undefined && (!Number.isInteger(request.maxResults) || Number(request.maxResults) < 1 || Number(request.maxResults) > 20)) return false
  if (request.filters !== undefined) {
    if (!Array.isArray(request.filters) || request.filters.length > 12) return false
    for (const filter of request.filters) {
      if (!filter || typeof filter !== 'object') return false
      const item = filter as Record<string, unknown>
      if (typeof item.facet !== 'string' || item.facet.length < 1 || item.facet.length > 80) return false
      if (typeof item.value === 'string' && item.value.length > 120) return false
      if (typeof item.value !== 'string' && (!item.value || typeof item.value !== 'object')) return false
      if (typeof item.value === 'object') {
        const range = item.value as Record<string, unknown>
        if ((range.min !== undefined && typeof range.min !== 'number')
          || (range.max !== undefined && typeof range.max !== 'number')
          || (range.min === undefined && range.max === undefined)) return false
      }
    }
  }
  return true
}
