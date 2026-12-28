// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cp, mkdtemp, readFile, readdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, relative } from 'node:path'
import { withEasyedaTaskContext } from '../apps/pi-runtime/src/easyeda-cli.ts'
import { createSchematicTool } from '../apps/pi-runtime/src/easyeda-schematic.ts'
import { TraceRun } from '../apps/pi-runtime/src/sch-dev/capture.ts'

// Run only against a copied fixture produced by the Boardx schematic experiments.
assert.equal(process.platform, 'win32', 'This experiment needs Windows and 嘉立创 EDA Pro')
const template = await realpath(process.argv[2] ?? '')
assert.equal(extname(template), '.eprj3', 'Pass the manifest of an isolated BoardxSDKCases fixture.')
const name = basename(template, '.eprj3')
assert.match(name, /^(?:BoardxSDKCases-[a-f0-9]{8}|DrawingLab-[ABCD]-[a-f0-9]{7})$/)
const templateRoot = dirname(template)
assert.equal(basename(templateRoot), name)
const manifest = JSON.parse(await readFile(template, 'utf8'))
assert.equal(manifest.name, name)
assert.equal(manifest.content, name.startsWith('DrawingLab-') ? 'Disposable Boardx LLM acceptance' : 'Isolated Schematic SDK cases')
const repetitions = Number(process.argv[3] ?? 3)
assert.ok(Number.isInteger(repetitions) && repetitions > 0 && repetitions <= 10)
const benchmark = process.argv[4] ?? 'context'
assert.ok(['context', 'search'].includes(benchmark), 'Choose context or search for the fourth argument')
const searchTerms = ['C21190', 'C14663', 'C124386']
const work = await mkdtemp(join(process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : tmpdir(), 'boardx-target-live-'))
const copy = join(work, name)
const hash = value => createHash('sha256').update(value).digest('hex')
const files = async root => {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  assert.ok(!entries.some(entry => entry.isSymbolicLink()), 'Do not open fixtures containing linked files')
  return Object.fromEntries(await Promise.all(entries.filter(entry => entry.isFile() && /\.(eprj3|esch2|ecfg|epcb2|epan2)$/i.test(entry.name)).map(async entry => {
    const path = join(entry.parentPath, entry.name)
    return [relative(root, path), hash(await readFile(path))]
  })))
}
const original = await files(templateRoot)
await cp(templateRoot, copy, { recursive: true, errorOnExist: true, filter: path => !basename(path).startsWith('.schematic-sdk') })
assert.deepEqual(await files(copy), original)

const cli = process.env.BOARDX_JLCEDA_CLI || join(process.env.ProgramFiles, 'lceda-pro', 'lceda-pro.exe')
const call = (args, input) => {
  const result = spawnSync(cli, args, { input, encoding: 'utf8', windowsHide: true, timeout: 45_000 })
  if (result.error) throw result.error
  const envelope = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')))
  if (!envelope.ok) throw Error(JSON.stringify(envelope.error))
  return envelope.value
}
const projectUuid = hash(await realpath(copy))
let pairs = 0
const startup = {}
const measure = (phase, action) => {
  const started = performance.now()
  try { return action() } finally { startup[phase] = Math.round(performance.now() - started) }
}
let session
try {
  const renderer = process.env.BOARDX_SCH_BENCH_VISIBLE === '1' ? ['--no-headless'] : ['--headless', 'true']
  session = measure('open', () => call(['open', '--path', join(copy, basename(template)), ...renderer, '--mode', 'offline'])).sessionId
  assert.ok(session)
  assert.equal(call(['mode', 'query', '--session', session]).mode, 'OFFLINE')
  const invoke = input => call(['invoke', '--session', session, '--code-file', '-', '--timeout', '35000'], input)
  const ready = measure('projectReady', () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const uuid = invoke('return (await eda.dmt_Project.getCurrentProjectInfo())?.uuid??null;')
      if (uuid) return uuid
    }
  })
  assert.equal(ready, projectUuid)
  const guard = `if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid !== ${JSON.stringify(projectUuid)}) throw Error('Unexpected fixture session');\n`
  const sheetId = measure('canvasReady', () => invoke(guard + `const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
    const active = (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid;
    const page = pages.find(item => item.uuid === active) ?? pages[0];
    if (!page) throw Error('No schematic page in fixture');
    const tab = await eda.dmt_EditorControl.openDocument(page.uuid);
    if (!tab || !await eda.dmt_EditorControl.activateDocument(tab) || !await eda.dmt_EditorControl.waitForDocumentReady(tab, 8000)) throw Error('Fixture canvas is not ready');
    return page.uuid;`))
  const target = { projectUuid, sheetId }
  const tool = createSchematicTool()
  const execute = async input => {
    const response = await tool.execute('target-benchmark', input)
    assert.ok(!response.isError, JSON.stringify(response.details))
    return response.details
  }
  for (let repetition = 0; repetition < repetitions; repetition++) {
    const snapshots = []
    const variants = repetition % 2 ? ['separate', 'combined'] : ['combined', 'separate']
    for (const variant of variants) {
      const events = []
      const trace = new TraceRun('target-benchmark', false, event => { events.push(event); return true })
      const started = performance.now()
      let result, failure
      try {
        result = await trace.within(() => withEasyedaTaskContext({ offline: false, projectUuid }, async () => {
          if (benchmark === 'search') {
            const input = { action: 'search_devices', limit: 3, target }
            if (variant === 'combined') return execute({ ...input, queries: searchTerms })
            const results = []
            for (const query of searchTerms) results.push({ query, devices: await execute({ ...input, query }) })
            return results
          }
          const input = { action: 'get_context', preserveActiveSheet: true }
          if (variant === 'separate') {
            const selected = await execute({ action: 'get_target' })
            assert.deepEqual(selected.target, target)
            return execute({ ...input, target: selected.target })
          }
          return execute(input)
        }))
        if (benchmark === 'search') {
          assert.deepEqual(result.map(row => row.query), searchTerms)
          assert.ok(result.every(row => row.devices?.length), 'Every library term must have a nonempty native result')
        } else {
          assert.deepEqual({ projectUuid: result.projectUuid, sheetId: result.sheetId }, target)
        }
        snapshots.push(result)
      } catch (error) {
        failure = String(error)
        process.exitCode = 1
      }
      const cliCalls = events.filter(event => event.kind === 'eda.cli').map(({ meta }) => meta)
      const queueMs = events.filter(event => event.kind === 'eda.queue').map(event => event.meta.durationMs)
      const row = { benchmark, repetition, variant, seconds: (performance.now() - started) / 1000,
        status: failure ? 'failed' : 'ok', error: failure, responseBytes: result && Buffer.byteLength(JSON.stringify(result)), cliCalls, queueMs }
      console.log(JSON.stringify(row))
    }
    if (snapshots.length === 2) {
      assert.deepEqual(snapshots[0], snapshots[1], 'The combined read must preserve the entire result')
      pairs++
    }
  }
  assert.equal(invoke(guard + 'return (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid;'), sheetId)
} finally {
  try {
    if (session) call(['session', 'close', '--session', session, '--destroy', 'true'])
  } finally {
    assert.deepEqual(await files(templateRoot), original)
    assert.deepEqual(await files(copy), original)
    console.log(JSON.stringify({ copy: work, benchmark, startup, pairs, savedFixtureUnchanged: true }, null, 2))
  }
}
