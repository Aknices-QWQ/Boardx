// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { WindowsSandboxDriver } from './eda-sandbox-windows.js'

const manifest = resolve('fixture', 'test.eprj3')
const project = createHash('sha256').update(dirname(manifest)).digest('hex')

function bridgeFixture(openedProject = project, initialChannel: boolean | null = null) {
  const commands: string[] = []
  const session = { sessionId: 'fixture-session', origin: 'cli', headless: true, mode: 'OFFLINE', status: 'alive', path: manifest }
  let started = false
  let doctorCalls = 0
  const driver: WindowsSandboxDriver = Object.assign(Object.create(WindowsSandboxDriver.prototype), {
    launch: async () => { started = true; return 0 },
    processes: async () => started ? [{ pid: 10, parent: 1, name: 'lceda-pro' }, { pid: 11, parent: 10, name: 'lceda-pro' }] : [],
    command: async (_box: string, args: string[], code?: string) => {
      commands.push(args[0]!)
      switch (args[0]) {
        case 'doctor': return { connected: true, versionMatch: true, resultChannel: ++doctorCalls === 1 ? initialChannel : null }
        case 'open':
          assert.deepEqual(args, ['open', '--path', manifest, '--mode', 'offline', '--headless'])
          return session
        case 'session': return [session]
        case 'invoke':
          assert.equal(args[2], session.sessionId)
          assert.ok(code?.includes(project))
          return openedProject
        default: assert.fail(`Unexpected bridge command: ${args[0]}`)
      }
    },
  })
  return { driver, commands }
}

test('a bare bridge with no result-channel reading must prove the channel through its bound offline project', async () => {
  const { driver, commands } = bridgeFixture()
  assert.deepEqual(await driver.start('fixture', manifest), { id: 'fixture-session', pid: 10, project, manifest })
  assert.deepEqual(commands, ['doctor', 'open', 'session', 'invoke', 'session'])
})

test('a negative result-channel reading does not authorize open until a new bridge probe succeeds', async () => {
  const { driver, commands } = bridgeFixture(project, false)
  await driver.start('fixture', manifest)
  assert.deepEqual(commands.slice(0, 3), ['doctor', 'doctor', 'open'])
})

test('a native invocation from a different project cannot publish a managed instance', async () => {
  const { driver, commands } = bridgeFixture('different-project')
  await assert.rejects(driver.start('fixture', manifest), /项目身份与固定工作目录不匹配/)
  assert.deepEqual(commands, ['doctor', 'open', 'session', 'invoke'])
})
