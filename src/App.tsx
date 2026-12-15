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
import ModelSettings from './ModelSettings'
import ResearchSettings from './ResearchSettings'
import LcscSettings from './LcscSettings'
import NetworkSettings from './NetworkSettings'
import { useResearchBrowser } from './research-browser'
import SchematicReview from './SchematicReview'
import DesignMemory from './DesignMemory'
import { schematicReviewEnabled } from '../shared/schematic-review'
import { readChatImage, saveChatImage } from './chat-image-store'
import { ChatQuestion, QuestionAnswerSummary } from './ChatQuestion'
import { maxQuestionAnswerLength, maxQuestionSupplementLength, questionAnswerText, questionSupplementPrompt, type UserQuestionAnswer, type UserQuestionRequest, type UserQuestionResponse, type UserQuestionResult } from '../shared/user-question'
import type { DrawingMode, SheetReceipt } from '../shared/schematic-history.js'
import { createEasyedaProject, getCurrentEasyedaProject, openEasyedaProject } from './easyeda-bridge'
import { createProject, createSession, readActiveProjectId, readActiveSessionId, readProjects, saveActiveProjectId, saveActiveSessionId, saveProjects, type BoardxProject, type ChatTimelineItem, type DesignModelMetric, type DesignSession, type DesignStageCheckpoint, type DesignStages, type Run, type ToolActivity } from './project-store'
import { WorkflowQuestionForm } from './WorkflowQuestionForm'
type CommandRequest = { id: string; program: string; args: string[]; cwd: string; workspacePath: string; timeoutMs: number; createdAt: number }
type CommandExecutionResult = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }
type ApprovalMode = 'manual' | 'auto_safe' | 'allow_all'
type TaskStreamEvent =
  | { type: 'started'; workspace: string }
  | { type: 'agent_ready' }
  | { type: 'inserted'; text: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_start'; activity: ToolActivity }
  | { type: 'tool_update'; id: string; result: string; modelResult?: string }
  | { type: 'tool_end'; activity: ToolActivity }
  | { type: 'workflow_started'; workflowId: string; task: string }
  | { type: 'workflow_start_failed'; error: string }
  | { type: 'model_image'; activityId: string; mimeType?: string; data?: string }
  | { type: 'user_question'; request: UserQuestionRequest }
  | ({ type: 'user_question_closed'; id: string } & ({ status: 'answered'; result: UserQuestionResult } | { status: 'cancelled' }))
  | { type: 'stage_started'; workflowId: string; stage: string; recovering: boolean }
  | { type: 'stage_waiting'; workflowId: string; stage: string }
  | { type: 'stage_done'; stage: string; artifact: string; metrics: DesignModelMetric[]; retryCount: number; verification: unknown; passed: boolean; cached: boolean; toolReceipts: unknown[] }
  | { type: 'done'; text: string; workspace: string; stopped?: boolean; stages?: DesignStages }
  | { type: 'error'; error: string }
type LiveTask = { text: string; activities: ToolActivity[]; timeline: ChatTimelineItem[] }
type QueuedMessage = { id: string; text: string; drawingMode: DrawingMode }
type MessageQueue = { messages: QueuedMessage[]; paused: boolean }
type QuestionDraft = {
  request: UserQuestionRequest
  step: number
  answers: UserQuestionAnswer[]
  supplement: string
  submitting: boolean
}
type ChatReply = LiveTask & {
  id: string
  sessionId: string
  prompt: string
  connected: boolean
  ready: boolean
  stopRequested: boolean
  insertion?: string
  question?: QuestionDraft
}

const API_BASE = import.meta.env.VITE_AGENT_API ?? 'http://127.0.0.1:4180'
const TEMPORAL_API_BASE = import.meta.env.VITE_TEMPORAL_API ?? 'http://127.0.0.1:4181'
const fontScaleStorageKey = 'boardx-ui-font-scale'
const minimumFontScale = 80
const maximumFontScale = 150
const fontScaleStep = 5
const drawingLabels = { normal: '普通', yolo: 'YOLO', sleep: 'Sleep' }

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
  const [settingsCategory, setSettingsCategory] = useState('ai')
  useResearchBrowser(API_BASE)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [fontScale, setFontScale] = useState(readStoredFontScale)
  const [error, setError] = useState('')
  const [accessNotice, setAccessNotice] = useState('')
  const [researchVerification, setResearchVerification] = useState<{ commandId: string; service: string; query: string }>()
  const [lcscLoginMessage, setLcscLoginMessage] = useState('')
  const [lcscLoginBusy, setLcscLoginBusy] = useState(false)
  const [pendingCommands, setPendingCommands] = useState<CommandRequest[]>([])
  const [resolvingCommandId, setResolvingCommandId] = useState('')
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(readStoredApprovalMode)
  const [sheetHistory, setSheetHistory] = useState<SheetReceipt[]>([])
  const [sheetHistoryOpen, setSheetHistoryOpen] = useState(false)
  const [historyImage, setHistoryImage] = useState<{ id: string; image: string }>()
  const [historyBusy, setHistoryBusy] = useState(false)
  const [historyNotice, setHistoryNotice] = useState('')
  const [finishedInspection, setFinishedInspection] = useState<string>()
  const [historyRevision, setHistoryRevision] = useState(0)
  const historyScope = useRef(0)
  const resolvingCommandRef = useRef(false)
  const initialProjectOpenedRef = useRef(false)
  const chatMessagesRef = useRef<HTMLDivElement>(null)
  const activeProject = projects.find((project) => project.id === activeProjectId) ?? projects[0]
  const drawingMode = activeProject?.drawingMode ?? 'normal'
  const activeSession = activeProject?.sessions.find((session) => session.id === activeSessionId) ?? activeProject?.sessions[0]
  const runs = activeSession?.runs ?? []
  const prompt = activeSession ? drafts[activeSession.id] ?? '' : ''
  const queue = activeSession ? queues[activeSession.id] : undefined
  const liveReply = activeReply?.sessionId === activeSession?.id ? activeReply : null
  const questionDraft = liveReply?.question
  const question = questionDraft?.request.questions[questionDraft.step]
  const currentAnswer = questionDraft?.answers[questionDraft.step]
  const questionBusy = Boolean(questionDraft?.submitting || liveReply?.stopRequested)
  const canAdvanceQuestion = !questionBusy && (!question || (typeof currentAnswer === 'string'
    ? Boolean(currentAnswer.trim()) && currentAnswer.length <= maxQuestionAnswerLength
    : Boolean(currentAnswer && (currentAnswer.other !== undefined ? currentAnswer.other.trim() && currentAnswer.other.length <= maxQuestionAnswerLength : currentAnswer.selected.length))))
  const otherReplyRunning = Boolean(activeReply && !liveReply)

  useLayoutEffect(() => {
    historyScope.current++
    setHistoryBusy(false)
    setHistoryImage(undefined)
    setHistoryNotice('')
    setSheetHistory([])
    setSheetHistoryOpen(false)
    setFinishedInspection(undefined)
  }, [activeProject?.id, activeProject?.edaProjectUuid])

  useEffect(() => {
    if (!activeProject?.workspacePath || !activeProject.edaProjectUuid) return
    const controller = new AbortController()
    void fetch(`${API_BASE}/api/schematic-history`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: controller.signal, body: JSON.stringify({ action: 'list', workspacePath: activeProject.workspacePath, edaProjectUuid: activeProject.edaProjectUuid }) })
      .then(response => response.json() as Promise<{ items?: SheetReceipt[]; error?: string }>)
      .then(result => {
        if (controller.signal.aborted) return
        if (result.items) setSheetHistory(result.items)
        else if (sheetHistoryOpen) setHistoryNotice(result.error ?? '历史读取失败。')
      }).catch(() => { if (!controller.signal.aborted && sheetHistoryOpen) setHistoryNotice('原理图历史暂时不可用。') })
    return () => controller.abort()
  }, [activeProject?.id, activeProject?.workspacePath, activeProject?.edaProjectUuid, sheetHistoryOpen, historyRevision, activeReply?.id])

  async function actOnSheet(receipt: SheetReceipt, action: 'before' | 'locate' | 'keep' | 'undo' | 'restore', index?: number) {
    if (!activeProject?.workspacePath || historyBusy || receipt.target.projectUuid !== activeProject.edaProjectUuid) return
    const scope = historyScope.current
    setHistoryNotice('')
    setHistoryBusy(true)
    try {
      const response = await fetch(`${API_BASE}/api/schematic-history`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, workspacePath: activeProject.workspacePath, edaProjectUuid: activeProject.edaProjectUuid, id: receipt.id, index }) })
      const result = await response.json() as { error?: string; image?: string; receipt?: SheetReceipt }
      if (scope !== historyScope.current) return
      if (!response.ok) throw new Error(result.error ?? '无法执行原理图操作。')
      if (action === 'before' && result.image) setHistoryImage({ id: receipt.id, image: result.image })
      if (action === 'keep' || action === 'locate') setFinishedInspection(action === 'keep' ? receipt.id : undefined)
      if (result.receipt) {
        const restored = result.receipt
        setSheetHistory(current => [restored, ...current.filter(item => item.id !== restored.id)])
        setHistoryNotice(`${restored.sheetName} 恢复操作 · ${receiptStatus(restored)} ${restored.warning ?? ''}`)
        setSheetHistoryOpen(true)
        setHistoryRevision(n => n + 1)
      }
    } catch (cause) { if (scope === historyScope.current) setHistoryNotice(cause instanceof Error ? cause.message : '原理图操作失败。') }
    finally { if (scope === historyScope.current) setHistoryBusy(false) }
  }

  function receiptCard(r: SheetReceipt, inHistory = false) {
    const latest = sheetHistory.find(item => item.target.sheetId === r.target.sheetId)
    const canUndo = !latest || latest.id === r.id || latest.createdAt < r.createdAt
    return <section className="sheet-receipt" key={r.id}>
      <header><strong>{r.sheetName} · {r.restoreOf ? '恢复图页' : drawingLabels[r.mode]}</strong><time>{new Date(r.createdAt).toLocaleString()}</time></header>
      <div className={r.saved ? 'sheet-success' : 'sheet-warning'}>{receiptStatus(r)}</div>
      {r.warning && <div className="sheet-warning">{r.warning}</div>}
      <div className="sheet-actions">{r.marks.map((mark, index) => <button key={index} className={mark.kind} disabled={historyBusy} onClick={() => void actOnSheet(r, 'locate', index)}>
        <i />定位 · {{ added: '新增', removed: '删除', changed: '修改' }[mark.kind]} {mark.label}
      </button>)}</div>
      <div className="sheet-actions">
        <button disabled={historyBusy} onClick={() => void actOnSheet(r, 'before')}>查看修改前</button>
        {finishedInspection === r.id ? <span>已结束查看</span> : <button disabled={historyBusy} onClick={() => void actOnSheet(r, 'keep')}>{r.saved && canUndo && r.mode === 'normal' ? '保留本次改动' : '清除彩框'}</button>}
        {canUndo && <button disabled={historyBusy || !!activeReply} onClick={() => void actOnSheet(r, 'undo')}>撤回本次改动</button>}
        {inHistory && !canUndo && <button disabled={historyBusy || !!activeReply} onClick={() => void actOnSheet(r, 'restore')}>恢复到此批之前</button>}
      </div>
    </section>
  }

  function sheetResults(activities?: ToolActivity[]) {
    return activities?.map(a => a.sheetReceipt ? receiptCard(a.sheetReceipt) : a.sheetError && <div className="sheet-warning" key={a.id}>原理图写入失败 · {a.sheetError}</div>)
  }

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
    let unlistenRequired: (() => void) | undefined
    let unlistenEnded: (() => void) | undefined
    let cancelled = false
    void listen<{ commandId: string; service: string; query: string }>('research-verification-required', event => {
      setResearchVerification(event.payload)
      setAccessNotice('')
    }).then(dispose => { if (cancelled) dispose(); else unlistenRequired = dispose })
    void listen<{ commandId: string }>('research-verification-ended', event => {
      setResearchVerification(current => current?.commandId === event.payload.commandId ? undefined : current)
    }).then(dispose => { if (cancelled) dispose(); else unlistenEnded = dispose })
    return () => { cancelled = true; unlistenRequired?.(); unlistenEnded?.() }
  }, [])

  useEffect(() => {
    let unlistenRequired: (() => void) | undefined
    let unlistenEnded: (() => void) | undefined
    let cancelled = false
    void listen<{ commandId: string; service: string; query: string }>('research-verification-required', event => {
      setResearchVerification(event.payload)
      setAccessNotice('')
    }).then(dispose => { if (cancelled) dispose(); else unlistenRequired = dispose })
    void listen<{ commandId: string }>('research-verification-ended', event => {
      setResearchVerification(current => current?.commandId === event.payload.commandId ? undefined : current)
    }).then(dispose => { if (cancelled) dispose(); else unlistenEnded = dispose })
    return () => { cancelled = true; unlistenRequired?.(); unlistenEnded?.() }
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
      .filter((run) => run.mode === 'temporal' && run.workflowId && !['completed', 'failed', 'stage_blocked'].includes(run.status ?? ''))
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
          const body = await response.json() as {
            status: string
            currentStage?: string
            plan?: string
            stages?: DesignStages
            checkpoints?: DesignStageCheckpoint[]
            metrics?: DesignModelMetric[]
            question?: UserQuestionRequest | null
            paused?: boolean
            result?: { text: string; plan?: string; stages: DesignStages; checkpoints?: DesignStageCheckpoint[]; metrics?: DesignModelMetric[] }
          }
          const eventBody = eventResponse.ok ? await eventResponse.json() as { cursor: number; events: { cursor: number; event: TaskStreamEvent }[] } : undefined
          return {
            projectId, sessionId, id: run.id, status: body.status, result: body.result, eventBody,
            currentStage: body.currentStage, plan: body.plan, stages: body.stages, checkpoints: body.checkpoints,
            metrics: body.metrics, question: body.question, paused: body.paused,
          }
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
            const timeline = [...(run.timeline ?? [])]
            for (const entry of update.eventBody?.events ?? []) {
              if (entry.cursor <= (run.eventCursor ?? 0)) continue
              const event = entry.event
              if (event.type === 'text_delta') {
                result += event.delta
                const last = timeline.at(-1)
                if (last?.type === 'text') last.content += event.delta
                else timeline.push({ type: 'text', content: event.delta })
              }
              if (event.type === 'done') result = event.text
              if (event.type === 'tool_start' || event.type === 'tool_end') {
                const index = activities.findIndex((activity) => activity.id === event.activity.id)
                if (index === -1) {
                  activities.push(event.activity)
                  timeline.push({ type: 'activity', activityId: event.activity.id })
                }
                else activities[index] = event.activity
              }
              if (event.type === 'tool_update') {
                const index = activities.findIndex((activity) => activity.id === event.id)
                 if (index !== -1) activities[index] = { ...activities[index], result: event.result, ...(event.modelResult !== undefined && { modelResult: event.modelResult }) }
              }
              if (event.type === 'user_question_closed' && event.status === 'answered') {
                timeline.push({ type: 'question_answer', questionId: event.id, result: event.result })
              }
            }
            return {
              ...run,
              status: update.status,
              result: update.result?.text ?? result,
              stages: update.stages ?? update.result?.stages ?? run.stages,
              currentStage: update.currentStage ?? run.currentStage,
              plan: update.plan ?? update.result?.plan ?? run.plan,
              checkpoints: update.checkpoints ?? update.result?.checkpoints ?? run.checkpoints,
              metrics: update.metrics ?? update.result?.metrics ?? run.metrics,
              question: update.question === null ? undefined : update.question ?? run.question,
              paused: update.paused ?? run.paused,
              activities: activities.length ? activities : run.activities,
              timeline: timeline.length ? timeline : run.timeline,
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
    let webViewEnabled = false

    async function pollBrowserCommand() {
      if (!active || polling) return
      polling = true
      let delay = 300
      try {
        if (!webViewEnabled) {
          delay = 1_500
          return
        }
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
        const settingsResponse = await fetch(`${API_BASE}/api/lcsc/settings`)
        if (!settingsResponse.ok) return
        const settings = await settingsResponse.json() as { webViewEnabled?: boolean }
        webViewEnabled = settings.webViewEnabled === true
        if (!settings.webViewEnabled) {
          if (active) setLcscLoginMessage('')
          return
        }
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
    if (currentReply && (currentReply.sessionId !== sessionId || currentReply.question)) return
    if (text.length > 16000) {
      setError('消息不能超过 16000 个字符。')
      return
    }
    changeDraft(sessionId, (current) => current === value ? '' : current)
    setError('')
    const message = { id: crypto.randomUUID(), text, drawingMode }
    if (currentReply) {
      changeQueue(sessionId, (current) => ({
        messages: [...current.messages, message],
        paused: currentReply.stopRequested || (current.messages.length > 0 && current.paused),
      }))
    } else {
      void sendMessage(activeProject, activeSession, message)
    }
  }

  function changeQuestion(update: (draft: QuestionDraft) => QuestionDraft) {
    const reply = replyRef.current
    if (!reply?.question || !questionDraft || reply.question.request.id !== questionDraft.request.id || reply.stopRequested || reply.question.submitting) return
    reply.question = update(reply.question)
    publishReply(reply)
  }

  function changeQuestionAnswer(answer: UserQuestionAnswer) {
    changeQuestion((draft) => ({ ...draft, answers: draft.answers.map((current, index) => index === draft.step ? answer : current) }))
  }

  function submitComposer() {
    if (!questionDraft) {
      submitMessage()
      return
    }
    if (!canAdvanceQuestion) return
    if (question) changeQuestion((draft) => ({ ...draft, step: draft.step + 1 }))
    else void resolveQuestion({ answers: questionDraft.answers, supplement: questionDraft.supplement })
  }

  async function resolveQuestion(value: UserQuestionResponse | { cancelled: true }) {
    const reply = replyRef.current
    const draft = reply?.question
    if (!reply || !draft || draft.request.id !== questionDraft?.request.id || draft.submitting || reply.stopRequested) return
    reply.question = { ...draft, submitting: true }
    publishReply(reply)
    setError('')
    try {
      const response = await fetch(`${API_BASE}/api/chat/replies/${reply.id}/questions/${draft.request.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(value),
      })
      if (!response.ok) {
        const body = await response.json() as { error?: string }
        throw new Error(body.error ?? '提交询问失败。')
      }
    } catch (cause) {
      if (replyRef.current !== reply || reply.question?.request.id !== draft.request.id) return
      reply.question = { ...draft, submitting: false }
      publishReply(reply)
      setError(cause instanceof Error ? cause.message : '提交询问失败。')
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
    if (!text || !reply?.ready || reply.sessionId !== activeSession?.id || reply.insertion || reply.stopRequested || reply.question) return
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
    const imageWrites: Promise<void>[] = []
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
            prompt: reply.prompt, workspacePath, edaProjectUuid: project.edaProjectUuid, conversationId: session.id, replyId: reply.id,
            previousConversation: previousConversationText(session.runs), drawingMode: message.drawingMode,
          }),
        })
        const result = await consumeTaskStream(response, (event) => {
          if (event.type === 'started') {
            reply.connected = true
            if (reply.stopRequested) void stopRuntimeReply(reply)
          }
          if (event.type === 'agent_ready') reply.ready = true
          if (event.type === 'user_question') {
            reply.question = {
              request: event.request,
              step: 0,
              answers: event.request.questions.map((item) => item.type === 'text' ? '' : { selected: [] }),
              supplement: '',
              submitting: false,
            }
          }
          if (event.type === 'user_question_closed') {
            if (reply.question?.request.id === event.id) reply.question = undefined
            if (event.status === 'answered') reply.timeline.push({ type: 'question_answer', questionId: event.id, result: event.result })
          }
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
            if (event.activity.sheetReceipt) setHistoryRevision(n => n + 1)
            const index = reply.activities.findIndex((item) => item.id === event.activity.id)
            if (index === -1) {
              reply.activities.push(event.activity)
              reply.timeline.push({ type: 'activity', activityId: event.activity.id })
            } else reply.activities[index] = event.activity
          }
          if (event.type === 'tool_update') {
            const index = reply.activities.findIndex((item) => item.id === event.id)
             if (index !== -1) reply.activities[index] = { ...reply.activities[index], result: event.result, ...(event.modelResult !== undefined && { modelResult: event.modelResult }) }
          }
          if (event.type === 'workflow_started') {
            const workflowRun: Run = {
              id: event.workflowId,
              sourceReplyId: reply.id,
              workflowId: event.workflowId,
              prompt: reply.prompt,
              result: '长程设计任务已提交，正在规划阶段。',
              time: new Date().toLocaleTimeString(),
              mode: 'temporal',
              status: 'running',
              stages: { requirements: '', components: '', schematic: '', simulation: '', pcb: '' },
              checkpoints: [],
              metrics: [],
              eventCursor: 0,
            }
            setProjects((current) => current.map((item) => item.id !== project.id ? item : {
              ...item,
              sessions: item.sessions.map((chat) => chat.id !== session.id || chat.runs.some((run) => run.workflowId === event.workflowId) ? chat : {
                ...chat,
                title: chat.runs.length === 0 && chat.title === '新会话' ? reply.prompt.slice(0, 48) : chat.title,
                updatedAt: Date.now(),
                runs: [workflowRun, ...chat.runs],
              }),
            }))
          }
          if (event.type === 'workflow_start_failed') {
            const notice = `长程设计状态待确认：${event.error}`
            reply.text += `${reply.text ? '\n\n' : ''}${notice}`
            reply.timeline.push({ type: 'text', content: `${notice}\n\n` })
          }
          if (event.type === 'model_image') {
            const image: Extract<ChatTimelineItem, { type: 'image' }> = { type: 'image', activityId: event.activityId }
            if (event.mimeType && event.data) {
              const imageId = crypto.randomUUID()
              image.imageId = imageId
              imageWrites.push(saveChatImage(imageId, event.mimeType, event.data).catch(() => {
                image.imageId = undefined
                publishReply(reply)
              }))
            }
            reply.timeline.push(image)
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
      await Promise.all(imageWrites)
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
          runs: [...chat.runs.filter(item => item.sourceReplyId === reply.id), run, ...chat.runs.filter(item => item.sourceReplyId !== reply.id)],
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

  async function updateWorkflowPause(run: Run, pause: boolean) {
    if (!run.workflowId) return
    try {
      const response = await fetch(`${TEMPORAL_API_BASE}/workflows/${encodeURIComponent(run.workflowId)}/${pause ? 'pause' : 'resume'}`, { method: 'POST' })
      if (!response.ok) throw new Error(pause ? '无法暂停工作流。' : '无法恢复工作流。')
      setProjects((current) => current.map((project) => project.id !== activeProject?.id ? project : {
        ...project,
        sessions: project.sessions.map((session) => session.id !== activeSession?.id ? session : {
          ...session,
          runs: session.runs.map((item) => item.id === run.id ? { ...item, status: pause ? 'pausing' : 'running', paused: !pause } : item),
        }),
      }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '工作流控制请求失败。')
    }
  }

  async function submitWorkflowAnswer(run: Run, questionId: string, result: UserQuestionResult) {
    if (!run.workflowId) return
    const response = await fetch(`${TEMPORAL_API_BASE}/workflows/${encodeURIComponent(run.workflowId)}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionId, answers: result.answers.map((item) => item.answer), supplement: result.supplement }),
    })
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string }
      throw new Error(body.error ?? '无法提交设计答复。')
    }
    setProjects((current) => current.map((project) => project.id !== activeProject?.id ? project : {
      ...project,
      sessions: project.sessions.map((session) => session.id !== activeSession?.id ? session : {
        ...session,
        runs: session.runs.map((item) => item.id === run.id ? { ...item, status: 'running', question: undefined } : item),
      }),
    }))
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
            { name: '设计记忆', icon: Microchip },
            { name: '设计任务', icon: FileText },
            { name: '设计流程', icon: Workflow },
            ...(schematicReviewEnabled ? [{ name: '原理图 Review', icon: Workflow }] : []),
          ].map(({ name, icon: Icon }) => <button key={name} className={`activity-button ${activeView === name ? 'selected' : ''}`} title={name} aria-label={name} onClick={() => setActiveView(name)}><Icon size={20} /></button>)}
        </nav>
        <nav className="activity-nav activity-nav-bottom" aria-label="设置">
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
            <button className="icon-button" title="设置" aria-label="打开设置" onClick={() => setActiveView('设置')}><Settings2 size={17} /></button>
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
          {schematicReviewEnabled && activeView === '原理图 Review' ? <SchematicReview apiBase={API_BASE} /> : activeView === '设置' ? <div className="unified-settings">
            <nav className="settings-navigation" aria-label="设置分类">
               {[{ id: 'ai', label: 'AI 服务' }, { id: 'research', label: '资料检索' }, { id: 'lcsc', label: '立创商城' }, { id: 'network', label: '网络与代理' }, { id: 'app', label: '应用设置' }].map(category => <button type="button" key={category.id} aria-current={settingsCategory === category.id ? 'page' : undefined} className={settingsCategory === category.id ? 'selected' : ''} onClick={() => setSettingsCategory(category.id)}>{category.label}</button>)}
            </nav>
             <div className="settings-category-content">{settingsCategory === 'ai' ? <ModelSettings apiBase={API_BASE} /> : settingsCategory === 'research' ? <ResearchSettings apiBase={API_BASE} /> : settingsCategory === 'lcsc' ? <LcscSettings apiBase={API_BASE} /> : settingsCategory === 'network' ? <NetworkSettings apiBase={API_BASE} /> : <CommandSettings approvalMode={approvalMode} onChange={setApprovalMode} fontScale={fontScale} onFontScaleChange={setFontScale} />}</div>
          </div> : !activeProject ? <section className="project-empty-state">
            <div className="empty-icon"><FolderOpen size={18} /></div>
            <h2>先添加一个设计项目</h2>
            <p>新工程会创建在嘉立创EDA个人空间，不包含 SCH 或 PCB 文档。</p>
            <div className="project-empty-actions">
              <button className="new-project-button" disabled={projectBusy} onClick={() => void createProjectFromBoardx()}><Plus size={16} />{projectBusy ? '正在创建工程…' : '新建同名工程'}</button>
              <button className="text-button" disabled={projectBusy} onClick={() => void addProjectFromCurrentEasyeda()}><FolderOpen size={14} />关联当前工程</button>
            </div>
          </section> : activeView === '设计记忆' ? <DesignMemory key={`${activeProject.id}:${activeProject.workspacePath}`} project={activeProject} apiBase={API_BASE} /> : <section className="chat-layout" aria-label="会话对话">
            <header className="chat-header">
              <div className="chat-heading-copy"><span>{activeProject.name}</span><h1>{activeSession?.title ?? '选择一个会话'}</h1></div>
              <button className="ide-action-button" aria-expanded={sheetHistoryOpen} onClick={() => setSheetHistoryOpen(open => !open)}>原理图历史</button>
              <button className="ide-action-button chat-new-session" onClick={addSession}><Plus size={14} />新建会话</button>
            </header>
            {(historyBusy || historyNotice) && <div className="sheet-notice" role="status">{historyBusy ? '正在处理图页…' : historyNotice}{!historyBusy && <button aria-label="关闭提示" onClick={() => setHistoryNotice('')}><X size={14} /></button>}</div>}
            {sheetHistoryOpen && <aside className="sheet-history" aria-label="原理图历史">{sheetHistory.length ? sheetHistory.map(r => receiptCard(r, true)) : '当前项目暂无原理图快照'}</aside>}
            {historyImage && <dialog className="sheet-preview" ref={el => { if (el && !el.open) el.showModal() }} onClose={() => setHistoryImage(undefined)}>
              <header>修改前的图页<button aria-label="关闭预览" onClick={() => setHistoryImage(undefined)}><X size={18} /></button></header>
              <img src={`data:image/png;base64,${historyImage.image}`} alt="修改前的原理图" />
            </dialog>}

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
                {run.sourceReplyId ? <div className="chat-reply-status">长程设计 · {workflowStatusLabel(run.status ?? 'running')}</div> : <div className="chat-user-message">{run.prompt}</div>}
                <div className="chat-assistant-message">
                  <div className="chat-assistant-heading"><span className="chat-agent-icon"><Bot size={14} /></span><strong>Boardx</strong>{run.status === 'stopped' && <span className="chat-reply-status">已停止</span>}{run.status === 'failed' && <span className="chat-reply-status">回复失败</span>}<time>{run.time}</time></div>
                  {run.timeline?.length ? <ToolTimeline timeline={run.timeline} activities={run.activities ?? []} /> : <>
                    <div className="chat-response markdown-body"><ReactMarkdown remarkPlugins={[remarkGfm]}>{run.result}</ReactMarkdown></div>
                    {run.activities && <ToolActivityList activities={run.activities} />}
                  </>}
                  {sheetResults(run.activities)}
                  {run.mode === 'temporal' && run.timeline?.length && ['failed', 'stage_blocked', 'completed', 'awaiting_approval'].includes(run.status ?? '') ? <div className="chat-response markdown-body"><ReactMarkdown remarkPlugins={[remarkGfm]}>{run.result}</ReactMarkdown></div> : null}
                  {run.mode === 'temporal' && run.status === 'awaiting_user' && run.question && <WorkflowQuestionForm
                    key={run.question.id}
                    request={run.question}
                    onSubmit={(questionId, result) => submitWorkflowAnswer(run, questionId, result)}
                  />}
                  {run.mode !== 'single' && <details className="chat-run-details">
                    <summary><span>任务详情</span><span>{runModeLabel(run.mode)}{run.status ? ` · ${workflowStatusLabel(run.status)}` : ''}</span><ChevronDown size={13} /></summary>
                    <div className="chat-run-detail-content">
                      <div className="chat-run-meta"><span>执行模式 <strong>{runModeLabel(run.mode)}</strong></span><span>时间 <strong>{run.time}</strong></span>{run.workflowId && <span>工作流 <strong>{run.workflowId}</strong></span>}</div>
                      {run.currentStage && <div className="chat-run-meta"><span>当前阶段 <strong>{stageLabel(run.currentStage)}</strong></span></div>}
                      {run.plan && <section className="chat-stage-plan"><strong>质量模型总体计划</strong><p>{run.plan}</p></section>}
                      {run.stages && <div className="chat-stage-results">{Object.entries(run.stages).map(([stage, value]) => <section key={stage}><strong>{stageLabel(stage)}</strong><p>{value}</p></section>)}</div>}
                      {run.checkpoints && run.checkpoints.length > 0 && <div className="chat-stage-checkpoints">
                        {run.checkpoints.map((checkpoint) => <section key={`${run.id}:${checkpoint.stage}`}>
                          <strong>{stageLabel(checkpoint.stage)} · {checkpoint.passed ? '质量门通过' : '未通过'}</strong>
                          <p>{checkpoint.artifact || '尚无阶段产物'}</p>
                          <small>重试 {checkpoint.retryCount} 次 · 工具回执 {checkpoint.toolReceipts.length} 项 · 核验 {formatActivityValue(checkpoint.verification)}</small>
                        </section>)}
                      </div>}
                      {run.metrics && run.metrics.length > 0 && <div className="chat-workflow-metrics" aria-label="模型与工具指标">
                        {run.metrics.map((metric, index) => <section key={`${metric.providerId}:${metric.modelId}:${index}`}>
                          <strong>{metric.role === 'fast' ? '快速模型' : '质量模型'} · {metric.candidate}</strong>
                          <span>{metric.providerId}/{metric.modelId}</span>
                          <small>模型 {formatDuration(metric.durationMs)} · {metric.modelCalls} 次往返 · 工具 {metric.toolCalls} 次 / {formatDuration(metric.toolDurationMs)}</small>
                          {metric.error && <small className="chat-workflow-metric-error">错误：{metric.error}</small>}
                        </section>)}
                      </div>}
                      {run.mode === 'temporal' && ['running', 'pausing', 'paused'].includes(run.status ?? '') && <button
                        className="chat-composer-action"
                        type="button"
                        onClick={() => void updateWorkflowPause(run, run.status !== 'paused')}
                      >{run.status === 'paused' ? '恢复工作流' : '暂停工作流'}</button>}
                      {run.mode === 'temporal' && run.status === 'awaiting_approval' && <button className="approve-design-button" onClick={() => void approveWorkflow(run)}><Check size={13} />批准设计结果</button>}
                    </div>
                  </details>}
                </div>
              </article>)}
              {liveReply && <article className="chat-exchange">
                <div className="chat-user-message">{liveReply.prompt}</div>
                <div className="chat-assistant-message">
                  <div className="chat-assistant-heading"><span className="chat-agent-icon"><Bot size={14} /></span><strong>Boardx</strong><span className="chat-thinking"><i />{researchVerification ? '等待搜索验证' : liveReply.stopRequested ? '正在停止' : questionDraft ? '等待你回答' : lcscLoginMessage ? '等待立创商城登录' : '正在回复'}</span></div>
                  {researchVerification && <div className="chat-login-prompt" role="status"><strong>{researchVerification.service} 搜索验证</strong><p>{researchVerification.query}。请在弹出的内置浏览器中完成验证，最多等待 60 秒。验证通过后会继续当前搜索，超时后自动尝试下一来源。</p></div>}
                  {liveReply.timeline.length > 0 && <ToolTimeline timeline={liveReply.timeline} activities={liveReply.activities} live />}
                  {sheetResults(liveReply.activities)}
                  {lcscLoginMessage && <div className="chat-login-prompt" role="status"><strong>请登录立创商城</strong><p>{lcscLoginMessage}当前任务会在登录后继续。</p><div><button className="text-button" disabled={lcscLoginBusy} onClick={() => void openLcscLogin()}>{lcscLoginBusy ? '正在打开…' : '打开登录页面'}</button><button className="new-project-button" disabled={lcscLoginBusy} onClick={() => void resumeLcscTask()}>{lcscLoginBusy ? '请稍候…' : '我已登录，继续'}</button></div></div>}
                </div>
              </article>}
              {error && <div className="chat-error" role="alert">{error}</div>}
            </div>

            {activeSession && <form className="chat-composer" onSubmit={(event) => { event.preventDefault(); submitComposer() }}>
              {queue && queue.messages.length > 0 && <section className="chat-queue" aria-label="消息队列">
                <div className="chat-queue-heading"><span>{queue.paused ? '队列已暂停' : '待发送消息'} · {queue.messages.length}</span>{queue.paused && <button className="chat-composer-action" type="button" disabled={Boolean(activeReply)} onClick={resumeQueue}>继续队列</button>}</div>
                <ol>{queue.messages.map((message) => <li key={message.id}><span title={message.text}>{message.text}</span><button className="chat-composer-action" type="button" onClick={() => changeQueue(activeSession.id, (current) => ({ ...current, messages: current.messages.filter((item) => item.id !== message.id) }))}>撤回</button></li>)}</ol>
              </section>}
              {questionDraft && <ChatQuestion question={question} answer={currentAnswer} step={questionDraft.step}
                total={questionDraft.request.questions.length} disabled={questionBusy} onChange={changeQuestionAnswer}>
                {!question && <QuestionAnswerSummary preview result={{
                  answers: questionDraft.request.questions.map((item, index) => ({ question: item, answer: questionDraft.answers[index] })),
                  supplement: questionDraft.supplement,
                }} />}
              </ChatQuestion>}
              {(!questionDraft || question?.type === 'text' || !question) && <textarea
                value={!questionDraft ? prompt : question ? typeof currentAnswer === 'string' ? currentAnswer : '' : questionDraft.supplement}
                disabled={questionBusy}
                onChange={(event) => {
                  const value = event.target.value
                  if (!questionDraft) changeDraft(activeSession.id, () => value)
                  else if (question) changeQuestionAnswer(value)
                  else changeQuestion((draft) => ({ ...draft, supplement: value }))
                }} onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  submitComposer()
                }
                }} placeholder={questionDraft ? question?.type === 'text' ? '填写答案…' : !question ? '填写补充说明（可留空）…' : '' : '给 Boardx 发送消息…'} maxLength={questionDraft ? question ? maxQuestionAnswerLength : maxQuestionSupplementLength : undefined}
                aria-label={questionDraft ? question?.title ?? questionSupplementPrompt : '发送给 Boardx 的消息'} rows={2} />}
              <div className="chat-composer-footer">
                <select className="drawing-mode" aria-label="下一条消息的原理图模式" value={drawingMode} onChange={event => {
                  const mode = event.currentTarget.value as DrawingMode
                  setProjects(items => items.map(p => p.id === activeProject.id ? { ...p, drawingMode: mode } : p))
                }}>
                  <option value="normal">普通 · 写后查看</option><option value="yolo">YOLO · 自动保留</option><option value="sleep">Sleep · 无人值守</option>
                </select>
                <span role="status">{questionDraft ? questionDraft.submitting ? '正在提交…' : '最后确认后交给 AI' : otherReplyRunning ? '另一个会话正在回复' : liveReply?.insertion ? '等待插入当前回复' : liveReply ? 'Ctrl+Enter 排队' : 'Ctrl+Enter 发送'}</span>
                <div className="chat-composer-actions">
                  {liveReply && <>
                    <button className="chat-composer-action" type="button" disabled={liveReply.stopRequested} onClick={stopCurrentReply}><Square size={11} />停止</button>
                    {!questionDraft && <button className="chat-composer-action" type="button" disabled={!prompt.trim() || !liveReply.ready || liveReply.stopRequested || Boolean(liveReply.insertion)} onClick={() => void insertMessage()}>插入</button>}
                  </>}
                  {questionDraft ? <>
                    <button className="chat-composer-action" type="button" disabled={questionBusy} onClick={() => void resolveQuestion({ cancelled: true })}>取消询问</button>
                    {questionDraft.step > 0 && <button className="chat-composer-action" type="button" disabled={questionBusy} onClick={() => changeQuestion((draft) => ({ ...draft, step: draft.step - 1 }))}>返回修改</button>}
                    <button className="send-button" type="submit" disabled={!canAdvanceQuestion}>{question ? '下一题' : '确认并继续'}</button>
                  </> : <>
                    <button className="send-button" type="submit" disabled={!prompt.trim() || otherReplyRunning}><Send size={14} />{liveReply ? '排队' : '发送'}</button>
                  </>}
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
    const lines = [run.sourceReplyId ? `长程设计：${run.status}` : `用户：${run.prompt}`]
    if (run.timeline?.length) {
      for (const item of run.timeline) {
        if (item.type === 'user') lines.push(`用户：${item.content}`)
        if (item.type === 'text') lines.push(`Boardx：${item.content}`)
        if (item.type === 'question_answer') {
          const { answers, supplement } = item.result
          lines.push('用户确认的答案：', ...answers.map(({ question, answer }) => `${question.title} ${questionAnswerText(answer)}`))
          if (supplement) lines.push(`补充说明：${supplement}`)
        }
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
  return <div className="chat-timeline" aria-label="助手回复、工具调用和图片">
    {timeline.map((item, index) => {
      if (item.type === 'text') {
        return item.content ? <div className="chat-response markdown-body" key={`text-${index}`}><ReactMarkdown remarkPlugins={[remarkGfm]}>{item.content}</ReactMarkdown></div> : null
      }
      if (item.type === 'user') return <div className="chat-user-message chat-inserted-message" key={`user-${index}`}>{item.content}</div>
      if (item.type === 'question_answer') return <QuestionAnswerSummary key={item.questionId} result={item.result} />
      if (item.type === 'image') {
        const activity = activitiesById.get(item.activityId)
        return <ChatImagePreview key={`image-${index}`} imageId={item.imageId} source={activity?.name} />
      }
      const activity = activitiesById.get(item.activityId)
      return activity ? <div className="chat-tool-list" key={`activity-${item.activityId}`}><ToolActivityCard activity={activity} live={live} /></div> : null
    })}
  </div>
}

function ChatImagePreview({ imageId, source }: { imageId?: string; source?: string }) {
  const [preview, setPreview] = useState<{ id: string; url?: string }>()
  const [failedUrl, setFailedUrl] = useState<string>()

  useEffect(() => {
    if (!imageId) return
    let active = true
    let url: string | undefined
    void readChatImage(imageId).then((image) => {
      if (!active) return
      if (image) url = URL.createObjectURL(image)
      setPreview({ id: imageId, url })
    }).catch(() => {
      if (active) setPreview({ id: imageId })
    })
    return () => {
      active = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [imageId])

  const label = source ? `发送给 AI 的图片 · ${source}` : '发送给 AI 的图片'
  const current = preview?.id === imageId ? preview : undefined
  return <figure className="chat-image">
    <figcaption>{label}</figcaption>
    {current?.url && current.url !== failedUrl
      ? <img src={current.url} alt={label} onError={() => setFailedUrl(current.url)} />
      : <span role="status">{imageId && !current ? '正在加载图片…' : '图片无法预览'}</span>}
  </figure>
}

function ToolActivityCard({ activity, live }: { activity: ToolActivity; live: boolean }) {
  const [selectedView, setSelectedView] = useState<'model' | 'raw'>()
  const hasModelResult = activity.modelResult !== undefined
  const view = selectedView ?? (hasModelResult ? 'model' : 'raw')
  const result = view === 'model' && hasModelResult ? activity.modelResult : activity.result
  const lcscResult = view === 'raw' ? parseLcscCatalogResult(activity.result) : null
  const call = <details className="chat-tool-call">
    <summary>
      <span className={`chat-tool-status ${activity.status}`} />
      <strong>{activity.kind === 'command' ? '命令' : '工具'} · {activity.name}</strong>
      <span className="chat-tool-summary">{activity.summary}</span>
      <span className="chat-tool-state">{toolStatusLabel(activity.status, live)}</span>
      <ChevronDown size={13} />
    </summary>
    <div className="chat-tool-detail">
      <div><span>输入参数</span><pre>{formatActivityValue(activity.args)}</pre></div>
      {hasModelResult && <div className="chat-tool-view-switch" role="group" aria-label="工具结果视图">
        <button type="button" className={view === 'model' ? 'active' : ''} onClick={() => setSelectedView('model')}>模型输入</button>
        <button type="button" className={view === 'raw' ? 'active' : ''} onClick={() => setSelectedView('raw')}>原始输出</button>
      </div>}
      {lcscResult && <LcscCatalogResult result={lcscResult} />}
      {result && !lcscResult && <div><span>{view === 'model' ? '模型输入' : activity.status === 'running' ? '当前输出' : '原始输出'}</span><pre>{result}</pre></div>}
      {activity.durationMs !== undefined && <span className="chat-tool-duration">耗时 {(activity.durationMs / 1000).toFixed(2)} 秒</span>}
    </div>
  </details>
  if (!activity.pcbNotice) return call
  const failed = activity.status === 'failed'
  return <div className="pcb-write-receipt">
    <div className={`pcb-write-notice ${activity.status}`} role={failed ? 'alert' : 'status'}>
      <strong>{failed ? '⚠ PCB 写入异常' : 'PCB 写入结果'}</strong>
      <div>{activity.pcbNotice}</div>
    </div>
    {call}
  </div>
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
  const labels: Record<string, string> = {
    planning: '总体规划', running: '运行中', pausing: '阶段结束后暂停', paused: '已暂停', awaiting_user: '等待答复',
    awaiting_approval: '等待批准', approval_sent: '批准已发送', completed: '已完成', stage_blocked: '阶段质量门未通过', failed: '失败',
  }
  return labels[status] ?? status
}

function stageLabel(stage: string) {
  const labels: Record<string, string> = {
    planning: '总体计划',
    requirements: '需求分析',
    components: '器件选型',
    schematic: '原理图',
    simulation: '仿真验证',
    pcb: 'PCB 布局',
    review: '最终审查',
  }
  return labels[stage] ?? stage
}

function formatDuration(value: number) {
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 1000) return `${Math.round(value)} ms`
  return `${(value / 1000).toFixed(1)} s`
}

function receiptStatus(r: SheetReceipt) {
  const written = { unknown: '写入结果待核对', none: '未写入', partial: '部分写入', all: '已写入' }[r.written]
  return `${written} · ${r.verified ? '核验通过' : '未通过核验'} · ${r.saved ? '已保存' : '未确认保存'}`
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
          <h1>应用设置</h1>
          <p className="page-subtitle">调整界面字号和 Agent 命令审批方式。</p>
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
