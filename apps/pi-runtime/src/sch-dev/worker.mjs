// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { parentPort, workerData } from 'node:worker_threads'
import { TraceStore } from './store.mjs'

const store = new TraceStore(workerData.root)
parentPort.postMessage({ ready: true })
const maintenance = setInterval(() => {
  try { store.prune() } catch { /* A following write detects a lost writer or unavailable store. */ }
}, 5000)
maintenance.unref()

parentPort.on('message', ({ id, commands }) => {
  try {
    parentPort.postMessage({ id, result: store.batch(commands) })
  } catch {
    parentPort.postMessage({ id, error: 'diagnostics_unavailable' })
  }
})

parentPort.on('close', () => { clearInterval(maintenance); store.close() })
