// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import * as schematic from '../../apps/pi-runtime/src/easyeda-schematic.ts'

export * from '../../apps/pi-runtime/src/easyeda-schematic.ts'

// Keep the real tool schemas, HTTP routes and write guard. Replace only the EDA-facing
// tool execution in this subprocess; the real project directories and CLI are never used.
assert.ok(process.send && process.env.BOARDX_RECOVERY_FIXTURE)
const directory = process.env.BOARDX_RECOVERY_FIXTURE
const arm = process.env.BOARDX_RECOVERY_ARM
const target = { projectUuid: 'recovery-fixture', sheetId: 'fixture-sheet' }
const stateFile = join(directory, 'sheet.json')
const auditFile = join(directory, 'eda.jsonl')
const serverUrl = new URL('../../apps/pi-runtime/src/server.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === serverUrl && specifier === './easyeda-schematic.js') {
      return { url: import.meta.url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

function record(event) {
  appendFileSync(auditFile, `${JSON.stringify(event)}\n`, { flush: true })
}

export function createSchematicWriteTool(...args) {
  return {
    ...schematic.createSchematicWriteTool(...args),
    async execute(_id, input) {
      assert.deepEqual(input.target, target)
      assert.equal(input.operations.length, 1)
      const operation = input.operations[0]
      assert.equal(operation.type, 'modifyObject')
      assert.equal(operation.objectId, 'R1')
      assert.equal(operation.patch.value, '22k')
      const replayed = existsSync(auditFile) && readFileSync(auditFile, 'utf8').includes('"kind":"dispatch"')
      record({ kind: 'dispatch', value: operation.patch.value })
      if (replayed) throw new Error('Unexpected duplicate reached the EDA fixture')
      if (arm === 'saved_before_receipt') {
        writeFileSync(stateFile, JSON.stringify({ components: [{ id: 'R1', value: operation.patch.value }], wires: [] }), { flush: true })
        record({ kind: 'save', value: operation.patch.value })
      }
      process.send({ type: 'write_in_flight' })
      // The test kills this process before an EDA result can reach the Runtime.
      await new Promise(() => {})
    },
  }
}

export function createSchematicTool(...args) {
  return {
    ...schematic.createSchematicTool(...args),
    async execute(_id, input) {
      assert.equal(input.action, 'get_context')
      assert.deepEqual(input.target, target)
      if (process.env.BOARDX_RECOVERY_HOLD_FIRST_READ === '1' && !existsSync(auditFile)) {
        const resume = once(process, 'message')
        process.send({ type: 'read_in_flight' })
        const [message] = await resume
        assert.equal(message.type, 'continue_read')
      }
      const snapshot = JSON.parse(readFileSync(stateFile, 'utf8'))
      record({ kind: 'readback', value: snapshot.components[0].value })
      const details = { ...target, ...snapshot }
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details }
    },
  }
}
