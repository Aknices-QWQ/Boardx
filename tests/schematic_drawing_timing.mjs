// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { readdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

assert.ok(process.argv[2], 'Pass a schematic_agent_drawing_live.mjs evidence directory')
const root = await realpath(process.argv[2])
const files = await readdir(root)
const optionalJson = async file => files.includes(file) ? JSON.parse(await readFile(join(root, file), 'utf8')) : null
const fixtureCli = await optionalJson('fixture-cli-timing.json')
const fixtureGate = await optionalJson('read-only-gate.json')
const indexedRuns = await optionalJson('experiment-trace.json')
const observedTurns = Object.fromEntries(await Promise.all(files.filter(file => file.endsWith('-turn-timing.json'))
  .map(async file => [file.slice(0, -'-turn-timing.json'.length), await optionalJson(file)])))
const report = { fixtureCli, fixtureGate, observedTurns, turns: [],
  artifacts: files.filter(file => /\.(ndjson|esch2|png)$/.test(file) || file === 'feedback-audit.json') }

if (indexedRuns) {
  const db = new DatabaseSync(join(root, 'sch-dev', 'trace.sqlite'), { readOnly: true })
  try {
    const getRun = db.prepare('SELECT created,ended,outcome FROM runs WHERE project=? AND run=?')
    const getEvents = db.prepare(`SELECT kind,request,at,meta FROM events WHERE project=? AND run=? AND kind IN
      ('model.request','model.http_response','model.result','run.budget_exhausted','eda.cli','eda.queue','sdk.native') ORDER BY seq`)
    for (const id of indexedRuns.runs) {
      const run = getRun.get(indexedRuns.project, id)
      assert.ok(run, `Traced turn missing: ${id}`)
      const events = getEvents.all(indexedRuns.project, id).map(row => ({ ...row, meta: JSON.parse(row.meta) }))
      const select = kind => events.filter(event => event.kind === kind)
      const requestIds = new Set(select('model.request').map(event => event.request))
      const model = select('model.result').filter(event => requestIds.has(event.request)).map(({ meta }) => ({
        durationMs: meta.durationMs, tokens: meta.usage?.totalTokens ?? null, usageSource: meta.usageSource, stopReason: meta.stopReason,
      }))
      const cli = {}
      for (const { meta } of select('eda.cli')) {
        const group = cli[meta.phase] ??= { started: 0, finished: 0, timeouts: 0, errors: 0, durationSumMs: 0, maxMs: null,
          cliReportedSamples: 0, cliReportedSumMs: 0 }
        if (meta.state === 'started') group.started++
        if (meta.state !== 'finished') continue
        group.finished++
        if (meta.outcome === 'timeout') group.timeouts++
        if (meta.outcome === 'error') group.errors++
        group.durationSumMs += meta.durationMs
        group.maxMs = Math.max(group.maxMs ?? 0, meta.durationMs)
        if (Number.isFinite(meta.cliDurationMs)) {
          group.cliReportedSamples++
          group.cliReportedSumMs += meta.cliDurationMs
        }
      }
      const sdkNative = select('sdk.native').map(({ at, meta }) => ({ offsetMs: at - run.created,
        operation: meta.operation, phase: meta.phase, step: meta.step, durationMs: meta.durationMs ?? null }))
      report.turns.push({ id, wallMs: run.ended == null ? null : run.ended - run.created, outcome: run.outcome,
        modelRequests: requestIds.size, model, httpStatuses: select('model.http_response').map(event => event.meta.status),
        budgetDenied: select('run.budget_exhausted').length, cli, sdkNative, queueMs: select('eda.queue').map(event => event.meta.durationMs) })
    }
  } finally { db.close() }
}

report.notes = ['Runtime session_list is scoped fixture inventory when fixtureCli.ownedSession is true; the separate fixture CLI list is native.',
  'SDK native events are from the Python runner; they can be absent if the runner was never dispatched or tracing was disabled.',
  'Durations for concurrent or nested phases are not additive wall time. Missing terminal events remain unmeasured.']
console.log(JSON.stringify(report, null, 2))
