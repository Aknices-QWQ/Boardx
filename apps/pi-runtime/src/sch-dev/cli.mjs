// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { parseArgs } from 'node:util'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultRoot, digest, idPattern, TraceStore } from './store.mjs'
import { compareAttempts, readPlan, runExperiment } from './experiment.mjs'

const help = `boardx-sch (npm run sch-dev -- <command>)
feedback list [--project ID] [--state open] [--limit 10]
feedback show ID [--project ID]
feedback similar ID [--project ID]
feedback resolve ID --project ID --state STATE --reason TEXT
run events RUN --project ID [--after SEQ] [--invocation ID] [--request ID]
run stats --project ID [--last 10]
event show EVENT --project ID [--section FIELD] [--offset 0] [--max-bytes 12000]
model request REQUEST RUN --project ID
tool call INVOCATION RUN --project ID
sheet diff BEFORE AFTER --project ID
evidence export EVENT --project ID [--to NEW_FILE]
experiment check PLAN.json
experiment run PLAN.json --to NEW_REPORT.json --live
experiment compare REPORT.json
Optional: --root PATH selects a local diagnostics profile.`

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  project: { type: 'string' }, state: { type: 'string' }, root: { type: 'string' }, limit: { type: 'string' }, last: { type: 'string' },
  after: { type: 'string' }, invocation: { type: 'string' }, request: { type: 'string' }, to: { type: 'string' }, section: { type: 'string' },
  'max-bytes': { type: 'string' }, offset: { type: 'string' }, help: { type: 'boolean' }, live: { type: 'boolean' }, reason: { type: 'string' },
} })
const [group, command, first, second] = positionals
const number = (value, fallback, ceiling) => /^\d+$/.test(value ?? '') ? Math.min(Number(value), ceiling) : fallback
const limit = Math.max(1, number(values.limit, 20, 100))

function requireId(value, name) {
  if (!idPattern.test(value ?? '')) throw new CliError(2, `invalid_${name}`)
  return value
}

class CliError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

function singleFeedback(store, id) {
  if (values.project) return store.feedback(requireId(values.project, 'project'), id)
  const rows = store.db.prepare('SELECT project FROM feedback WHERE id=? LIMIT 2').all(id)
  if (rows.length > 1) throw new CliError(2, 'ambiguous_feedback_project')
  return rows[0] && store.feedback(rows[0].project, id)
}

function coverage(item) {
  return item.hasBody ? item.meta.coverage ?? 'captured' : item.meta.coverage ?? 'missing'
}

function feedbackSummary(store, feedback) {
  const { nearby, event, ...summary } = feedback
  const annotation = feedback.annotation ?? {}
  const annotated = [annotation.sheetEvent, annotation.imageEvent, annotation.attachment]
    .filter(id => typeof id === 'string').map(id => store.event(feedback.project, id)).filter(item => item?.run === feedback.run)
  const view = annotated.find(item => item.kind === 'sheet.state' || item.kind === 'sheet.image')
  const invocation = event?.invocation ?? view?.invocation
  // A single invocation can have hundreds of SDK events before its receipt.
  // Read its terminal and sheet evidence independently of the preview page.
  const milestones = invocation ? store.db.prepare(`SELECT * FROM events
    WHERE project=? AND run=? AND invocation=? AND kind IN ('tool.started','tool.finished','sheet.state','sheet.image','sheet.receipt','sdk.gap')
    ORDER BY seq DESC LIMIT 16`).all(feedback.project, feedback.run, invocation).map(row => store.format(row)).reverse() : []
  const nativeSteps = invocation ? store.db.prepare(`SELECT * FROM events
    WHERE project=? AND run=? AND invocation=? AND kind='sdk.native'
    ORDER BY CASE json_extract(meta,'$.phase') WHEN 'failed' THEN 0 WHEN 'dispatching' THEN 1 ELSE 2 END, seq DESC LIMIT 8`)
    .all(feedback.project, feedback.run, invocation).map(row => store.format(row)).sort((a, b) => a.seq - b.seq) : []
  const linkedTool = invocation ? store.events(feedback.project, feedback.run, 0, 12, invocation).items ?? [] : []
  const toolStarted = linkedTool.find(item => item.kind === 'tool.started')
  const request = event?.request ?? toolStarted?.request ?? view?.request
  const requests = request ? store.events(feedback.project, feedback.run, 0, 10, undefined, request).items : []
  const toolCallId = toolStarted?.meta.providerToolCallId
  const toolFinished = milestones.findLast(item => item.kind === 'tool.finished')
  const consumers = toolCallId && toolFinished ? store.db.prepare(`SELECT * FROM events
    WHERE project=? AND run=? AND seq>? AND kind='model.request' ORDER BY seq LIMIT 4`)
    .all(feedback.project, feedback.run, toolFinished.seq).map(row => store.format(row, true)).filter(item => {
      const observed = item.body?.observed
      return observed?.input?.some?.(part => part.type === 'function_call_output' && part.call_id === toolCallId) ||
        observed?.messages?.some?.(part => part.role === 'tool' && part.tool_call_id === toolCallId)
    }) : []
  const evidence = [...new Map([...annotated, ...(requests ?? []), ...milestones, ...nativeSteps, ...consumers, ...linkedTool, ...(nearby.items ?? [])].map(item => [item.id, item])).values()]
    .map(item => ({ id: item.id, seq: item.seq, kind: item.kind, meta: item.meta, coverage: coverage(item) }))
  return { ...summary, event, relatedRefs: { invocation, sourceRequest: request, view: view?.id, toolResult: toolFinished?.id },
    evidence: evidence.slice(0, 40), toolResultConsumers: consumers.map(item => item.id),
    missing: [!requests?.some(item => item.kind === 'model.request') && 'source_request', !toolFinished && 'tool_result',
      !milestones.some(item => item.kind === 'sheet.state' && item.meta.role === 'after' && item.hasBody) && 'after_state'].filter(Boolean) }
}

function diffVersions(a, b) {
  if (!a?.body || !b?.body) return { status: 'partial', missing: [!a?.body && 'before', !b?.body && 'after'].filter(Boolean) }
  const target = meta => [meta.target?.projectUuid, meta.target?.sheetId]
  if (a.kind !== 'sheet.state' || b.kind !== 'sheet.state' || !a.meta.target?.sheetId ||
      JSON.stringify(target(a.meta)) !== JSON.stringify(target(b.meta))) throw new CliError(2, 'different_sheet')
  const diff = {}
  for (const kind of ['components', 'wires']) {
    if (!Array.isArray(a.body[kind]) || !Array.isArray(b.body[kind])) continue
    const old = new Map(a.body[kind].map(item => [item.id, item]))
    const next = new Map(b.body[kind].map(item => [item.id, item]))
    diff[kind] = {
      added: [...next.keys()].filter(id => !old.has(id)), removed: [...old.keys()].filter(id => !next.has(id)),
      changed: [...old.keys()].filter(id => next.has(id) && JSON.stringify(old.get(id)) !== JSON.stringify(next.get(id))),
    }
  }
  const netlistChanged = a.body.netlist && b.body.netlist ? JSON.stringify(a.body.netlist) !== JSON.stringify(b.body.netlist) : null
  return { status: Object.keys(diff).length === 2 && [a, b].every(item => coverage(item) === 'captured' && item.meta.observation !== 'conflicted') ? 'ok' : 'partial',
    before: a.meta, after: b.meta, netlistChanged, diff }
}

function statistics(store, project) {
  const runs = store.recent(project, Math.max(1, number(values.last, 10, 100)))
  const groups = new Map()
  const byAction = new Map()
  const edaTiming = new Map()
  const repeats = []
  for (const run of runs) {
    const seen = new Map()
    const active = new Map()
    const rows = store.db.prepare('SELECT * FROM events WHERE run=? ORDER BY seq LIMIT 2000').all(run.run)
    let possibleStateEpoch = 0
    for (const row of rows) {
      const event = store.format(row, row.kind === 'tool.started')
      const { meta } = event
      if (event.kind === 'sheet.state' && meta.role === 'after' || event.kind === 'user.intervention' ||
          event.kind === 'tool.started' && ['schematic_write', 'schematic_sdk_run', 'pcb_operations'].includes(meta.tool)) {
        possibleStateEpoch++
      }
      if (event.kind === 'model.result') {
        const key = `model:${meta.model}:${meta.role}`
        const counts = groups.get(key) ?? { count: 0, usageKnown: 0, totalTokens: 0 }
        counts.count++
        if (typeof meta.usage?.totalTokens === 'number') { counts.usageKnown++; counts.totalTokens += meta.usage.totalTokens }
        groups.set(key, counts)
      }
      if (event.kind === 'tool.finished') {
        const key = `tool:${meta.tool}`
        const counts = groups.get(key) ?? { count: 0, failed: 0, durationMs: 0 }
        counts.count++; counts.failed += Number(Boolean(meta.failed)); counts.durationMs += Number(meta.durationMs) || 0
        groups.set(key, counts)
        const origin = active.get(event.invocation)
        const action = String(origin?.meta.action ?? 'unknown')
        const actionKey = `${meta.tool}:${action}`
        const outcomes = byAction.get(actionKey) ?? { tool: meta.tool, action, completed: 0, failures: [], failed: 0 }
        outcomes.completed++
        if (meta.failed) { outcomes.failed++; if (outcomes.failures.length < 5) outcomes.failures.push(event.id) }
        byAction.set(actionKey, outcomes)
      }
      if (event.kind === 'tool.started' && event.invocation) active.set(event.invocation, event)
      if (event.kind === 'eda.queue' || event.kind === 'eda.cli' && meta.state === 'finished') {
        const origin = active.get(event.invocation)?.meta
        const phase = event.kind === 'eda.queue' ? 'queue' : meta.phase
        const key = JSON.stringify([origin?.tool, origin?.action, phase])
        const timing = edaTiming.get(key) ?? { tool: origin?.tool, action: origin?.action, phase,
          samples: 0, failures: 0, timeouts: 0, bridgeNotReady: 0, totalMs: 0, maxMs: 0, cliReportedSamples: 0, cliReportedTotalMs: 0 }
        timing.samples++
        timing.failures += Number(event.kind === 'eda.cli' && meta.outcome !== 'ok')
        timing.timeouts += Number(meta.outcome === 'timeout')
        timing.bridgeNotReady += Number(meta.reason === 'bridge_not_ready')
        timing.totalMs += Number(meta.durationMs) || 0
        timing.maxMs = Math.max(timing.maxMs, Number(meta.durationMs) || 0)
        if (typeof meta.cliDurationMs === 'number') { timing.cliReportedSamples++; timing.cliReportedTotalMs += meta.cliDurationMs }
        edaTiming.set(key, timing)
      }
      if (event.kind === 'tool.started' && meta.tool === 'schematic_operations' && event.body && coverage(event) === 'captured') {
        const key = digest(JSON.stringify([possibleStateEpoch, event.body]))
        const earlier = seen.get(key)
        if (earlier && repeats.length < 20) repeats.push({ run: run.run, first: earlier, repeated: event.id, confirmed: false, reason: 'no_proven_same_revision' })
        else seen.set(key, event.id)
      }
    }
  }
  return { runs, statistics: Object.fromEntries(groups), actionOutcomes: [...byAction.values()], edaTiming: [...edaTiming.values()], leads: repeats,
    failureLeads: [...byAction.values()].filter(row => row.failed >= 2 && row.completed >= 3).map(row => ({ ...row, confirmed: false })),
    detectorVersion: 1, limitations: ['Only recorded evidence; unobserved edits and usage remain unknown.',
      'EDA timing covers completed Runtime CLI calls and queue admissions; concurrent phases are not additive wall time.'] }
}

async function execute(store) {
  const key = `${group} ${command}`
  if (key === 'feedback list') return { status: 'ok', items: store.listFeedback(values.project, values.state, limit) }
  if (key === 'feedback show' || key === 'feedback similar') {
    const feedback = singleFeedback(store, requireId(first, 'feedback'))
    if (!feedback) throw new CliError(3, 'not_found')
    if (command === 'show') return feedbackSummary(store, feedback)
    const characters = new Set([...feedback.text.toLowerCase()].filter(character => /\p{L}|\p{N}/u.test(character)))
    const items = store.listFeedback(feedback.project, undefined, 200).filter(item => item.id !== feedback.id)
      .map(item => ({ ...item, score: new Set([...item.text.toLowerCase()].filter(character => characters.has(character))).size }))
      .filter(item => item.score > 0).sort((a, b) => b.score - a.score).slice(0, limit)
    return { status: 'ok', method: 'bounded_text_candidates', items }
  }
  const project = requireId(values.project, 'project')
  if (key === 'feedback resolve') {
    const id = requireId(first, 'feedback')
    if (!['open', 'investigating', 'needs_evidence', 'resolved', 'closed'].includes(values.state) || !values.reason?.trim()) {
      throw new CliError(2, 'state_and_reason_required')
    }
    const port = Number(process.env.PI_RUNTIME_PORT ?? 4180)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new CliError(2, 'invalid_port')
    const token = await readFile(join(values.root ?? defaultRoot(), `bridge-${port}.token`), 'utf8')
    if (!/^[a-f0-9]{64}$/.test(token)) throw new CliError(4, 'diagnostics_unavailable')
    const response = await fetch(`http://127.0.0.1:${port}/api/dev/sch/resolve`, { method: 'POST', signal: AbortSignal.timeout(4000),
      headers: { 'content-type': 'application/json', 'x-boardx-sch-token': token }, body: JSON.stringify({ id, project, state: values.state, reason: values.reason }) })
    const result = await response.json()
    if (result.error) throw new CliError(result.error === 'scope_not_found' ? 3 : 4, result.error)
    return result
  }
  if (key === 'run stats') return statistics(store, project)
  if (key === 'run events') return store.events(project, requireId(first, 'run'), number(values.after, 0, Number.MAX_SAFE_INTEGER), limit, values.invocation, values.request)
  if (key === 'model request' || key === 'tool call') {
    const scopedId = requireId(first, 'scope')
    return store.events(project, requireId(second, 'run'), number(values.after, 0, Number.MAX_SAFE_INTEGER), limit,
      command === 'call' ? scopedId : undefined, command === 'request' ? scopedId : undefined)
  }
  if (key === 'sheet diff') return diffVersions(store.event(project, requireId(first, 'before'), true), store.event(project, requireId(second, 'after'), true))
  if (key === 'event show' || key === 'evidence export') {
    const item = store.event(project, requireId(first, 'event'), true)
    if (!item) throw new CliError(3, 'not_found')
    if (key === 'evidence export') {
      if (!values.to) return { id: item.id, kind: item.kind, coverage: coverage(item), bodyAvailable: !!item.body, exportFormat: 'json' }
      await writeFile(values.to, JSON.stringify({ schemaVersion: 1, event: item }, null, 2), { flag: 'wx', mode: 0o600 })
      return { id: item.id, status: 'ok', path: values.to }
    }
    const { body, ...summary } = item
    const selected = values.section ? body?.[values.section] : body
    if (selected === undefined) return summary
    const text = JSON.stringify(selected, null, 2)
    const bytes = Buffer.from(text)
    let offset = number(values.offset, 0, bytes.length)
    let end = Math.min(bytes.length, offset + Math.max(8, number(values['max-bytes'], 12000, 64000)))
    while (offset < bytes.length && (bytes[offset] & 0xc0) === 0x80) offset++
    while (end > offset && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--
    return { ...summary, content: bytes.subarray(offset, end).toString('utf8'), offset, totalBytes: bytes.length, nextOffset: end < bytes.length ? end : null }
  }
  throw new CliError(2, 'invalid_command')
}

if (values.help || !group) console.log(help)
else {
  let store
  try {
    let result
    if (group === 'experiment') {
      if (!first) throw new CliError(2, 'manifest_required')
      if (command === 'check') result = await readPlan(first)
      else if (command === 'run' && values.live && values.to) result = await runExperiment(await readPlan(first), values.to)
      else if (command === 'compare') {
        const report = JSON.parse(await readFile(first, 'utf8'))
        result = { experimentId: report.experimentId, comparison: compareAttempts(report, report.attempts) }
      } else throw new CliError(2, 'live_and_new_report_required')
    } else {
      store = new TraceStore(values.root ?? defaultRoot(), true)
      result = await execute(store)
    }
    if (result.status === 'not_found') process.exitCode = 3
    console.log(JSON.stringify({ schemaVersion: 1, ...result }, null, 2))
  } catch (error) {
    process.exitCode = error instanceof CliError ? error.code : 4
    console.log(JSON.stringify({ schemaVersion: 1, status: error instanceof CliError ? error.message : 'unavailable' }))
  } finally { store?.close() }
}
