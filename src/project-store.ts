// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import type { UserQuestionRequest, UserQuestionResult } from '../shared/user-question'
import type { DrawingMode, SheetReceipt, SheetReviewGroup } from '../shared/schematic-history.js'
import type { SipiReceipt } from './SipiResult'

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
  sipi?: SipiReceipt
  simulationRunId?: string
  sheetReceipt?: SheetReceipt
  sheetReview?: SheetReviewGroup
  sheetError?: string
  durationMs?: number
  diagnosticEventId?: string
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
  designRunId?: string
  diagnosticRunId?: string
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
  joined?: boolean
  sessions: DesignSession[]
}

const projectsStorageKey = 'boardx-projects-v1'
const activeProjectStorageKey = 'boardx-active-project-v1'
const activeSessionStorageKey = 'boardx-active-session-v1'

export function readProjects(): BoardxProject[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(projectsStorageKey) ?? '[]')
    if (!Array.isArray(value)) return []
    return value.filter(isBoardxProjectRecord).map((project) => ({
      ...project,
      sessions: project.sessions.map((session) => ({
        ...session,
        runs: session.runs.map((run) => {
          if (run.mode !== 'single') return run
          const activities = settleRunningActivities(run.activities)
          const next = activities === run.activities ? run : { ...run, activities }
          return next.status === 'running'
            ? {
                ...next,
                status: 'interrupted',
                result: next.result || '上次应用关闭时，前台任务被中断。',
              }
            : next
        }),
      })),
    }))
  } catch {
    return []
  }
}

export function settleRunningActivities(activities?: ToolActivity[]): ToolActivity[] | undefined {
  if (!activities?.some((activity) => activity.status === 'running')) return activities
  return activities.map((activity) => activity.status === 'running' ? { ...activity, status: 'failed' } : activity)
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

export function isProjectJoined(project: BoardxProject): boolean {
  return project.joined !== false
}

export function hasBoundEdaProject(project: BoardxProject): boolean {
  return Boolean(project.edaProjectUuid.trim())
}

export function createProject(name: string, edaProjectUuid: string, workspacePath: string): BoardxProject {
  return { id: crypto.randomUUID(), name, edaProjectUuid, workspacePath, joined: true, sessions: [] }
}

export function createSession(title = '新会话'): DesignSession {
  const now = Date.now()
  return { id: crypto.randomUUID(), title, createdAt: now, updatedAt: now, runs: [] }
}

export function isBoardxProjectRecord(value: unknown): value is BoardxProject {
  if (typeof value !== 'object' || value === null) return false
  const project = value as Partial<BoardxProject>
  return typeof project.id === 'string'
    && typeof project.name === 'string'
    && typeof project.edaProjectUuid === 'string'
    && (project.workspacePath === undefined || typeof project.workspacePath === 'string')
    && (project.joined === undefined || typeof project.joined === 'boolean')
    && Array.isArray(project.sessions)
}
