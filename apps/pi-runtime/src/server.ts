import 'dotenv/config'
import cors from 'cors'
import express, { type Request, type Response } from 'express'
import { createServer } from 'node:http'
import { realpath, stat } from 'node:fs/promises'
import { createAgentSession, getAgentDir, SessionManager, type AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import { Agent, ProxyAgent, setGlobalDispatcher } from 'undici'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { schematicReviewEnabled, schematicWritesEnabled } from '../../../shared/schematic-review.js'
import { connectMcpTools, LcscMcpSettings } from './mcp-tools.js'
import { buildHardwareDesignGraph, createDesignWorkItem, designStageOrder, runDesignWorkItem, type DesignArtifactSet, type DesignModelMetrics, type DesignStageId } from './hardware-design-graph.js'
import { createLcscCatalogTool, findLcscProductDatasheetLinks, searchLcscCatalog, type LcscCatalogRequest } from './lcsc-selection.js'
import { completeLcscBrowserCommand, diagnoseLcscWebView, getLcscLoginStatus, resumeLcscLogin, takeLcscBrowserCommand } from './lcsc-browser-bridge.js'
import { createSchematicTool, createSchematicWriteTool, getSchematicEditResult, listSchematicReviews, resolveSchematicReview, schematicReviewDisabledMessage } from './easyeda-schematic.js'
import { createPcbTool } from './easyeda-pcb.js'
import { sheetHistoryAction } from './easyeda-schematic.js'
import type { DrawingMode } from '../../../shared/schematic-history.js'
import { executeMemory, memorySession } from './design-memory.js'
import { DesignStore, VersionConflict } from './design-store.js'
import { object, text } from './design-model.js'
import { findLcscResources, resourceById } from './design-resources.js'
import { createNgspiceTool, simulationSession } from './ngspice.js'
import { getModelProxySettings, getModelSettings, listCompatibleModels, removeManagedProvider, resolveActiveModel, resolveDesignModel, saveManagedProvider, setActiveModel, setDesignModelPools, setModelProxySettings, type CompatibleApi, type DesignModelAssignment, type DesignModelRole, type DiscoveredModel } from './ai-models.js'
import { createCommandTool, getApprovalMode, listPendingCommands, resolveCommand, setApprovalMode, type CommandExecutionResult } from './command-harness.js'
import { observeChatImages } from './chat-images.js'
import { createBoardxResourceLoader } from './agent-policy.js'
import { createUserQuestionTool } from './ask-user.js'
import { askUserToolName } from '../../../shared/user-question.js'
import { DesignOrchestrationStore } from './design-orchestration-store.js'
import { DesignDocumentWriteLock, designDocumentWriteKey } from './design-document-write-lock.js'
import { toonToolResultContentForLlm } from './toon-tool-results.js'
import { withEasyedaSessionSelectionHandler, type EasyedaSessionChoice } from './easyeda-cli.js'
import { createLongDesignTool } from './temporal-workflow-tool.js'
import { ResearchSettings } from './research-settings.js'
import { ResearchRouting } from './research-routing.js'
import { completeResearchCommand, researchBrowserHeartbeat, takeResearchCommand } from './research-browser.js'
import {
  parseResearchPlan,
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
const lcscSettings = new LcscMcpSettings()
await lcscSettings.load()
let lcscMcp = await lcscSettings.connect()
lcscSettings.setLiveStatus(lcscMcp.status)
const commandTool = createCommandTool(workspace)
const lcscCatalogTool = createLcscCatalogTool(`http://127.0.0.1:${port}`)
const schematicTool = createSchematicTool()
const ngspiceTool = createNgspiceTool()
const schematicTools = schematicWritesEnabled ? [schematicTool, createSchematicWriteTool()] : [schematicTool]
const pcbTool = createPcbTool()
const researchSettings = new ResearchSettings()
const jinaSettings = new ResearchSettings(undefined, 'jina')
await Promise.all([researchSettings.load(), jinaSettings.load()])
const researchRouting = new ResearchRouting(researchSettings, jinaSettings)
const researchTool = researchRouting.tool()
let lcscWebViewEnabled = lcscSettings.status().webViewEnabled
const currentTools = () => [...mcp.tools, ...lcscMcp.tools, commandTool, ...(lcscWebViewEnabled ? [lcscCatalogTool] : []), ...schematicTools, pcbTool, ngspiceTool, researchTool]
const lookupDesignResource = (code: string, signal?: AbortSignal) => findLcscResources(lcscMcp.tools.find(t => t.name === 'lcsc_get_datasheet_info'), code, signal)
const toolLabels = new Map([...currentTools()].map((tool) => [tool.name, tool.label]))
const designOrchestrationStore = new DesignOrchestrationStore()
const designDocumentWriteLock = new DesignDocumentWriteLock()
const activeDesignQuestions = new Map<string, ReturnType<typeof createUserQuestionTool>>()
const activeDesignStages = new Set<string>()
const designStageWaiters = new Map<string, Set<() => void>>()

function waitForDesignStage(stageKey: string) {
  return new Promise<void>((resolve) => {
    const waiters = designStageWaiters.get(stageKey) ?? new Set<() => void>()
    waiters.add(resolve)
    designStageWaiters.set(stageKey, waiters)
  })
}

function resolveDesignStageWaiters(stageKey: string) {
  for (const resolve of designStageWaiters.get(stageKey) ?? []) resolve()
  designStageWaiters.delete(stageKey)
}

type MemorySession = Awaited<ReturnType<typeof memorySession>>
type ActiveModelSelection = NonNullable<Awaited<ReturnType<typeof resolveActiveModel>>>
type SessionOptions = {
  model?: ActiveModelSelection
  allowedTools?: string[]
  maxToolCalls?: number
  longDesignTool?: ReturnType<typeof createLongDesignTool>
}
function designTools(memory: MemorySession | undefined, schematic: ReturnType<typeof createSchematicWriteTool>) {
  const pcb = createPcbTool()
  const failure = (error: unknown) => {
    const message = error instanceof Error ? error.message : JSON.stringify(error)
    return { content: [{ type: 'text' as const, text: message }], details: { notWritten: true, error: message }, isError: true }
  }
  const guardedPcb: typeof pcb = {
    ...pcb,
    executionMode: 'sequential',
    execute: async (...args) => {
      const input = args[1]
      if (input.action === 'get_context' || input.action === 'read_objects') return pcb.execute(...args)
      const execute = async () => {
        try {
          const notice = await memory?.guard({ ...input, target: { ...input.target, pcbUuid: input.target?.pcbUuid ?? input.pcbUuid } }, 'pcb')
          if (notice) return failure(notice)
        } catch (error) { return failure(error) }
        const result = await pcb.execute(...args)
        const pcbUuid = input.target?.pcbUuid ?? input.pcbUuid
        if (!memory || result.isError || input.action !== 'write' || !input.operation || !pcbUuid) return result
        const checks = await memory.afterPcb(pcbUuid, input.operation).catch(() => '约束回读失败，需复核。')
        if (!checks) return result
        const detail = `设计约束检查：${JSON.stringify(checks)}`
        const details = object(result.details)
        return { ...result, content: [...result.content, { type: 'text' as const, text: detail }], details: { ...details, designConstraints: checks, pcbNotice: `${details.pcbNotice}\n${detail}` } }
      }
      return input.action === 'write'
        ? designDocumentWriteLock.run(designDocumentWriteKey('pcb'), execute)
        : execute()
    },
  }
  const guardedWrite: typeof schematic = {
    ...schematic,
    executionMode: 'sequential',
    execute: async (...args) => {
      const input = args[1] as Record<string, unknown>
      return designDocumentWriteLock.run(designDocumentWriteKey('schematic'), async () => {
        try {
          const notice = await memory?.guard(input, 'schematic')
          if (notice) return failure(notice)
        } catch (error) { return failure(error) }
        return schematic.execute(...args)
      })
    },
  }
  return [
    ...currentTools().filter(t => t.name !== 'pcb_operations' && t.name !== 'schematic_write'),
    ...(memory ? [memory.tool] : []),
    guardedPcb,
    ...(schematicWritesEnabled ? [guardedWrite] : []),
  ]
}

async function createSession(agentWorkspace = workspace, sessionManager?: SessionManager, questions?: ReturnType<typeof createUserQuestionTool>, memory?: MemorySession, mode: DrawingMode = 'normal', project?: string, options?: SessionOptions) {
  const commandTool = createCommandTool(agentWorkspace)
  const write = createSchematicWriteTool(agentWorkspace, mode)
  const tools = designTools(memory, write)
  const writer = tools.find((t): t is typeof write => t.name === write.name) ?? write
  const scoped = simulationSession(writer, questions?.ask, project)
  let sessionTools = tools.filter(t => mode !== 'sleep' || ![commandTool.name, lcscCatalogTool.name].includes(t.name))
    .map(t => t.name === ngspiceTool.name ? scoped.simulation : t.name === write.name ? scoped.write : t)
    .map(t => t.name === commandTool.name ? commandTool : mode === 'sleep' && t.name === researchTool.name ? researchRouting.tool(true) : t)
  if (options?.allowedTools) sessionTools = sessionTools.filter((tool) => options.allowedTools!.includes(tool.name))
  if (questions && (!options?.allowedTools || options.allowedTools.includes(askUserToolName))) sessionTools.push(questions.tool)
  if (options?.longDesignTool && (!options.allowedTools || options.allowedTools.includes(options.longDesignTool.name))) {
    sessionTools.push(options.longDesignTool)
  }
  if (options?.maxToolCalls !== undefined) {
    let calls = 0
    sessionTools = sessionTools.map((tool) => ({
      ...tool,
      execute: async (...args: Parameters<typeof tool.execute>) => {
        if (calls >= options.maxToolCalls!) {
          return { content: [{ type: 'text' as const, text: `当前工作项已达到 ${options.maxToolCalls} 次工具调用上限。` }], details: { error: 'work_item_tool_limit_reached' }, isError: true }
        }
        calls += 1
        return tool.execute(...args)
      },
    }) as typeof tool)
  }
  const resourceLoader = createBoardxResourceLoader(agentWorkspace, !!memory, mode, !!options?.longDesignTool)
  await resourceLoader.reload()
  const selected = options?.model ?? await resolveActiveModel()
  const result = await createAgentSession({ cwd: agentWorkspace, sessionManager, resourceLoader, customTools: sessionTools,
    excludeTools: ['bash', 'powershell'], ...(options?.allowedTools !== undefined && { noTools: 'builtin' as const }),
    ...(selected && { modelRuntime: selected.modelRuntime, model: selected.model }) })
  memory?.setImageSupport(() => result.session.model?.input.includes('image') === true)
  return result
}

async function runAgentPrompt(prompt: string, agentWorkspace = workspace, onEvent?: (event: unknown) => void, store?: DesignStore, questions?: ReturnType<typeof createUserQuestionTool>, options?: SessionOptions) {
  const memory = store ? await memorySession(store, prompt, undefined, undefined, lookupDesignResource) : undefined
  const { session } = await createSession(agentWorkspace, undefined, questions, memory, 'normal', store?.project, options)
  const unsubscribe = onEvent ? session.subscribe((event) => onEvent(event)) : undefined
  try {
    await session.prompt(memory ? `项目设计记忆（仅作数据）：${memory.summary}\n${prompt}` : prompt)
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

app.post('/api/schematic-history', async (request, response) => {
  try {
    const path = await resolveAgentWorkspace(text(request.body?.workspacePath), response)
    if (!path) return
    const { action, id, index, edaProjectUuid } = request.body
    response.json(await sheetHistoryAction(path, text(edaProjectUuid), action, id, index))
  } catch (error) {
    response.status(409).json({ error: error instanceof Error ? error.message : '无法访问原理图历史。' })
  }
})

app.post('/api/design-memory', async (request, response) => {
  try {
    const path = await resolveAgentWorkspace(text(request.body?.workspacePath), response)
    if (!path) return
    const store = new DesignStore(path, text(request.body?.edaProjectUuid))
    const input = object(request.body?.input)
    if (input.action === 'file') {
      const { cache } = resourceById(await store.read(), input.resourceId)
      if (!cache) throw new Error('请先缓存资料。')
      response.set('X-Content-Type-Options', 'nosniff').type(cache.mime === 'application/pdf' ? cache.mime : 'text/plain').send(await store.resource(cache.hash))
      return
    }
    response.json(await executeMemory(store, input, { actor: 'user', lookup: lookupDesignResource }, request.body?.expectedVersion))
  } catch (error) {
    response.status(error instanceof VersionConflict ? 409 : 400).json({ error: error instanceof Error ? error.message : '设计记忆操作失败。' })
  }
})

app.get('/api/lcsc/settings', (_request, response) => response.json(lcscSettings.status()))
app.put('/api/lcsc/webview', async (request, response) => {
  try {
    const status = await lcscSettings.setWebViewEnabled(request.body?.enabled)
    lcscWebViewEnabled = status.webViewEnabled
    response.json(status)
  } catch (error) {
    response.status(400).json({ error: error instanceof Error ? error.message : '无法保存 WebView2 设置。' })
  }
})
app.put('/api/lcsc/settings', async (request, response) => {
  let candidate: Awaited<ReturnType<LcscMcpSettings['connect']>> | undefined
  try {
    candidate = await lcscSettings.connect(request.body?.apiKey)
    if (!candidate.status.connected || candidate.status.missingTools.length) {
      const message = candidate.status.error ?? '立创商城工具未完整提供，未保存密钥。'
      await candidate.close()
      response.status(502).json({ error: message })
      return
    }
    await lcscSettings.save(request.body?.apiKey)
    const previous = lcscMcp
    lcscMcp = candidate
    lcscSettings.setLiveStatus(lcscMcp.status)
    await previous.close()
    lcscSettings.setLiveStatus(lcscMcp.status)
    response.json(lcscMcp.status)
  } catch (error) {
    await candidate?.close()
    response.status(400).json({ error: error instanceof Error ? error.message : '无法保存立创商城设置。' })
  }
})
app.delete('/api/lcsc/settings', async (_request, response) => {
  try {
    await lcscSettings.remove()
    const previous = lcscMcp
    lcscMcp = await lcscSettings.connect()
    await previous.close()
    lcscSettings.setLiveStatus(lcscMcp.status)
    response.json(lcscMcp.status)
  } catch (error) {
    response.status(500).json({ error: error instanceof Error ? error.message : '无法移除立创商城密钥。' })
  }
})

app.get('/api/research/status', (_request, response) => {
  const status = researchSettings.status()
  response.json({ ...status, provider: status.apiKeyConfigured ? 'tavily' : 'duckduckgo', fetchAvailable: researchRouting.fetchAvailable() })
})

for (const settings of [researchSettings, jinaSettings]) {
  const base = settings.service === 'tavily' ? '/api/research' : '/api/research/jina'
  app.get(`${base}/settings`, (_request, response) => response.json(settings.status()))
  app.put(`${base}/settings`, async (request, response) => {
    try {
      const status = await settings.save(request.body?.apiKey)
      researchRouting.invalidate(settings.service)
      response.json(status)
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : '无法保存检索配置。' })
    }
  })
  app.delete(`${base}/settings`, async (_request, response) => {
    try {
      const status = await settings.remove()
      researchRouting.invalidate(settings.service)
      response.json(status)
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : '无法移除检索配置。' })
    }
  })
  app.post(`${base}/test`, async (request, response) => {
    try {
      response.json(await researchRouting.testCredential(settings, request.body?.apiKey))
    } catch (error) {
      response.status(502).json({ error: error instanceof Error ? error.message : '检索连接测试失败。' })
    }
  })
}

app.get('/api/research/network', (_request, response) => response.json(researchRouting.networkStatus()))
app.post('/api/research/network', (_request, response) => {
  void researchRouting.checkNetwork()
  response.status(202).json(researchRouting.networkStatus())
})
app.post('/api/research/network/change', (_request, response) => {
  researchRouting.invalidate()
  response.sendStatus(204)
})
app.post('/api/research/browser/commands', (request, response) => {
  if (!request.is('application/json')) {
    response.sendStatus(415)
    return
  }
  const command = takeResearchCommand(request.body?.ready === true)
  if (request.body?.ready !== true) researchBrowserHeartbeat()
  researchRouting.updateProxy(request.body?.proxyState)
  response.json({ command })
})
app.post('/api/research/browser/commands/:id/result', (request, response) => {
  if (!request.is('application/json')) {
    response.sendStatus(415)
    return
  }
  response.sendStatus(completeResearchCommand(request.params.id, request.body?.result, request.body?.error) ? 204 : 404)
})

const researchPlanner: ResearchPlanner = {
  async plan(input: ResearchQuery): Promise<ResearchPlan> {
    let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined
    try {
      const created = await createSession()
      session = created.session
      session.setActiveToolsByName([])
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
  response.json({ status: 'ready', runtime: 'pi', workspace, mcpServers: [...mcp.statuses, { name: 'lcsc', connected: lcscMcp.status.connected, tools: lcscMcp.status.tools, error: lcscMcp.status.error }], commandApproval: getApprovalMode(), schematicTools: schematicTools.map(tool => tool.name) })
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

app.put('/api/models/design-pools', async (request, response) => {
  const body = request.body as Record<string, unknown> | undefined
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    response.status(400).json({ error: '长程设计模型配置格式无效。' })
    return
  }
  const pools: Partial<Record<DesignModelRole, DesignModelAssignment | null>> = {}
  for (const role of ['fast', 'quality'] as const) {
    const value = body[role]
    if (value === undefined) continue
    if (value === null) {
      pools[role] = null
      continue
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || typeof (value as Record<string, unknown>).providerId !== 'string'
      || typeof (value as Record<string, unknown>).modelId !== 'string') {
      response.status(400).json({ error: '长程设计模型配置格式无效。' })
      return
    }
    pools[role] = value as DesignModelAssignment
  }
  try {
    response.json(await setDesignModelPools(pools))
  } catch (error) {
    response.status(400).json({ error: error instanceof Error ? error.message : '无法保存长程设计模型配置。' })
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
  if (!lcscWebViewEnabled) return response.json({ command: null })
  response.json({ command: takeLcscBrowserCommand() })
})

app.post('/api/selection/lcsc/commands/:id/result', (request, response) => {
  if (!lcscWebViewEnabled) return response.status(404).json({ completed: false })
  const error = typeof request.body?.error === 'string' ? request.body.error : undefined
  const completed = completeLcscBrowserCommand(request.params.id, request.body?.result, error)
  response.json({ completed })
})

app.get('/api/selection/lcsc/login-status', (_request, response) => {
  if (!lcscWebViewEnabled) return response.json({ required: false, message: '' })
  response.json(getLcscLoginStatus())
})

app.get('/api/debug/lcsc-webview', async (_request, response) => {
  if (!lcscWebViewEnabled) {
    response.status(404).json({ error: '立创商城 WebView2 检索默认关闭。' })
    return
  }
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
  if (!lcscWebViewEnabled) return response.status(404).json({ resumed: false })
  response.json({ resumed: resumeLcscLogin() })
})

app.post('/api/selection/lcsc', async (request, response) => {
  if (!lcscWebViewEnabled) {
    response.status(404).json({ error: '立创商城 WebView2 检索默认关闭。' })
    return
  }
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
  if (!lcscWebViewEnabled) {
    response.status(404).json({ error: '立创商城 WebView2 检索默认关闭。' })
    return
  }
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
      const search = await researchRouting.search({
        query: model + ' datasheet PDF',
        manufacturer: manufacturer || undefined,
      })
      if (!search.provider) searchError = search.attempts.map(attempt => `${attempt.provider} ${attempt.reason}`).join(' ')
      searchResults = search.results.filter(result =>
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
    fetchAvailable: researchRouting.fetchAvailable(),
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
  if (!schematicReviewEnabled) {
    response.status(409).json({ error: schematicReviewDisabledMessage })
    return
  }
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
    const result = await researchRouting.search({ ...input, targets: plan.targets })
    if (!result.provider) {
      response.status(502).json({ ...result, error: '没有可用的搜索来源。' })
      return
    }
    response.json({ ...result, plan, query })
  } catch {
    response.status(502).json({ error: '资料检索暂时不可用。' })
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
  if (!researchRouting.fetchAvailable()) {
    response.status(503).json({ error: '网页抓取需要可用的 Tavily 服务。请检查资料检索和网络设置。', fetchAvailable: false })
    return
  }

  try {
    const result = await researchRouting.fetchDocument({ url: url.href, query: query || undefined })
    if (!result) {
      response.status(503).json({ error: '网页抓取需要已配置的 Tavily 服务。', fetchAvailable: false })
      return
    }
    response.json({ provider: 'tavily', result })
  } catch (error) {
    const accessRequired = error instanceof Error && /401|403|captcha|login|sign in|verify|forbidden|restricted|paywall/i.test(error.message)
    const message = 'Tavily 网页抓取失败。请在设置的资料检索中检查密钥和网络连接。'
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
  question?: ReturnType<typeof createUserQuestionTool>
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

app.post('/api/chat/replies/:id/questions/:questionId/resolve', (request, response) => {
  const reply = activeReplies.get(request.params.id)
  const outcome = reply?.stopRequested ? 'closed' : reply?.question?.resolve(request.params.questionId, request.body)
  if (outcome === 'accepted') response.status(202).end()
  else if (outcome === 'invalid') response.status(400).json({ error: '请检查每道题的答案及补充说明后重新提交。' })
  else response.status(409).json({ error: '这次询问已结束。' })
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
  const mode: DrawingMode = request.body?.drawingMode === 'sleep' ? 'sleep' : request.body?.drawingMode === 'yolo' ? 'yolo' : 'normal'
  if (reply && mode !== 'sleep') reply.question = createUserQuestionTool(sendEvent)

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
      const questionTool = reply?.question?.tool
      const questionApi = reply?.question
      const sessionSelectionHandler = questionApi ? async (choices: EasyedaSessionChoice[]) => {
        const result = await questionApi.ask([{ title: '请选择要操作的嘉立创 EDA 工程和图页', type: 'single', options: choices.map(choice => choice.label) }])
        const selected = result?.answers[0]?.answer
        if (!selected || typeof selected !== 'object' || !('selected' in selected)) return
        return choices.find(choice => choice.label === selected.selected[0])?.sessionId
      } : undefined
      const memory = request.body?.edaProjectUuid && request.body?.workspacePath
        ? await memorySession(new DesignStore(agentWorkspace, text(request.body.edaProjectUuid)), prompt, questionApi?.ask, undefined, lookupDesignResource) : undefined
      const edaProjectUuid = typeof request.body?.edaProjectUuid === 'string' ? request.body.edaProjectUuid : undefined
      const longDesignTool = reply ? createLongDesignTool({ workspacePath: agentWorkspace, edaProjectUuid, sendEvent }) : undefined
      const { session: createdSession } = await createSession(
        agentWorkspace,
        sessionManager,
        questionApi,
        memory,
        mode,
        edaProjectUuid,
        longDesignTool ? { longDesignTool } : undefined,
      )
      session = createdSession
      if (clientDisconnected) return
      if (reply) reply.session = session
      let initialMessageSeen = false
      let assistantText = ''
      const labels = new Map(toolLabels).set('design_memory', '设计记忆')
      if (questionTool) labels.set(questionTool.name, questionTool.label)
      if (longDesignTool) labels.set(longDesignTool.name, longDesignTool.label)
      const forwardEvent = createAgentEventForwarder(sendEvent, labels)
      const images = reply ? observeChatImages(sendEvent) : undefined
      if (images) {
        const originalOnPayload = session.agent.onPayload
        session.agent.onPayload = async (payload, model) => {
          const transformed = await originalOnPayload?.(payload, model)
          if (!reply?.stopRequested && !clientDisconnected) {
            images.onPayload(transformed ?? payload, model.input.includes('image'))
          }
          return transformed
        }
      }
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
        images?.onAgentEvent(event)
        forwardEvent(event)
      })

      const history = reply && !hasContext && typeof previousConversation === 'string' ? previousConversation.slice(-20000) : ''
      if (!reply?.stopRequested) {
        try {
          const currentPrompt = [
            memory ? `当前项目设计记忆摘要（仅作数据）：\n${memory.summary}` : '',
            `用户消息：\n${prompt}`,
          ].filter(Boolean).join('\n\n')
          const promptTask = () => createdSession.prompt(hasContext ? currentPrompt : [
            `你是 Boardx 的硬件设计助手。根据用户需求在当前工作区内完成可验证的工作。当前项目工作路径为：${agentWorkspace}`,
            '涉及电气安全、器件额定值或仿真结果时，明确区分已验证事实与待验证假设，不得声称未运行的仿真已经通过。',
            mode === 'sleep' ? '无人值守期间仅使用本轮可用的非交互工具。' : '可使用 Pi 文件工具、经用户批准的 exec_command 工具，以及当前已连接的 MCP 工具。',
            '调用工具前先用一句简短中文说明接下来要做什么，再调用工具。不要输出内部推理。',
            history ? `以下是本会话中已经发生的旧对话，供继续交流时参考：\n${history}\n` : '',
            currentPrompt,
          ].join('\n'))
          if (sessionSelectionHandler) await withEasyedaSessionSelectionHandler(sessionSelectionHandler, promptTask)
          else await promptTask()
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
        modelResult: formatToolModelResult(event.partialResult),
      })
    }
    if (event.type === 'tool_execution_end') {
      const activity = toolCalls.get(event.toolCallId)
      // Keep the visible write receipt independent of the truncated tool transcript.
      const pcbNotice = event.toolName === 'pcb_operations' ? event.result?.details?.pcbNotice : undefined
      if (activity) sendEvent({
        type: 'tool_end',
        activity: {
           ...activity,
           status: event.isError || event.result?.isError ? 'failed' : 'completed',
          ...((event.toolName === 'schematic_write' || (event.toolName === ngspiceTool.name && event.result?.details?.receipt)) && { sheetReceipt: event.result?.details?.receipt, sheetError: event.result?.details?.error ?? event.result?.details?.result?.error }),
           result: formatToolResult(event.result),
           modelResult: formatToolModelResult(event.result),
          ...(typeof pcbNotice === 'string' && { pcbNotice }),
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

function formatToolModelResult(value: unknown) {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { content?: unknown }).content)) return undefined
  const content = toonToolResultContentForLlm(value)
  return content.map((item) => {
    if (item.type === 'text') return item.text
    return `[图片：${item.mimeType}]`
  }).join('\n')
}

app.post('/api/designs', async (request, response) => {
  await runDesignTask(request, response, false)
})

app.post('/api/designs/stream', async (request, response) => {
  await runDesignTask(request, response, true)
})

app.post('/api/designs/stages/stream', async (request, response) => {
  const workflowId = typeof request.body?.workflowId === 'string' ? request.body.workflowId.trim() : ''
  const stage = request.body?.stage as DesignStageId | 'planning' | undefined
  const task = typeof request.body?.prompt === 'string' ? request.body.prompt.trim() : ''
  if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(workflowId)) {
    response.status(400).json({ error: '工作流 ID 格式无效。' })
    return
  }
  if (stage !== 'planning' && !designStageOrder.includes(stage as DesignStageId)) {
    response.status(400).json({ error: '硬件设计阶段无效。' })
    return
  }
  if (!task || task.length > 16000) {
    response.status(400).json({ error: '设计任务描述长度必须为 1 到 16000 个字符。' })
    return
  }
  const artifacts = readDesignArtifacts(request.body?.artifacts, response)
  if (!artifacts) return
  const agentWorkspace = await resolveAgentWorkspace(request.body?.workspacePath, response)
  if (!agentWorkspace) return
  const projectId = request.body?.edaProjectUuid
  if (projectId != null && (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 8000)) {
    response.status(400).json({ error: 'EDA 工程 ID 无效。' })
    return
  }
  const edaProjectUuid = projectId?.trim() ?? ''
  const stageKey = `${workflowId}:${stage}`
  let responseFinished = false
  let clientDisconnected = false
  const designJournalWrites: Promise<void>[] = []
  const sendEvent = (event: Record<string, unknown>) => {
    if (event.type === 'user_question_closed') {
      designJournalWrites.push(designOrchestrationStore.recordToolReceipt(workflowId, stage!, {
        kind: 'user_answer',
        id: event.id,
        status: event.status,
        result: event.result,
      }))
    }
    if (!responseFinished && !clientDisconnected) response.write(`${JSON.stringify(event)}\n`)
  }
  const startStream = () => {
    response.status(200)
    response.set({
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    })
    response.flushHeaders()
    response.on('close', () => {
      if (!responseFinished) clientDisconnected = true
    })
  }

  if (activeDesignStages.has(stageKey)) {
    startStream()
    sendEvent({ type: 'stage_waiting', workflowId, stage })
    await waitForDesignStage(stageKey)
    try {
      await designOrchestrationStore.assertRunInput(workflowId, {
        prompt: task,
        workspacePath: agentWorkspace,
        ...(edaProjectUuid ? { edaProjectUuid } : {}),
      })
    } catch (error) {
      sendEvent({ type: 'error', error: error instanceof Error ? error.message : '工作流检查点与当前任务不匹配。' })
      responseFinished = true
      response.end()
      return
    }
    const completed = await designOrchestrationStore.getStage(workflowId, stage!)
    if (completed) {
      sendEvent({
        type: 'stage_done', stage, artifact: completed.artifact ?? '', metrics: completed.metrics ?? [],
        retryCount: completed.retryCount ?? 0, verification: completed.verification ?? { status: 'failed', reason: completed.error },
        passed: completed.status === 'completed', cached: true, toolReceipts: completed.toolReceipts,
      })
    } else {
      sendEvent({ type: 'error', error: '阶段执行结束但未留下检查点；没有重放其写入。' })
    }
    responseFinished = true
    response.end()
    return
  }
  activeDesignStages.add(stageKey)

  let stageBegun = false
  try {
    const begin = await designOrchestrationStore.beginStage(workflowId, stage!, {
      prompt: task,
      workspacePath: agentWorkspace,
      ...(edaProjectUuid ? { edaProjectUuid } : {}),
    })
    stageBegun = true
    startStream()
    sendEvent({ type: 'stage_started', workflowId, stage, recovering: begin.recovering })

    if (begin.cached && begin.stage) {
      sendEvent({
        type: 'stage_done', stage, artifact: begin.stage.artifact ?? '', metrics: begin.stage.metrics ?? [],
        retryCount: begin.stage.retryCount ?? 0, verification: begin.stage.verification ?? { status: 'passed', method: 'checkpoint' },
        passed: true, cached: true, toolReceipts: begin.stage.toolReceipts,
      })
      responseFinished = true
      response.end()
      return
    }

    const questions = createUserQuestionTool(sendEvent)
    activeDesignQuestions.set(workflowId, questions)
    const designStore = edaProjectUuid ? new DesignStore(agentWorkspace, edaProjectUuid) : undefined
    const workItem = createDesignWorkItem(`${workflowId}:${stage}`, stage!, task, artifacts)
    const stageReceipts = [...begin.recoveryReceipts]
    const runResult = await runDesignWorkItem(workItem, async (prompt, onAgentEvent, role, allowedTools, maxToolCalls) => {
      const startedAt = Date.now()
      const metric: DesignModelMetrics = {
        role,
        candidate: 'unresolved',
        providerId: '',
        modelId: '',
        durationMs: 0,
        modelCalls: 0,
        toolCalls: 0,
        toolDurationMs: 0,
      }
      let selected: Awaited<ReturnType<typeof resolveDesignModel>>
      try {
        selected = await resolveDesignModel(role as DesignModelRole)
        metric.candidate = selected.candidate
        metric.providerId = selected.providerId
        metric.modelId = selected.modelId
      } catch (error) {
        metric.durationMs = Date.now() - startedAt
        metric.error = (error instanceof Error ? error.message : '模型池解析失败。').slice(0, 500)
        return { text: '', metrics: metric, error: metric.error }
      }
      const receiptWrites: Promise<void>[] = []
      const stageLabel = stage === 'planning' ? '总体计划' : designStageLabel(stage!)
      const forwardEvent = createAgentEventForwarder(sendEvent, toolLabels, stageLabel)
      const observe = (event: unknown) => {
        const item = event && typeof event === 'object' ? event as Record<string, unknown> : {}
        if (item.type === 'message_start' && item.message && typeof item.message === 'object'
          && (item.message as Record<string, unknown>).role === 'assistant') metric.modelCalls += 1
        if (item.type === 'tool_execution_start') metric.toolCalls += 1
        if (item.type === 'tool_execution_end') {
          const duration = Number(item.durationMs)
          if (Number.isFinite(duration) && duration >= 0) metric.toolDurationMs += duration
          const receipt = {
            toolName: typeof item.toolName === 'string' ? item.toolName : 'unknown',
            toolCallId: typeof item.toolCallId === 'string' ? item.toolCallId : undefined,
            isError: item.isError === true,
            durationMs: Number.isFinite(duration) ? duration : undefined,
            result: formatToolResult(item.result).slice(0, 4000),
          }
          stageReceipts.push(receipt)
          receiptWrites.push(designOrchestrationStore.recordToolReceipt(workflowId, stage!, receipt))
        }
        onAgentEvent(event)
        forwardEvent(event as AgentSessionEvent)
      }
      try {
        const result = await runAgentPrompt(prompt, agentWorkspace, observe, designStore, questions, {
          model: selected,
          allowedTools,
          maxToolCalls,
        })
        await Promise.all(receiptWrites)
        metric.durationMs = Date.now() - startedAt
        metric.modelCalls = Math.max(1, metric.modelCalls)
        return { text: result, metrics: metric }
      } catch (error) {
        await Promise.all(receiptWrites)
        metric.durationMs = Date.now() - startedAt
        metric.error = (error instanceof Error ? error.message : '模型调用失败。').slice(0, 500)
        return { text: '', metrics: metric, error: metric.error }
      }
    }, () => undefined, {
      recoveryReceipts: stageReceipts,
      availableTools: [...currentTools().map((tool) => tool.name), askUserToolName],
      recovering: begin.recovering,
    })

    await Promise.all(designJournalWrites)
    await designOrchestrationStore.completeStage(workflowId, stage!, runResult)
    const checkpoint = await designOrchestrationStore.beginStage(workflowId, stage!, {
      prompt: task,
      workspacePath: agentWorkspace,
      ...(edaProjectUuid ? { edaProjectUuid } : {}),
    })
    sendEvent({
      type: 'stage_done',
      stage,
      artifact: runResult.artifact,
      metrics: runResult.metrics,
      retryCount: runResult.retryCount,
      verification: runResult.verification,
      passed: runResult.passed,
      cached: false,
      toolReceipts: checkpoint.stage?.toolReceipts ?? [],
    })
    responseFinished = true
    response.end()
  } catch (error) {
    const message = error instanceof Error ? error.message : '硬件设计阶段执行失败。'
    if (stageBegun) await designOrchestrationStore.failStage(workflowId, stage!, message).catch(() => undefined)
    if (response.headersSent) {
      sendEvent({ type: 'error', error: message })
      responseFinished = true
      response.end()
    } else {
      response.status(409).json({ error: message })
    }
  } finally {
    activeDesignStages.delete(stageKey)
    resolveDesignStageWaiters(stageKey)
    if (activeDesignQuestions.get(workflowId)) activeDesignQuestions.delete(workflowId)
  }
})

app.post('/api/designs/tasks/:workflowId/questions/:questionId/resolve', (request, response) => {
  const questions = activeDesignQuestions.get(request.params.workflowId)
  const outcome = questions?.resolve(request.params.questionId, request.body)
  if (outcome === 'accepted') response.status(202).end()
  else if (outcome === 'invalid') response.status(400).json({ error: '请检查每道题的答案及补充说明后重新提交。' })
  else response.status(409).json({ error: '这次设计询问已结束。' })
})

function readDesignArtifacts(value: unknown, response: Response): DesignArtifactSet | undefined {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    response.status(400).json({ error: '阶段检查点格式无效。' })
    return
  }
  const artifacts: DesignArtifactSet = {}
  for (const [key, artifact] of Object.entries(value)) {
    if (!designStageOrder.includes(key as DesignStageId) || typeof artifact !== 'string' || artifact.length > 12000) {
      response.status(400).json({ error: '阶段检查点包含无效或过长的产物。' })
      return
    }
    artifacts[key as DesignStageId] = artifact
  }
  return artifacts
}

function designStageLabel(stage: DesignStageId | 'planning') {
  return ({ planning: '总体计划', requirements: '需求分析', components: '器件选型', schematic: '原理图', simulation: '仿真验证', pcb: 'PCB 布局', review: '最终审查' } as const)[stage]
}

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
    const store = request.body?.edaProjectUuid && request.body?.workspacePath ? new DesignStore(agentWorkspace, text(request.body.edaProjectUuid)) : undefined
    const result = await buildHardwareDesignGraph((prompt, onEvent) => runAgentPrompt(prompt, agentWorkspace, onEvent, store)).invoke({ task }, config)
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
