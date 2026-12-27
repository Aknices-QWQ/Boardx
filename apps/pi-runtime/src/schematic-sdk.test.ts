// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { executePython, resolveBundledPythonPath } from './python-runtime.js'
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

test('SDK resolves project devices only in the bound project and keeps LCSC placement', async () => {
  const source = await readFile(new URL('../../../src-tauri/resources/python/Lib/site-packages/schematic/native.js', import.meta.url), 'utf8')
  const invoke = new Function('eda', '__CLI__', `return (async () => { ${source}\n })()`)
  const uuid = 'aabb112233445566'
  const device = { uuid, name: 'Library part', symbol: { uuid: 'symbol' } }
  const placements: Array<{ libraryUuid: string }> = []
  let projectLookups = 0
  const eda = {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: 'drawing' }) },
    lib_LibrariesList: { getProjectLibraryUuid: async () => 'project' },
    lib_Device: {
      get: async (id: string, library: string) => {
        projectLookups += 1
        assert.equal(id, uuid)
        assert.equal(library, 'project')
        return device
      },
      getByLcscIds: async () => [{ ...device, libraryUuid: 'system' }],
    },
    lib_Symbol: { getGeometry: async () => ({ pins: [1, 61] }) },
    sch_SourcePrimitiveComponent: {
      add: async (placement: { libraryUuid: string }) => {
        placements.push(placement)
        return { primitiveId: 'component' }
      },
    },
    sch_SourceDocument: { waitForPersistReady: async () => ({ ok: true, value: { saved: true } }) },
  }
  const local = `PROJECT:${uuid.toUpperCase()}`
  const call = (action: string, lcsc: string, projectId = 'drawing') => invoke(eda, { args: { action, lcsc, projectId } })
  await assert.rejects(call('resolve', local, 'other-project'), /与目标工程不一致/)
  assert.equal(projectLookups, 0)
  assert.deepEqual((await call('resolve', local)).geometry.pins, [1, 61])
  await call('add', local)
  await call('add', 'C42411118')
  assert.deepEqual(placements.map(placement => placement.libraryUuid), ['project', 'system'])
})

test('replacing an EDA wire retires its old identity without blocking another page', async () => {
  const cwd = tmpdir()
  const source = `from schematic.identity import IdentityMap, Observation
from schematic.state import Conflict

identities = IdentityMap()
original = Observation('P1/old', 'P1', 'wire', topology=((10, 10, 50, 10),))
replacement = Observation('P1/new', 'P1', 'wire', topology=((10, 10, 20, 10), (20, 10, 20, 30)))
unchanged = Observation('P2/wire', 'P2', 'wire')
component = Observation('P1/part', 'P1', 'component', part='library-resistor')
initial = identities.reconcile([original, unchanged, component])
identities = IdentityMap(identities.encode())

updated = identities.reconcile([replacement, unchanged, component])
assert identities.native(initial[original.native]) is None
assert updated[replacement.native] != initial[original.native]
assert updated[unchanged.native] == initial[unchanged.native]
assert updated[component.native] == initial[component.native]

ambiguous = Observation('P1/other-part', 'P1', 'component', part='library-resistor')
try:
    identities.reconcile([replacement, unchanged, ambiguous])
except Conflict:
    pass
else:
    raise AssertionError('An ambiguous component rebind must still be rejected')`
  const result = await executePython(resolveBundledPythonPath(), ['-c', source], cwd, cwd, process.env, 15_000)
  assert.equal(result.exitCode, 0, result.stderr)
})
