// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, readFile, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hasThreeWayJunction } from '../apps/pi-runtime/src/sch-dev/experiment.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const [baseline, candidate] = process.argv.slice(2)
assert.ok(baseline && candidate, 'Provide the Sol and comparison D evidence directories')

async function optional(root, file) {
  try { return await readFile(join(root, file)) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function json(root, file) {
  const bytes = await optional(root, file)
  return bytes && JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  }
  return value
}

async function modelEvidence(root, run) {
  const traceRoot = join(root, 'sch-dev')
  const traceFile = join(traceRoot, 'trace.sqlite')
  try { await access(traceFile) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  const db = new DatabaseSync(traceFile, { readOnly: true })
  let row, stored, rows
  try {
    run ??= db.prepare('SELECT run FROM runs ORDER BY created LIMIT 1').get()?.run
    if (!run) return null
    row = db.prepare("SELECT project, blob, meta FROM events WHERE run=? AND kind='model.request' ORDER BY seq LIMIT 1").get(run)
    if (row?.blob) stored = db.prepare('SELECT body FROM blobs WHERE project=? AND hash=?').get(row.project, row.blob)
    rows = db.prepare(`SELECT kind,request,meta FROM events WHERE run=? AND kind IN
      ('model.request','model.result','model.http_response','run.budget_exhausted') ORDER BY seq`).all(run)
  } finally { db.close() }
  if (!row) return null
  const requestRows = rows.filter(item => item.kind === 'model.request')
  const requests = new Set(requestRows.map(item => item.request))
  const results = new Map(rows.filter(item => item.kind === 'model.result' && requests.has(item.request))
    .map(item => [item.request, JSON.parse(item.meta)]))
  const reported = [...results.values()].map(result => result.usage).filter(usage => Number.isFinite(usage?.totalTokens))
  const priced = reported.filter(usage => usage.cost?.totalFromProvider === true && Number.isFinite(usage.cost.total))
  const counts = { requests: requests.size, measuredRequests: reported.length,
    requestsWithImages: requestRows.filter(item => JSON.parse(item.meta).imageDigests?.length).length,
    responseModels: [...new Set([...results.values()].map(result => result.model).filter(Boolean))].sort(),
    tokens: reported.length === requests.size ? reported.reduce((sum, usage) => sum + usage.totalTokens, 0) : null,
    providerCost: priced.length === requests.size ? priced.reduce((sum, usage) => sum + usage.cost.total, 0) : null,
    httpStatuses: rows.filter(item => item.kind === 'model.http_response').map(item => JSON.parse(item.meta).status),
    budgetDenials: rows.filter(item => item.kind === 'run.budget_exhausted').length }
  const { model, api, provider } = JSON.parse(row.meta)
  if (!stored) return { model, api, provider, counts, toolSchemaSha256: null, toolNames: null }
  const text = stored.body || (await readFile(join(traceRoot, 'blobs', sha(row.project), `${row.blob}.json`), 'utf8'))
  assert.equal(sha(text), row.blob)
  const { tools, max_output_tokens: maxOutputTokens } = JSON.parse(text)
  const schemas = tools && Object.fromEntries(tools.map(item => [item.name ?? item.function?.name, sha(JSON.stringify(canonical(item)))]))
  return { model, api, provider, maxOutputTokens, counts,
    toolSchemaSha256: tools ? sha(JSON.stringify(canonical(tools))) : null,
    toolNames: tools?.map(item => item.name ?? item.function?.name) ?? null, schemas }
}

function wirePaths(line) {
  assert.ok(line?.length)
  if (Array.isArray(line[0])) return line
  if (line.length % 4) return [line]
  return Array.from({ length: line.length / 4 }, (_, i) => line.slice(i * 4, i * 4 + 4))
}

function routes(wires) {
  return (wires ?? []).map(({ net, line }) => {
    let segments = 0
    let orthogonal = true
    for (const path of wirePaths(line)) {
      for (let i = 0; i + 3 < path.length; i += 2) {
        const [x1, y1, x2, y2] = path.slice(i, i + 4)
        if (x1 === x2 && y1 === y2) continue
        orthogonal &&= x1 === x2 || y1 === y2
        segments++
      }
    }
    return { net, segments, orthogonal }
  })
}

function tapGeometry({ components, wires }) {
  const endpoints = [['R41', '2'], ['R42', '1'], ['R43', '1']].map(([ref, number]) =>
    components.find(part => part.ref === ref)?.pins.find(pin => String(pin[0]) === number)?.slice(1, 3))
  return endpoints.every(Boolean) && wires.some(({ line }) => hasThreeWayJunction(wirePaths(line), endpoints))
}

async function sample(path) {
  const root = await realpath(path)
  const gate = await json(root, 'read-only-gate.json')
  const fixture = await json(root, 'fixture.json')
  const trace = await json(root, 'experiment-trace.json')
  const timing = await json(root, 'draw-turn-timing.json')
  const prompt = (await optional(root, 'prompt.md'))?.toString('utf8')
  const stream = (await optional(root, 'draw.ndjson'))?.toString('utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) ?? []
  const receipts = stream.filter(row => row.type === 'tool_end' && row.activity?.sheetReceipt)
    .map(row => row.activity.sheetReceipt)
    .filter(row => row.target.projectUuid === gate?.target.projectUuid && row.target.sheetId === gate.target.documentId)
    .map(({ id, saved, verified, written, pendingVerification }) => ({ id, saved, verified, written, pendingVerification }))
  const feedbackAttempt = await json(root, 'feedback-attempt.json')
  const feedbackRoot = feedbackAttempt?.evidence &&
    join(root, '..', basename(feedbackAttempt.evidence)) === feedbackAttempt.evidence ? feedbackAttempt.evidence : root
  const after = await json(feedbackRoot, 'feedback-audit.json')
  const beforeFeedback = await optional(feedbackRoot, 'feedback-before.esch2')
  const page = fixture?.targets?.[0]
  const onDisk = page && await optional(root, join(fixture.name, 'sch', page.schematic, `${page.name}.esch2`))
  const audit = await json(root, 'Schematic1-P1.json')
  const png = await optional(root, 'Schematic1-P1.png')
  const nativePng = png?.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? sha(png) : null
  const drawing = audit && { parts: audit.components.length, nets: audit.members, routes: routes(audit.wires),
    tapJunction: audit.tapJunction, physicalTapJunction: tapGeometry(audit), dual: audit.independent.matched, exactNetworks: audit.electrical.status,
    drc: audit.drcCounts, savedSha256: audit.savedSha256, canvasDifferences: audit.diskCanvasDifferences.length, nativePng,
    confirmedOnDisk: Boolean(onDisk && sha(onDisk) === audit.savedSha256),
    archivedBeforeFeedback: Boolean(beforeFeedback && sha(beforeFeedback) === audit.savedSha256) }
  return { archive: basename(root), blankGate: gate, promptSha256: prompt && sha(prompt.replace(fixture.name, '<isolated-project>')),
    model: await modelEvidence(root, trace?.runs?.[0]), turn: timing,
    receipts, onDiskSha256: onDisk && sha(onDisk), drawing,
    feedback: after && { additions: after.additions, exact: after.electrical.status, dual: after.independent.matched,
      savedSha256: after.afterSha256, onDiskMatches: Boolean(onDisk && sha(onDisk) === after.afterSha256) } }
}

const [sol, comparison] = await Promise.all([sample(baseline), sample(candidate)])
assert.notEqual(sol.archive, comparison.archive, 'Use two independent runs')
const sameBlankInput = Boolean(sol.blankGate?.savedSha256 && sol.blankGate.savedSha256 === comparison.blankGate?.savedSha256 &&
  [sol, comparison].every(({ blankGate: g }) => g.sessionMode === 'OFFLINE' && g.parts === 0 && g.wires === 0 && g.diskCanvasDifferences === 0))
const samePrompt = Boolean(sol.promptSha256 && sol.promptSha256 === comparison.promptSha256)
const sameFirstToolSchema = Boolean(sol.model?.toolSchemaSha256 && sol.model.toolSchemaSha256 === comparison.model?.toolSchemaSha256)
const sameFirstToolNames = Boolean(sol.model?.toolNames && JSON.stringify(sol.model.toolNames) === JSON.stringify(comparison.model?.toolNames))
const solSchemas = sol.model?.schemas
const comparisonSchemas = comparison.model?.schemas
const changedToolSchemas = solSchemas && comparisonSchemas ? Array.from(new Set([...Object.keys(solSchemas), ...Object.keys(comparisonSchemas)]))
  .filter(name => solSchemas[name] !== comparisonSchemas[name]).sort() : null
const sameSchematicToolSchemas = Boolean(solSchemas && comparisonSchemas && Object.keys(solSchemas).some(name => name.startsWith('schematic_')) &&
  changedToolSchemas.every(name => !name.startsWith('schematic_')))
console.log(JSON.stringify({ sameBlankInput, samePrompt, sameFirstToolSchema, sameFirstToolNames, sameSchematicToolSchemas,
  changedToolSchemas, sol, comparison }, null, 2))
