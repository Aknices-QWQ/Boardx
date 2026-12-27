// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DesignDocumentWriteLock, designDocumentWriteKey } from './design-document-write-lock.js'

test('writes to each EDA document kind are serialized despite implicit or differing target identifiers', async () => {
  const lock = new DesignDocumentWriteLock()
  const schematicKey = designDocumentWriteKey('schematic')
  const order: string[] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })

  const first = lock.run(schematicKey, async () => {
    order.push('first-start')
    await firstGate
    order.push('first-end')
    return 'first'
  })
  const second = lock.run(schematicKey, async () => {
    order.push('second')
    return 'second'
  })
  const independentPcb = lock.run(designDocumentWriteKey('pcb'), async () => {
    order.push('pcb')
    return 'pcb'
  })

  await Promise.resolve()
  assert.deepEqual(order, ['first-start', 'pcb'])
  releaseFirst()
  assert.deepEqual(await Promise.all([first, second, independentPcb]), ['first', 'second', 'pcb'])
  assert.deepEqual(order, ['first-start', 'pcb', 'first-end', 'second'])
})
