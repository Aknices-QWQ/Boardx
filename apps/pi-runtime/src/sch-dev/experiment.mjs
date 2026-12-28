// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { randomUUID } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { digest } from './store.mjs'

const studyCases = new Set(['A', 'B', 'C', 'D'])
const variants = new Set(['baseline', 'prompt-only', 'sdk-only', 'combined'])
const outcomes = new Set(['pass', 'fail', 'not_evaluated', 'infrastructure_failure'])
const scorer = fileURLToPath(new URL('../../../../tests/schematic_agent_drawing_live.mjs', import.meta.url))
const scorerRuntime = fileURLToPath(new URL('../../', import.meta.url))

async function updateReport(path, result) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(result, null, 2), { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } finally { await rm(temporary, { force: true }).catch(() => undefined) }
}

function distribution(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  return { sampleSize: sorted.length, p50: sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null,
    p95: sorted.length >= 20 ? sorted[Math.ceil(sorted.length * 0.95) - 1] : null }
}

function wilson(success, n) {
  if (n === 0) return [null, null]
  const z = 1.96, p = success / n
  const center = (p + z ** 2 / (2 * n)) / (1 + z ** 2 / n)
  const delta = z * Math.sqrt((p * (1 - p) + z ** 2 / (4 * n)) / n) / (1 + z ** 2 / n)
  return [Math.max(0, center - delta), Math.min(1, center + delta)]
}

export function hasThreeWayJunction(paths, pins) {
  const endpoints = new Set(pins.map(pin => pin.join(',')))
  if (endpoints.size !== 3) return false
  const graph = new Map()
  for (const path of paths) {
    for (let i = 0; i + 3 < path.length; i += 2) {
      const a = path.slice(i, i + 2).join(',')
      const b = path.slice(i + 2, i + 4).join(',')
      if (a === b) continue
      if (!graph.has(a)) graph.set(a, new Set())
      if (!graph.has(b)) graph.set(b, new Set())
      graph.get(a).add(b)
      graph.get(b).add(a)
    }
  }
  for (const [junction, neighbors] of graph) {
    if (neighbors.size < 3 || endpoints.has(junction)) continue
    const visited = new Set([junction])
    let pinBranches = 0
    for (const neighbor of neighbors) {
      if (visited.has(neighbor)) continue
      const pending = [neighbor]
      visited.add(neighbor)
      let pinsInBranch = 0
      while (pending.length) {
        const point = pending.pop()
        if (endpoints.has(point)) pinsInBranch++
        for (const next of graph.get(point)) {
          if (visited.has(next)) continue
          visited.add(next)
          pending.push(next)
        }
      }
      if (pinsInBranch === 1) pinBranches++
    }
    if (pinBranches === 3) return true
  }
  return false
}

export function compareAttempts(plan, attempts) {
  const cases = plan.cases ?? []
  const output = {}
  for (const name of Object.keys(plan.variants)) {
    const rows = attempts.filter(item => item.variant === name && cases.includes(item.caseId) &&
      Number.isInteger(item.pair) && item.pair >= 0 && item.pair < plan.repetitions)
    const byCase = Object.fromEntries(cases.map(caseId => {
      const slice = rows.filter(item => item.caseId === caseId)
      const counts = Object.fromEntries([...outcomes].map(state => [state, slice.filter(item => item.outcome === state).length]))
      return [caseId, { count: slice.length, ...counts, success95Conservative: wilson(counts.pass, slice.length) }]
    }))
    const baseline = attempts.filter(item => item.variant === 'baseline')
    const byPair = new Map(baseline.map(item => [`${item.caseId}:${item.pair}`, item]))
    let wins = 0, losses = 0, matched = 0
    const regression = []
    const incomparable = []
    for (const item of rows) {
      const before = byPair.get(`${item.caseId}:${item.pair}`)
      if (name === 'baseline' || !before) continue
      if (!['pass', 'fail'].includes(item.outcome) || !['pass', 'fail'].includes(before.outcome)) continue
      if (plan.scorerDigest && (!before.model?.fingerprint || before.model.fingerprint !== item.model?.fingerprint)) {
        incomparable.push({ caseId: item.caseId, pair: item.pair, reason: 'model_configuration_mismatch_or_unavailable' })
        continue
      }
      matched++
      if (before.outcome === 'fail' && item.outcome === 'pass') wins++
      if (before.outcome === 'pass' && item.outcome === 'fail') {
        losses++
        regression.push({ caseId: item.caseId, pair: item.pair, before: before.evidence, after: item.evidence })
      }
    }
    const expectedPairs = cases.length * plan.repetitions
    const uniquePairs = rows.length === new Set(rows.map(item => `${item.caseId}:${item.pair}`)).size &&
      baseline.length === new Set(baseline.map(item => `${item.caseId}:${item.pair}`)).size
    const hardFailure = rows.some(item => item.hardFailure || item.outcome === 'fail')
    const sufficient = cases.length > 0 && cases.every(caseId => rows.filter(item => item.caseId === caseId && ['pass', 'fail'].includes(item.outcome)).length >= 10)
    const allVisual = rows.length > 0 && rows.every(item => item.visual === 'pass')
    const decision = name === 'baseline' ? 'baseline' : hardFailure || regression.length ? 'blocked_regression'
      : !sufficient || !uniquePairs || matched !== expectedPairs ? 'insufficient_evidence' : !allVisual ? 'needs_visual_review' : 'ready_for_review'
    const successes = rows.filter(item => item.outcome === 'pass')
    output[name] = { byCase, durationMs: distribution(rows.map(item => item.durationMs)), tokens: distribution(rows.map(item => item.tokens)),
      successCost: { durationMs: distribution(successes.map(item => item.durationMs)), tokens: distribution(successes.map(item => item.tokens)) },
      paired: { matched, wins, losses }, regression, incomparable, decision }
  }
  return output
}

export async function readPlan(path) {
  const source = await readFile(path, 'utf8')
  const plan = JSON.parse(source)
  if (!plan.variants?.baseline || Object.keys(plan.variants).length < 2 || Object.keys(plan.variants).some(key => !variants.has(key)) ||
      !Array.isArray(plan.cases) || !plan.cases.length || new Set(plan.cases).size !== plan.cases.length ||
      plan.cases.some(key => !studyCases.has(key)) || !Number.isSafeInteger(plan.repetitions) || plan.repetitions < 1 || plan.repetitions > 30 ||
      !Number.isSafeInteger(plan.maxTurnSeconds) || plan.maxTurnSeconds < 15 || plan.maxTurnSeconds > 1200 ||
      !Number.isSafeInteger(plan.maxWallSeconds) || plan.maxWallSeconds < plan.maxTurnSeconds || plan.maxWallSeconds > 86400) throw new Error('invalid_experiment_plan')
  if (Object.values(plan.variants).some(path => typeof path !== 'string' || !path)) throw new Error('invalid_variant_checkout')
  const fixturePaths = plan.fixtures ?? {}
  if (typeof fixturePaths !== 'object' || Array.isArray(fixturePaths) || Object.entries(fixturePaths).some(([caseId, path]) =>
    !plan.cases.includes(caseId) || typeof path !== 'string' || !path.trim())) throw new Error('invalid_experiment_fixture')
  const maxModelCalls = plan.maxModelCalls ?? 60
  const maxTokens = plan.maxTokens ?? 600_000
  if (!Number.isSafeInteger(maxModelCalls) || maxModelCalls < 1 || maxModelCalls > 500 ||
      !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 5_000_000) throw new Error('invalid_model_budget')
  const fixtures = Object.fromEntries(Object.entries(fixturePaths).map(([caseId, pathValue]) => [caseId, resolve(dirname(path), pathValue)]))
  return { ...plan, fixtures, maxModelCalls, maxTokens, planDigest: digest(source) }
}

async function checkedCommit(path) {
  const cwd = await realpath(resolve(path))
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
  if (await realpath(git('rev-parse', '--show-toplevel')) !== cwd || git('status', '--porcelain')) throw new Error('experiment_checkout_must_be_clean')
  const commit = git('rev-parse', 'HEAD')
  const service = await readFile(join(cwd, 'apps', 'pi-runtime', 'src', 'sch-dev', 'service.ts'), 'utf8')
  if (!service.includes('BOARDX_SCH_EXPERIMENT_MAX_TOKENS')) throw new Error('variant_missing_budgeted_runtime')
  return { cwd, commit, fixtureDigest: digest(await readFile(join(cwd, 'tests', 'fixtures', 'schematic-agent-drawing.md'))) }
}

async function checkedFixture(path) {
  const directory = await realpath(path)
  const name = basename(directory)
  if (!/^DrawingLab-[ABCD]-[a-f0-9]+$/.test(name)) throw new Error('invalid_experiment_fixture_name')
  const entries = await readdir(directory, { recursive: true, withFileTypes: true })
  if (entries.some(entry => entry.isSymbolicLink())) throw new Error('linked_experiment_fixture')
  const manifest = JSON.parse(await readFile(join(directory, `${name}.eprj3`), 'utf8'))
  if (manifest.name !== name || manifest.content !== 'Disposable Boardx LLM acceptance') throw new Error('invalid_experiment_fixture_manifest')
  const files = entries.filter(entry => entry.isFile() && /\.(eprj3|esch2|ecfg|epcb2|epan2)$/i.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name)).sort()
  const contents = await Promise.all(files.map(async file => [relative(directory, file), digest(await readFile(file))]))
  return { directory, digest: digest(JSON.stringify(contents)) }
}

async function attempt(checkout, caseId, budget, budgetDeadline, experimentId, fixture) {
  if (Date.now() + budget.maxTurnSeconds * 1000 > budgetDeadline) return { outcome: 'not_evaluated', reason: 'budget_exhausted' }
  if (fixture && (await checkedFixture(fixture.directory)).digest !== fixture.digest) {
    return { outcome: 'not_evaluated', reason: 'fixture_changed_during_experiment' }
  }
  const started = Date.now()
  // A comparison always starts a fresh copy; manual recovery switches belong to one-off runs.
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^BOARDX_SCH_BENCH_(?:PRIOR_|PREPARED_)/i.test(key)))
  const args = ['--import', 'tsx', scorer, caseId]
  if (fixture) args.push(fixture.directory)
  const child = spawn(process.execPath, args, { cwd: scorerRuntime,
    windowsHide: true, env: { ...environment, BOARDX_SCH_BENCH_OWNED_SESSION: fixture ? '1' : '0',
      BOARDX_SCH_EXPERIMENT_MAX_TURN_MS: String(budget.maxTurnSeconds * 1000),
      BOARDX_SCH_EXPERIMENT_CHECKOUT: checkout.cwd,
      BOARDX_SCH_EXPERIMENT_ID: experimentId, BOARDX_SCH_EXPERIMENT_MAX_CALLS: String(budget.maxModelCalls),
      BOARDX_SCH_EXPERIMENT_MAX_TOKENS: String(budget.maxTokens),
      BOARDX_SCH_EXPERIMENT_END_MS: String(budgetDeadline), BOARDX_SCH_DEV_ROOT: '', BOARDX_SCH_DEV: '0' } })
  let evidence
  let audited = false
  let hardFailure = false
  let diagnostics
  let model
  let prerequisite
  const failedGates = []
  let tail = ''
  child.stdout.setEncoding('utf8').on('data', chunk => {
    const lines = (tail + chunk).split(/\r?\n/)
    tail = (lines.pop() ?? '').slice(-4096)
    for (const line of lines) {
      if (line.startsWith('Evidence directory: ')) evidence = line.slice(20)
      if (line.startsWith('Experiment model: {')) {
        try { model = JSON.parse(line.slice(18)) } catch { /* Missing fingerprint prevents matching. */ }
      }
      const gate = /^Experiment gate: (incomplete_turn|draft_not_preserved|no_confirmed_save|background_unverified|tap_junction_missing|feedback_edit_failed)$/.exec(line)?.[1]
      if (gate) failedGates.push(gate)
      if (line === 'Experiment prerequisite: provider_quota_unavailable') prerequisite = 'provider_quota_unavailable'
      if (line.startsWith('Experiment diagnostics: {')) {
        try { diagnostics = JSON.parse(line.slice(24)) } catch { /* Preserve unknown usage. */ }
      }
      if (line.startsWith('Native audit ')) {
        const first = line.indexOf('{')
        if (first < 0) continue
        try {
          const value = JSON.parse(line.slice(first))
          audited = true
          if (value.dual !== true || value.electrical !== 'passed' || !value.drc || value.drc.error || value.drc.fatalError) hardFailure = true
        } catch { /* Missing evidence affects outcome below. */ }
      }
    }
  })
  child.stderr.resume()
  const code = await new Promise((done, reject) => { child.once('error', reject); child.once('close', done) })
  hardFailure ||= failedGates.some(gate => gate !== 'incomplete_turn')
  const outcome = prerequisite ? 'infrastructure_failure' : code === 0 && audited && !hardFailure ? 'pass'
    : audited || failedGates.length ? 'fail' : 'infrastructure_failure'
  return { outcome, ...(prerequisite && { reason: prerequisite }),
    durationMs: Date.now() - started, evidence, hardFailure, failedGates, visual: 'not_evaluated', code, model, diagnostics, tokens: diagnostics?.tokens ?? null }
}

export async function runExperiment(plan, reportPath) {
  const deadline = Date.now() + plan.maxWallSeconds * 1000
  const checkouts = Object.fromEntries(await Promise.all(Object.entries(plan.variants).map(async ([name, path]) => [name, await checkedCommit(path)])))
  const fixtures = Object.fromEntries(await Promise.all(Object.entries(plan.fixtures ?? {}).map(async ([caseId, path]) => [caseId, await checkedFixture(path)])))
  const fixtureDigest = digest(await readFile(new URL('../../../../tests/fixtures/schematic-agent-drawing.md', import.meta.url)))
  if (Object.values(checkouts).some(item => item.fixtureDigest !== fixtureDigest)) throw new Error('fixture_changed_between_variants')
  const result = { schemaVersion: 1, experimentId: randomUUID(), feedbackId: plan.feedbackId,
    planDigest: plan.planDigest, cases: plan.cases, repetitions: plan.repetitions, budget: { maxTurnSeconds: plan.maxTurnSeconds,
      maxWallSeconds: plan.maxWallSeconds, maxModelCalls: plan.maxModelCalls, maxTokens: plan.maxTokens },
    scorerDigest: digest(Buffer.concat(await Promise.all([readFile(scorer), readFile(fileURLToPath(import.meta.url))]))), fixtureDigest,
    variants: checkouts, fixtures, attempts: [], startedAt: new Date().toISOString() }
  await writeFile(reportPath, JSON.stringify(result, null, 2), { flag: 'wx', mode: 0o600 })
  const names = Object.keys(checkouts)
  for (let pair = 0; pair < plan.repetitions; pair++) {
    for (const caseId of plan.cases) {
      for (const name of (pair % 2 ? [...names].reverse() : names)) {
        const index = result.attempts.length
        result.attempts.push({ pair, caseId, variant: name, outcome: 'not_evaluated', reason: 'no_terminal_report' })
        await updateReport(reportPath, result)
        let evidence
        try { evidence = await attempt(checkouts[name], caseId, result.budget, deadline, result.experimentId, fixtures[caseId]) }
        catch { evidence = { outcome: 'infrastructure_failure', reason: 'runner_unavailable' } }
        result.attempts[index] = { pair, caseId, variant: name, ...evidence }
        await updateReport(reportPath, result)
      }
    }
  }
  result.comparison = compareAttempts(result, result.attempts)
  await updateReport(reportPath, result)
  return { experimentId: result.experimentId, report: reportPath, comparison: result.comparison }
}
