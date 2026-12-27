// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import type { EasyedaOpenDecision, EasyedaOpenResult } from '../shared/easyeda-project-opening'

const API_BASE = import.meta.env.VITE_AGENT_API ?? 'http://127.0.0.1:4180'
type CliErrorBody = { error?: string }

async function runtimeRequest<T>(path: string, init?: RequestInit, timeout = 70_000): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
      signal: AbortSignal.timeout(timeout),
    })
  } catch {
    throw new Error('无法连接 Boardx Runtime，无法通过官方 CLI 访问嘉立创 EDA。请确认 Boardx Runtime 已启动。')
  }
  const body = await response.json().catch(() => ({})) as T & CliErrorBody
  if (!response.ok) throw new Error(body.error || '嘉立创 EDA CLI 工程操作失败。')
  return body
}

export async function getCurrentEasyedaProject(windowTitle?: string): Promise<{ uuid: string; name: string }> {
  const query = windowTitle ? `?${new URLSearchParams({ windowTitle })}` : ''
  return runtimeRequest<{ uuid: string; name: string }>(`/api/easyeda/current-project${query}`)
}

export async function openEasyedaProject(projectUuid: string, decision?: EasyedaOpenDecision, restoring = false, preferredTitle?: string) {
  return runtimeRequest<EasyedaOpenResult>('/api/easyeda/open-project', {
    method: 'POST', body: JSON.stringify({ projectUuid, decision, restoring, preferredTitle }),
  }, 180_000)
}

export type EasyedaWorkspaceProject = { uuid: string; name: string; teamName: string | null; folderName: string | null }
export type EasyedaWorkspaceProjectList = { workspaceName: string; projects: EasyedaWorkspaceProject[] }

export async function listEasyedaWorkspaceProjects(): Promise<EasyedaWorkspaceProjectList> {
  const body = await runtimeRequest<Partial<EasyedaWorkspaceProjectList>>('/api/easyeda/projects', undefined, 120_000)
  return {
    workspaceName: body.workspaceName || '当前工作空间',
    projects: Array.isArray(body.projects) ? body.projects.filter((project) => Boolean(project?.uuid)) : [],
  }
}

export async function createEasyedaProject(name: string): Promise<string> {
  const result = await runtimeRequest<{ uuid?: string }>('/api/easyeda/create-project', { method: 'POST', body: JSON.stringify({ name }) })
  if (!result.uuid) throw new Error('嘉立创 EDA 未创建工程。名称可能重复，或当前账号没有创建权限。')
  return result.uuid
}
