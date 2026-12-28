// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { compareAttempts, hasThreeWayJunction, readPlan } from '../apps/pi-runtime/src/sch-dev/experiment.mjs'

const plan = { variants: { baseline: 'before', 'sdk-only': 'after' }, cases: ['A', 'B'], repetitions: 10 }
const allPassed = () => Object.keys(plan.variants).flatMap(variant => plan.cases.flatMap(caseId =>
  Array.from({ length: 10 }, (_, pair) => ({ variant, caseId, pair, outcome: 'pass', visual: 'pass', durationMs: 10, tokens: 22 }))))

test('a declared fixture is relative to its plan and cannot inject cases outside that plan', async () => {
  const root = await mkdtemp(join(tmpdir(), 'boardx-experiment-plan-'))
  const manifest = join(root, 'plan.json')
  const input = { ...plan, maxTurnSeconds: 60, maxWallSeconds: 300, fixtures: { A: 'DrawingLab-A-123abc' } }
  try {
    await writeFile(manifest, JSON.stringify(input))
    assert.deepEqual((await readPlan(manifest)).fixtures, { A: join(root, 'DrawingLab-A-123abc') })
    await writeFile(manifest, JSON.stringify({ ...input, fixtures: { D: 'DrawingLab-D-123abc' } }))
    await assert.rejects(readPlan(manifest), /invalid_experiment_fixture/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a regression in a different circuit blocks a candidate even when the target improves', () => {
  const attempts = allPassed()
  attempts.find(item => item.variant === 'baseline' && item.caseId === 'A').outcome = 'fail'
  attempts.find(item => item.variant === 'sdk-only' && item.caseId === 'B').outcome = 'fail'
  const result = compareAttempts(plan, attempts)['sdk-only']
  assert.equal(result.decision, 'blocked_regression')
  assert.deepEqual(result.paired, { matched: 20, wins: 1, losses: 1 })
  assert.equal(result.regression[0].caseId, 'B')
})

test('partial samples and missing visual reviews cannot produce a ready decision', () => {
  const attempts = allPassed()
  const candidate = attempts.find(item => item.variant === 'sdk-only')
  candidate.outcome = 'infrastructure_failure'
  const result = compareAttempts(plan, attempts)['sdk-only']
  assert.equal(result.byCase.A.infrastructure_failure, 1)
  assert.equal(result.decision, 'insufficient_evidence')
  candidate.outcome = 'pass'
  candidate.visual = 'not_evaluated'
  assert.equal(compareAttempts(plan, attempts)['sdk-only'].decision, 'needs_visual_review')
  candidate.visual = 'pass'
  assert.equal(compareAttempts(plan, attempts)['sdk-only'].decision, 'ready_for_review')
})

test('duplicate attempts cannot substitute for a missing independent pair', () => {
  const attempts = allPassed()
  const candidate = attempts.find(item => item.variant === 'sdk-only' && item.caseId === 'A' && item.pair === 9)
  candidate.pair = 8
  assert.equal(compareAttempts(plan, attempts)['sdk-only'].decision, 'insufficient_evidence')
})

test('a different model configuration cannot count as a matched pair', () => {
  const attempts = allPassed().map(item => ({ ...item, model: { fingerprint: 'fixture-model' } }))
  attempts.at(-1).model.fingerprint = 'different-model'
  const result = compareAttempts({ ...plan, scorerDigest: 'fixture-scorer' }, attempts)['sdk-only']
  assert.equal(result.paired.matched, 19)
  assert.equal(result.decision, 'insufficient_evidence')
  assert.deepEqual(result.incomparable, [{ caseId: 'B', pair: 9, reason: 'model_configuration_mismatch_or_unavailable' }])
})

test('the holdout TAP requires three distinct pin branches at an explicit junction', () => {
  const pins = [[0, 5], [10, 5], [5, 15]]
  const explicit = [[0, 5, 5, 5, 10, 5], [5, 5, 5, 15]]
  assert.equal(hasThreeWayJunction(explicit, pins), true)
  assert.equal(hasThreeWayJunction([[0, 5, 10, 5], [5, 5, 5, 15]], pins), false, 'Interior crossing has no shared vertex')
  assert.equal(hasThreeWayJunction([[0, 5, 5, 5, 10, 5], [5, 8, 5, 15]], pins), false, 'A same-net label does not bridge the gap')
  assert.equal(hasThreeWayJunction([...explicit, [0, 5, 0, 15, 5, 15]], pins), false, 'Branches that merge before reaching the pins cannot count as independent')
})
