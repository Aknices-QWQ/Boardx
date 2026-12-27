// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSchematicSdkTool, runSchematicSdkPython } from './schematic-sdk.js'

test('the SDK tool rejects a different project before creating the requested script', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'boardx-sdk-binding-'))
  try {
    const tool = createSchematicSdkTool(workspace, 'exact-project')
    const result = await tool.execute('sdk-test', {
      target: { projectUuid: 'other-project', sheetId: 'page' },
      scriptPath: 'draw.py', source: 'def run(project, sch): pass',
    }, undefined, undefined, undefined as never)
    assert.equal(result.isError, true)
    assert.match(JSON.stringify(result.details), /当前 Boardx 已绑定/)
    await assert.rejects(access(join(workspace, 'draw.py')), { code: 'ENOENT' })
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('bundled SDK runner returns the SDK binding error before loading a script', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'boardx-sdk-runner-'))
  try {
    const script = join(workspace, 'draw.py')
    await writeFile(script, 'print("script was loaded")\n', 'utf8')
    const result = await runSchematicSdkPython(script, workspace, {
      projectUuid: 'project', sheetId: 'page', sessionId: 'session',
      executable: join(workspace, 'unavailable-cli.exe'), projectPath: join(workspace, 'missing.eprj3'),
    })
    assert.ok(!result.ok, 'the missing project must fail before the script runs')
    assert.match(result.error, /FileNotFoundError: .*eprj3/)
    assert.equal(result.stdout, '')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
