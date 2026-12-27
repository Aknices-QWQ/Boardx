// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import type { ChatTimelineItem, DesignSession, ToolActivity } from './project-store'

export function sessionGroups(sessions: DesignSession[], query: string, now: Date) {
  const day = new Date(now)
  const today = day.setHours(0, 0, 0, 0)
  const yesterday = day.setDate(day.getDate() - 1)
  const needle = query.trim().toLowerCase()
  const matches = (text: string) => text.toLowerCase().includes(needle)
  const date = (session: DesignSession) => session.updatedAt || session.createdAt || 0
  const groups = ['今天', '昨天', '更早'].map(label => ({ label, sessions: [] as DesignSession[] }))
  for (const session of [...sessions].sort((a, b) => date(b) - date(a))) {
    if (needle && !matches(session.title) && !session.runs.some(run => matches(run.prompt) || matches(run.result)
      || run.timeline?.some(item => (item.type === 'text' || item.type === 'user') && matches(item.content)))) continue
    const time = date(session)
    groups[time >= today ? 0 : time >= yesterday ? 1 : 2].sessions.push(session)
  }
  return groups.filter(group => group.sessions.length)
}

type ImageItem = Extract<ChatTimelineItem, { type: 'image' }> & { source?: ToolActivity }
type DisplayItem = Exclude<ChatTimelineItem, { type: 'activity' | 'image' }>
  | { type: 'tools'; calls: ToolActivity[] }
  | { type: 'images'; images: ImageItem[] }

// Membership depends on event order, never on a call's transient execution state.
export function displayTimeline(timeline: ChatTimelineItem[], activities: ToolActivity[]) {
  const byId = new Map(activities.map(activity => [activity.id, activity]))
  const seen = new Set<string>()
  const result: DisplayItem[] = []
  let batch: ToolActivity[] | undefined
  for (const item of timeline) {
    if (item.type === 'text' && !item.content.trim()) continue
    if (item.type !== 'activity') {
      batch = undefined
      if (item.type === 'image') {
        const image = { ...item, source: byId.get(item.activityId) }
        const previous = result.at(-1)
        if (previous?.type === 'images') previous.images.push(image)
        else result.push({ type: 'images', images: [image] })
      } else result.push(item)
      continue
    }
    const call = byId.get(item.activityId)
    if (!call) { batch = undefined; continue }
    if (seen.has(call.id)) continue
    seen.add(call.id)
    if (!batch) {
      batch = []
      result.push({ type: 'tools', calls: batch })
    }
    batch.push(call)
  }
  // Some older snapshots contain a receipt without its timeline reference.
  const missing = [...byId.values()].filter(call => !seen.has(call.id))
  if (missing.length) result.push({ type: 'tools', calls: missing })
  return result
}

const actionLabels: Record<string, string> = {
  get_context: '读取原理图上下文', search_devices: '搜索器件', query_graph: '查询电路连接',
  get_saved_revision: '读取保存版本', view: '查看', read: '读取', search: '搜索', info: '查看信息',
}

export function toolLabel(call: ToolActivity) {
  const args = call.args as { action?: unknown; page?: unknown; query?: unknown; product_code?: unknown } | null
  const action = typeof args?.action === 'string' ? args.action : ''
  const label = Object.hasOwn(actionLabels, action) ? actionLabels[action] : action
  if (call.name === 'Schematic operations' && label) {
    if (action === 'search_devices' && typeof args?.query === 'string') return `${label} · ${args.query}`
    return label
  }
  if (call.name === 'PDF 查阅' && label) return `${label} PDF${typeof args?.page === 'number' ? ` 第 ${args.page} 页` : ''}`
  if (call.name === 'load_skills') return '加载技能'
  if (call.name === 'read') return '读取文件'
  if (call.name === '立创商城：match_components') return '立创商城 · 匹配器件'
  if (call.name === '立创商城：get_datasheet_info') return `立创商城 · 查询手册${typeof args?.product_code === 'string' ? ` · ${args.product_code}` : ''}`
  return call.kind === 'command' ? `命令 · ${call.name}` : call.name
}
