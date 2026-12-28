// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdir, readFile, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = async (root, file) => JSON.parse(await readFile(join(root, file), 'utf8'))
const paths = process.argv.slice(2)
assert.ok(paths.length >= 4 && paths.length % 2 === 0, 'Pass at least two completed SDK/Source pairs in execution order')
const runs = []
let control

for (const [i, path] of paths.entries()) {
  const root = await realpath(path)
  const evidence = await json(root, 'timing.json')
  const gate = await json(root, 'read-only-gate.json')
  const audit = await json(root, 'audit.json')
  assert.equal(evidence.method, i % 2 ? 'source' : 'sdk', 'Provide SDK/Source directories in alternating order')
  assert.ok(evidence.rendererVersion && evidence.executableSha256)
  assert.equal(evidence.writePending, false)
  assert.equal(evidence.session, undefined, 'Renderer did not complete cleanup')
  assert.deepEqual([gate.parts, gate.wires], [0, 0])
  assert.deepEqual(gate.target, audit.target)
  assert.ok(!runs.some(run => run.projectUuid === gate.target.projectUuid), 'An isolated fixture cannot be counted twice')
  assert.ok(audit.electrical.status === 'passed' && audit.dual.matched && audit.junction)
  assert.deepEqual(audit.electrical.unexpected, [])
  const membership = audit.electrical.checks.map(({ name, actualName, actualPins, status }) => {
    assert.equal(status, 'passed')
    assert.equal(actualName, name)
    return [name, actualPins.map(({ designator, pinNumber }) => `${designator}.${pinNumber}`).sort()]
  }).sort(([a], [b]) => a.localeCompare(b))
  assert.deepEqual(membership.map(([name]) => name), ['FEED', 'LOAD', 'RET', 'TAP'])
  assert.deepEqual([audit.dual.protelNetworks, audit.dual.jlcNetworks], [4, 4])
  assert.deepEqual(audit.drc, [])
  assert.deepEqual(audit.savedDifferences, [])
  assert.equal(audit.parts.length, 5)
  assert.equal(audit.wires.length, 4)
  const wireSegments = audit.wires.reduce((count, { line }) => count + (Array.isArray(line[0])
    ? line.reduce((total, path) => total + path.length / 2 - 1, 0)
    : line.length / 4), 0)
  assert.equal(wireSegments, 15)

  const projects = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory() && entry.name.startsWith('DrawingReplay-D-'))
  assert.equal(projects.length, 1)
  const [project] = projects
  const savedSha256 = sha(await readFile(join(root, project.name, 'sch', 'Schematic1', 'P1.esch2')))
  assert.equal(savedSha256, evidence.onDiskSha256)
  assert.equal(savedSha256, audit.savedSha256)
  const fullImageSha256 = sha(await readFile(join(root, 'page.png')))
  const croppedImageSha256 = sha(await readFile(join(root, 'page-crop.png')))
  const current = { rendererVersion: evidence.rendererVersion, executableSha256: evidence.executableSha256,
    templateHashes: evidence.templateHashes, blankSha256: gate.savedSha256, membership }
  control ??= current
  assert.deepEqual(current, control, 'Renderer version, executable, input or net membership differs across runs')

  const phases = evidence.timings
  const phase = name => {
    const [entry] = phases.filter(item => item.phase === name)
    assert.ok(entry?.status === 'ok' && Number.isFinite(entry.wallMs), `Missing completed phase: ${name}`)
    return entry.wallMs
  }
  const placementIndex = phases.findIndex(entry => entry.phase === 'placement')
  assert.ok(placementIndex > 0)
  const startupMs = phases.slice(0, placementIndex).reduce((sum, entry) => sum + entry.wallMs, 0)
  runs.push({ trial: i + 1, method: evidence.method, archive: basename(root), projectUuid: gate.target.projectUuid,
    startupMs, openMs: phase('open'), placementMs: phase('placement'), wiringMs: phase('wiring and annotations'),
    auditMs: phase('independent Canvas audit'), renderMs: phase('native image'), closeMs: phase('close'), savedSha256,
    fullImageSha256, croppedImageSha256 })
}

const pairs = runs.filter(run => run.method === 'sdk').map((sdk, i) => {
  const source = runs[i * 2 + 1]
  return { pair: i + 1, sdkWriteMs: sdk.placementMs + sdk.wiringMs, sourceWriteMs: source.placementMs + source.wiringMs,
    fullImageIdentical: sdk.fullImageSha256 === source.fullImageSha256,
    croppedImageIdentical: sdk.croppedImageSha256 === source.croppedImageSha256 }
})
const allFullImagesIdentical = new Set(runs.map(run => run.fullImageSha256)).size === 1
const allCroppedImagesIdentical = new Set(runs.map(run => run.croppedImageSha256)).size === 1
console.log(JSON.stringify({ control, runs, pairs, allFullImagesIdentical, allCroppedImagesIdentical }, null, 2))
