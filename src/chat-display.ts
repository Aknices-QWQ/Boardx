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

type DisplayItem = Exclude<ChatTimelineItem, { type: 'activity' }> | { type: 'tools'; calls: ToolActivity[] }

// Group only adjacent, successful calls. Never rewrite the persisted event stream.
export function displayTimeline(timeline: ChatTimelineItem[], activities: ToolActivity[]) {
  const byId = new Map(activities.map(activity => [activity.id, activity]))
  const result: DisplayItem[] = []
  let batch: ToolActivity[] | undefined
  for (const item of timeline) {
    if (item.type !== 'activity') {
      batch = undefined
      result.push(item)
      continue
    }
    const call = byId.get(item.activityId)
    if (!call || call.status !== 'completed' || call.pcbNotice || call.sheetError || call.sheetReview || call.sheetReceipt) {
      batch = undefined
      if (call) result.push({ type: 'tools', calls: [call] })
      continue
    }
    if (!batch) {
      batch = []
      result.push({ type: 'tools', calls: batch })
    }
    batch.push(call)
  }
  return result
}
