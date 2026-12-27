// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { randomUUID } from 'node:crypto'

type BrowserCommand = { id: string; service: string; query: string; probe: boolean }
type BrowserResult = { results: { title: string; url: string; snippet: string }[]; proxy: string | null; error?: 'challenge' | 'network' | 'challenge_timeout' }
const queue: BrowserCommand[] = []
const pending = new Map<string, { resolve: (value: BrowserResult) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
let lastPoll = 0

export function takeResearchCommand(ready: boolean) {
  lastPoll = Date.now()
  return (ready ? queue.shift() : null) ?? null
}

export function researchBrowserHeartbeat() {
  lastPoll = Date.now()
}

export function completeResearchCommand(id: string, result: unknown, error?: string) {
  const entry = pending.get(id)
  if (!entry) return false
  if (error || !result || typeof result !== 'object' || !Array.isArray((result as BrowserResult).results)) {
    clearTimeout(entry.timer)
    pending.delete(id)
    entry.reject(new Error('内置搜索访问失败，请检查网络或系统代理。'))
  } else if ((result as BrowserResult).error === 'challenge') {
    return true
  } else {
    clearTimeout(entry.timer)
    pending.delete(id)
    entry.resolve(result as BrowserResult)
  }
  return true
}

export function researchBrowserConnected() {
  return Date.now() - lastPoll < 5000
}

export function researchBrowser(service: string, query = '', probe = false, commandId = randomUUID()): Promise<BrowserResult> {
  if (!researchBrowserConnected()) return Promise.reject(new Error('Windows 桌面搜索未连接。'))
  const id = commandId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      const index = queue.findIndex(command => command.id === id)
      if (index >= 0) queue.splice(index, 1)
      reject(new Error('内置搜索超时。'))
    }, 70_000)
    pending.set(id, { resolve, reject, timer })
    queue.push({ id, service, query, probe })
  })
}
