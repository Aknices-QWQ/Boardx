import type { UserQuestionRequest, UserQuestionResult } from '../shared/user-question'
import type { DrawingMode, SheetReceipt } from '../shared/schematic-history.js'

export type DesignStages = { requirements: string; components: string; schematic: string; simulation: string; pcb: string }
export type DesignModelMetric = {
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
export type DesignStageCheckpoint = {
  stage: string
  artifact: string
  passed: boolean
  retryCount: number
  verification: unknown
  metrics: DesignModelMetric[]
  toolReceipts: unknown[]
}
export type ToolActivity = {
  id: string
  name: string
  kind: 'tool' | 'command'
  summary: string
  args: unknown
  status: 'running' | 'completed' | 'failed'
  result?: string
  modelResult?: string
  pcbNotice?: string
  sheetReceipt?: SheetReceipt
  sheetError?: string
  durationMs?: number
}
export type ChatTimelineItem =
  | { type: 'text'; content: string }
  | { type: 'user'; content: string }
  | { type: 'activity'; activityId: string }
  | { type: 'image'; activityId: string; imageId?: string }
  | { type: 'question_answer'; questionId: string; result: UserQuestionResult }
export type Run = {
  id: string
  prompt: string
  result: string
  time: string
  mode: 'single' | 'multi' | 'temporal'
  stages?: DesignStages
  plan?: string
  checkpoints?: DesignStageCheckpoint[]
  metrics?: DesignModelMetric[]
  currentStage?: string
  question?: UserQuestionRequest
  paused?: boolean
  workflowId?: string
  sourceReplyId?: string
  status?: string
  activities?: ToolActivity[]
  timeline?: ChatTimelineItem[]
  eventCursor?: number
}

export type DesignSession = {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  runs: Run[]
}

export type BoardxProject = {
  id: string
  name: string
  edaProjectUuid: string
  workspacePath?: string
  drawingMode?: DrawingMode
  sessions: DesignSession[]
}

const projectsStorageKey = 'boardx-projects-v1'
const activeProjectStorageKey = 'boardx-active-project-v1'
const activeSessionStorageKey = 'boardx-active-session-v1'

export function readProjects(): BoardxProject[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(projectsStorageKey) ?? '[]')
    if (!Array.isArray(value)) return []
    return value.filter(isBoardxProject)
  } catch {
    return []
  }
}

export function readActiveProjectId(): string {
  try {
    return window.localStorage.getItem(activeProjectStorageKey) ?? ''
  } catch {
    return ''
  }
}

export function readActiveSessionId(): string {
  try {
    return window.localStorage.getItem(activeSessionStorageKey) ?? ''
  } catch {
    return ''
  }
}

export function saveProjects(projects: BoardxProject[]) {
  window.localStorage.setItem(projectsStorageKey, JSON.stringify(projects))
}

export function saveActiveProjectId(projectId: string) {
  window.localStorage.setItem(activeProjectStorageKey, projectId)
}

export function saveActiveSessionId(sessionId: string) {
  window.localStorage.setItem(activeSessionStorageKey, sessionId)
}

export function createProject(name: string, edaProjectUuid: string, workspacePath: string): BoardxProject {
  return { id: crypto.randomUUID(), name, edaProjectUuid, workspacePath, sessions: [] }
}

export function createSession(title = '新会话'): DesignSession {
  const now = Date.now()
  return { id: crypto.randomUUID(), title, createdAt: now, updatedAt: now, runs: [] }
}

function isBoardxProject(value: unknown): value is BoardxProject {
  if (typeof value !== 'object' || value === null) return false
  const project = value as Partial<BoardxProject>
  return typeof project.id === 'string'
    && typeof project.name === 'string'
    && typeof project.edaProjectUuid === 'string'
    && (project.workspacePath === undefined || typeof project.workspacePath === 'string')
    && Array.isArray(project.sessions)
}
