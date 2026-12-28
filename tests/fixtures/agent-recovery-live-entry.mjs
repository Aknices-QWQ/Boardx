// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import './agent-recovery-eda.mjs'

assert.ok(process.send && process.env.BOARDX_RECOVERY_FIXTURE)
const serverUrl = new URL('../../apps/pi-runtime/src/server.ts', import.meta.url)
const packageName = '@earendil-works/pi-coding-agent'
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === packageName) {
      if (context.parentURL === serverUrl.href) return { url: import.meta.url, shortCircuit: true }
      if (context.parentURL === import.meta.url) return nextResolve(specifier, { ...context, parentURL: serverUrl.href })
    }
    return nextResolve(specifier, context)
  },
})
const pi = await import(packageName)
export const { getAgentDir, SessionManager } = pi

const tools = ['schematic_operations', 'design_checkpoint', 'schematic_write']
export function createAgentSession(options) {
  return pi.createAgentSession({ ...options, noTools: 'builtin',
    customTools: options.customTools.filter(tool => tools.includes(tool.name)) })
}

// The server imports this shim. Start it after this module's exports are ready,
// and leave the trace worker's inherited execArgv free of the fixture.
void import(serverUrl.href).catch(error => {
  console.error(error)
  process.exitCode = 1
  process.disconnect()
})
