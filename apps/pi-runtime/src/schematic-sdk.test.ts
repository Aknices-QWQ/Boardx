// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { executePython, resolveBundledPythonPath } from './python-runtime.js'
import { assertNoBackgroundWritePending, runBackgroundSchematic, undoBackgroundSchematic, verifyBackgroundSchematic } from './schematic-background.js'
import { SheetHistory } from './schematic-history.js'
import { createSchematicSdkTool, runSchematicSdkPython } from './schematic-sdk.js'
import { digest } from './design-store.js'
import { TraceRun, type TraceEvent } from './sch-dev/capture.js'

test('an interrupted or failed background readback keeps the same page blocked after reopening history', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'boardx-sdk-unsettled-'))
  try {
    const target = { projectUuid: 'project', sheetId: 'p1' }
    const history = new SheetHistory(workspace, target.projectUuid)
    const saved = Buffer.from('original page')
    const events: TraceEvent[] = []
    const trace = new TraceRun('background-history', false, event => { events.push(event); return true })
    const entry = await trace.within(() => history.beginBackground(target, 'P1', 'normal', saved, { beforeRevision: digest(saved) }))
    await assert.rejects(assertNoBackgroundWritePending(workspace, target), /禁止重复写入/)
    await assertNoBackgroundWritePending(workspace, { ...target, sheetId: 'p2' })
    entry.receipt.warning = '落盘变化与 SDK 实际回执不一致。'
    await trace.within(() => history.finishBackground(entry, 'end'))
    await assert.rejects(assertNoBackgroundWritePending(workspace, target), /禁止重复写入/)
    const [reopened] = await new SheetHistory(workspace, target.projectUuid).entries()
    assert.deepEqual([reopened.receipt.written, reopened.receipt.saved, reopened.receipt.pendingVerification], ['unknown', false, true])
    const [before, receipt] = events
    assert.equal(before.kind, 'sheet.state')
    assert.equal(receipt.kind, 'sheet.receipt')
    assert.equal(receipt.meta.receiptId, reopened.receipt.id)
    assert.deepEqual([receipt.meta.written, receipt.meta.saved, receipt.meta.verified, receipt.meta.pendingVerification], ['unknown', false, false, true])
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a native save arriving after timeout cannot turn an unknown background write into a retry or undo', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'boardx-sdk-late-save-'))
  const target = { projectUuid: 'project', sheetId: 'p1' }
  const sheet = { uuid: 'p1', name: 'P1', parentSchematicUuid: 'sch' }
  const projectPath = join(workspace, 'Fixture.eprj3')
  const folder = join(workspace, 'sch', 'Schematic')
  const path = join(folder, 'P1.esch2')
  const otherPath = join(folder, 'P2.esch2')
  const before = Buffer.from('{"type":"DOCHEAD"}||{"docType":"SCH_PAGE","uuid":"p1"}|\n' +
    '{"type":"TEXT","id":"original"}||{"content":"before"}|\n')
  const after = Buffer.concat([before, Buffer.from('{"type":"TEXT","id":"late"}||{"content":"late save"}|\n')])
  const location = { projectPath, sheet, schematicName: 'Schematic' }
  const savedApi = {
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: target.projectUuid }) },
    dmt_EditorControl: { getSplitScreenTree: async () => ({ tabs: [] }) },
    dmt_SelectControl: { getCurrentDocumentInfo: async () => undefined },
    dmt_Schematic: { getSchematicPageInfo: async () => sheet, getSchematicInfo: async () => ({ name: 'Schematic' }) },
    sch_SourceDocument: { getPersistState: async () => ({ ok: true, value: { isFolder: true, pendingDocs: [], pendingManifest: false } }) },
  }
  const childProcess = createRequire(import.meta.url)('node:child_process')
  const configured = process.env.BOARDX_JLCEDA_CLI
  process.env.BOARDX_JLCEDA_CLI = process.execPath
  const spawn = t.mock.method(childProcess, 'spawn', (_executable: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    let source = ''
    child.stdin.setEncoding('utf8').on('data', chunk => { source += chunk })
    child.stdin.once('end', async () => {
      try {
        const value = args[0] === 'session' ? [{ sessionId: 'replacement-session', status: 'alive' }]
          : await new Function('eda', `return (async () => { ${source} })()`)(savedApi)
        child.stdout.end(JSON.stringify({ ok: true, value }))
        child.emit('close', 0)
      } catch (error) {
        child.stderr.end(String(error))
        child.emit('close', 1)
      }
    })
    return child
  })
  syncBuiltinESMExports()
  try {
    await mkdir(folder, { recursive: true })
    await writeFile(path, before)
    await writeFile(otherPath, 'unrelated page')
    const input = { workspace, target, location, mode: 'normal' as const, baseRevision: digest(before) }
    let dispatches = 0
    const execute = async () => {
      dispatches++
      throw new Error('Native CLI timed out')
    }
    const result = await runBackgroundSchematic(input, execute)
    assert.equal(result.status, 'needsReconcile')
    assert.match(result.error ?? '', /timed out/)
    assert.deepEqual(await readFile(path), before)

    await writeFile(path, after)
    const [reopened] = await new SheetHistory(workspace, target.projectUuid).entries()
    assert.equal(reopened.receipt.id, result.receipt.id)
    assert.deepEqual([reopened.receipt.written, reopened.receipt.saved, reopened.receipt.pendingVerification], ['unknown', false, true])
    assert.equal(reopened.background?.afterRevision, digest(before))
    assert.notEqual(reopened.background?.settled, true)
    const cliCallsBeforeVerification = spawn.mock.callCount()
    await assert.rejects(verifyBackgroundSchematic(target, location, workspace, result.receipt.id, async () => {
      assert.fail('An unknown write must not enter independent canvas verification')
    }), /缺少可信落盘结果/)
    assert.equal(spawn.mock.callCount() - cliCallsBeforeVerification, 2, 'Only the replacement session list and saved-version guard are issued')
    const cliCallsAfterVerification = spawn.mock.callCount()
    await assert.rejects(undoBackgroundSchematic(target, location, workspace, result.receipt.id), /实际新增图元已核对/)
    await assert.rejects(runBackgroundSchematic({ ...input, baseRevision: digest(after) }, execute), /禁止重复写入/)
    assert.equal(spawn.mock.callCount(), cliCallsAfterVerification)
    assert.equal(dispatches, 1)
    assert.deepEqual(await readFile(path), after)
    assert.equal(await readFile(otherPath, 'utf8'), 'unrelated page')
  } finally {
    spawn.mock.restore()
    syncBuiltinESMExports()
    if (configured === undefined) delete process.env.BOARDX_JLCEDA_CLI
    else process.env.BOARDX_JLCEDA_CLI = configured
    await rm(workspace, { recursive: true, force: true })
  }
})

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
