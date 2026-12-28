// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { listen } from '@tauri-apps/api/event'
import { invoke, isTauri } from '@tauri-apps/api/core'
import {
  ArrowUp,
  ArrowDown,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  CircleAlert,
  CircuitBoard,
  SlidersHorizontal,
  Download,
  History,
  Info,
  FileText,
  FlaskConical,
  Layers3,
  Microchip,
  PanelLeft,
  Plus,
  FolderOpen,
  RefreshCw,
  Send,
  Settings2,
  ShieldCheck,
  Square,
  Usb,
  Upload,
  Workflow,
  X,
  Zap,
} from 'lucide-react'
import './App.css'
import circuitArtwork from './assets/project-board.svg'
import ModelSettings, { refreshActiveModelProxy } from './ModelSettings'
import ResearchSettings from './ResearchSettings'
import LcscSettings from './LcscSettings'
import NetworkSettings from './NetworkSettings'
import EdaSandboxSettings from './EdaSandboxSettings'
import { useResearchBrowser } from './research-browser'
import SchematicReview from './SchematicReview'
import { schematicReviewEnabled } from '../shared/schematic-review'
import { readChatImage, saveChatImage, saveChatImageBlob } from './chat-image-store'
import { ChatError, ChatQuestion, QuestionAnswerSummary } from './ChatQuestion'
import { maxQuestionAnswerLength, questionAnswerText, type UserQuestionAnswer, type UserQuestionRequest, type UserQuestionResponse, type UserQuestionResult } from '../shared/user-question'
import type { DrawingMode, SheetReceipt } from '../shared/schematic-history.js'
import { createEasyedaProject, getCurrentEasyedaProject, listEasyedaWorkspaceProjects, openEasyedaProject, type EasyedaWorkspaceProject, type EasyedaWorkspaceProjectList } from './easyeda-bridge'
import type { EasyedaOpenDecision, EasyedaOpenResult } from '../shared/easyeda-project-opening'
import { createProject, createSession, hasBoundEdaProject, isBoardxProjectRecord, isProjectJoined, readActiveProjectId, readActiveSessionId, readProjects, saveActiveProjectId, saveActiveSessionId, saveProjects, settleRunningActivities, type BoardxProject, type ChatTimelineItem, type DesignModelMetric, type DesignSession, type DesignStageCheckpoint, type DesignStages, type Run, type ToolActivity } from './project-store'
import { WorkflowQuestionForm } from './WorkflowQuestionForm'
import { EdaWindowLink, offlineEdaMessage, useEdaWindowLink } from './EdaWindowLink'
import { BoardxMark, CopyReply, MoreActions, ReplyText, SessionList } from './ChatControls'
import { displayTimeline, toolLabel } from './chat-display'
import { SchDevFeedback, schDevRequest, type SchFeedbackTarget } from './SchDevFeedback'
import SipiResult from './SipiResult'
import SimulationResult from './SimulationResult'
import './ChatWorkspace.css'
type CommandRequest = { id: string; program: string; args: string[]; cwd: string; workspacePath: string; timeoutMs: number; createdAt: number }
type CommandExecutionResult = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }
type ApprovalMode = 'manual' | 'auto_safe' | 'allow_all'
type TaskStreamEvent =
  | { type: 'started'; workspace: string }
  | { type: 'design_run'; runId: string; resumed: boolean }
  | { type: 'diagnostic_run'; runId: string }
  | { type: 'agent_ready' }
  | { type: 'inserted'; text: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_start'; activity: ToolActivity }
  | { type: 'tool_update'; id: string; result: string; modelResult?: string }
  | { type: 'tool_end'; activity: ToolActivity }
  | { type: 'design_checkpoint'; checkpoint: DesignStageCheckpoint }
  | { type: 'model_image'; activityId: string; mimeType?: string; data?: string }
  | { type: 'user_question'; request: UserQuestionRequest }
  | ({ type: 'user_question_closed'; id: string } & ({ status: 'answered'; result: UserQuestionResult } | { status: 'cancelled' }))
  | { type: 'stage_started'; workflowId: string; stage: string; recovering: boolean }
  | { type: 'stage_waiting'; workflowId: string; stage: string }
  | { type: 'stage_done'; stage: string; artifact: string; metrics: DesignModelMetric[]; retryCount: number; verification: unknown; passed: boolean; cached: boolean; toolReceipts: unknown[] }
  | { type: 'done'; text: string; workspace: string; stopped?: boolean; stages?: DesignStages;
      designStatus?: 'finished' | 'review_required' | 'needs_reconciliation' | 'aborted' }
  | { type: 'error'; error: string }
type LiveTask = { text: string; activities: ToolActivity[]; timeline: ChatTimelineItem[] }
type QueuedMessage = { id: string; text: string; drawingMode: DrawingMode }
type MessageQueue = { messages: QueuedMessage[]; paused: boolean }
type ProjectEdaStatus = { state: 'checking' | 'matched' | 'mismatch' | 'unbound' | 'error'; detail?: string }
type QuestionDraft = {
  request: UserQuestionRequest
  step: number
  answers: UserQuestionAnswer[]
  supplement: string
  submitting?: 'answer' | 'cancel'
  error?: { title: string; message: string }
}
type ChatReply = LiveTask & {
  controller: AbortController
  checkpoints: DesignStageCheckpoint[]
  designRunId?: string
  diagnosticRunId?: string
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

const designSteps = [
  { key: 'requirements', icon: Bot },
  { key: 'components', icon: Microchip },
  { key: 'schematic', icon: Workflow },
  { key: 'simulation', icon: FlaskConical },
  { key: 'pcb', icon: Layers3 },
]

const starterPrompts = [
  { icon: Zap, title: '降压电源', description: '5 V 转 3.3 V · 1 A 设计与验证', prompt: '为一个 5V 输入、3.3V 输出的 1A 降压电源整理设计约束和验证清单' },
  { icon: Microchip, title: '低功耗传感器', description: 'ESP32-C3 环境监测节点架构', prompt: '分析一个基于 ESP32-C3 的低功耗环境传感器节点架构' },
  { icon: Usb, title: 'USB-C 供电', description: '输入级器件选型与保护方案', prompt: '生成 USB-C 供电输入级的器件选型要求与保护方案' },
]

function useLocalDay() {
  const [day, setDay] = useState(() => new Date().setHours(0, 0, 0, 0))
  useEffect(() => {
    const tomorrow = new Date(day)
    tomorrow.setDate(tomorrow.getDate() + 1)
    const timer = setTimeout(() => setDay(new Date().setHours(0, 0, 0, 0)), Math.max(0, tomorrow.getTime() - Date.now()))
    return () => clearTimeout(timer)
  }, [day])
  return day
}

function App() {
  const [schFeedback, setSchFeedback] = useState<SchFeedbackTarget>()
  const [schStatus, setSchStatus] = useState<{ project: string; enabled: boolean; bytes: number }>()
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [queues, setQueues] = useState<Record<string, MessageQueue>>({})
  const queuesRef = useRef(queues)
  const [activeReply, setActiveReply] = useState<ChatReply | null>(null)
  const replyRef = useRef<ChatReply | null>(null)
  const [apiReady, setApiReady] = useState<boolean | null>(null)
  const edaWindowLink = useEdaWindowLink()
  const { edaOffline } = edaWindowLink
  const edaMode = edaWindowLink.status.mode
  const [projects, setProjects] = useState<BoardxProject[]>(readProjects)
  const [activeProjectId, setActiveProjectId] = useState(readActiveProjectId)
  const [activeSessionId, setActiveSessionId] = useState(readActiveSessionId)
  const [showProjectMenu, setShowProjectMenu] = useState(false)
  const [projectBusy, setProjectBusy] = useState(false)
  const [projectError, setProjectError] = useState('')
  const [projectStoreReady, setProjectStoreReady] = useState(!isTauri())
  const [projectStoreError, setProjectStoreError] = useState('')
  const projectStoreLoadStarted = useRef(false)
  const projectSaveQueue = useRef(Promise.resolve())
  const projectBackupInput = useRef<HTMLInputElement>(null)
  const [projectEdaStatus, setProjectEdaStatus] = useState<Record<string, ProjectEdaStatus>>({})
  const [showEdaProjectPicker, setShowEdaProjectPicker] = useState(false)
  const [edaSavePrompt, setEdaSavePrompt] = useState<(Extract<EasyedaOpenResult, { status: 'confirm' }> & {
    target: string; resolve: (action?: EasyedaOpenDecision['action']) => void
  }) | null>(null)
  const [edaProjectList, setEdaProjectList] = useState<EasyedaWorkspaceProjectList | null>(null)
  const [edaProjectListLoading, setEdaProjectListLoading] = useState(false)
  const [edaProjectListError, setEdaProjectListError] = useState('')
  const projectActionRef = useRef(false)
  const [activeView, setActiveView] = useState('工作台')
  const [settingsCategory, setSettingsCategory] = useState('ai')
  useResearchBrowser(API_BASE)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [compact, setCompact] = useState(() => window.matchMedia('(max-width: 900px)').matches)
  const drawerOpen = compact && sidebarOpen
  const sidebarToggle = useRef<HTMLButtonElement>(null)
  const sidebarClose = useRef<HTMLButtonElement>(null)
  const projectPicker = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const media = window.matchMedia('(max-width: 900px)')
    const resize = () => setCompact(media.matches)
    media.addEventListener('change', resize)
    return () => media.removeEventListener('change', resize)
  }, [])

  useLayoutEffect(() => {
    if (!sidebarOpen) return
    const trigger = sidebarToggle.current
    sidebarClose.current?.focus()
    return () => { requestAnimationFrame(() => trigger?.focus()) }
  }, [sidebarOpen])

  function closeSidebar() {
    setShowProjectMenu(false)
    setSidebarOpen(false)
  }

  function selectView(name: string) {
    setActiveView(name)
    setSheetHistoryOpen(false)
    setShowProjectMenu(false)
    if (compact) setSidebarOpen(false)
  }
  const [fontScale, setFontScale] = useState(readStoredFontScale)
  const [chatError, setChatError] = useState<{ sessionId?: string; message: string }>()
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
  const turnsRef = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const lastScrollTop = useRef(0)
  const [readingHistory, setReadingHistory] = useState(false)
  const joinedProjects = projects.filter(isProjectJoined)
  const unjoinedProjects = projects.filter((project) => !isProjectJoined(project))
  const activeProject = joinedProjects.find((project) => project.id === activeProjectId)
  const todayStartTime = useLocalDay()
  const activeTodayProjects = projects
    .filter((project) => project.sessions.some((session) => Math.max(session.updatedAt ?? 0, session.createdAt ?? 0) >= todayStartTime))
    .sort((left, right) => {
      const latest = (project: BoardxProject) => project.sessions.reduce((value, session) => Math.max(value, session.updatedAt ?? 0, session.createdAt ?? 0), 0)
      return latest(right) - latest(left)
    })
  const drawingMode = activeProject?.drawingMode ?? 'normal'
  const activeSession = activeProject?.sessions.find((session) => session.id === activeSessionId) ?? activeProject?.sessions[0]
  useEffect(() => {
    if (!activeProjectId || !isTauri()) return
    let cancelled = false
    void schDevRequest<{ enabled: boolean; bytes: number }>('project_status', { project: activeProjectId }).then(status => {
      if (!cancelled) setSchStatus({ project: activeProjectId, ...status })
    }, () => { if (!cancelled) setSchStatus(undefined) })
    return () => { cancelled = true }
  }, [activeProjectId])
  const error = chatError?.sessionId === activeSession?.id ? chatError?.message : undefined
  function setError(message: string) {
    setChatError(message ? { sessionId: activeSession?.id, message } : undefined)
  }
  const runs = activeSession?.runs ?? []
  const workflow = runs.find(run => run.currentStage || run.checkpoints?.length)
  const stages = designSteps.map(({ key, icon }) => {
    const checkpoint = workflow?.checkpoints?.find(item => item.stage === key)
    const detail = checkpoint ? (checkpoint.passed ? '已核验' : '未通过') : workflow?.currentStage === key ? '进行中' : ''
    const state = checkpoint ? (checkpoint.passed ? 'ready' : 'failed') : workflow?.currentStage === key ? 'active' : 'planned'
    return { label: stageLabel(key), detail, icon, state }
  })
  const prompt = activeSession ? drafts[activeSession.id] ?? '' : ''
  const queue = activeSession ? queues[activeSession.id] : undefined
  const liveReply = activeReply?.sessionId === activeSession?.id ? activeReply : null
  const questionDraft = liveReply?.question
  const question = questionDraft?.request.questions[questionDraft.step]
  const currentAnswer = questionDraft?.answers[questionDraft.step]
  const questionBusy = Boolean(questionDraft?.submitting || liveReply?.stopRequested)
  const replyStatus = liveReply?.stopRequested ? '正在停止'
    : questionDraft?.submitting === 'answer' ? '正在提交回答'
    : questionDraft?.submitting === 'cancel' ? '正在取消询问'
    : questionDraft ? question ? '等待你回答' : '等待你确认'
    : researchVerification ? '等待搜索验证'
    : lcscLoginMessage ? '等待立创商城登录' : '正在回复'
  const canAdvanceQuestion = !questionBusy && (!question || (typeof currentAnswer === 'string'
    ? Boolean(currentAnswer.trim()) && currentAnswer.length <= maxQuestionAnswerLength
    : Boolean(currentAnswer && (currentAnswer.other !== undefined ? currentAnswer.other.trim() && currentAnswer.other.length <= maxQuestionAnswerLength : currentAnswer.selected.length))))
  const otherReplyRunning = Boolean(activeReply && !liveReply)
  const chatVisible = activeView !== '设置' && activeView !== '原理图 Review'
  useLayoutEffect(() => {
    function leaveChat() {
      const current = replyRef.current
      if (!current) return
      current.stopRequested = true
      current.controller.abort()
    }
    if (!chatVisible || replyRef.current && replyRef.current.sessionId !== activeSession?.id) leaveChat()
    window.addEventListener('pagehide', leaveChat)
    return () => window.removeEventListener('pagehide', leaveChat)
  }, [activeSession?.id, chatVisible])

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

  async function actOnSheet(receipt: SheetReceipt, action: 'before' | 'locate' | 'keep' | 'undo' | 'restore' | 'verify', index?: number) {
    if (!activeProject?.workspacePath || historyBusy || receipt.target.projectUuid !== activeProject.edaProjectUuid) return
    if (edaOffline && action !== 'before') {
      setHistoryNotice(offlineEdaMessage)
      return
    }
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
        setHistoryNotice(`${restored.sheetName} ${action === 'verify' ? '后台核验' : '恢复操作'} · ${receiptStatus(restored)} ${result.error ?? restored.warning ?? ''}`)
        setSheetHistoryOpen(true)
        setHistoryRevision(n => n + 1)
      }
    } catch (cause) { if (scope === historyScope.current) setHistoryNotice(cause instanceof Error ? cause.message : '原理图操作失败。') }
    finally { if (scope === historyScope.current) setHistoryBusy(false) }
  }

  function receiptCard(r: SheetReceipt, inHistory = false) {
    const latest = sheetHistory.find(item => item.target.sheetId === r.target.sheetId && !item.reverted &&
      !(item.background && (item.restoreOf || item.written === 'none' && !item.pendingVerification)))
    const canUndo = !r.reverted && (!latest || latest.id === r.id || latest.createdAt < r.createdAt)
    return <section className="sheet-receipt" key={r.id}>
      <header><strong>{r.sheetName} · {r.restoreOf ? '恢复图页' : r.background ? '后台写入' : drawingLabels[r.mode]}</strong><time>{new Date(r.createdAt).toLocaleString()}</time></header>
      <div className={r.saved && r.verified ? 'sheet-success' : 'sheet-warning'}>{r.reverted ? '已撤回' : receiptStatus(r)}</div>
      {r.drc && <div className={r.drc.status === 'passed' ? 'sheet-success' : 'sheet-warning'}>{r.drc.status === 'passed' ? 'DRC 通过' : r.drc.status === 'issues' ? `DRC：${r.drc.errors} 项错误，${r.drc.warnings} 项警告` : 'DRC 待核验'}</div>}
      {r.warning && <div className="sheet-warning">{r.warning}</div>}
      {inHistory && r.marks.length > 0 && <details><summary>全部变更 · {r.marks.length} 项</summary><div className="sheet-actions">{r.marks.map((mark, index) => <button key={index} className={mark.kind} disabled={historyBusy} onClick={() => void actOnSheet(r, 'locate', index)}>
        <i />定位 · {{ added: '新增', removed: '删除', changed: '修改' }[mark.kind]} {mark.label}
      </button>)}</div></details>}
      <div className="sheet-actions">
        {!r.background && <button disabled={historyBusy} onClick={() => void actOnSheet(r, 'before')}>查看修改前</button>}
        {!r.background && (finishedInspection === r.id ? <span>已结束查看</span> : <button disabled={historyBusy} onClick={() => void actOnSheet(r, 'keep')}>{r.saved && canUndo && r.mode === 'normal' ? '保留本次改动' : '清除彩框'}</button>)}
        {r.background && r.pendingVerification && <button disabled={historyBusy || !!activeReply} onClick={() => void actOnSheet(r, 'verify')}>核验当前图页</button>}
        {canUndo && (!r.background || (r.saved && !r.restoreOf)) && <button disabled={historyBusy || !!activeReply} onClick={() => void actOnSheet(r, 'undo')}>撤回本次改动</button>}
        {inHistory && !r.background && !canUndo && <button disabled={historyBusy || !!activeReply} onClick={() => void actOnSheet(r, 'restore')}>恢复到此批之前</button>}
      </div>
    </section>
  }

  function sheetResults(activity: ToolActivity, receipts: Map<string, SheetReceipt>) {
    const { sheetReview: group, sheetError, sheetReceipt: write } = activity
    return <>
      {activity.simulationRunId && activeProject?.workspacePath && <SimulationResult key={activity.simulationRunId}
        endpoint={`${API_BASE}/api/simulation/experiment`} workspacePath={activeProject.workspacePath}
        edaProjectUuid={activeProject.edaProjectUuid} projectId={activeProject.id} runId={activity.simulationRunId} />}
      {sheetError && <div className="sheet-warning">原理图写入失败 · {sheetError}</div>}
      {group && <details className="sheet-receipt">
          <summary>Review · {group.title} · {group.sheetName} · {group.items.length} 项</summary>
          <div className="sheet-actions">{group.items.map(item => {
            const receipt = receipts.get(item.receiptId)
            return <button key={`${item.receiptId}:${item.index}`} className={item.kind} disabled={!receipt || historyBusy}
              onClick={() => receipt && void actOnSheet(receipt, 'locate', item.index)}>
              <i />定位 · {{ added: '新增', removed: '删除', changed: '修改' }[item.kind]} {item.label}
            </button>
          })}</div>
        </details>}
      {write && <details className="sheet-receipt">
        <summary className={write.saved && write.verified && !write.warning ? 'sheet-success' : 'sheet-warning'}>
          {write.sheetName} · {write.reverted ? '已撤回' : receiptStatus(write)}{write.warning && ` · ${write.warning}`} · 查看详情
        </summary>
        {receiptCard(write)}
      </details>}
    </>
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
    if (!projectStoreReady) return
    try {
      saveActiveProjectId(activeProject?.id ?? '')
      saveActiveSessionId(activeSession?.id ?? '')
      if (isTauri()) {
        projectSaveQueue.current = projectSaveQueue.current
          .then(() => fetch(`${API_BASE}/api/chat-history`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projects }),
          }))
          .then(async response => {
            const body = await response.json().catch(() => null) as { error?: string } | null
            if (!response.ok) throw new Error(body?.error || '无法保存本地会话记录。')
            setProjectStoreError('')
          })
          .catch((cause: unknown) => {
            setProjectStoreError(cause instanceof Error ? cause.message : '无法保存本地会话记录。')
          })
      } else {
        saveProjects(projects)
      }
    } catch {
      setProjectStoreError('无法保存项目数据，请检查本地存储空间。')
    }
  }, [projects, activeProject?.id, activeSession?.id, projectStoreReady])

  function showLatestMessage() {
    followLatest.current = true
    const messages = chatMessagesRef.current
    if (messages) {
      messages.scrollTop = messages.scrollHeight
      lastScrollTop.current = messages.scrollTop
    }
    setReadingHistory(false)
  }

  const latestTurnId = liveReply?.id ?? runs[0]?.id
  useLayoutEffect(() => {
    if (chatVisible && latestTurnId) showLatestMessage()
    else setReadingHistory(false)
  }, [activeSession?.id, chatVisible, latestTurnId])

  useLayoutEffect(() => {
    const messages = chatMessagesRef.current
    const turns = turnsRef.current
    if (!messages || !turns || !latestTurnId) return
    // Both the viewport and its content can resize without a new stream event.
    const observer = new ResizeObserver(() => {
      if (followLatest.current || messages.scrollHeight - messages.clientHeight - messages.scrollTop <= 2) showLatestMessage()
      else setReadingHistory(true)
    })
    observer.observe(messages)
    observer.observe(turns)
    return () => observer.disconnect()
  }, [chatVisible, latestTurnId])

  useEffect(() => {
    if (!activeProject || initialProjectOpenedRef.current || edaMode === 'checking') return
    initialProjectOpenedRef.current = true
    void openBoardxProject(activeProject, { restoring: true })
  }, [activeProject?.id, edaMode])

  async function checkRuntime() {
    try {
      const response = await fetch(`${API_BASE}/health`)
      setApiReady(response.ok)
      if (response.ok && isTauri() && !projectStoreReady && !projectStoreLoadStarted.current) {
        projectStoreLoadStarted.current = true
        try {
          const historyResponse = await fetch(`${API_BASE}/api/chat-history`)
          const body = await historyResponse.json() as { projects?: unknown; initialized?: boolean; error?: string }
          if (!historyResponse.ok || !Array.isArray(body.projects)) throw new Error(body.error || '无法加载本地会话记录。')
          const projects = body.initialized ? normalizeStoredProjects(body.projects) : readProjects()
          setProjects(projects)
          setProjectStoreReady(true)
          setProjectStoreError('')
          if (!body.initialized && projects.length === 0) {
            const initializeResponse = await fetch(`${API_BASE}/api/chat-history`, {
              method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projects }),
            })
            if (!initializeResponse.ok) throw new Error('无法初始化本地会话数据库。')
          }
        } catch (cause) {
          projectStoreLoadStarted.current = false
          setProjectStoreError(cause instanceof Error ? cause.message : '无法加载本地会话记录。')
        }
      }
    } catch {
      setApiReady(false)
    }
  }

  useEffect(() => {
    void checkRuntime()
    const timer = window.setInterval(() => void checkRuntime(), 15000)
    return () => window.clearInterval(timer)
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
            const timeline = (run.timeline ?? []).map(item => ({ ...item }))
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
              eventCursor: Math.max(run.eventCursor ?? 0, update.eventBody?.cursor ?? 0),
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
    reply.question = update({ ...reply.question, error: undefined })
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
    const cancelling = 'cancelled' in value
    reply.question = { ...draft, submitting: cancelling ? 'cancel' : 'answer', error: undefined }
    publishReply(reply)
    setError('')
    try {
      const response = await fetch(`${API_BASE}/api/chat/replies/${reply.id}/questions/${draft.request.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(value),
      })
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null
        throw new Error(body?.error || `请求失败（HTTP ${response.status}），请重试。`)
      }
    } catch (cause) {
      if (replyRef.current !== reply || reply.question?.request.id !== draft.request.id) return
      reply.question = { ...draft, error: {
        title: cancelling ? '取消询问失败' : '回答提交失败',
        message: cause instanceof Error ? cause.message : '请检查连接后重试。',
      } }
      publishReply(reply)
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
      controller: new AbortController(), checkpoints: [],
      connected: false, ready: false, stopRequested: false,
      text: '', activities: [], timeline: [],
    }
    replyRef.current = reply
    publishReply(reply)
    setError('')
    setProjects((current) => current.map((item) => item.id !== project.id ? item : {
      ...item,
      sessions: item.sessions.map((chat) => chat.id !== session.id ? chat : {
        ...chat,
        title: chat.runs.length === 0 && chat.title === '新会话' ? message.text.slice(0, 48) : chat.title,
        updatedAt: Date.now(),
        runs: [{
          id: reply.id,
          prompt: reply.prompt,
          result: '',
          time: new Date().toLocaleTimeString(),
          mode: 'single',
          status: 'running',
        }, ...chat.runs.filter((run) => run.id !== reply.id)],
      }),
    }))

    let status: 'stopped' | 'failed' | 'completed' | 'review_required' | 'needs_reconciliation' | undefined
    let workspacePath = project.workspacePath
    const imageWrites: Promise<void>[] = []
    try {
      workspacePath ??= await invoke<string>('prepare_project_workspace', { projectName: project.name })
      if (!project.workspacePath) {
        setProjects((current) => current.map((item) => item.id === project.id ? { ...item, workspacePath } : item))
      }
      if (!reply.stopRequested) await refreshActiveModelProxy(API_BASE, reply.controller.signal)
      if (reply.stopRequested) {
        status = 'stopped'
      } else {
        const ticket = isTauri() ? await schDevRequest<{ ticket: string }>('ticket', {
          project: project.id, conversation: session.id, reply: reply.id, workspace: workspacePath,
          target: project.edaProjectUuid, mode: message.drawingMode,
        }).catch(() => undefined) : undefined
        const response = await fetch(`${API_BASE}/api/tasks/stream`, {
          method: 'POST',
          signal: reply.controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: reply.prompt, workspacePath, projectId: project.id, edaProjectUuid: project.edaProjectUuid, conversationId: session.id, replyId: reply.id,
            previousConversation: previousConversationText(session.runs), drawingMode: message.drawingMode, edaOffline,
            schRunTicket: ticket?.ticket,
          }),
        })
        const result = await consumeTaskStream(response, (event) => {
          if (event.type === 'started') {
            reply.connected = true
            if (reply.stopRequested) void stopRuntimeReply(reply)
          }
          if (event.type === 'agent_ready') reply.ready = true
          if (event.type === 'design_run') reply.designRunId = event.runId
          if (event.type === 'diagnostic_run') reply.diagnosticRunId = event.runId
          if (event.type === 'user_question') {
            reply.question = {
              request: event.request,
              step: 0,
              answers: event.request.questions.map((item) => item.type === 'text' ? '' : { selected: [] }),
              supplement: '',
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
          if (event.type === 'design_checkpoint') {
            reply.checkpoints = [...reply.checkpoints, event.checkpoint]
          }
          if (event.type === 'design_checkpoint' || (event.type === 'tool_end' && (event.activity.sheetReceipt || event.activity.pcbNotice))) {
            const snapshot = replySnapshot(reply)
            setProjects((current) => current.map((item) => item.id !== project.id ? item : {
              ...item,
              sessions: item.sessions.map((chat) => chat.id !== session.id ? chat : {
                ...chat,
                runs: chat.runs.map(run => run.id === reply.id ? { ...run, ...snapshot } : run),
              }),
            }))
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
        if (result.stopped || reply.stopRequested) status = 'stopped'
        else if (result.designStatus === 'finished') status = 'completed'
        else if (result.designStatus === 'review_required' || result.designStatus === 'needs_reconciliation') status = result.designStatus
        setApiReady(true)
      }
    } catch (cause) {
      reply.controller.abort()
      if (reply.stopRequested) status = 'stopped'
      else {
        status = 'failed'
        setError(cause instanceof Error ? cause.message : '无法连接 Pi Runtime。')
        if (!reply.connected) void checkRuntime()
      }
    } finally {
      await Promise.all(imageWrites)
      if (reply.stopRequested) status = 'stopped'
      if (reply.insertion) {
        restoreInsertion(reply)
        if (!status) setError('这条消息未能插入，已放回输入框。')
      }
      const snapshot = replySnapshot(reply)
      const run: Run = {
        id: reply.id,
        prompt: reply.prompt,
        ...snapshot,
        activities: settleRunningActivities(snapshot.activities),
        time: new Date().toLocaleTimeString(),
        mode: 'single',
        status,
      }
      setProjects((current) => current.map((item) => item.id === project.id ? {
        ...item,
        sessions: item.sessions.map((chat) => chat.id === session.id ? {
          ...chat,
          title: chat.runs.length === 0 && chat.title === '新会话' ? message.text.slice(0, 48) : chat.title,
          updatedAt: Date.now(),
          runs: [run, ...chat.runs.filter(item => item.id !== reply.id)],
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

  function setProjectEdaState(projectId: string, status: ProjectEdaStatus | undefined) {
    setProjectEdaStatus((current) => {
      const next = { ...current }
      if (status) next[projectId] = status
      else delete next[projectId]
      return next
    })
  }

  async function openSelectedEdaProject(uuid: string, name: string, restoring = false) {
    const { windows, boundId } = edaWindowLink.status
    const preferredTitle = windows.find(window => window.id === boundId)?.title
    let result = await openEasyedaProject(uuid, undefined, restoring, preferredTitle)
    while (result.status === 'confirm') {
      const prompt = result
      const action = await new Promise<EasyedaOpenDecision['action'] | undefined>(resolve => {
        setEdaSavePrompt({ ...prompt, target: name, resolve })
      })
      setEdaSavePrompt(null)
      if (!action) return
      result = await openEasyedaProject(uuid, { action, snapshot: prompt.snapshot }, restoring, preferredTitle)
    }
    if (result.project.uuid !== uuid) throw new Error('嘉立创 EDA 返回的工程与所选工程不一致。')
    if (!restoring && result.windowTitle) edaWindowLink.send({ action: 'openProject', title: result.windowTitle })
    return result.project
  }

  async function verifyBoundEasyedaProject(project: BoardxProject, restoring: boolean): Promise<boolean> {
    if (!hasBoundEdaProject(project)) {
      setProjectEdaState(project.id, { state: 'unbound', detail: '未绑定嘉立创EDA工程，项目仍可使用，但不会自动打开或校验EDA工程。' })
      return true
    }
    if (edaOffline) {
      setProjectEdaState(project.id, undefined)
      return true
    }
    setProjectEdaState(project.id, { state: 'checking', detail: '正在校验当前嘉立创EDA工程…' })
    try {
      const opened = await openSelectedEdaProject(project.edaProjectUuid, project.name, restoring)
      if (!opened) {
        setProjectEdaState(project.id, projectEdaStatus[project.id])
        return false
      }
      setProjectEdaState(project.id, { state: 'matched', detail: `已打开并校验绑定工程“${opened.name}”。` })
      return true
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : '未知错误'
      setProjectEdaState(project.id, { state: 'error', detail })
      const message = `无法打开项目“${project.name}”绑定的嘉立创 EDA 工程：${detail}`
      if (showEdaProjectPicker) setEdaProjectListError(message)
      else setProjectError(message)
      return false
    }
  }

  async function openBoardxProject(project: BoardxProject, { restoring = false, nested = false } = {}): Promise<boolean> {
    if (!nested) {
      if (projectActionRef.current) return false
      projectActionRef.current = true
      setProjectBusy(true)
    }
    setProjectError('')
    const wasJoined = isProjectJoined(project)
    const rollbackActivation = () => {
      if (restoring) {
        setActiveProjectId('')
        setActiveSessionId('')
      }
    }
    let projectToOpen = project
    let succeeded = false
    try {
      const workspacePath = projectToOpen.workspacePath
        ? await invoke<string>('ensure_project_workspace', { path: projectToOpen.workspacePath })
        : await invoke<string>('prepare_project_workspace', { projectName: projectToOpen.name })
      if (workspacePath !== projectToOpen.workspacePath) {
        projectToOpen = { ...projectToOpen, workspacePath }
      }
      const verified = await verifyBoundEasyedaProject(projectToOpen, restoring)
      if (!verified) {
        if (restoring) {
          rollbackActivation()
          setProjectError((current) => current ? `${current} 已暂停激活“${projectToOpen.name}”，请解决后重新加入或切换。` : `项目“${projectToOpen.name}”的嘉立创EDA工程校验失败，已暂停激活。`)
        }
        return false
      }
      setProjects((current) => current.map((item) => item.id === projectToOpen.id ? {
        ...item,
        workspacePath,
        joined: wasJoined ? item.joined : true,
      } : item))
      initialProjectOpenedRef.current = true
      setActiveProjectId(projectToOpen.id)
      setActiveSessionId(projectToOpen.sessions[0]?.id ?? '')
      setShowProjectMenu(false)
      if (!restoring) selectView('工作台')
      succeeded = true
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '无法准备 AI 工作路径。'
      if (showEdaProjectPicker) setEdaProjectListError(message)
      else setProjectError(message)
      rollbackActivation()
    } finally {
      if (!nested) {
        projectActionRef.current = false
        setProjectBusy(false)
        if (!succeeded) setShowProjectMenu(false)
      }
    }
    return succeeded
  }

  function leaveProject(project: BoardxProject) {
    if (projectBusy || projectActionRef.current) return
    setProjectError('')
    setProjects((current) => current.map((item) => item.id === project.id ? { ...item, joined: false } : item))
    if (project.id === activeProjectId) {
      setActiveProjectId('')
      setActiveSessionId('')
    }
    setProjectEdaState(project.id, undefined)
    setShowProjectMenu(false)
  }

  function projectBindingLabel(project: BoardxProject): string {
    if (!hasBoundEdaProject(project)) return '未绑定 EDA 工程'
    if (edaOffline) return 'EDA 工程未连接'
    const status = projectEdaStatus[project.id]
    if (!status) return '待校验 EDA 工程'
    if (status.state === 'checking') return '正在校验 EDA 工程'
    if (status.state === 'matched') return 'EDA 工程已校验一致'
    if (status.state === 'mismatch') return 'EDA 工程不一致'
    if (status.state === 'unbound') return '未绑定 EDA 工程'
    return 'EDA 绑定校验失败'
  }

  function projectMenuStatusLabel(project: BoardxProject): string {
    if (project.id === activeProject?.id) return '当前激活'
    return isProjectJoined(project) ? '已加入 · 未激活' : '未加入'
  }

  async function refreshProjectEdaStatuses() {
    if (!projects.length || edaOffline) return
    try {
      const { windows, boundId } = edaWindowLink.status
      const current = await getCurrentEasyedaProject(windows.find(window => window.id === boundId)?.title)
      setProjectEdaStatus(() => {
        const next: Record<string, ProjectEdaStatus> = {}
        for (const project of projects) {
          if (!hasBoundEdaProject(project)) {
            next[project.id] = { state: 'unbound', detail: '未绑定嘉立创EDA工程，项目仍可使用，但不会自动打开或校验EDA工程。' }
          } else if (project.edaProjectUuid === current.uuid) {
            next[project.id] = { state: 'matched', detail: `当前嘉立创EDA工程“${current.name}”与项目绑定一致。` }
          } else {
            next[project.id] = {
              state: 'mismatch',
              detail: `当前EDA工程为“${current.name}”，与绑定工程不一致；激活此项目时将要求打开绑定工程。`,
            }
          }
        }
        return next
      })
    } catch (cause) {
      const detail = `无法校验嘉立创EDA工程：${cause instanceof Error ? cause.message : '未知错误'}`
      setProjectEdaStatus((existing) => {
        const next = { ...existing }
        for (const project of projects) {
          if (!hasBoundEdaProject(project)) next[project.id] = { state: 'unbound', detail: '未绑定嘉立创EDA工程，项目仍可使用，但不会自动打开或校验EDA工程。' }
          else next[project.id] = { state: 'error', detail }
        }
        return next
      })
    }
  }

  function toggleProjectMenu() {
    const willOpen = !showProjectMenu
    setShowProjectMenu(willOpen)
    if (willOpen) void refreshProjectEdaStatuses()
  }

  function projectStatusTitle(project: BoardxProject): string {
    if (edaOffline && hasBoundEdaProject(project)) return offlineEdaMessage
    const status = projectEdaStatus[project.id]
    if (status?.detail) return status.detail
    return projectBindingLabel(project)
  }

  function projectStatusClass(project: BoardxProject): string {
    if (edaOffline && hasBoundEdaProject(project)) return 'pending'
    const status = projectEdaStatus[project.id]?.state
    if (status === 'matched') return 'verified'
    if (status === 'mismatch') return 'mismatch'
    if (status === 'error') return 'failed'
    if (status === 'unbound' || !hasBoundEdaProject(project)) return 'unbound'
    return 'pending'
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
    if (projectActionRef.current) return
    if (edaOffline) {
      setProjectError(offlineEdaMessage)
      return
    }
    projectActionRef.current = true
    setProjectBusy(true)
    setProjectError('')
    try {
      const edaProject = await getCurrentEasyedaProject()
      const existingProject = projects.find((project) => project.edaProjectUuid === edaProject.uuid)
      if (existingProject) {
        setProjectEdaState(existingProject.id, { state: 'matched', detail: `当前嘉立创EDA工程“${edaProject.name}”与项目绑定一致。` })
        await openBoardxProject(existingProject, { nested: true })
        return
      }
      const name = window.prompt('为这个 Boardx 项目命名', edaProject.name)?.trim()
      if (!name) return
      const workspacePath = await invoke<string>('prepare_project_workspace', { projectName: name })
      const project = createProject(name, edaProject.uuid, workspacePath)
      setProjects((current) => [project, ...current])
      setProjectEdaState(project.id, { state: 'matched', detail: `当前嘉立创EDA工程“${edaProject.name}”与项目绑定一致。` })
      setActiveProjectId(project.id)
      setActiveSessionId('')
      selectView('工作台')
    } catch (cause) {
      setProjectError(cause instanceof Error ? cause.message : '无法读取当前嘉立创EDA工程。')
    } finally {
      projectActionRef.current = false
      setProjectBusy(false)
    }
  }

  async function createProjectFromBoardx() {
    if (projectActionRef.current) return
    if (edaOffline) {
      setProjectError(offlineEdaMessage)
      return
    }
    const name = window.prompt('输入 Boardx 项目名称')?.trim()
    if (!name) return
    if (!window.confirm('嘉立创EDA将创建同名工程并切换到新工程。当前未保存的修改可能丢失，是否继续？')) return
    projectActionRef.current = true
    setProjectBusy(true)
    setProjectError('')
    try {
      const workspacePath = await invoke<string>('prepare_project_workspace', { projectName: name })
      const edaProjectUuid = await createEasyedaProject(name)
      const project = createProject(name, edaProjectUuid, workspacePath)
      setProjects((current) => [project, ...current])
      setProjectEdaState(project.id, { state: 'checking', detail: '正在打开并校验新建的嘉立创EDA工程…' })
      try {
        const opened = await openSelectedEdaProject(edaProjectUuid, name)
        if (!opened) {
          setProjects(current => current.map(item => item.id === project.id ? { ...item, joined: false } : item))
          setProjectEdaState(project.id, undefined)
          return
        }
        setProjectEdaState(project.id, { state: 'matched', detail: `已打开并校验新建工程“${opened.name}”。` })
        setProjects((current) => current.map((item) => item.id === project.id ? { ...item, joined: true } : item))
        initialProjectOpenedRef.current = true
        setActiveProjectId(project.id)
        setActiveSessionId('')
        selectView('工作台')
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : '未知错误'
        setProjects((current) => current.map((item) => item.id === project.id ? { ...item, joined: false } : item))
        setProjectEdaState(project.id, { state: 'error', detail: `无法打开并校验新建工程：${detail}` })
        setProjectError(`Boardx 项目和嘉立创EDA工程已创建并关联，但无法打开并校验工程：${detail}。项目已放入全部本机项目，可在嘉立创EDA就绪后重新加入；当前激活项目未改变。`)
      }
    } catch (cause) {
      setProjectError(cause instanceof Error ? cause.message : '无法在嘉立创EDA创建工程。')
    } finally {
      projectActionRef.current = false
      setProjectBusy(false)
    }
  }

  async function loadEdaWorkspaceProjects() {
    setEdaProjectListLoading(true)
    setEdaProjectListError('')
    try {
      setEdaProjectList(await listEasyedaWorkspaceProjects())
    } catch (cause) {
      setEdaProjectList(null)
      setEdaProjectListError(cause instanceof Error ? cause.message : '无法读取嘉立创 EDA 当前工作空间的工程列表。')
    } finally {
      setEdaProjectListLoading(false)
    }
  }

  function openEdaProjectPicker() {
    if (projectBusy || projectActionRef.current) return
    setShowProjectMenu(false)
    setShowEdaProjectPicker(true)
    void loadEdaWorkspaceProjects()
  }

  function closeEdaProjectPicker() {
    if (projectActionRef.current) return
    setShowEdaProjectPicker(false)
    setEdaProjectListError('')
  }

  async function addProjectFromEasyedaList(edaProject: EasyedaWorkspaceProject) {
    if (projectActionRef.current) return
    projectActionRef.current = true
    setProjectBusy(true)
    setProjectError('')
    setEdaProjectListError('')
    try {
      const existingProject = projects.find((project) => project.edaProjectUuid === edaProject.uuid)
      if (existingProject) {
        const opened = await openBoardxProject(existingProject, { nested: true })
        if (opened) setShowEdaProjectPicker(false)
        return
      }
      const name = (edaProject.name || '').trim() || '未命名工程'
      const duplicateName = projects.find((project) => project.name === name)
      if (duplicateName) {
        throw new Error(`已存在同名 Boardx 项目“${name}”，无法自动创建。请先修改原项目名称或移除原项目。`)
      }
      const opened = await openSelectedEdaProject(edaProject.uuid, name)
      if (!opened) return
      let workspacePath: string
      try {
        workspacePath = await invoke<string>('prepare_project_workspace', { projectName: name })
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : '未知错误'
        throw new Error(`无法为工程“${name}”创建工作区：${detail}。未创建 Boardx 项目。`)
      }
      const project = createProject(name, edaProject.uuid, workspacePath)
      setProjects((current) => [project, ...current])
      setProjectEdaState(project.id, { state: 'matched', detail: `已打开并校验嘉立创EDA工程“${opened.name}”。` })
      initialProjectOpenedRef.current = true
      setActiveProjectId(project.id)
      setActiveSessionId('')
      setShowEdaProjectPicker(false)
      setShowProjectMenu(false)
      selectView('工作台')
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '无法添加嘉立创EDA工程。'
      setEdaProjectListError(message)
      setProjectError(message)
    } finally {
      projectActionRef.current = false
      setProjectBusy(false)
    }
  }

  function addSession() {
    if (!activeProject) return
    const session = createSession()
    setProjects((current) => current.map((project) => project.id === activeProject.id ? { ...project, sessions: [session, ...project.sessions] } : project))
    setActiveSessionId(session.id)
    selectView('工作台')
  }

  async function exportProjectBackup() {
    if (!activeProject) return
    try {
      const images: Record<string, { mimeType: string; data: string }> = {}
      const imageIds = new Set(activeProject.sessions.flatMap(session => session.runs.flatMap(run =>
        (run.timeline ?? []).flatMap(item => item.type === 'image' && item.imageId ? [item.imageId] : []))))
      for (const id of imageIds) {
        const image = await readChatImage(id)
        if (!image) continue
        const bytes = new Uint8Array(await image.arrayBuffer())
        let binary = ''
        for (const byte of bytes) binary += String.fromCharCode(byte)
        images[id] = { mimeType: image.type, data: btoa(binary) }
      }
      downloadText(`${safeFileName(activeProject.name)}.boardx-backup.json`, JSON.stringify({
        format: 'boardx-project-backup', version: 1, project: withoutDiagnostics(activeProject), images,
      }, null, 2), 'application/json;charset=utf-8')
    } catch (cause) {
      setProjectError(cause instanceof Error ? `无法导出项目备份：${cause.message}` : '无法导出项目备份。')
    }
  }

  async function importProjectBackup(file?: File) {
    if (!file) return
    try {
      const backup: unknown = JSON.parse(await file.text())
      if (!isProjectBackup(backup)) throw new Error('备份文件格式无效。')
      if (projects.some(project => project.id === backup.project.id)) {
        throw new Error('此项目 ID 已存在。请先切换到原项目，或使用不包含重复项目的备份。')
      }
      const existingIds = new Set(projects.flatMap(project => [project.id, ...project.sessions.flatMap(session => [session.id, ...session.runs.map(run => run.id)])]))
      const importedIds = [backup.project.id, ...backup.project.sessions.flatMap(session => [session.id, ...session.runs.map(run => run.id)])]
      if (importedIds.some(id => existingIds.has(id)) || new Set(importedIds).size !== importedIds.length) {
        throw new Error('备份中有与本机项目、会话或记录重复的 ID，未导入任何项目。')
      }
      for (const [id, image] of Object.entries(backup.images)) {
        const binary = atob(image.data)
        const bytes = new Uint8Array(binary.length)
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
        await saveChatImageBlob(id, new Blob([bytes], { type: image.mimeType }))
      }
      setProjects(current => [withoutDiagnostics(backup.project), ...current])
      setProjectError('')
    } catch (cause) {
      setProjectError(cause instanceof Error ? `项目备份导入失败：${cause.message}` : '项目备份导入失败。')
    } finally {
      if (projectBackupInput.current) projectBackupInput.current.value = ''
    }
  }

  function exportSessionMarkdown(session: DesignSession) {
    if (!activeProject) return
    const sections = [`# ${session.title}`, '', `项目：${activeProject.name}`, '']
    for (const run of [...session.runs].reverse()) {
      sections.push(`## ${run.time}`, '', `### 用户`, '', run.prompt, '')
      for (const item of run.timeline ?? []) {
        if (item.type === 'user') sections.push('### 用户（续加）', '', item.content, '')
        if (item.type === 'text') sections.push('### Boardx', '', item.content, '')
        if (item.type === 'question_answer') {
          sections.push('### 用户确认', '', ...item.result.answers.map(answer => `- ${answer.question.title}：${questionAnswerText(answer.answer)}`))
          if (item.result.supplement) sections.push('', item.result.supplement)
          sections.push('')
        }
        if (item.type === 'activity') {
          const activity = run.activities?.find(candidate => candidate.id === item.activityId)
          if (activity) sections.push(`> 工具：${activity.name} · ${activity.summary} · ${activityStatusLabel(activity.status)}`, '')
        }
        if (item.type === 'image') sections.push(`> 图片记录${item.imageId ? `（${item.imageId}）` : ''}；二进制图片包含在项目备份中。`, '')
      }
      if (!run.timeline?.some(item => item.type === 'text') && run.result) sections.push('### Boardx', '', run.result, '')
    }
    downloadText(`${safeFileName(session.title)}.md`, sections.join('\n'), 'text/markdown;charset=utf-8')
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
    <div className="app-shell ide-shell boardx-workspace" onKeyDown={event => {
      if (event.key === 'Escape' && schFeedback) { setSchFeedback(undefined); return }
      if (event.key !== 'Escape' || historyImage || event.defaultPrevented || document.querySelector(':popover-open, dialog[open]')) return
      if (showEdaProjectPicker) closeEdaProjectPicker()
      else if (showProjectMenu) { setShowProjectMenu(false); projectPicker.current?.focus() }
      else if (drawerOpen || (event.target as Element).closest('#workspace-sidebar')) closeSidebar()
      else if (sheetHistoryOpen) setSheetHistoryOpen(false)
      else if (chatVisible && activeView !== '工作台') selectView('工作台')
    }}>
      {schFeedback && <SchDevFeedback key={`${schFeedback.reply}:${schFeedback.event ?? ''}`} target={schFeedback}
        live={liveReply?.id === schFeedback.reply} onClose={() => setSchFeedback(undefined)} />}
      {drawerOpen && <div className="drawer-shade" onClick={closeSidebar} aria-hidden="true" />}
      <aside id="workspace-sidebar" role={compact ? 'dialog' : undefined} aria-modal={drawerOpen || undefined} aria-label="项目与会话" onKeyDown={event => {
        if (!drawerOpen || event.key !== 'Tab') return
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, input:enabled, [tabindex="0"]')).filter(item => item.getClientRects().length)
        const first = items[0]
        const last = items[items.length - 1]
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
      }} className={`sidebar ${sidebarOpen ? '' : 'collapsed'}`}>
        <div className="sidebar-heading">
          <button className="workspace-home" onClick={() => selectView('工作台')} aria-label="返回工作台"><BoardxMark size={24} />Boardx</button>
          <button ref={sidebarClose} className="icon-button" onClick={closeSidebar} title="收起工作区侧栏" aria-label="关闭侧栏"><X size={17} /></button>
        </div>

        <div className="project-menu-wrap" onBlur={event => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setShowProjectMenu(false)
        }}>
          <div className="project-picker-row">
            <button ref={projectPicker} className="project-picker" onClick={toggleProjectMenu} aria-expanded={showProjectMenu}>
              <div className="project-icon"><FolderOpen size={17} /></div>
              <div className="project-copy">
                <strong>{activeProject?.name ?? '选择项目'}</strong>
                <span title={activeProject?.workspacePath ?? ''}>{activeProject ? `${activeProject.sessions.length} 个会话 · ${projectBindingLabel(activeProject)}` : '尚未激活工作区项目'}</span>
              </div>
              <ChevronDown size={15} className="muted-icon" />
            </button>
          </div>
          {showProjectMenu && <div className="project-menu" role="menu">
            <div className="project-menu-section-heading"><span>工作区已加入项目</span><small>{joinedProjects.length}</small></div>
            {joinedProjects.map((project) => <div key={project.id} className={`project-menu-row ${project.id === activeProject?.id ? 'selected' : ''}`}>
              <button className={`project-menu-item ${project.id === activeProject?.id ? 'selected' : ''}`} role="menuitem" disabled={projectBusy} onClick={() => void openBoardxProject(project)}>
                <FolderOpen size={15} />
                <span className="project-menu-item-copy">
                  <strong>{project.name}</strong>
                  <small>{project.sessions.length} 个会话 · {projectMenuStatusLabel(project)} · {projectBindingLabel(project)}</small>
                </span>
              </button>
              <button className="project-menu-leave" type="button" disabled={projectBusy} title="移回全部本机项目，保留项目、会话和EDA绑定" aria-label={`退出项目 ${project.name}`} onClick={() => leaveProject(project)}><X size={13} /></button>
            </div>)}
            {joinedProjects.length === 0 && <div className="project-menu-empty">工作区还没有已加入项目，可从下方全部本机项目加入。</div>}

            <div className="project-menu-section-heading project-menu-all-heading"><span>全部本机项目</span><small>{unjoinedProjects.length}</small></div>
            {unjoinedProjects.map((project) => <div key={project.id} className="project-menu-row">
              <button className="project-menu-item" role="menuitem" disabled={projectBusy} onClick={() => void openBoardxProject(project)}>
                <FolderOpen size={15} />
                <span className="project-menu-item-copy">
                  <strong>{project.name}</strong>
                  <small>{project.sessions.length} 个会话 · 未加入 · {projectBindingLabel(project)}</small>
                </span>
              </button>
              <button className="project-menu-join" type="button" disabled={projectBusy} title="加入工作区并打开绑定的 EDA 工程" aria-label={`加入项目 ${project.name}`} onClick={() => void openBoardxProject(project)}><Plus size={13} />加入</button>
            </div>)}
            {unjoinedProjects.length === 0 && <div className="project-menu-empty">全部本机项目都已加入工作区。</div>}
            {projects.length === 0 && <div className="project-menu-empty">还没有项目</div>}

            <div className="project-menu-actions">
              {activeProject && <button className="project-menu-link" disabled={projectBusy} onClick={() => void changeProjectWorkspace()}><FolderOpen size={14} />设置 AI 工作路径</button>}
              <button className="project-menu-link" disabled={projectBusy} onClick={() => void refreshProjectEdaStatuses()}><ShieldCheck size={14} />刷新嘉立创EDA校验</button>
              <button className="project-menu-create" disabled={projectBusy} onClick={openEdaProjectPicker}><Plus size={15} />添加工程</button>
              <div hidden aria-hidden="true">
                <button className="project-menu-create" disabled={projectBusy} onClick={() => void createProjectFromBoardx()}><Plus size={15} />{projectBusy ? '正在创建工程…' : '在 Boardx 新建同名嘉立创EDA工程'}</button>
                <button className="project-menu-link" disabled={projectBusy} onClick={() => void addProjectFromCurrentEasyeda()}><FolderOpen size={14} />关联当前嘉立创EDA工程</button>
              </div>
            </div>
          </div>}
        </div>

        {sidebarOpen && activeProject && <SessionList key={activeProject.id} sessions={activeProject.sessions} today={todayStartTime}
          selected={chatVisible ? activeSession?.id : undefined} onAdd={addSession} onExport={exportSessionMarkdown}
          onOpen={id => { setActiveSessionId(id); selectView('工作台') }} />}
        <nav className="workspace-links" aria-label="工作台导航">
          {[
            ...(!chatVisible ? [{ name: '工作台', icon: CircuitBoard }] : []),
            ...(activeSession ? [{ name: '设计任务', icon: FileText }, { name: '设计流程', icon: Workflow }] : []),
            ...(schematicReviewEnabled ? [{ name: '原理图 Review', icon: Workflow }] : []),
            { name: '设置', icon: Settings2 },
          ].map(({ name, icon: Icon }) => <button key={name} aria-current={activeView === name ? 'page' : undefined}
            onClick={() => selectView(name)}><Icon size={16} />{name}</button>)}
        </nav>
      </aside>

      <main className="main-area" inert={drawerOpen}>
        <header className="topbar">
          <div className="breadcrumbs">
            <button ref={sidebarToggle} className="sidebar-toggle" title={activeProject?.name ?? '项目与会话'} aria-label={sidebarOpen ? '收起工作区侧栏' : '展开工作区侧栏'} aria-expanded={sidebarOpen} aria-controls="workspace-sidebar" onClick={() => sidebarOpen ? closeSidebar() : setSidebarOpen(true)}>
              <PanelLeft size={17} /><span>{activeProject?.name ?? 'Boardx'}</span>
            </button>
            {!chatVisible && <><span className="crumb-slash">/</span><strong>{activeView}</strong></>}
          </div>
          {activeProject && <span className={`project-eda-status ${projectStatusClass(activeProject)}`} title={projectStatusTitle(activeProject)}><CircuitBoard size={14} /><span>{projectBindingLabel(activeProject)}</span></span>}
          {chatVisible && activeProject && <MoreActions label="更多操作">
            {activeSession && <button onClick={() => selectView('会话信息')}><Info size={16} />会话信息</button>}
            {activeSession && <button onClick={() => exportSessionMarkdown(activeSession)}><FileText size={16} />导出 Markdown</button>}
             <button onClick={() => { selectView('工作台'); setSheetHistoryOpen(true) }}><History size={16} />原理图历史</button>
             {schStatus?.project === activeProject.id && <button onClick={() => {
               const { project, enabled } = schStatus
               void schDevRequest<{ enabled: boolean }>('project_enabled', { project, enabled: !enabled }).then(result => {
                 setSchStatus(current => current?.project === project ? { ...current, enabled: result.enabled } : current)
               }, () => setProjectError('无法更改 SCH DEV 记录设置。'))
             }}><Settings2 size={16} />{schStatus.enabled ? '暂停新回复诊断记录' : '启用新回复诊断记录'} · {(schStatus.bytes / 1048576).toFixed(1)} MB</button>}
            <hr />
            <button onClick={() => void exportProjectBackup()}><Download size={16} />备份项目</button>
            <button onClick={() => projectBackupInput.current?.click()}><Upload size={16} />导入备份</button>
            <button onClick={() => {
              setSidebarOpen(true)
              setShowProjectMenu(true)
              requestAnimationFrame(() => projectPicker.current?.focus())
            }}><Settings2 size={16} />项目设置</button>
          </MoreActions>}
        </header>

        <div className="workspace-content">
          {lcscLoginMessage && <div className="lcsc-login-notice" role="status"><ShieldCheck size={15} /><span>{lcscLoginMessage}筛选任务已暂停，登录后可继续。</span><button className="text-button" disabled={lcscLoginBusy} onClick={() => void openLcscLogin()}>{lcscLoginBusy ? '正在打开…' : '打开登录页面'}</button><button className="new-project-button" disabled={lcscLoginBusy} onClick={() => void resumeLcscTask()}>{lcscLoginBusy ? '请稍候…' : '我已登录，继续'}</button></div>}
          {accessNotice && <div className="access-notice" role="status"><ShieldCheck size={15} /><span>{accessNotice}</span><button className="icon-button" title="关闭提示" aria-label="关闭提示" onClick={() => setAccessNotice('')}><X size={15} /></button></div>}
          {projectStoreError && <div className="error-banner project-error" role="alert"><span>会话存储：{projectStoreError}</span></div>}
          {projectError && <div className="error-banner project-error" role="status"><span>{projectError}</span><button className="icon-button" title="关闭提示" aria-label="关闭提示" onClick={() => setProjectError('')}><X size={15} /></button></div>}
          {pendingCommands.length > 0 && <section className="command-approval-list" aria-label="待审批的命令">
            {pendingCommands.map((command) => <article className="command-approval" key={command.id}>
              <div className="command-approval-heading"><ShieldCheck size={16} /><strong>命令执行确认</strong><span>超时 {Math.ceil(command.timeoutMs / 1000)} 秒</span></div>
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
                {[{ id: 'ai', label: 'AI 服务' }, { id: 'research', label: '资料检索' }, { id: 'lcsc', label: '立创商城' }, { id: 'network', label: '网络与代理' }, { id: 'eda-sandbox', label: 'EDA 沙箱' }, { id: 'app', label: '应用设置' }].map(category => <button type="button" key={category.id} aria-current={settingsCategory === category.id ? 'page' : undefined} className={settingsCategory === category.id ? 'selected' : ''} onClick={() => setSettingsCategory(category.id)}>{category.label}</button>)}
            </nav>
              <div className="settings-category-content">{settingsCategory === 'ai' ? <ModelSettings apiBase={API_BASE} /> : settingsCategory === 'research' ? <ResearchSettings apiBase={API_BASE} /> : settingsCategory === 'lcsc' ? <LcscSettings apiBase={API_BASE} /> : settingsCategory === 'network' ? <NetworkSettings apiBase={API_BASE} /> : settingsCategory === 'eda-sandbox' ? <EdaSandboxSettings apiBase={API_BASE} sessionId={activeSession?.id} /> : <CommandSettings approvalMode={approvalMode} onChange={setApprovalMode} fontScale={fontScale} onFontScaleChange={setFontScale} />}</div>
          </div> : !projectStoreReady ? <section className="project-empty-state"><h1>{projectStoreError ? '会话记录未加载' : '正在加载本地会话记录…'}</h1><p>{projectStoreError || '加载完成后再显示项目。'}</p></section> : !activeProject ? <section className="project-empty-state">
            <img src={circuitArtwork} className="project-art" alt="" />
            <h1>{projects.length ? '选择设计项目' : '开始硬件设计'}</h1>
            <p>{projects.length ? '点击项目打开，Boardx 会校验并自动打开绑定的嘉立创 EDA 工程。' : '从嘉立创 EDA 当前工作空间添加工程，Boardx 会自动创建同名项目并打开绑定工程。'}</p>
            {projects.length > 0 && <>
              <section className="project-empty-section" aria-label="当天活跃项目">
                <div className="project-empty-section-heading"><span>今天活跃的项目</span><small>{activeTodayProjects.length}</small></div>
                {activeTodayProjects.length > 0 ? <div className="project-all-list">
                  {activeTodayProjects.map((project) => <button type="button" className="project-all-row" key={project.id} disabled={projectBusy} onClick={() => void openBoardxProject(project)}>
                    <span className="project-all-copy"><strong>{project.name}</strong><span>{project.sessions.length} 个会话 · {projectBindingLabel(project)}</span></span>
                    <span className="project-all-action">{isProjectJoined(project) ? <><FolderOpen size={14} />打开</> : <><Plus size={14} />加入</>}</span>
                  </button>)}
                </div> : <p className="project-empty-hint">今天还没有会话或任务更新的项目。</p>}
              </section>
              <details className="project-empty-section project-empty-all" aria-label="全部项目">
                <summary>全部项目（{projects.length}）</summary>
                <div className="project-all-list">
                  {projects.map((project) => <button type="button" className="project-all-row" key={project.id} disabled={projectBusy} onClick={() => void openBoardxProject(project)}>
                    <span className="project-all-copy"><strong>{project.name}</strong><span>{project.sessions.length} 个会话 · {projectBindingLabel(project)}</span></span>
                    <span className="project-all-action">{isProjectJoined(project) ? <><FolderOpen size={14} />打开</> : <><Plus size={14} />加入</>}</span>
                  </button>)}
                </div>
              </details>
            </>}
            <div className="project-empty-actions">
              <button disabled={projectBusy} onClick={openEdaProjectPicker}><Plus size={20} /><span><strong>添加工程</strong><small>从嘉立创 EDA 当前工作空间选择工程，自动创建同名 Boardx 项目</small></span><ArrowUpRight size={16} /></button>
              <div hidden aria-hidden="true">
                <button disabled={projectBusy} onClick={() => void addProjectFromCurrentEasyeda()}><FolderOpen size={20} /><span><strong>关联当前工程</strong><small>使用嘉立创 EDA 中已打开的工程</small></span><ArrowUpRight size={16} /></button>
                <button disabled={projectBusy} onClick={() => void createProjectFromBoardx()}><Plus size={21} /><span><strong>新建同名工程</strong><small>在 EDA 个人空间创建空工程，不含 SCH 或 PCB 文档</small></span><ArrowUpRight size={16} /></button>
              </div>
            </div>
            {projectBusy && !showEdaProjectPicker && <p role="status">正在准备工程…</p>}
          </section> : <section className="chat-layout" aria-label="会话对话">
            <header className="chat-header">
              <div className="chat-heading-copy"><h1 title={activeSession?.title}>{activeSession?.title ?? '项目会话'}</h1></div>
              <button className="ide-action-button" title="原理图历史" aria-label="原理图历史" aria-expanded={sheetHistoryOpen} onClick={() => { setActiveView('工作台'); setSheetHistoryOpen(open => !open) }}><History size={17} /><span>原理图历史</span></button>
              <input ref={projectBackupInput} type="file" accept=".json,application/json" hidden onChange={event => void importProjectBackup(event.target.files?.[0])} />
              {activeSession && <button className="ide-action-button chat-new-session" title="新建会话" aria-label="新建会话" onClick={addSession}><Plus size={15} /><span>新建会话</span></button>}
            </header>
            {(historyBusy || historyNotice) && <div className="sheet-notice" role="status">{historyBusy ? '正在处理图页…' : historyNotice}{!historyBusy && <button aria-label="关闭提示" onClick={() => setHistoryNotice('')}><X size={14} /></button>}</div>}
            {sheetHistoryOpen && <aside className="sheet-history" aria-label="原理图历史">{sheetHistory.length ? sheetHistory.map(r => receiptCard(r, true)) : '当前项目暂无原理图快照'}</aside>}
            {historyImage && <dialog className="sheet-preview" ref={el => { if (el && !el.open) el.showModal() }} onClose={() => setHistoryImage(undefined)}>
              <header>修改前的图页<button aria-label="关闭预览" onClick={() => setHistoryImage(undefined)}><X size={18} /></button></header>
              <img src={`data:image/png;base64,${historyImage.image}`} alt="修改前的原理图" />
            </dialog>}

            {activeSession && activeView !== '工作台' && <section className="chat-session-info" aria-label={activeView}>
              <header><strong>{activeView}</strong><span>{runs.length} 条记录 · {liveReply ? replyStatus : drawingLabels[drawingMode] + '模式'}</span><button aria-label="关闭面板" onClick={() => selectView('工作台')}><X size={16} /></button></header>
              <div className="chat-info-content">
                {activeView === '设计任务' ? <div className="task-index">
                  {!runs.length && <span>当前会话还没有任务记录。</span>}
                  {runs.map(run => <button key={run.id} onClick={() => {
                    const target = document.getElementById(`exchange-${run.id}`)
                    target?.scrollIntoView({ behavior: 'smooth', block: 'center' })
                    target?.focus({ preventScroll: true })
                  }}><span>{run.prompt || runModeLabel(run.mode)}</span><small>{run.status ? workflowStatusLabel(run.status) : run.time}</small></button>)}
                </div> : <>
                <div className="chat-info-grid">
                  <div><span>项目</span><strong title={activeProject.name}>{activeProject.name}</strong></div>
                  <div><span>最近阶段</span><strong>{workflow?.currentStage ? stageLabel(workflow.currentStage) : '暂无记录'}</strong></div>
                  <div><span>执行引擎</span><strong>{runModeLabel(runs[0]?.mode ?? 'single')}</strong></div>
                </div>
                <div className="chat-pipeline" aria-label="设计流程">
                  {stages.map(({ label, detail, icon: Icon, state }) => <span className={state} key={label}><i>{state === 'ready' ? <Check size={12} /> : <Icon size={12} />}</i>{label} {detail}</span>)}
                </div>
                </>}
              </div>
            </section>}

            <div className="chat-viewport">
            <div className="chat-messages" ref={chatMessagesRef} aria-live="polite" onClickCapture={event => {
              // Inspecting details is intentional reading, not automatic stream growth.
              if ((event.target as Element).closest('summary, .tool-batch-toggle, .chat-tool-view-switch')) {
                const messages = event.currentTarget
                followLatest.current = false
                requestAnimationFrame(() => {
                  if (messages === chatMessagesRef.current && messages.scrollHeight - messages.clientHeight - messages.scrollTop <= 2) showLatestMessage()
                })
              }
            }} onScroll={({ currentTarget }) => {
              const remaining = currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight
              // A queued scroll from our own last write may arrive after an image has grown.
              if (remaining <= 8) followLatest.current = true
              else if (currentTarget.scrollTop < lastScrollTop.current) followLatest.current = false
              lastScrollTop.current = currentTarget.scrollTop
              setReadingHistory(Boolean(latestTurnId) && !followLatest.current)
            }}>
              {!activeSession && <div className="chat-empty-state"><FileText size={25} /><h2>先创建一个会话</h2><p>会话会保存在当前项目中。</p><button className="new-project-button" onClick={addSession}><Plus size={14} />新建会话</button></div>}
              {activeSession && runs.length === 0 && !liveReply && <div className="chat-empty-state">
                <div className="chat-empty-icon" aria-hidden="true"><BoardxMark size={40} /></div>
                <h2>开始设计</h2>
                <p><FolderOpen size={14} />{activeProject.name}</p>
                <div className="chat-suggestions">
                  {starterPrompts.map(({ icon: Icon, title, description, prompt }) => <button key={title} title={`发送：${prompt}`} aria-label={`发送示例：${title}，${description}`} onClick={() => submitMessage(prompt)} disabled={otherReplyRunning}>
                    <Icon size={18} aria-hidden="true" />
                    <span><strong>{title}</strong><small>{description}</small></span>
                    <ArrowUpRight size={16} aria-hidden="true" />
                  </button>)}
                </div>
              </div>}
              <div className="chat-turns" ref={turnsRef}>
              {[...runs].reverse().map((run) => {
                const streaming = run.id === liveReply?.id ? liveReply : null
                const diagnosticRunId = streaming?.diagnosticRunId ?? run.diagnosticRunId
                const feedback = isTauri() && (diagnosticRunId || schStatus?.project === activeProject?.id && schStatus !== undefined) && activeProject && activeSession
                  ? (event?: string) => setSchFeedback({ project: activeProject.id, conversation: activeSession.id, reply: run.id, run: diagnosticRunId, event }) : undefined
                return <article className="chat-exchange" id={`exchange-${run.id}`} tabIndex={-1} key={run.id}>
                {run.sourceReplyId ? <div className="chat-reply-status">长程设计 · {workflowStatusLabel(run.status ?? 'running')}</div> : <div className="chat-user-message">{run.prompt}</div>}
                <div className="chat-assistant-message">
                   <div className="chat-assistant-heading">
                     <BoardxMark /><strong>Boardx</strong>
                     {run.status === 'stopped' && <span className="chat-reply-status">已停止</span>}
                     {run.status === 'failed' && <span className="chat-reply-status failed"><CircleAlert size={14} />回复失败</span>}
                     {run.status === 'interrupted' && <span className="chat-reply-status">前台任务已中断</span>}
                     {(run.status === 'review_required' || run.status === 'needs_reconciliation') &&
                       <span className="chat-reply-status">{workflowStatusLabel(run.status)}</span>}
                     {streaming ? <span className="chat-thinking"><i />{replyStatus}</span> : <time>{run.time}</time>}
                   </div>
                  {streaming && researchVerification && <div className="chat-login-prompt" role="status"><strong>{researchVerification.service} 搜索验证</strong><p>{researchVerification.query}。请在弹出的内置浏览器中完成验证，最多等待 60 秒。验证通过后会继续当前搜索，超时后自动尝试下一来源。</p></div>}
                  {!streaming && !run.timeline?.length && <ReplyText text={run.result} />}
                   {feedback && <button type="button" className="text-button" onClick={() => feedback()}>开发反馈</button>}
                   <ToolTimeline timeline={streaming?.timeline ?? run.timeline ?? []} activities={streaming?.activities ?? run.activities ?? []} live={!!streaming} renderSheet={sheetResults} onFeedback={feedback} />
                  {streaming && lcscLoginMessage && <div className="chat-login-prompt" role="status"><strong>请登录立创商城</strong><p>{lcscLoginMessage}当前任务会在登录后继续。</p><div><button className="text-button" disabled={lcscLoginBusy} onClick={() => void openLcscLogin()}>{lcscLoginBusy ? '正在打开…' : '打开登录页面'}</button><button className="new-project-button" disabled={lcscLoginBusy} onClick={() => void resumeLcscTask()}>{lcscLoginBusy ? '请稍候…' : '我已登录，继续'}</button></div></div>}
                  {run.status === 'interrupted' && <div className="chat-reply-status">发送“继续”可接着做。涉及未确认的写入时会先回读 EDA。</div>}
                  {run.mode === 'temporal' && run.timeline?.length && ['failed', 'stage_blocked', 'completed', 'awaiting_approval'].includes(run.status ?? '') ? <ReplyText text={run.result} /> : null}
                  {run.mode === 'temporal' && run.status === 'awaiting_user' && run.question && <WorkflowQuestionForm
                    key={run.question.id}
                    request={run.question}
                    onSubmit={(questionId, result) => submitWorkflowAnswer(run, questionId, result)}
                  />}
                  {(run.mode !== 'single' || !!run.checkpoints?.length) && <details className="chat-run-details">
                    <summary><span>任务详情</span><span>{runModeLabel(run.mode)}{run.status ? ` · ${workflowStatusLabel(run.status)}` : ''}</span><ChevronDown size={13} /></summary>
                    <div className="chat-run-detail-content">
                      <div className="chat-run-meta"><span>执行模式 <strong>{runModeLabel(run.mode)}</strong></span><span>时间 <strong>{run.time}</strong></span>{run.workflowId && <span>工作流 <strong>{run.workflowId}</strong></span>}</div>
                      {run.currentStage && <div className="chat-run-meta"><span>当前阶段 <strong>{stageLabel(run.currentStage)}</strong></span></div>}
                      {run.plan && <section className="chat-stage-plan"><strong>质量模型总体计划</strong><p>{run.plan}</p></section>}
                      {run.stages && <div className="chat-stage-results">{Object.entries(run.stages).map(([stage, value]) => <section key={stage}><strong>{stageLabel(stage)}</strong><p>{value}</p></section>)}</div>}
                      {run.checkpoints && run.checkpoints.length > 0 && <div className="chat-stage-checkpoints">
                        {run.checkpoints.map((checkpoint, index) => <section key={`${run.id}:${checkpoint.stage}:${index}`}>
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
                  {!streaming && <CopyReply run={run} />}
                </div>
              </article>})}
              </div>
            </div>
            {readingHistory && <button className="chat-latest" type="button" onClick={showLatestMessage}><ArrowDown size={14} />回到最新</button>}
            </div>

            {error && <ChatError message={error} onDismiss={() => setError('')} />}
            {activeSession && <form className="chat-composer" onSubmit={(event) => { event.preventDefault(); submitComposer() }} onKeyDown={event => {
              if (event.target instanceof HTMLTextAreaElement && (event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                submitComposer()
              }
            }}>
              {queue && queue.messages.length > 0 && <section className="chat-queue" aria-label="消息队列">
                <div className="chat-queue-heading"><span>{queue.paused ? '队列已暂停' : '待发送消息'} · {queue.messages.length}</span>{queue.paused && <button className="chat-composer-action" type="button" disabled={Boolean(activeReply)} onClick={resumeQueue}>继续队列</button>}</div>
                <ol>{queue.messages.map((message) => <li key={message.id}><span title={message.text}>{message.text}</span><button className="chat-composer-action" type="button" onClick={() => changeQueue(activeSession.id, (current) => ({ ...current, messages: current.messages.filter((item) => item.id !== message.id) }))}>撤回</button></li>)}</ol>
              </section>}
              {questionDraft ? <>
                <ChatQuestion request={questionDraft.request} answers={questionDraft.answers} step={questionDraft.step}
                  supplement={questionDraft.supplement} disabled={questionBusy} onChange={changeQuestionAnswer}
                  onSupplement={supplement => changeQuestion(draft => ({ ...draft, supplement }))} />
                {questionDraft.error && <ChatError {...questionDraft.error} onDismiss={() => changeQuestion(draft => draft)} />}
                <div className="question-actions">
                  <div className="question-secondary">
                    <button className="chat-composer-action" type="button" disabled={liveReply?.stopRequested} onClick={stopCurrentReply}><Square size={11} />停止</button>
                    <button className="chat-composer-action" type="button" disabled={questionBusy} onClick={() => void resolveQuestion({ cancelled: true })}>{questionDraft.submitting === 'cancel' ? '取消中…' : '取消询问'}</button>
                  </div>
                  {questionDraft.step > 0 && <button className="chat-composer-action" type="button" disabled={questionBusy} onClick={() => changeQuestion(draft => ({ ...draft, step: draft.step - 1 }))}>上一步</button>}
                  <button className="send-button" type="submit" disabled={!canAdvanceQuestion}>
                    {question ? questionDraft.step + 1 === questionDraft.request.questions.length ? '核对回答' : '下一题' : questionDraft.submitting === 'answer' ? '提交中…' : <><Send size={14} />提交回答</>}
                  </button>
                </div>
              </> : <>
              <textarea value={prompt} onChange={event => {
                const value = event.currentTarget.value
                changeDraft(activeSession.id, () => value)
              }} placeholder={liveReply ? '补充要求或排队发送…' : runs.length ? '继续对话…' : '描述你的设计需求…'} aria-label="发送给 Boardx 的消息" rows={2} />
              <div className="chat-composer-footer">
                <label className="mode-picker">
                  <SlidersHorizontal size={14} />
                  <select className="drawing-mode" aria-label="下一条消息的原理图模式" value={drawingMode} onChange={event => {
                    const mode = event.currentTarget.value as DrawingMode
                    setProjects(items => items.map(p => p.id === activeProject.id ? { ...p, drawingMode: mode } : p))
                  }}>
                    <option value="normal">普通 · 写后查看</option><option value="yolo">YOLO · 自动保留</option><option value="sleep">Sleep · 无人值守</option>
                  </select>
                  <ChevronDown size={14} />
                </label>
                {(otherReplyRunning || liveReply?.insertion) && <span role="status">{otherReplyRunning ? '另一个会话正在回复' : '等待插入当前回复'}</span>}
                <div className="chat-composer-actions">
                  {liveReply && <button className="chat-composer-action" type="button" disabled={!prompt.trim() || !liveReply.ready || liveReply.stopRequested || Boolean(liveReply.insertion)} onClick={() => void insertMessage()}>插入</button>}
                  <button className={liveReply ? 'chat-composer-action' : 'send-button send-prompt'} type="submit" aria-label={liveReply ? '排队' : '发送'} title={liveReply ? '排队 (Ctrl+Enter)' : '发送 (Ctrl+Enter)'} aria-keyshortcuts="Control+Enter Meta+Enter" disabled={!prompt.trim() || otherReplyRunning}>
                    {liveReply ? '排队' : <ArrowUp size={19} />}
                  </button>
                  {liveReply && <button className="stop-reply" type="button" aria-label="停止" title="停止回复" disabled={liveReply.stopRequested} onClick={stopCurrentReply}><Square size={12} fill="currentColor" /></button>}
                </div>
              </div>
              </>}
            </form>}
          </section>}
        </div>
        <footer className="ide-status-bar"><span><i className={`status-dot ${apiReady ? 'online' : ''}`} />Pi Runtime {apiReady === null ? '连接中' : apiReady ? '已连接' : '未连接'}</span><EdaWindowLink {...edaWindowLink} /></footer>
      </main>
      {showEdaProjectPicker && <div className="eda-picker-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) closeEdaProjectPicker() }}>
        <section className="eda-project-picker" role="dialog" aria-modal="true" aria-labelledby="eda-project-picker-title">
          <header className="eda-project-picker-header">
            <div>
              <strong id="eda-project-picker-title">添加工程</strong>
              <small>嘉立创 EDA · {edaProjectList?.workspaceName ?? '当前工作空间'}</small>
            </div>
            <div className="eda-project-picker-header-actions">
              <button type="button" className="eda-picker-icon-button" title="刷新工程列表" aria-label="刷新工程列表" disabled={edaProjectListLoading || projectBusy} onClick={() => void loadEdaWorkspaceProjects()}><RefreshCw size={15} /></button>
              <button type="button" className="eda-picker-icon-button" title="关闭" aria-label="关闭添加工程" disabled={projectBusy} onClick={closeEdaProjectPicker}><X size={16} /></button>
            </div>
          </header>
          <div className="eda-project-picker-body">
            {edaProjectListError && <div className="eda-project-picker-error" role="alert">
              <span>{edaProjectListError}</span>
              <button type="button" disabled={edaProjectListLoading || projectBusy} onClick={() => void loadEdaWorkspaceProjects()}>重试</button>
            </div>}
            {edaProjectListLoading && <p className="eda-project-picker-status" role="status">正在读取当前工作空间的工程列表…</p>}
            {!edaProjectListLoading && !edaProjectListError && edaProjectList && edaProjectList.projects.length === 0 && <p className="eda-project-picker-status">当前工作空间没有可添加的工程。</p>}
            {!edaProjectListLoading && edaProjectList && edaProjectList.projects.length > 0 && <div className="eda-project-list">
              {edaProjectList.projects.map((project) => {
                const bound = projects.find((item) => item.edaProjectUuid === project.uuid)
                const location = [project.teamName, project.folderName].filter(Boolean).join(' / ')
                return <button type="button" key={project.uuid} className="eda-project-row" disabled={projectBusy} onClick={() => void addProjectFromEasyedaList(project)}>
                  <span className="eda-project-row-icon" aria-hidden="true"><CircuitBoard size={17} /></span>
                  <span className="eda-project-row-copy">
                    <strong>{project.name}</strong>
                    <small>{location ? `${location} · ` : ''}{bound ? `已绑定 Boardx 项目“${bound.name}”，将直接打开` : '将创建同名 Boardx 项目并打开'}</small>
                  </span>
                  <span className="eda-project-row-action">{projectBusy ? '请稍候…' : bound ? '打开' : '添加'}</span>
                </button>
              })}
            </div>}
          </div>
          <footer className="eda-project-picker-footer">
            {projectBusy ? <span role="status">正在打开工程并准备 Boardx 项目…</span> : <span>选择工程后将自动打开它；已绑定项目会直接复用，不会重复创建。</span>}
          </footer>
        </section>
      </div>}
      {edaSavePrompt && <dialog className="eda-project-picker eda-window-picker" aria-labelledby="eda-save-title"
        ref={element => { if (element && !element.open) element.showModal() }}
        onCancel={event => { event.preventDefault(); edaSavePrompt.resolve() }}>
        <header className="eda-project-picker-header">
          <div><strong id="eda-save-title">打开「{edaSavePrompt.target}」前要保存吗？</strong>
            <small>{edaSavePrompt.replacing ? `将在「${edaSavePrompt.replacing}」所在窗口切换工程，不保存会丢弃该窗口的未保存修改。` : '现有嘉立创 EDA 窗口会保持打开。'}</small></div>
        </header>
        <div className="eda-project-picker-body eda-save-details">
          {edaSavePrompt.projects.length > 0 && <p>已打开的其他工程：{edaSavePrompt.projects.join('、')}</p>}
          {edaSavePrompt.unsaved.length > 0 ? <><p>检测到未保存的文件：</p><ul>{edaSavePrompt.unsaved.map((title, index) => <li key={`${index}:${title}`}>{title}</li>)}</ul></> : <p>未检测到有未保存标记的文件。</p>}
        </div>
        <footer className="eda-project-picker-footer eda-window-picker-actions">
          <button type="button" autoFocus onClick={() => edaSavePrompt.resolve()}>取消</button>
          <button type="button" onClick={() => edaSavePrompt.resolve('skip')}>不保存并打开</button>
          <button className="primary" type="button" onClick={() => edaSavePrompt.resolve('save')}>保存并打开</button>
        </footer>
      </dialog>}
    </div>
  )
}

export default App

function replySnapshot(reply: ChatReply) {
  const checkpoints = reply.checkpoints.length ? reply.checkpoints : undefined
  return {
    result: reply.text,
    activities: reply.activities.length ? [...reply.activities] : undefined,
    timeline: reply.timeline.length ? reply.timeline.map(item => ({ ...item })) : undefined,
    checkpoints,
    designRunId: reply.designRunId,
    diagnosticRunId: reply.diagnosticRunId,
    currentStage: checkpoints?.at(-1)?.stage,
    metrics: checkpoints?.flatMap(item => item.metrics),
  }
}

function withoutDiagnostics(project: BoardxProject): BoardxProject {
  return { ...project, sessions: project.sessions.map(session => ({ ...session, runs: session.runs.map(run => ({
    ...run, diagnosticRunId: undefined, activities: run.activities?.map(activity => ({ ...activity, diagnosticEventId: undefined })),
  })) })) }
}

type ProjectBackup = {
  format: 'boardx-project-backup'
  version: 1
  project: BoardxProject
  images: Record<string, { mimeType: string; data: string }>
}

function isProjectBackup(value: unknown): value is ProjectBackup {
  if (typeof value !== 'object' || value === null) return false
  const backup = value as Partial<ProjectBackup>
  return backup.format === 'boardx-project-backup'
    && backup.version === 1
    && isBoardxProjectRecord(backup.project)
    && backup.project.sessions.every(session => typeof session.id === 'string'
      && Array.isArray(session.runs) && session.runs.every(run => typeof run.id === 'string'))
    && typeof backup.images === 'object'
    && backup.images !== null
    && Object.entries(backup.images).every(([id, image]) => Boolean(id)
      && typeof image === 'object' && image !== null
      && typeof image.mimeType === 'string' && /^image\//.test(image.mimeType)
      && typeof image.data === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(image.data))
}

function normalizeStoredProjects(value: unknown): BoardxProject[] {
  if (!Array.isArray(value)) throw new Error('本地会话文件格式无效；原文件已保留。')
  return value.filter(isBoardxProjectRecord).map(project => ({
    ...project,
    sessions: project.sessions.map(session => ({
      ...session,
      runs: session.runs.map(run => {
        if (run.mode !== 'single') return run
        const activities = settleRunningActivities(run.activities)
        const next = activities === run.activities ? run : { ...run, activities }
        return next.status === 'running'
          ? { ...next, status: 'interrupted', result: next.result || '上次应用关闭时，前台任务被中断。' }
          : next
      }),
    })),
  }))
}

function downloadText(name: string, contents: string, type: string) {
  const url = URL.createObjectURL(new Blob([contents], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function safeFileName(value: string) {
  return value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().slice(0, 100) || 'Boardx'
}

function activityStatusLabel(status: ToolActivity['status']) {
  return status === 'completed' ? '完成' : status === 'failed' ? '失败' : '进行中'
}

function previousConversationText(runs: Run[]) {
  const sections: string[] = []
  let length = 0
  for (const run of runs) {
    if (/^\/memory(?:\s|$)/.test(run.prompt.trim())) continue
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

type ToolContext = {
  live: boolean
  receipts: Map<string, SheetReceipt>
  renderSheet: (call: ToolActivity, receipts: Map<string, SheetReceipt>) => ReactNode
  onFeedback?: (event?: string) => void
}

function ToolActivityList({ activities, live, receipts, renderSheet, onFeedback }: ToolContext & { activities: ToolActivity[] }) {
  const [expanded, setExpanded] = useState(false)
  const [inspecting, setInspecting] = useState<string[]>([])
  const running = activities.filter(call => call.status === 'running')
  const failed = activities.filter(call => call.status === 'failed').length
  const single = activities.length === 1
  const alwaysVisible = (call: ToolActivity) => Boolean(call.status === 'failed' || call.pcbNotice || call.sipi || call.simulationRunId || call.sheetError || call.sheetReceipt || call.sheetReview)
  const collapsible = activities.some(call => !alwaysVisible(call))
  const timed = activities.length > 1 && !running.length && activities.every(call => call.durationMs !== undefined)
  const total = activities.reduce((sum, call) => sum + (call.durationMs ?? 0), 0)
  function inspect(id: string, open: boolean) {
    setInspecting(ids => open ? [...ids, id] : ids.filter(value => value !== id))
  }
  return <section className="tool-batch" aria-label="工具调用记录">
    <button className="tool-batch-toggle" type="button" disabled={!collapsible} aria-expanded={collapsible ? expanded : undefined} onClick={() => {
      if (expanded) setInspecting([])
      setExpanded(!expanded)
    }}>
      {running.length ? <span className="chat-tool-status running" /> : failed ? <CircleAlert className="batch-warning" size={15} /> : <Check size={15} />}
      <strong>{single && collapsible && !running.length && !expanded ? toolLabel(activities[0]) : `工具调用 · ${activities.length}`}</strong>
      {running.length > 0 && <span className="batch-active">{running.length} 项{toolStatusLabel('running', live)}</span>}
      {failed > 0 && <span className="batch-warning">{failed} 项失败</span>}
      {timed && <span className="batch-duration" title="各次工具耗时之和">累计 {formatDuration(total)}</span>}
      {collapsible && <ChevronDown size={14} />}
    </button>
    <div className="chat-tool-list">
      {activities.map(activity => {
        const important = alwaysVisible(activity)
        if (!expanded && !important && activity.status !== 'running' && !inspecting.includes(activity.id)) return null
        return <div key={activity.id} className="tool-entry">
          <ToolActivityCard activity={activity} live={live} onInspect={inspect} />
          {onFeedback && activity.diagnosticEventId && <button type="button" className="text-button" onClick={() => onFeedback(activity.diagnosticEventId)}>反馈此步骤</button>}
          {important && renderSheet(activity, receipts)}
        </div>
      })}
    </div>
  </section>
}

function ToolTimeline({ timeline, activities, live, renderSheet, onFeedback }: Omit<ToolContext, 'receipts'> & { timeline: ChatTimelineItem[]; activities: ToolActivity[] }) {
  const items = displayTimeline(timeline, activities)
  if (!items.length) return null
  const receipts = new Map(activities.flatMap(a => a.sheetReceipt ? [[a.sheetReceipt.id, a.sheetReceipt] as const] : []))
  return <div className="chat-timeline" aria-label="助手回复、工具调用和图片">
    {items.map((item, index) => {
      if (item.type === 'text') {
        return item.content ? <ReplyText key={`text-${index}`} text={item.content} /> : null
      }
      if (item.type === 'user') return <div className="chat-user-message chat-inserted-message" key={`user-${index}`}>{item.content}</div>
      if (item.type === 'question_answer') return <QuestionAnswerSummary key={item.questionId} result={item.result} />
      if (item.type === 'images') return <div className="tool-images" key={`images-${index}`} aria-label="发送给 AI 的图片">
        {item.images.map((image, i) => <ChatImagePreview key={image.imageId ?? i} imageId={image.imageId}
          source={image.source ? toolLabel(image.source) : undefined} />)}
      </div>
      return <ToolActivityList key={item.calls[0].id} activities={item.calls} live={live} receipts={receipts} renderSheet={renderSheet} onFeedback={onFeedback} />
    })}
  </div>
}

function ChatImagePreview({ imageId, source }: { imageId?: string; source?: string }) {
  const viewer = useRef<HTMLDialogElement>(null)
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
    <figcaption title={label}>{source ?? label}</figcaption>
    {current?.url && current.url !== failedUrl
      ? <>
        <button type="button" className="image-thumbnail" title={`放大 · ${label}`} onClick={() => viewer.current?.showModal()}>
          <img src={current.url} alt={label} onError={() => setFailedUrl(current.url)} />
        </button>
        <dialog ref={viewer} className="sheet-preview" aria-label={label}>
          <header>{label}<button type="button" aria-label="关闭预览" onClick={() => viewer.current?.close()}><X size={18} /></button></header>
          <img src={current.url} alt={label} />
        </dialog>
      </>
      : <span role="status">{imageId && !current ? '正在加载图片…' : '图片无法预览'}</span>}
  </figure>
}

function ToolActivityCard({ activity, live, onInspect }: { activity: ToolActivity; live: boolean; onInspect: (id: string, open: boolean) => void }) {
  const [expanded, setExpanded] = useState(false)
  const [selectedView, setSelectedView] = useState<'model' | 'raw'>()
  const hasModelResult = activity.modelResult !== undefined
  const view = selectedView ?? (hasModelResult ? 'model' : 'raw')
  const result = view === 'model' && hasModelResult ? activity.modelResult : activity.result
  const lcscResult = expanded && view === 'raw' ? parseLcscCatalogResult(activity.result) : null
  const call = <details className={`chat-tool-call tool-${activity.status}`} onToggle={event => {
    setExpanded(event.currentTarget.open)
    onInspect(activity.id, event.currentTarget.open)
  }}>
    <summary>
      <strong title={activity.name}>{toolLabel(activity)}</strong>
      {activity.durationMs !== undefined && <span className="chat-tool-duration">{formatDuration(activity.durationMs)}</span>}
      <span className="chat-tool-state">{toolStatusLabel(activity.status, live)}</span>
      <ChevronDown size={13} />
    </summary>
    {expanded && <div className="chat-tool-detail">
      <span className="tool-original-name">{activity.name}</span>
      {activity.summary && !activity.summary.startsWith('正在调用') && <span className="tool-commentary">{activity.summary}</span>}
      <div><span>输入参数</span><pre>{formatActivityValue(activity.args)}</pre></div>
      {hasModelResult && <div className="chat-tool-view-switch" role="group" aria-label="工具结果视图">
        <button type="button" className={view === 'model' ? 'active' : ''} onClick={() => setSelectedView('model')}>模型输入</button>
        <button type="button" className={view === 'raw' ? 'active' : ''} onClick={() => setSelectedView('raw')}>原始输出</button>
      </div>}
      {lcscResult && <LcscCatalogResult result={lcscResult} />}
      {activity.sipi && <SipiResult result={activity.sipi} />}
      {result && !lcscResult && <div><span>{view === 'model' ? '模型输入' : activity.status === 'running' ? '当前输出' : '原始输出'}</span><pre>{result}</pre></div>}
    </div>}
  </details>
  const failed = activity.status === 'failed'
  return <>
    {call}
    {activity.pcbNotice && <div className={`pcb-write-notice ${activity.status}`} role={failed ? 'alert' : 'status'}>
      <strong>{failed ? 'PCB 写入异常' : 'PCB 写入结果'}</strong>
      <div>{activity.pcbNotice}</div>
    </div>}
  </>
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
    planning: '总体规划', running: '运行中', interrupted: '前台任务已中断', stopped: '已停止', pausing: '阶段结束后暂停', paused: '已暂停', awaiting_user: '等待答复',
    awaiting_approval: '等待批准', approval_sent: '批准已发送', completed: '已完成', stage_blocked: '阶段质量门未通过', failed: '失败',
    review_required: '待最终复核', needs_reconciliation: '待核对写入',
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
  const verification = r.pendingVerification ? '待核验' : r.verified ? r.background && !r.restoreOf ? '画布和适用网表已核对' : '核验通过' : '未通过核验'
  return `${written} · ${verification} · ${r.saved ? '已保存' : '未确认保存'}`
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
