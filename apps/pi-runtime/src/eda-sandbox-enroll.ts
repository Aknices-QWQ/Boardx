// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import { readFile } from 'node:fs/promises'
import { sandboxClientToken, sandboxPool } from './eda-sandbox-runtime.js'

// Take the list from the operator's existing snapshot and log, never from the active session API.
const [snapshotFile, logFile] = process.argv.slice(2)
if (!snapshotFile || !logFile) throw new Error('Supply the session snapshot and follow-up log.')
const snapshot = await readFile(snapshotFile, 'utf8')
const log = await readFile(logFile, 'utf8')
const initial = [...snapshot.matchAll(/\| `(ses_[a-zA-Z0-9]+)` \| `running` \| 任务 \|/g)].map(match => match[1]!)
const added = log.split(/\r?\n/).filter(line => line.includes('加入原巡查'))
  .flatMap(line => [...line.matchAll(/`(ses_[a-zA-Z0-9]+)`/g)].map(match => match[1]!))
const sessions = [...new Set([...initial, ...added])]
if (initial.length !== 5 || sessions.length !== 7 || !log.includes('等待用户恢复，不自动续接')) {
  throw new Error('记录未确认原有 7 个会话或暂停状态。')
}
const pool = sandboxPool()
try {
  const before = await pool.status()
  if (before.boxes.some(box => box.lease)) throw new Error('资源池仍有租约，暂不登记。')
  sessions.forEach(session => pool.enroll(session))
  sandboxClientToken()
  console.log(JSON.stringify({ enrolled: sessions.length, boxes: before.boxes.map(box => ({ id: box.id, state: box.state })),
    withProject: sessions.filter(session => pool.project(session)).length }))
} finally { await pool.close() }
