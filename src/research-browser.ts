// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { isTauri, invoke } from '@tauri-apps/api/core'
import { useEffect } from 'react'

type Command = { id: string; service: string; query: string; probe: boolean }
type SearchResponse = { results?: unknown[]; proxy?: string | null; error?: 'challenge' | 'network' }

declare global {
  interface Window { boardxResearchChallenges?: Map<string, { url: string; timer: number }> }
}

export function useResearchBrowser(apiBase: string) {
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const base = `${apiBase}/api/research`
    let timer: number | undefined
    let inFlight = 0
    let proxyState: { revision: string; enabled: boolean } | undefined
    let nextProxyCheck = 0

    async function execute({ id, ...command }: Command) {
      inFlight++
      try {
        const response = await invoke<SearchResponse>('execute_research_search', { commandId: id, ...command })
          .then(result => ({ result }), () => ({ error: '内置搜索访问失败。' }))
        await fetch(`${base}/browser/commands/${encodeURIComponent(id)}/result`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(response), signal,
        })
      } catch {
        // The Runtime expires commands if it is disconnected before delivery.
      } finally {
        inFlight--
      }
    }

    async function poll() {
      try {
        if (Date.now() >= nextProxyCheck) {
          nextProxyCheck = Date.now() + 5000
          proxyState = await invoke<typeof proxyState>('research_proxy_state').catch(() => undefined)
        }
        const response = await fetch(`${base}/browser/commands`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ready: inFlight < 5, proxyState }), signal,
        })
        if (response.ok) {
          const { command } = await response.json() as { command?: Command }
          if (command && !signal.aborted) void execute(command)
        }
      } catch {
        // Retry when the Runtime comes back online.
      } finally {
        if (!signal.aborted) timer = window.setTimeout(() => void poll(), 350)
      }
    }

    function networkChanged() {
      void fetch(`${base}/network/change`, { method: 'POST', signal }).catch(() => undefined)
    }

    if (isTauri()) void poll()
    window.addEventListener('online', networkChanged)
    window.addEventListener('offline', networkChanged)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      window.removeEventListener('online', networkChanged)
      window.removeEventListener('offline', networkChanged)
    }
  }, [apiBase])
}
