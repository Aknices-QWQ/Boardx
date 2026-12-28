// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { open } from 'node:fs/promises'
import type { SheetTarget } from '../../../../shared/schematic-history.js'
import { traceObservation } from './capture.js'

const maxBytes = 512 * 1024
const maxLine = 4096

export function streamSdkObservations(path: string, target: SheetTarget) {
  let offset = 0
  let remainder: Buffer = Buffer.alloc(0)
  let unavailable: string | undefined
  let pending: Promise<void> | undefined
  let usefulRecord = false
  const gap = (reason: string) => traceObservation('sdk.gap', { reason, target })

  async function drain() {
    if (unavailable) return
    try {
      const file = await open(path, 'r')
      try {
        const info = await file.stat()
        if (!info.isFile() || info.size > maxBytes || info.size < offset) {
          unavailable = info.size > maxBytes ? 'python_record_budget' : 'invalid_python_trace'
          return
        }
        const buffer = Buffer.alloc(info.size - offset)
        if (!buffer.length) return
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
        offset += bytesRead
        const chunk = Buffer.concat([remainder, buffer.subarray(0, bytesRead)])
        let start = 0
        for (let newline = chunk.indexOf(10); newline >= 0; newline = chunk.indexOf(10, start)) {
          const line = chunk.subarray(start, chunk[newline - 1] === 13 ? newline - 1 : newline)
          start = newline + 1
          if (!line.length) continue
          if (line.length > maxLine) { gap('python_line_budget'); continue }
          try {
            const { kind, phase, operation, step, durationMs, data, reason, at } = JSON.parse(line.toString('utf8'))
            if (!['native', 'python', 'script', 'gap'].includes(kind) || typeof phase !== 'string') {
              gap('invalid_python_record'); continue
            }
            usefulRecord = true
            traceObservation(`sdk.${kind}`, { phase, operation, step, durationMs, reason, target,
              coverage: reason === 'value_too_large' ? 'missing' : undefined }, data, Number.isSafeInteger(at) && at > 0 ? at : undefined)
          } catch { gap('invalid_python_record') }
        }
        remainder = chunk.subarray(start)
        if (remainder.length > maxLine && !(remainder.length === maxLine + 1 && remainder.at(-1) === 13)) unavailable = 'python_line_budget'
      } finally { await file.close() }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') unavailable = 'python_trace_unavailable'
    }
  }

  const timer = setInterval(() => {
    if (!pending) pending = drain().finally(() => { pending = undefined })
  }, 200)
  timer.unref()

  return async () => {
    clearInterval(timer)
    await pending
    await drain()
    if (unavailable) gap(unavailable)
    else if (remainder.length) gap('partial_python_record')
    else if (!usefulRecord) gap('no_python_trace')
  }
}
