// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createSimulationExperimentTool } from '../apps/pi-runtime/src/simulation-experiment.ts'

// Run from apps/pi-runtime: node --import tsx ../../tests/simulation_strategy_benchmark.mjs [new-output-directory]
const directory = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(join(tmpdir(), 'boardx-simulation-strategy-'))
if (process.argv[2]) await mkdir(directory, { recursive: false })
const tool = createSimulationExperimentTool(directory)
const deck = 'Divider engine strategy fixture\nV1 in 0 5\nR1 in out {{R}}\nR2 out 0 1k\n.op\n.save v(out)\n.end'
const cases = Array.from({ length: 12 }, (_, i) => ({ label: String(1000 + i * 100), values: { R: 1000 + i * 100 } }))

async function call(input) {
  const result = await tool.execute('simulation-strategy-benchmark', input, AbortSignal.timeout(45_000), undefined, { cwd: directory })
  assert.equal(result.isError, false, JSON.stringify(result.details))
  return result.details
}

const rows = []
for (let repetition = 0; repetition < 3; repetition++) {
  const order = repetition % 2 ? ['grouped_op', 'isolated'] : ['isolated', 'grouped_op']
  for (const execution of order) {
    const started = performance.now()
    let report = await call({ action: 'submit', source: { kind: 'spice', deck, cases }, execution,
      expect: { signal: 'v(out)', metric: 'maximum', min: 0, max: 5 }, waitMs: 8000 })
    for (let attempt = 0; attempt < 8 && ['submitted', 'queued', 'running'].includes(report.status); attempt++) {
      report = await call({ action: 'status', runId: report.runId, waitMs: 8000 })
    }
    assert.equal(report.status, 'completed', JSON.stringify(report))
    const references = cases.map(entry => 5000 / (1000 + entry.values.R))
    const actual = report.cases.map(entry => entry.check.value)
    assert.ok(actual.every((value, i) => Math.abs(value - references[i]) < 1e-10))
    assert.equal(report.simulations, 12)
    assert.equal(report.engineInvocations, execution === 'isolated' ? 12 : 1)
    rows.push({ repetition, execution, runId: report.runId, elapsedMs: report.elapsedMs, wallMs: Math.round(performance.now() - started),
      simulations: report.simulations, engineInvocations: report.engineInvocations, enginePeakCommitBytes: report.enginePeakCommitBytes,
      actual, references, toleranceV: 1e-10 })
  }
}
const output = join(directory, 'report.json')
await writeFile(output, JSON.stringify({ fixture: '12-point resistive divider', rows }, null, 2))
console.log(JSON.stringify({ output, rows: rows.map(({ actual, references, ...metadata }) => metadata) }, null, 2))
