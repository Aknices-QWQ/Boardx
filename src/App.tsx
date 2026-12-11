import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { invoke } from '@tauri-apps/api/core'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  Activity,
  ArrowDownToLine,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  CircleHelp,
  Cpu,
  Code2,
  FileText,
  FlaskConical,
  Layers3,
  Link2,
  Microchip,
  MoreHorizontal,
  PanelLeft,
  Plus,
  FolderOpen,
  Search,
  Send,
  Settings2,
  ShieldCheck,
  Square,
  Unlink,
  Workflow,
  X,
  Zap,
} from 'lucide-react'
import './App.css'
import ResearchView from './ResearchView'
import ModelSettings from './ModelSettings'
import SchematicReview from './SchematicReview'
import { createEasyedaProject, getCurrentEasyedaProject, openEasyedaProject } from './easyeda-bridge'
import { createProject, createSession, readActiveProjectId, readActiveSessionId, readProjects, saveActiveProjectId, saveActiveSessionId, saveProjects, type BoardxProject, type ChatTimelineItem, type DesignSession, type DesignStages, type Run, type ToolActivity } from './project-store'
type CommandRequest = { id: string; program: string; args: string[]; cwd: string; workspacePath: string; timeoutMs: number; createdAt: number }
type CommandExecutionResult = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }
type ApprovalMode = 'manual' | 'auto_safe' | 'allow_all'
type TaskStreamEvent =
  | { type: 'started'; workspace: string }
  | { type: 'agent_ready' }
  | { type: 'inserted'; text: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_start'; activity: ToolActivity }
  | { type: 'tool_update'; id: string; result: string }
  | { type: 'tool_end'; activity: ToolActivity }
  | { type: 'done'; text: string; workspace: string; stopped?: boolean; stages?: DesignStages }
  | { type: 'error'; error: string }
type LiveTask = { text: string; activities: ToolActivity[]; timeline: ChatTimelineItem[] }
type QueuedMessage = { id: string; text: string }
type MessageQueue = { messages: QueuedMessage[]; paused: boolean }
type ChatReply = LiveTask & {
  id: string
  sessionId: string
  prompt: string
  connected: boolean
  ready: boolean
  stopRequested: boolean
  insertion?: string
}

const API_BASE = import.meta.env.VITE_AGENT_API ?? 'http://127.0.0.1:4180'
const TEMPORAL_API_BASE = import.meta.env.VITE_TEMPORAL_API ?? 'http://127.0.0.1:4181'
const fontScaleStorageKey = 'boardx-ui-font-scale'
const minimumFontScale = 80
const maximumFontScale = 150
const fontScaleStep = 5

const stages = [
  { label: '需求分析', detail: 'Pi Runtime', icon: Bot, state: 'ready' },
  { label: '器件选型', detail: '阶段 2', icon: Microchip, state: 'planned' },
  { label: '原理图', detail: '阶段 2', icon: Workflow, state: 'planned' },
  { label: '仿真验证', detail: '阶段 2', icon: FlaskConical, state: 'planned' },
  { label: 'PCB 布局', detail: '阶段 2', icon: Layers3, state: 'planned' },
]

const starterPrompts = [
  '为一个 5V 输入、3.3V 输出的 1A 降压电源整理设计约束和验证清单',
  '分析一个基于 ESP32-C3 的低功耗环境传感器节点架构',
  '生成 USB-C 供电输入级的器件选型要求与保护方案',
]

function App() {
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [queues, setQueues] = useState<Record<string, MessageQueue>>({})
  const queuesRef = useRef(queues)
  const [activeReply, setActiveReply] = useState<ChatReply | null>(null)
  const replyRef = useRef<ChatReply | null>(null)
  const [apiReady, setApiReady] = useState<boolean | null>(null)
  const [edaWindowLinked, setEdaWindowLinked] = useState<boolean | null>(null)
  const [projects, setProjects] = useState<BoardxProject[]>(readProjects)
  const [activeProjectId, setActiveProjectId] = useState(readActiveProjectId)
  const [activeSessionId, setActiveSessionId] = useState(readActiveSessionId)
  const [showProjectMenu, setShowProjectMenu] = useState(false)
  const [projectBusy, setProjectBusy] = useState(false)
  const [projectError, setProjectError] = useState('')
  const [activeView, setActiveView] = useState('工作台')
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [fontScale, setFontScale] = useState(readStoredFontScale)
  const [error, setError] = useState('')
  const [accessNotice, setAccessNotice] = useState('')
  const [lcscLoginMessage, setLcscLoginMessage] = useState('')
  const [lcscLoginBusy, setLcscLoginBusy] = useState(false)
  const [pendingCommands, setPendingCommands] = useState<CommandRequest[]>([])
  const [resolvingCommandId, setResolvingCommandId] = useState('')
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(readStoredApprovalMode)
  const resolvingCommandRef = useRef(false)
  const initialProjectOpenedRef = useRef(false)
  const chatMessagesRef = useRef<HTMLDivElement>(null)
  const activeProject = projects.find((project) => project.id === activeProjectId) ?? projects[0]
  const activeSession = activeProject?.sessions.find((session) => session.id === activeSessionId) ?? activeProject?.sessions[0]
  const runs = activeSession?.runs ?? []
  const prompt = activeSession ? drafts[activeSession.id] ?? '' : ''
  const queue = activeSession ? queues[activeSession.id] : undefined
  const liveReply = activeReply?.sessionId === activeSession?.id ? activeReply : null
  const otherReplyRunning = Boolean(activeReply && !liveReply)

  useLayoutEffect(() => {
    document.documentElement.style.setProperty('--ui-font-scale', String(fontScale / 100))
    try {
      window.localStorage.setItem(fontScaleStorageKey, String(fontScale))
    } catch {
      // Keep the current setting active for this session when local storage is unavailable.
    }
  }, [fontScale])

  useEffect(() => {
    try {
      saveProjects(projects)
      saveActiveProjectId(activeProject?.id ?? '')
      saveActiveSessionId(activeSession?.id ?? '')
    } catch {
      setProjectError('无法保存项目数据，请检查本地存储空间。')
    }
  }, [projects, activeProject?.id, activeSession?.id])

  useEffect(() => {
    const messages = chatMessagesRef.current
    if (messages) messages.scrollTop = messages.scrollHeight
  }, [activeSession?.id, runs.length, liveReply?.text, liveReply?.timeline.length, liveReply?.activities.length])

  useEffect(() => {
    if (!activeProject || initialProjectOpenedRef.current) return
    initialProjectOpenedRef.current = true
    void openBoardxProject(activeProject, true)
  }, [activeProject?.id])

  async function checkRuntime() {
    try {
      const response = await fetch(`${API_BASE}/health`)
      setApiReady(response.ok)
    } catch {
      setApiReady(false)
    }
  }

  async function setEdaWindowLink(enabled: boolean) {
    try {
      await invoke('set_eda_window_linked', { enabled })
    } catch (cause) {
      setProjectError(cause instanceof Error ? cause.message : '无法更改嘉立创EDA窗口联动状态。')
    }
  }

  useEffect(() => {
    void checkRuntime()
    const timer = window.setInterval(() => void checkRuntime(), 15000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    let unlisten: (() => void) | undefined
    let cancelled = false
    void listen<{ connected: boolean; error?: string }>('eda-window-link', (event) => {
      setEdaWindowLinked(event.payload.connected)
      if (event.payload.error) setProjectError(event.payload.error)
    }).then((dispose) => {
      if (cancelled) dispose()
      else unlisten = dispose
    })
    void invoke<boolean>('get_eda_window_link_status').then((connected) => {
      if (!cancelled) setEdaWindowLinked(connected)
    }).catch(() => undefined)
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [])

  useEffect(() => {
    let unlisten: (() => void) | undefined
    let cancelled = false
    void listen<{ ready: boolean; error?: string }>('pi-runtime-status', (event) => {
      setApiReady(event.payload.ready)
      if (event.payload.error) setProjectError(event.payload.error)
    }).then((dispose) => {
      if (cancelled) dispose()
      else unlisten = dispose
    })
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [])

  useEffect(() => {
    const activeWorkflows = projects.flatMap((project) => project.sessions.flatMap((session) => session.runs
      .filter((run) => run.mode === 'temporal' && run.workflowId && run.status !== 'completed')
      .map((run) => ({ projectId: project.id, sessionId: session.id, run }))))
    if (activeWorkflows.length === 0) return
    let active = true
    const timer = window.setInterval(async () => {
      const updates = await Promise.all(activeWorkflows.map(async ({ projectId, sessionId, run }) => {
        try {
          const [response, eventResponse] = await Promise.all([
            fetch(`${TEMPORAL_API_BASE}/workflows/${encodeURIComponent(run.workflowId!)}`),
            fetch(`${TEMPORAL_API_BASE}/workflows/${encodeURIComponent(run.workflowId!)}/events?after=${run.eventCursor ?? 0}`),
          ])
          if (!response.ok) return undefined
          const body = await response.json() as { status: string; result?: { text: string; stages: DesignStages } }
          const eventBody = eventResponse.ok ? await eventResponse.json() as { cursor: number; events: { cursor: number; event: TaskStreamEvent }[] } : undefined
          return { projectId, sessionId, id: run.id, status: body.status, result: body.result, eventBody }
        } catch {
          return undefined
        }
      }))
      if (!active) return
      const byId = new Map(updates.filter((update): update is NonNullable<typeof update> => Boolean(update)).map((update) => [`${update.projectId}:${update.sessionId}:${update.id}`, update]))
      setProjects((current) => current.map((project) => ({
        ...project,
        sessions: project.sessions.map((session) => ({
          ...session,
          runs: session.runs.map((run) => {
            const update = byId.get(`${project.id}:${session.id}:${run.id}`)
            if (!update) return run
            let result = run.result
            const activities = [...(run.activities ?? [])]
            for (const entry of update.eventBody?.events ?? []) {
              const event = entry.event
              if (event.type === 'text_delta') result += event.delta
              if (event.type === 'done') result = event.text
              if (event.type === 'tool_start' || event.type === 'tool_end') {
                const index = activities.findIndex((activity) => activity.id === event.activity.id)
                if (index === -1) activities.push(event.activity)
                else activities[index] = event.activity
              }
              if (event.type === 'tool_update') {
                const index = activities.findIndex((activity) => activity.id === event.id)
                if (index !== -1) activities[index] = { ...activities[index], result: event.result }
              }
            }
            return {
              ...run,
              status: update.status,
              result: update.result?.text ?? result,
              stages: update.result?.stages ?? run.stages,
              activities: activities.length ? activities : run.activities,
              eventCursor: update.eventBody?.cursor ?? run.eventCursor,
            }
          }),
        })),
      })))
    }, 700)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [projects])

  useEffect(() => {
    try {
      window.localStorage.setItem('forge-command-approval-mode', approvalMode)
    } catch {
      // Keep the current session preference when browser storage is unavailable.
    }
    void fetch(`${API_BASE}/api/commands/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approvalMode }),
    }).catch(() => undefined)
  }, [approvalMode])

  useEffect(() => {
    let active = true
    async function refreshPendingCommands() {
      try {
        const response = await fetch(`${API_BASE}/api/commands/pending`)
        if (!response.ok) return
        const body = await response.json() as { commands: (CommandRequest & { requiresApproval: boolean })[] }
        if (active) setPendingCommands(body.commands)
        const automaticCommand = body.commands.find((command) => !command.requiresApproval)
        if (active && automaticCommand) void resolveCommand(automaticCommand, true)
      } catch {
        if (active) setPendingCommands([])
      }
    }
    void refreshPendingCommands()
    const timer = window.setInterval(() => void refreshPendingCommands(), 900)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    let active = true
    let polling = false
    let timer = 0

    async function pollBrowserCommand() {
      if (!active || polling) return
      polling = true
      let delay = 300
      try {
        const response = await fetch(`${API_BASE}/api/selection/lcsc/commands`)
        if (response.ok) {
          const body = await response.json() as { command?: { id: string; method: string; params: Record<string, unknown> } | null }
          const command = body.command
          if (command) {
            delay = 0
            let result: unknown
            let commandError: string | undefined
            try {
              result = await invoke('execute_lcsc_browser_command', { method: command.method, params: command.params })
            } catch (cause) {
              commandError = cause instanceof Error ? cause.message : String(cause)
            }
            await fetch(`${API_BASE}/api/selection/lcsc/commands/${encodeURIComponent(command.id)}/result`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ result, error: commandError }),
            })
          }
        }
      } catch {
        delay = 900
      } finally {
        polling = false
        if (active) timer = window.setTimeout(() => void pollBrowserCommand(), delay)
      }
    }

    async function pollLoginStatus() {
      try {
        const response = await fetch(`${API_BASE}/api/selection/lcsc/login-status`)
        if (!response.ok) return
        const body = await response.json() as { required: boolean; message: string }
        if (active) setLcscLoginMessage(body.required ? body.message : '')
      } catch {
        if (active) setLcscLoginMessage('')
      }
    }

    void pollBrowserCommand()
    void pollLoginStatus()
    const statusTimer = window.setInterval(() => void pollLoginStatus(), 700)
    return () => {
      active = false
      window.clearTimeout(timer)
      window.clearInterval(statusTimer)
    }
  }, [])

  useEffect(() => {
    let unlisten: (() => void) | undefined
    let cancelled = false
    void listen<{ url: string }>('research-access-required', (event) => {
      let host = '资料平台'
      try {
        host = new URL(event.payload.url).hostname
      } catch {
        // Keep the generic platform label if the navigation URL is incomplete.
      }
      setAccessNotice(`${host} 要求登录或安全验证。请在 WebView2 窗口完成后返回继续。`)
    }).then((dispose) => {
      if (cancelled) dispose()
      else unlisten = dispose
    })
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [])

  function changeDraft(sessionId: string, update: (current: string) => string) {
    setDrafts((current) => ({ ...current, [sessionId]: update(current[sessionId] ?? '') }))
  }

  function changeQueue(sessionId: string, update: (current: MessageQueue) => MessageQueue) {
    const next = update(queuesRef.current[sessionId] ?? { messages: [], paused: false })
    queuesRef.current = { ...queuesRef.current, [sessionId]: next }
    setQueues(queuesRef.current)
  }

  function publishReply(reply: ChatReply) {
    setActiveReply({ ...reply, activities: [...reply.activities], timeline: reply.timeline.map((item) => ({ ...item })) })
  }

  function submitMessage(value = prompt) {
    const text = value.trim()
    if (!text || !activeProject || !activeSession) return
    const sessionId = activeSession.id
    const currentReply = replyRef.current
    if (currentReply && currentReply.sessionId !== sessionId) return
    if (text.length > 16000) {
      setError('消息不能超过 16000 个字符。')
      return
    }
    changeDraft(sessionId, (current) => current === value ? '' : current)
    setError('')
    const message = { id: crypto.randomUUID(), text }
    if (currentReply) {
      changeQueue(sessionId, (current) => ({
        messages: [...current.messages, message],
        paused: currentReply.stopRequested || (current.messages.length > 0 && current.paused),
      }))
    } else {
      void sendMessage(activeProject, activeSession, message)
    }
  }

  function sendNextQueued(project: BoardxProject, session: DesignSession) {
    const current = queuesRef.current[session.id]
    const message = current?.messages[0]
    if (!message || current.paused || replyRef.current) return
    changeQueue(session.id, (queue) => ({ ...queue, messages: queue.messages.slice(1) }))
    void sendMessage(project, session, message)
  }

  function resumeQueue() {
    if (!activeProject || !activeSession || replyRef.current) return
    changeQueue(activeSession.id, (current) => ({ ...current, paused: false }))
    sendNextQueued(activeProject, activeSession)
  }

  function stopCurrentReply() {
    const reply = replyRef.current
    if (!reply || reply.sessionId !== activeSession?.id || reply.stopRequested) return
    reply.stopRequested = true
    changeQueue(reply.sessionId, (current) => ({ ...current, paused: true }))
    publishReply(reply)
    if (reply.connected) void stopRuntimeReply(reply)
  }

  async function stopRuntimeReply(reply: ChatReply) {
    try {
      const response = await fetch(`${API_BASE}/api/chat/replies/${reply.id}/stop`, { method: 'POST' })
      if (!response.ok && response.status !== 404) throw new Error('停止请求失败，可以重试。')
    } catch (cause) {
      if (replyRef.current !== reply) return
      reply.stopRequested = false
      publishReply(reply)
      setError(cause instanceof Error ? cause.message : '停止请求失败，可以重试。')
    }
  }

  function restoreInsertion(reply: ChatReply) {
    const text = reply.insertion
    if (text === undefined) return
    reply.insertion = undefined
    changeDraft(reply.sessionId, (current) => current ? `${text}\n\n${current}` : text)
  }

  async function insertMessage() {
    const reply = replyRef.current
    const text = prompt.trim()
    if (!text || !reply?.ready || reply.sessionId !== activeSession?.id || reply.insertion || reply.stopRequested) return
    if (text.length > 16000) {
      setError('消息不能超过 16000 个字符。')
      return
    }
    reply.insertion = text
    changeDraft(reply.sessionId, () => '')
    publishReply(reply)
    setError('')
    try {
      const response = await fetch(`${API_BASE}/api/chat/replies/${reply.id}/insert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      })
      if (!response.ok) {
        const body = await response.json() as { error?: string }
        throw new Error(body.error ?? '插入消息失败。')
      }
    } catch (cause) {
      if (replyRef.current !== reply || reply.insertion !== text) return
      restoreInsertion(reply)
      publishReply(reply)
      setError(cause instanceof Error ? cause.message : '插入消息失败。')
    }
  }

  async function sendMessage(project: BoardxProject, session: DesignSession, message: QueuedMessage) {
    const reply: ChatReply = {
      id: message.id, sessionId: session.id, prompt: message.text,
      connected: false, ready: false, stopRequested: false,
      text: '', activities: [], timeline: [],
    }
    replyRef.current = reply
    publishReply(reply)
    setError('')

    let status: 'stopped' | 'failed' | undefined
    let workspacePath = project.workspacePath
    try {
      workspacePath ??= await invoke<string>('prepare_project_workspace', { projectName: project.name })
      if (!project.workspacePath) {
        setProjects((current) => current.map((item) => item.id === project.id ? { ...item, workspacePath } : item))
      }
      if (reply.stopRequested) {
        status = 'stopped'
      } else {
        const response = await fetch(`${API_BASE}/api/tasks/stream`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: reply.prompt, workspacePath, conversationId: session.id, replyId: reply.id,
            previousConversation: previousConversationText(session.runs),
          }),
        })
        const result = await consumeTaskStream(response, (event) => {
          if (event.type === 'started') {
            reply.connected = true
            if (reply.stopRequested) void stopRuntimeReply(reply)
          }
          if (event.type === 'agent_ready') reply.ready = true
          if (event.type === 'inserted') {
            reply.insertion = undefined
            reply.timeline.push({ type: 'user', content: event.text })
          }
          if (event.type === 'text_delta') {
            reply.text += event.delta
            const last = reply.timeline.at(-1)
            if (last?.type === 'text') last.content += event.delta
            else reply.timeline.push({ type: 'text', content: event.delta })
          }
          if (event.type === 'tool_start' || event.type === 'tool_end') {
            const index = reply.activities.findIndex((item) => item.id === event.activity.id)
            if (index === -1) {
              reply.activities.push(event.activity)
              reply.timeline.push({ type: 'activity', activityId: event.activity.id })
            } else reply.activities[index] = event.activity
          }
          if (event.type === 'tool_update') {
            const index = reply.activities.findIndex((item) => item.id === event.id)
            if (index !== -1) reply.activities[index] = { ...reply.activities[index], result: event.result }
          }
          publishReply(reply)
        })
        if (!reply.text && result.text) reply.timeline.push({ type: 'text', content: result.text })
        reply.text = result.text
        if (result.stopped) status = 'stopped'
        setApiReady(true)
      }
    } catch (cause) {
      status = 'failed'
      setError(cause instanceof Error ? cause.message : '无法连接 Pi Runtime。')
      if (!reply.connected) void checkRuntime()
    } finally {
      if (reply.insertion) {
        restoreInsertion(reply)
        if (!status) setError('这条消息未能插入，已放回输入框。')
      }
      const run: Run = {
        id: reply.id,
        prompt: reply.prompt,
        result: reply.text,
        time: new Date().toLocaleTimeString(),
        mode: 'single',
        status,
        activities: reply.activities.length ? reply.activities : undefined,
        timeline: reply.timeline.length ? reply.timeline : undefined,
      }
      setProjects((current) => current.map((item) => item.id === project.id ? {
        ...item,
        sessions: item.sessions.map((chat) => chat.id === session.id ? {
          ...chat,
          title: chat.runs.length === 0 && chat.title === '新会话' ? message.text.slice(0, 48) : chat.title,
          updatedAt: Date.now(),
          runs: [run, ...chat.runs],
        } : chat),
      } : item))
      replyRef.current = null
      setActiveReply(null)
      if (status) changeQueue(session.id, (current) => ({ ...current, paused: current.messages.length > 0 }))
      else sendNextQueued({ ...project, workspacePath }, { ...session, runs: [run, ...session.runs] })
    }
  }

  async function openLcscLogin() {
    setLcscLoginBusy(true)
    try {
      await invoke('open_lcsc_login')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法打开立创商城登录页面。')
    } finally {
      setLcscLoginBusy(false)
    }
  }

  async function resumeLcscTask() {
    setLcscLoginBusy(true)
    try {
      const response = await fetch(`${API_BASE}/api/selection/lcsc/resume-login`, { method: 'POST' })
      const body = await response.json() as { resumed: boolean }
      if (!body.resumed) throw new Error('当前没有等待登录的立创商城任务。')
      setLcscLoginMessage('')
      await invoke('hide_lcsc_login')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法继续立创商城筛选任务。')
    } finally {
      setLcscLoginBusy(false)
    }
  }

  async function openBoardxProject(project: BoardxProject, confirmSwitch: boolean) {
    setProjectError('')
    let projectToOpen = project
    try {
      const workspacePath = projectToOpen.workspacePath
        ? await invoke<string>('ensure_project_workspace', { path: projectToOpen.workspacePath })
        : await invoke<string>('prepare_project_workspace', { projectName: projectToOpen.name })
      if (workspacePath !== projectToOpen.workspacePath) {
        projectToOpen = { ...projectToOpen, workspacePath }
        setProjects((current) => current.map((item) => item.id === projectToOpen.id ? projectToOpen : item))
      }
    } catch (cause) {
      setProjectError(cause instanceof Error ? cause.message : '无法准备 AI 工作路径。')
      return
    }
    if (projectToOpen.edaProjectUuid) {
      try {
        const current = await getCurrentEasyedaProject()
        if (current.uuid !== projectToOpen.edaProjectUuid) {
          if (confirmSwitch && !window.confirm('切换嘉立创EDA工程可能丢失当前未保存的修改。是否继续？')) return
          await openEasyedaProject(projectToOpen.edaProjectUuid)
        }
      } catch (cause) {
        setProjectError(cause instanceof Error ? cause.message : '无法打开关联的嘉立创EDA工程。')
      }
    }
    setActiveProjectId(projectToOpen.id)
    setActiveSessionId(projectToOpen.sessions[0]?.id ?? '')
    setShowProjectMenu(false)
  }

  async function changeProjectWorkspace() {
    if (!activeProject) return
    const currentPath = activeProject.workspacePath ?? ''
    const requestedPath = window.prompt('设置此项目的 AI 工作路径', currentPath)?.trim()
    if (!requestedPath || requestedPath === currentPath) return
    const shouldMoveFiles = window.confirm('是否将当前 AI 工作路径中的项目文件移动到新路径？')
    if (!shouldMoveFiles && !window.confirm('保留项目文件在原位置，并只更新 AI 工作路径设置？')) return
    setProjectBusy(true)
    setProjectError('')
    try {
      const workspacePath = shouldMoveFiles
        ? await invoke<string>('move_project_workspace', { source: currentPath, destination: requestedPath })
        : await invoke<string>('ensure_project_workspace', { path: requestedPath })
      setProjects((current) => current.map((project) => project.id === activeProject.id ? { ...project, workspacePath } : project))
      setShowProjectMenu(false)
    } catch (cause) {
      setProjectError(cause instanceof Error ? cause.message : '无法更新 AI 工作路径。')
    } finally {
      setProjectBusy(false)
    }
  }

  async function addProjectFromCurrentEasyeda() {
    setProjectBusy(true)
    setProjectError('')
    try {
      const edaProject = await getCurrentEasyedaProject()
      const existingProject = projects.find((project) => project.edaProjectUuid === edaProject.uuid)
      if (existingProject) {
        await openBoardxProject(existingProject, false)
        return
      }
      const name = window.prompt('为这个 Boardx 项目命名', edaProject.name)?.trim()
      if (!name) return
      const workspacePath = await invoke<string>('prepare_project_workspace', { projectName: name })
      const project = createProject(name, edaProject.uuid, workspacePath)
      setProjects((current) => [project, ...current])
      setActiveProjectId(project.id)
      setActiveSessionId('')
      setShowProjectMenu(false)
    } catch (cause) {
      setProjectError(cause instanceof Error ? cause.message : '无法读取当前嘉立创EDA工程。')
    } finally {
      setProjectBusy(false)
    }
  }

  async function createProjectFromBoardx() {
    const name = window.prompt('输入 Boardx 项目名称')?.trim()
    if (!name) return
    if (!window.confirm('嘉立创EDA将创建同名工程并切换到新工程。当前未保存的修改可能丢失，是否继续？')) return
    setProjectBusy(true)
    setProjectError('')
    try {
      const workspacePath = await invoke<string>('prepare_project_workspace', { projectName: name })
      const edaProjectUuid = await createEasyedaProject(name)
      const project = createProject(name, edaProjectUuid, workspacePath)
      setProjects((current) => [project, ...current])
      setActiveProjectId(project.id)
      setActiveSessionId('')
      setShowProjectMenu(false)
      try {
        await openEasyedaProject(edaProjectUuid)
      } catch (cause) {
        setProjectError(`Boardx 项目和嘉立创EDA工程已创建并关联，但无法打开工程：${cause instanceof Error ? cause.message : '未知错误'}`)
      }
    } catch (cause) {
      setProjectError(cause instanceof Error ? cause.message : '无法在嘉立创EDA创建工程。')
    } finally {
      setProjectBusy(false)
    }
  }

  function addSession() {
    if (!activeProject) return
    const session = createSession()
    setProjects((current) => current.map((project) => project.id === activeProject.id ? { ...project, sessions: [session, ...project.sessions] } : project))
    setActiveSessionId(session.id)
  }

  async function approveWorkflow(run: Run) {
    if (!run.workflowId) return
    try {
      const response = await fetch(`${TEMPORAL_API_BASE}/workflows/${encodeURIComponent(run.workflowId)}/approve`, { method: 'POST' })
      if (!response.ok) throw new Error('Temporal 无法接受批准信号。')
      if (!activeProject || !activeSession) return
      setProjects((current) => current.map((project) => project.id !== activeProject.id ? project : {
        ...project,
        sessions: project.sessions.map((session) => session.id !== activeSession.id ? session : {
          ...session,
          runs: session.runs.map((item) => item.id === run.id ? { ...item, status: 'approval_sent' } : item),
        }),
      }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '批准信号发送失败。')
    }
  }

  async function resolveCommand(command: CommandRequest, approve: boolean) {
    if (resolvingCommandRef.current) return
    resolvingCommandRef.current = true
    setResolvingCommandId(command.id)
    let result: CommandExecutionResult | undefined
    if (approve) {
      try {
        result = await invoke<CommandExecutionResult>('execute_approved_command', {
          program: command.program,
          args: command.args,
          cwd: command.cwd,
          workspacePath: command.workspacePath,
          timeoutMs: command.timeoutMs,
        })
      } catch (cause) {
        result = {
          exitCode: null,
          stdout: '',
          stderr: cause instanceof Error ? cause.message : '命令执行失败。',
          timedOut: false,
        }
      }
    }
    try {
      const response = await fetch(`${API_BASE}/api/commands/${encodeURIComponent(command.id)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(approve ? { decision: 'approve', result } : { decision: 'deny' }),
      })
      if (!response.ok) throw new Error('无法将审批结果返回给 Agent。')
      setPendingCommands((current) => current.filter((item) => item.id !== command.id))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '审批结果提交失败。')
    } finally {
      resolvingCommandRef.current = false
      setResolvingCommandId('')
    }
  }

  return (
    <div className="app-shell ide-shell">
      <aside className="activity-bar" aria-label="工作台导航">
        <div className="activity-brand"><div className="brand-mark"><Cpu size={18} strokeWidth={2.2} /></div></div>
        <nav className="activity-nav">
          {[
            { name: '工作台', icon: Activity },
            { name: '资料检索', icon: Search },
            { name: '设计任务', icon: FileText },
            { name: '设计流程', icon: Workflow },
            { name: '原理图 Review', icon: Workflow },
          ].map(({ name, icon: Icon }) => <button key={name} className={`activity-button ${activeView === name ? 'selected' : ''}`} title={name} aria-label={name} onClick={() => setActiveView(name)}><Icon size={20} /></button>)}
        </nav>
        <nav className="activity-nav activity-nav-bottom" aria-label="设置">
          <button className={`activity-button ${activeView === '模型服务' ? 'selected' : ''}`} title="AI 模型服务" aria-label="AI 模型服务" onClick={() => setActiveView('模型服务')}><Cpu size={19} /></button>
          <button className={`activity-button ${activeView === '设置' ? 'selected' : ''}`} title="设置" aria-label="设置" onClick={() => setActiveView('设置')}><Settings2 size={19} /></button>
        </nav>
      </aside>

      <aside id="workspace-sidebar" className={`sidebar ${sidebarOpen ? '' : 'collapsed'}`}>
        <div className="sidebar-heading">
          <div><span>工作区</span><strong>{activeView === '模型服务' ? '模型服务' : activeView}</strong></div>
          <button className="icon-button sidebar-menu" title="更多工作区选项" aria-label="更多工作区选项"><MoreHorizontal size={18} /></button>
        </div>

        <div className="project-menu-wrap">
          <button className="project-picker" onClick={() => setShowProjectMenu((current) => !current)} aria-expanded={showProjectMenu}>
            <div className="project-icon"><Zap size={15} fill="currentColor" /></div>
            <div className="project-copy"><strong>{activeProject?.name ?? '选择项目'}</strong><span title={activeProject?.workspacePath ?? ''}>{activeProject?.workspacePath ?? 'AI 工作路径尚未设置'}</span></div>
            <ChevronDown size={15} className="muted-icon" />
          </button>
          {showProjectMenu && <div className="project-menu" role="menu">
            {projects.map((project) => <button key={project.id} className={`project-menu-item ${project.id === activeProject?.id ? 'selected' : ''}`} role="menuitem" disabled={projectBusy} onClick={() => void openBoardxProject(project, true)}>
              <FolderOpen size={15} /><span>{project.name}</span><small>{project.sessions.length} 个会话</small>
            </button>)}
            {projects.length === 0 && <div className="project-menu-empty">还没有项目</div>}
            {activeProject && <button className="project-menu-link" disabled={projectBusy} onClick={() => void changeProjectWorkspace()}><FolderOpen size={14} />设置 AI 工作路径</button>}
            <button className="project-menu-create" disabled={projectBusy} onClick={() => void createProjectFromBoardx()}><Plus size={15} />{projectBusy ? '正在创建工程…' : '在 Boardx 新建同名嘉立创EDA工程'}</button>
            <button className="project-menu-link" disabled={projectBusy} onClick={() => void addProjectFromCurrentEasyeda()}><FolderOpen size={14} />关联当前嘉立创EDA工程</button>
          </div>}
        </div>

        {activeProject && <section className="session-sidebar" aria-label="项目会话">
          <div className="session-sidebar-heading"><span>会话</span><button className="icon-button session-add-button" title="新建会话" aria-label="新建会话" onClick={addSession}><Plus size={15} /></button></div>
          {activeProject.sessions.map((session) => <button key={session.id} className={`session-nav-item ${session.id === activeSession?.id ? 'selected' : ''}`} onClick={() => { setActiveSessionId(session.id); setActiveView('工作台') }}>
            <FileText size={14} /><span>{session.title}</span>
          </button>)}
          {activeProject.sessions.length === 0 && <p className="session-sidebar-empty">新建会话以开始设计</p>}
        </section>}

        <div className="nav-label agents-label">运行时</div>
        <div className="runtime-card">
          <div className="runtime-icon"><Bot size={16} /></div>
          <div className="runtime-copy"><strong>Pi Runtime</strong><span>独立任务执行</span></div>
          <span className={`status-dot ${apiReady ? 'online' : ''}`} />
        </div>
        <div className="stage-list">
          {stages.map(({ label, detail, icon: Icon, state }, index) => (
            <div className="stage-row" key={label}>
              <div className={`stage-marker ${state}`}>
                {state === 'ready' ? <Check size={11} /> : <Icon size={13} />}
              </div>
              <span className="stage-label">{label}</span>
              <span className="stage-detail">{detail}</span>
              {index < stages.length - 1 && <span className="stage-connector" />}
            </div>
          ))}
        </div>

        <div className="sidebar-bottom">
          <div className="safety-note"><ShieldCheck size={15} /><span>本地执行 · 任务目录受限</span></div>
          <button className="nav-item"><CircleHelp size={17} /><span>文档与支持</span><ArrowUpRight size={13} className="external-icon" /></button>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="breadcrumbs"><Code2 size={14} /><span>{activeProject?.name ?? 'Boardx'}</span><span className="crumb-slash">/</span><strong>{activeView === '模型服务' ? 'AI 模型服务' : activeView}</strong></div>
          <div className="topbar-actions">
            <button className="icon-button sidebar-toggle" title={sidebarOpen ? '收起工作区侧栏' : '展开工作区侧栏'} aria-label={sidebarOpen ? '收起工作区侧栏' : '展开工作区侧栏'} aria-expanded={sidebarOpen} aria-controls="workspace-sidebar" onClick={() => setSidebarOpen((open) => !open)}><PanelLeft size={17} /></button>
            <div className="runtime-health"><span className={`status-dot ${apiReady ? 'online' : ''}`} />{apiReady ? 'Pi 已连接' : 'Pi 未连接'}</div>
            <button className="icon-button" title="命令执行设置" aria-label="命令执行设置" onClick={() => setActiveView('设置')}><Settings2 size={17} /></button>
            <button className="icon-button" title="导出工作区" aria-label="导出工作区"><ArrowDownToLine size={17} /></button>
            <button className="avatar" title="本地用户">A</button>
          </div>
        </header>

        <div className="editor-tabstrip"><div className="editor-tab active"><span className="editor-tab-mark" />{activeView === '模型服务' ? '模型服务' : activeView}</div><span className="editor-tab-project">{activeProject?.name ?? 'Boardx'}</span></div>

        <div className="workspace-content">
          {lcscLoginMessage && <div className="lcsc-login-notice" role="status"><ShieldCheck size={15} /><span>{lcscLoginMessage}筛选任务已暂停，登录后可继续。</span><button className="text-button" disabled={lcscLoginBusy} onClick={() => void openLcscLogin()}>{lcscLoginBusy ? '正在打开…' : '打开登录页面'}</button><button className="new-project-button" disabled={lcscLoginBusy} onClick={() => void resumeLcscTask()}>{lcscLoginBusy ? '请稍候…' : '我已登录，继续'}</button></div>}
          {accessNotice && <div className="access-notice" role="status"><ShieldCheck size={15} /><span>{accessNotice}</span><button className="icon-button" title="关闭提示" aria-label="关闭提示" onClick={() => setAccessNotice('')}><X size={15} /></button></div>}
          {projectError && <div className="error-banner project-error" role="status"><span>{projectError}</span><button className="icon-button" title="关闭提示" aria-label="关闭提示" onClick={() => setProjectError('')}><X size={15} /></button></div>}
          {pendingCommands.length > 0 && <section className="command-approval-list" aria-label="待审批的命令">
            {pendingCommands.map((command) => <article className="command-approval" key={command.id}>
              <div className="command-approval-heading"><ShieldCheck size={16} /><strong>Agent 请求执行命令</strong><span>{Math.ceil(command.timeoutMs / 1000)} 秒超时</span></div>
              <code className="command-line">{command.program}{command.args.map((arg) => ` ${JSON.stringify(arg)}`).join('')}</code>
              <div className="command-cwd">工作目录：{command.cwd}</div>
              <div className="command-actions">
                <button className="command-deny" disabled={Boolean(resolvingCommandId)} onClick={() => void resolveCommand(command, false)}><X size={14} />拒绝</button>
                <button className="command-approve" disabled={Boolean(resolvingCommandId)} onClick={() => void resolveCommand(command, true)}>{resolvingCommandId === command.id ? <span className="spinner" /> : <Check size={14} />}批准并运行</button>
              </div>
            </article>)}
          </section>}
          {activeView === '原理图 Review' ? <SchematicReview apiBase={API_BASE} /> : activeView === '资料检索' ? <ResearchView apiBase={API_BASE} /> : activeView === '模型服务' ? <ModelSettings apiBase={API_BASE} /> : activeView === '设置' ? <CommandSettings approvalMode={approvalMode} onChange={setApprovalMode} fontScale={fontScale} onFontScaleChange={setFontScale} /> : !activeProject ? <section className="project-empty-state">
            <div className="empty-icon"><FolderOpen size={18} /></div>
            <h2>先添加一个设计项目</h2>
            <p>新工程会创建在嘉立创EDA个人空间，不包含 SCH 或 PCB 文档。</p>
            <div className="project-empty-actions">
              <button className="new-project-button" disabled={projectBusy} onClick={() => void createProjectFromBoardx()}><Plus size={16} />{projectBusy ? '正在创建工程…' : '新建同名工程'}</button>
              <button className="text-button" disabled={projectBusy} onClick={() => void addProjectFromCurrentEasyeda()}><FolderOpen size={14} />关联当前工程</button>
            </div>
          </section> : <section className="chat-layout" aria-label="会话对话">
            <header className="chat-header">
              <div className="chat-heading-copy"><span>{activeProject.name}</span><h1>{activeSession?.title ?? '选择一个会话'}</h1></div>
              <button className="ide-action-button chat-new-session" onClick={addSession}><Plus size={14} />新建会话</button>
            </header>

            {activeSession && <details className="chat-session-info">
              <summary><span>会话信息</span><span className="chat-info-summary">需求分析 · Pi Runtime · 01 / 05 阶段就绪</span><ChevronDown size={14} /></summary>
              <div className="chat-info-content">
                <div className="chat-info-grid">
                  <div><span>项目</span><strong>{activeProject.name}</strong></div>
                  <div><span>当前阶段</span><strong>需求分析</strong></div>
                  <div><span>执行引擎</span><strong>Pi Agent</strong></div>
                </div>
                <div className="chat-pipeline" aria-label="设计流程">
                  {stages.map(({ label, state }, index) => <span className={state === 'ready' ? 'ready' : ''} key={label}><i>{state === 'ready' ? <Check size={10} /> : index + 1}</i>{label}</span>)}
                </div>
              </div>
            </details>}

            <div className="chat-messages" ref={chatMessagesRef} aria-live="polite">
              {!activeSession && <div className="chat-empty-state"><FileText size={25} /><h2>先创建一个会话</h2><p>会话会保存在当前项目中。</p><button className="new-project-button" onClick={addSession}><Plus size={14} />新建会话</button></div>}
              {activeSession && runs.length === 0 && !liveReply && <div className="chat-empty-state"><div className="chat-empty-icon"><Bot size={20} /></div><h2>开始设计对话</h2><p>描述电路目标、约束或需要解决的问题。</p><div className="chat-suggestions">{starterPrompts.map((item) => <button key={item} onClick={() => submitMessage(item)} disabled={otherReplyRunning}>{item}<ArrowUpRight size={13} /></button>)}</div></div>}
              {[...runs].reverse().map((run) => <article className="chat-exchange" key={run.id}>
                <div className="chat-user-message">{run.prompt}</div>
                <div className="chat-assistant-message">
                  <div className="chat-assistant-heading"><span className="chat-agent-icon"><Bot size={14} /></span><strong>Boardx</strong>{run.status === 'stopped' && <span className="chat-reply-status">已停止</span>}{run.status === 'failed' && <span className="chat-reply-status">回复失败</span>}<time>{run.time}</time></div>
                  {run.timeline?.length ? <ToolTimeline timeline={run.timeline} activities={run.activities ?? []} /> : <>
                    <div className="chat-response markdown-body"><ReactMarkdown remarkPlugins={[remarkGfm]}>{run.result}</ReactMarkdown></div>
                    {run.activities && <ToolActivityList activities={run.activities} />}
                  </>}
                  {run.mode !== 'single' && <details className="chat-run-details">
                    <summary><span>任务详情</span><span>{runModeLabel(run.mode)}{run.status ? ` · ${workflowStatusLabel(run.status)}` : ''}</span><ChevronDown size={13} /></summary>
                    <div className="chat-run-detail-content">
                      <div className="chat-run-meta"><span>执行模式 <strong>{runModeLabel(run.mode)}</strong></span><span>时间 <strong>{run.time}</strong></span>{run.workflowId && <span>工作流 <strong>{run.workflowId}</strong></span>}</div>
                      {run.stages && <div className="chat-stage-results">{Object.entries(run.stages).map(([stage, value]) => <section key={stage}><strong>{stageLabel(stage)}</strong><p>{value}</p></section>)}</div>}
                      {run.mode === 'temporal' && run.status === 'awaiting_approval' && <button className="approve-design-button" onClick={() => void approveWorkflow(run)}><Check size={13} />批准设计结果</button>}
                    </div>
                  </details>}
                </div>
              </article>)}
              {liveReply && <article className="chat-exchange">
                <div className="chat-user-message">{liveReply.prompt}</div>
                <div className="chat-assistant-message">
                  <div className="chat-assistant-heading"><span className="chat-agent-icon"><Bot size={14} /></span><strong>Boardx</strong><span className="chat-thinking"><i />{liveReply.stopRequested ? '正在停止' : lcscLoginMessage ? '等待立创商城登录' : '正在回复'}</span></div>
                  {liveReply.timeline.length > 0 && <ToolTimeline timeline={liveReply.timeline} activities={liveReply.activities} live />}
                  {lcscLoginMessage && <div className="chat-login-prompt" role="status"><strong>请登录立创商城</strong><p>{lcscLoginMessage}当前任务会在登录后继续。</p><div><button className="text-button" disabled={lcscLoginBusy} onClick={() => void openLcscLogin()}>{lcscLoginBusy ? '正在打开…' : '打开登录页面'}</button><button className="new-project-button" disabled={lcscLoginBusy} onClick={() => void resumeLcscTask()}>{lcscLoginBusy ? '请稍候…' : '我已登录，继续'}</button></div></div>}
                </div>
              </article>}
              {error && <div className="chat-error" role="alert">{error}</div>}
            </div>

            {activeSession && <form className="chat-composer" onSubmit={(event) => { event.preventDefault(); submitMessage() }}>
              {queue && queue.messages.length > 0 && <section className="chat-queue" aria-label="消息队列">
                <div className="chat-queue-heading"><span>{queue.paused ? '队列已暂停' : '待发送消息'} · {queue.messages.length}</span>{queue.paused && <button className="chat-composer-action" type="button" disabled={Boolean(activeReply)} onClick={resumeQueue}>继续队列</button>}</div>
                <ol>{queue.messages.map((message) => <li key={message.id}><span title={message.text}>{message.text}</span><button className="chat-composer-action" type="button" onClick={() => changeQueue(activeSession.id, (current) => ({ ...current, messages: current.messages.filter((item) => item.id !== message.id) }))}>撤回</button></li>)}</ol>
              </section>}
              <textarea value={prompt} onChange={(event) => changeDraft(activeSession.id, () => event.target.value)} onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  submitMessage()
                }
              }} placeholder="给 Boardx 发送消息…" aria-label="发送给 Boardx 的消息" rows={2} />
              <div className="chat-composer-footer">
                <span role="status">{otherReplyRunning ? '另一个会话正在回复' : liveReply?.insertion ? '等待插入当前回复' : liveReply ? 'Ctrl+Enter 排队' : 'Ctrl+Enter 发送'}</span>
                <div className="chat-composer-actions">
                  {liveReply && <>
                    <button className="chat-composer-action" type="button" disabled={liveReply.stopRequested} onClick={stopCurrentReply}><Square size={11} />停止</button>
                    <button className="chat-composer-action" type="button" disabled={!prompt.trim() || !liveReply.ready || liveReply.stopRequested || Boolean(liveReply.insertion)} onClick={() => void insertMessage()}>插入</button>
                  </>}
                  <button className="send-button" type="submit" disabled={!prompt.trim() || otherReplyRunning}><Send size={14} />{liveReply ? '排队' : '发送'}</button>
                </div>
              </div>
            </form>}
          </section>}
        </div>
        <footer className="ide-status-bar"><span><i className={`status-dot ${apiReady ? 'online' : ''}`} />{apiReady ? 'Pi Runtime 已连接' : 'Pi Runtime 未连接'}</span><span>{activeProject?.name ?? '未选择项目'}</span><button className="ide-status-link-button" type="button" aria-pressed={edaWindowLinked === true} aria-label={edaWindowLinked ? '停止窗口联动' : '开启窗口联动'} title={edaWindowLinked ? '停止窗口联动' : '开启窗口联动'} disabled={edaWindowLinked === null} onClick={() => void setEdaWindowLink(!edaWindowLinked)}>{edaWindowLinked ? <Unlink size={12} /> : <Link2 size={12} />}{edaWindowLinked === null ? '嘉立创EDA连接中' : edaWindowLinked ? '停止窗口联动' : '开启窗口联动'}</button><span>{runs.length} 项会话记录</span></footer>
      </main>
    </div>
  )
}

export default App

function previousConversationText(runs: Run[]) {
  const sections: string[] = []
  let length = 0
  for (const run of runs) {
    const lines = [`用户：${run.prompt}`]
    if (run.timeline?.length) {
      for (const item of run.timeline) {
        if (item.type === 'user') lines.push(`用户：${item.content}`)
        if (item.type === 'text') lines.push(`Boardx：${item.content}`)
      }
    } else if (run.result) lines.push(`Boardx：${run.result}`)
    const section = lines.join('\n')
    sections.push(section)
    length += section.length + 2
    if (length >= 20000) break
  }
  return sections.reverse().join('\n\n').slice(-20000)
}

async function consumeTaskStream(response: Response, onEvent: (event: TaskStreamEvent) => void) {
  if (!response.ok) {
    const body = await response.json() as { error?: string }
    throw new Error(body.error ?? '任务执行失败')
  }
  if (!response.body) throw new Error('Pi Runtime 没有返回任务事件流。')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let result: Extract<TaskStreamEvent, { type: 'done' }> | undefined

  function handleLine(line: string) {
    if (!line.trim()) return
    const event = JSON.parse(line) as TaskStreamEvent
    if (event.type === 'error') throw new Error(event.error)
    if (event.type === 'done') result = event
    onEvent(event)
  }

  try {
    while (true) {
      const chunk = await reader.read()
      buffer += decoder.decode(chunk.value, { stream: !chunk.done })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) handleLine(line)
      if (chunk.done) break
    }
    if (buffer.trim()) handleLine(buffer)
  } finally {
    reader.releaseLock()
  }

  if (!result) throw new Error('Pi Runtime 事件流意外结束。')
  return result
}

function ToolActivityList({ activities, live = false }: { activities: ToolActivity[]; live?: boolean }) {
  return <div className="chat-tool-list" aria-label="工具调用记录">
    {activities.map((activity) => <ToolActivityCard activity={activity} live={live} key={activity.id} />)}
  </div>
}

function ToolTimeline({ timeline, activities, live = false }: { timeline: ChatTimelineItem[]; activities: ToolActivity[]; live?: boolean }) {
  const activitiesById = new Map(activities.map((activity) => [activity.id, activity]))
  return <div className="chat-timeline" aria-label="助手回复和工具调用">
    {timeline.map((item, index) => {
      if (item.type === 'text') {
        return item.content ? <div className="chat-response markdown-body" key={`text-${index}`}><ReactMarkdown remarkPlugins={[remarkGfm]}>{item.content}</ReactMarkdown></div> : null
      }
      if (item.type === 'user') return <div className="chat-user-message chat-inserted-message" key={`user-${index}`}>{item.content}</div>
      const activity = activitiesById.get(item.activityId)
      return activity ? <div className="chat-tool-list" key={`activity-${item.activityId}`}><ToolActivityCard activity={activity} live={live} /></div> : null
    })}
  </div>
}

function ToolActivityCard({ activity, live }: { activity: ToolActivity; live: boolean }) {
  const lcscResult = parseLcscCatalogResult(activity.result)
  return <details className="chat-tool-call">
    <summary>
      <span className={`chat-tool-status ${activity.status}`} />
      <strong>{activity.kind === 'command' ? '命令' : '工具'} · {activity.name}</strong>
      <span className="chat-tool-summary">{activity.summary}</span>
      <span className="chat-tool-state">{toolStatusLabel(activity.status, live)}</span>
      <ChevronDown size={13} />
    </summary>
    <div className="chat-tool-detail">
      <div><span>输入参数</span><pre>{formatActivityValue(activity.args)}</pre></div>
      {lcscResult && <LcscCatalogResult result={lcscResult} />}
      {activity.result && !lcscResult && <div><span>{activity.status === 'running' ? '当前输出' : '执行结果'}</span><pre>{activity.result}</pre></div>}
      {activity.durationMs !== undefined && <span className="chat-tool-duration">耗时 {(activity.durationMs / 1000).toFixed(2)} 秒</span>}
    </div>
  </details>
}

type LcscComponent = {
  model: string
  url: string
  attributes: Record<string, string>
  description: string
  stock: string
  priceTiers: Array<{ quantity: string; price: string }>
  datasheetLinks: Array<{ title: string; url: string; hostname: string }>
}

type LcscCatalogResult = {
  category?: { name?: string }
  page?: { summary?: string; components?: LcscComponent[] }
}

function parseLcscCatalogResult(value?: string, depth = 0): LcscCatalogResult | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as LcscCatalogResult & {
      details?: unknown
      content?: Array<{ text?: unknown }>
    }
    if (!Array.isArray(parsed.page?.components)) {
      if (depth >= 2) return null
      if (typeof parsed.details === 'string') return parseLcscCatalogResult(parsed.details, depth + 1)
      if (parsed.details && typeof parsed.details === 'object') {
        const details = parseLcscCatalogResult(JSON.stringify(parsed.details), depth + 1)
        if (details) return details
      }
      const text = parsed.content?.find(item => typeof item.text === 'string')?.text
      return typeof text === 'string' ? parseLcscCatalogResult(text, depth + 1) : null
    }
    return {
      ...parsed,
      page: {
        ...parsed.page,
        components: parsed.page.components.map(component => ({
          ...component,
          attributes: component.attributes ?? {},
          description: component.description ?? '',
          stock: component.stock ?? '',
          priceTiers: component.priceTiers ?? [],
          datasheetLinks: component.datasheetLinks ?? [],
        })),
      },
    }
  } catch {
    return null
  }
}

function LcscCatalogResult({ result }: { result: LcscCatalogResult }) {
  const [selected, setSelected] = useState<LcscComponent | null>(null)
  return <div className="lcsc-result-view">
    <div className="lcsc-result-heading"><strong>{result.category?.name ?? '立创商城器件'}</strong><span>{result.page?.summary ?? (result.page?.components?.length ?? 0) + ' 个结果'}</span></div>
    <div className="lcsc-result-list">
      {(result.page?.components ?? []).map(component => <button className={'lcsc-result-item' + (selected?.url === component.url ? ' active' : '')} key={component.url} type="button" onClick={() => setSelected(component)}>
        <span><strong>{component.model}</strong><small>{component.attributes.品牌 ?? ''} · {component.attributes.封装 ?? component.attributes.规格 ?? ''}</small></span>
        <span className="lcsc-result-item-value">{component.attributes.额定电流 ?? component.attributes.电感值 ?? component.attributes.阻值 ?? ''}</span>
      </button>)}
    </div>
    {selected && <LcscComponentDetail component={selected} onClose={() => setSelected(null)} />}
  </div>
}

function LcscComponentDetail({ component, onClose }: { component: LcscComponent; onClose: () => void }) {
  const [datasheets, setDatasheets] = useState(component.datasheetLinks)
  const [loadingDatasheets, setLoadingDatasheets] = useState(false)
  const [datasheetError, setDatasheetError] = useState('')
  const [documentUrl, setDocumentUrl] = useState('')

  async function openUrl(url: string) {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      setDatasheetError('资料链接格式无效。')
      return
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      setDatasheetError('只支持安全的网页资料链接。')
      return
    }
    try {
      await invoke('open_research_browser', {
        url: parsed.href,
        proxyMode: /(^|\.)(?:lcsc|szlcsc)\.com$/i.test(parsed.hostname) ? 'direct' : 'system',
      })
    } catch (error) {
      const opened = window.open(parsed.href, '_blank', 'noopener,noreferrer')
      if (!opened) setDatasheetError(error instanceof Error ? error.message : '无法打开资料页面。')
    }
  }

  async function findDatasheets() {
    if (loadingDatasheets) return
    setLoadingDatasheets(true)
    setDatasheetError('')
    try {
      const response = await fetch(API_BASE + '/api/selection/lcsc/datasheets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: component.model, manufacturer: component.attributes.品牌 ?? '', productUrl: component.url }),
      })
      const body = await response.json() as { error?: string; productLinks?: typeof datasheets; searchResults?: Array<{ title: string; url: string; hostname: string }>; productPageError?: string; searchError?: string }
      if (!response.ok) throw new Error(body.error ?? '数据手册查询失败。')
      const links = [...(body.productLinks ?? []), ...(body.searchResults ?? []).map(item => ({ title: item.title, url: item.url, hostname: item.hostname }))]
      setDatasheets([...new Map([...datasheets, ...links].map(link => [link.url, link])).values()])
      if (!links.length) setDatasheetError(body.productPageError || body.searchError || '没有找到可用的数据手册。')
    } catch (error) {
      setDatasheetError(error instanceof Error ? error.message : '数据手册查询失败。')
    } finally {
      setLoadingDatasheets(false)
    }
  }

  async function readDocument(url: string) {
    setDocumentUrl(url)
    try {
      const response = await fetch(API_BASE + '/api/research/fetch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, query: component.model }),
      })
      const body = await response.json() as { result?: { content?: string; message?: string }; error?: string }
      if (!response.ok || !body.result?.content) throw new Error(body.error ?? body.result?.message ?? '正文暂时不可读取。')
      setDatasheetError(body.result.content.slice(0, 8000))
    } catch (error) {
      setDatasheetError(error instanceof Error ? error.message : '正文暂时不可读取。')
    } finally {
      setDocumentUrl('')
    }
  }

  return <section className="lcsc-component-detail">
    <div className="lcsc-component-detail-head"><strong>{component.model}</strong><button type="button" onClick={onClose}>关闭</button></div>
    <div className="lcsc-component-attributes">{Object.entries(component.attributes).map(([key, value]) => <span key={key}><b>{key}</b>{value}</span>)}</div>
    {component.stock && <p className="lcsc-component-stock">库存 {component.stock}</p>}
    {component.description && <p className="lcsc-component-description">{component.description}</p>}
    <div className="lcsc-component-actions"><button type="button" onClick={() => void openUrl(component.url)}><ArrowUpRight size={13} />打开商品页</button><button type="button" disabled={loadingDatasheets} onClick={() => void findDatasheets()}><FileText size={13} />{loadingDatasheets ? '查找中…' : '查找数据手册'}</button></div>
    {component.priceTiers.length > 0 && <div className="lcsc-price-tiers"><span>价格梯度</span>{component.priceTiers.map(tier => <span key={tier.quantity}>{tier.quantity} {tier.price}</span>)}</div>}
    {datasheets.length > 0 && <div className="lcsc-datasheets"><span>数据手册来源</span>{datasheets.map(link => <div key={link.url}><button type="button" onClick={() => void openUrl(link.url)}>{link.title}</button><button type="button" className="lcsc-read-document" disabled={documentUrl === link.url} onClick={() => void readDocument(link.url)}>{documentUrl === link.url ? '读取中…' : '读取正文'}</button><small>{link.hostname}</small></div>)}</div>}
    {datasheetError && <pre className="lcsc-datasheet-content">{datasheetError}</pre>}
  </section>
}

function toolStatusLabel(status: ToolActivity['status'], live: boolean) {
  if (status === 'running') return live ? '执行中' : '未完成'
  return status === 'failed' ? '失败' : '已完成'
}

function formatActivityValue(value: unknown) {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function runModeLabel(mode: Run['mode']) {
  if (mode === 'temporal') return 'Temporal'
  if (mode === 'multi') return 'LangGraph'
  return 'Pi Agent'
}

function workflowStatusLabel(status: string) {
  if (status === 'awaiting_approval') return '等待批准'
  if (status === 'approval_sent') return '批准已发送'
  if (status === 'completed') return '已完成'
  return '运行中'
}

function stageLabel(stage: string) {
  const labels: Record<string, string> = {
    requirements: '需求分析',
    components: '器件选型',
    schematic: '原理图',
    simulation: '仿真验证',
    pcb: 'PCB 布局',
  }
  return labels[stage] ?? stage
}

function readStoredApprovalMode(): ApprovalMode {
  try {
    const value = window.localStorage.getItem('forge-command-approval-mode')
    if (value === 'auto_safe' || value === 'allow_all') return value
  } catch {
    return 'manual'
  }
  return 'manual'
}

function readStoredFontScale(): number {
  try {
    const storedValue = Number(window.localStorage.getItem(fontScaleStorageKey))
    if (Number.isFinite(storedValue) && storedValue >= minimumFontScale && storedValue <= maximumFontScale && (storedValue - minimumFontScale) % fontScaleStep === 0) {
      return storedValue
    }
  } catch {
    return 100
  }
  return 100
}

type CommandSettingsProps = {
  approvalMode: ApprovalMode
  onChange: (mode: ApprovalMode) => void
  fontScale: number
  onFontScaleChange: (scale: number) => void
}

function CommandSettings({ approvalMode, onChange, fontScale, onFontScaleChange }: CommandSettingsProps) {
  const modes: { id: ApprovalMode; title: string; description: string }[] = [
    { id: 'manual', title: '手动审批', description: '每条命令运行前都需要你批准。' },
    { id: 'auto_safe', title: '自动审批安全命令', description: '自动运行版本查询和有限的 Git 状态查询，其他命令仍需批准。' },
    { id: 'allow_all', title: '允许所有命令', description: '自动批准 Agent 提出的所有可执行文件和参数，不再逐条询问。' },
  ]

  return (
    <>
      <section className="page-heading settings-heading">
        <div>
          <div className="eyebrow"><span className="eyebrow-line" /> EXECUTION POLICY</div>
          <h1>命令执行设置</h1>
          <p className="page-subtitle">控制 Agent 命令的审批方式。</p>
        </div>
      </section>
      <section className="font-size-settings" aria-labelledby="font-size-heading">
        <div className="section-heading">
          <div><h2 id="font-size-heading">界面字号</h2><p>调整整个界面的文字大小，设置会保存在本机。</p></div>
          <output className="font-size-value" htmlFor="font-size-scale">{fontScale}%</output>
        </div>
        <label className="font-size-control" htmlFor="font-size-scale">
          <span>80%</span>
          <input
            id="font-size-scale"
            type="range"
            min={minimumFontScale}
            max={maximumFontScale}
            step={fontScaleStep}
            value={fontScale}
            aria-label="界面字号百分比"
            onChange={(event) => onFontScaleChange(Number(event.currentTarget.value))}
          />
          <span>150%</span>
        </label>
      </section>
      <section className="command-settings-section" aria-labelledby="approval-mode-heading">
        <div className="section-heading">
          <div><h2 id="approval-mode-heading">审批模式</h2><p>设置保存在此应用的本地浏览器存储中。</p></div>
        </div>
        <div className="approval-mode-list" role="radiogroup" aria-labelledby="approval-mode-heading">
          {modes.map((mode) => <button
            className={`approval-mode-option ${approvalMode === mode.id ? 'selected' : ''} ${mode.id === 'allow_all' ? 'allow-all-option' : ''}`}
            key={mode.id}
            type="button"
            role="radio"
            aria-checked={approvalMode === mode.id}
            onClick={() => onChange(mode.id)}
          >
            <span className="approval-radio" />
            <span className="approval-mode-copy"><strong>{mode.title}</strong><span>{mode.description}</span></span>
          </button>)}
        </div>
        {approvalMode === 'allow_all' && <div className="allow-all-warning" role="alert"><ShieldCheck size={16} /><span>Agent 可以运行当前操作系统用户有权运行的程序。工作目录仍限于项目工作区，单条命令最长 120 秒，输出最多保留 16 KB。</span></div>}
      </section>
    </>
  )
}
