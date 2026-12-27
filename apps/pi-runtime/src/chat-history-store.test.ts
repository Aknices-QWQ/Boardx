// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ChatHistoryStore } from './chat-history-store.js'

test('SQLite chat history preserves project, session and run order across reopen', () => {
  const directory = mkdtempSync(join(tmpdir(), 'boardx-chat-history-'))
  const path = join(directory, 'history.sqlite')
  const store = new ChatHistoryStore(path)
  const projects = [
    {
      id: 'project-1', name: '主板', edaProjectUuid: 'eda-1',
      sessions: [
        { id: 'session-1', title: '第一段', createdAt: 1, updatedAt: 3, runs: [{ id: 'run-1', prompt: '先发', result: '回复', time: '10:00', mode: 'single' }, { id: 'run-2', prompt: '后发', result: '第二条', time: '10:01', mode: 'single' }] },
        { id: 'session-2', title: '第二段', createdAt: 2, updatedAt: 2, runs: [] },
      ],
    },
    { id: 'project-2', name: '电源', edaProjectUuid: 'eda-2', sessions: [] },
  ]

  try {
    assert.equal(store.isInitialized(), false)
    store.replace(projects)
    assert.equal(store.isInitialized(), true)
    assert.deepEqual(store.read(), projects)
    store.close()

    const reopened = new ChatHistoryStore(path)
    try {
      assert.deepEqual(reopened.read(), projects)
    } finally {
      reopened.close()
    }
  } finally {
    try { store.close() } catch { /* The database was already closed after reopen. */ }
    rmSync(directory, { recursive: true, force: true })
  }
})

test('invalid replacement rolls back and leaves the existing database readable', () => {
  const directory = mkdtempSync(join(tmpdir(), 'boardx-chat-history-'))
  const store = new ChatHistoryStore(join(directory, 'history.sqlite'))
  const projects = [{ id: 'project-1', name: '主板', edaProjectUuid: '', sessions: [] }]
  try {
    store.replace(projects)
    assert.throws(() => store.replace([{ id: 'broken', sessions: [{ id: 'session-1', runs: [{ prompt: '缺少 ID' }] }] }]))
    assert.deepEqual(store.read(), projects)
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
