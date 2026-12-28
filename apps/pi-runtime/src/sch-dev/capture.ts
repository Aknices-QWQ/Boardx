// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { AgentSessionEvent, ModelRuntime } from '@earendil-works/pi-coding-agent'

type Entry = Record<string, unknown>
type Context = { run: TraceRun; invocation?: string; role?: 'review' }
const current = new AsyncLocalStorage<Context>()
const installed = new WeakSet<ModelRuntime>()
const emptyUsage = (value: unknown) => !['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'].some(key => Number(record(value)[key]) > 0)
const record = (value: unknown): Entry => value && typeof value === 'object' && !Array.isArray(value) ? value as Entry : {}

export function safeText(value: string) {
  return value.slice(0, 280000)
    .replace(/data:(?!image\/png;base64,)[^\s"']+/gi, '[attachment omitted]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/(https?:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]+/gi, '$1?[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z\d_.=+/-]+/gi, '[redacted]')
    .replace(/\b(?:sk-(?:proj-)?|xox[baprs]-|gh[pousr]_)[A-Za-z\d_\-]{4,}/g, '[redacted]')
    .replace(/((?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret|password|authorization|cookie)\s*["']?\s*[:=]\s*["']?)[^\s,;"'}]+/gi, '$1[redacted]')
}

export function projectValue(value: unknown, byteLimit = 256 * 1024, includeImage = false) {
  let remaining = byteLimit
  let partial = false
  const omit = () => { partial = true; return undefined }
  const hidden = /^(headers?|cookies?|authorization|env|api[_-]?key|password|credentials?|.*(?:token|secret)|thinking|thinkingSignature|reasoning_(?:content|details|opaque)|encrypted_content)$/i
  function visit(item: unknown, depth: number): unknown {
    if (remaining <= 0 || depth > 15) return omit()
    remaining -= 12
    if (typeof item === 'string') {
      const image = item.startsWith('data:image/png;base64,')
      if (image && (!includeImage || item.length > Math.min(remaining, 2 * 1024 * 1024))) return omit()
      const text = image ? item : safeText(item)
      const bytes = Buffer.byteLength(text, 'utf8')
      if (bytes > remaining) { remaining = 0; return omit() }
      remaining -= bytes
      if (!image && text.length !== item.length) partial = true
      return text
    }
    if (item === null || typeof item === 'number' || typeof item === 'boolean' || item === undefined) return item
    if (Array.isArray(item)) {
      const output: unknown[] = []
      for (const child of item) {
        if (remaining <= 0 || output.length >= 4096) { omit(); break }
        const clean = visit(child, depth + 1)
        if (clean !== undefined) output.push(clean)
      }
      return output
    }
    const node = record(item)
    if (Object.keys(node).length > 4096) return omit()
    if (['thinking', 'reasoning', 'redacted_thinking'].includes(String(node.type))) return omit()
    const fields: Entry = Object.create(null)
    for (const [key, child] of Object.entries(node)) {
      if (remaining <= 0) { omit(); break }
      if (hidden.test(key)) { omit(); continue }
      if (node.type === 'image' && key === 'data') { omit(); continue }
      remaining -= Buffer.byteLength(key)
      const clean = visit(child, depth + 1)
      if (clean !== undefined) fields[key] = clean
    }
    return fields
  }
  const body = visit(value, 0)
  return { body, coverage: partial ? 'partial' : 'captured' }
}

export type TraceEvent = { id: string; at: number; kind: string; invocation?: string; request?: string; meta: Entry; body?: unknown }

export class TraceRun {
  private readonly issued = new Map<string, string | null>()
  private readonly tools = new Map<string, string>()
  private dropped = 0
  compaction?: string
  private retryAttempt?: number

  constructor(readonly id: string, readonly detail: boolean, private readonly emit: (event: TraceEvent, important: boolean) => boolean,
    readonly budget?: { start: () => boolean; use: (tokens: number) => void }) {}

  within<T>(action: () => T) { return current.run({ run: this }, action) }

  tool<T>(id: string, action: () => T) { return current.run({ run: this, invocation: this.tools.get(id) }, action) }

  review<T>(action: () => T) { return current.run({ run: this, invocation: current.getStore()?.invocation, role: 'review' }, action) }

  anchor(id: string) { return this.tools.get(id) }

  note(kind: string, meta: Entry, data?: unknown, links: { invocation?: string; request?: string; id?: string; at?: number } = {}, important = false) {
    try {
      const projection = data === undefined ? undefined : projectValue(data, kind === 'sheet.image' ? 2 * 1024 * 1024 : 512 * 1024, kind === 'sheet.image')
      const { id = randomUUID(), at = Date.now(), ...rest } = links
      const metadata = projectValue(meta, 8192).body as Entry
      if (!this.emit({ id, at, kind, ...rest, meta: { ...metadata, ...projection && { coverage: projection.coverage } }, body: projection?.body }, important)) this.dropped++
    } catch { this.dropped++ }
  }

  observe(event: AgentSessionEvent) {
    switch (event.type) {
      case 'tool_execution_start': {
        const id = randomUUID()
        this.tools.set(event.toolCallId, id)
        this.note('tool.started', { tool: event.toolName, action: record(event.args).action, providerToolCallId: event.toolCallId,
          sourcePath: toolSource(event.toolName), parentInvocation: event.parentToolCallId ? this.tools.get(event.parentToolCallId) : undefined },
          event.args, { id, invocation: id, request: this.issued.get(event.toolCallId) ?? undefined })
        break
      }
      case 'tool_execution_end': {
        const receipt = record(record(event.result.details).receipt)
        this.note('tool.finished', { tool: event.toolName, failed: event.isError || Boolean(event.result.isError), durationMs: event.durationMs,
          receipt: typeof receipt.id === 'string' ? receipt : undefined }, event.result,
          { invocation: this.tools.get(event.toolCallId), request: this.issued.get(event.toolCallId) ?? undefined }, true)
        break
      }
      case 'compaction_start':
        this.compaction = randomUUID()
        this.note('context.compaction.started', { compactionId: this.compaction, reason: event.reason })
        break
      case 'compaction_end':
        this.note('context.compaction.finished', { compactionId: this.compaction, reason: event.reason, aborted: event.aborted,
          firstKeptEntryId: event.result?.firstKeptEntryId, tokensBefore: event.result?.tokensBefore }, event.result?.summary)
        this.compaction = undefined
        break
      case 'auto_retry_start':
        this.retryAttempt = event.attempt
        this.note(event.type, { attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs })
        break
      case 'auto_retry_end':
        this.note(event.type, { attempt: event.attempt, success: event.success })
        this.retryAttempt = undefined
        break
      case 'entry_appended':
        if (event.entry.type === 'usage' && event.entry.kind === 'cache_warm') this.note('model.cache_warm', { usage: event.entry.usage })
        break
    }
  }

  associate(id: string, request: string) {
    const previous = this.issued.get(id)
    this.issued.set(id, previous === undefined || previous === request ? request : null)
  }

  retry() { return this.retryAttempt }

  finish() {
    if (this.dropped) this.note('capture.gap', { dropped: this.dropped, reason: 'queue_or_projection' }, undefined, {}, true)
  }
}

function toolSource(name: string) {
  switch (name) {
    case 'schematic_operations': case 'schematic_write': return 'apps/pi-runtime/src/easyeda-schematic.ts'
    case 'schematic_sdk_run': return 'apps/pi-runtime/src/schematic-sdk.ts'
    case 'schematic_layout': return 'apps/pi-runtime/src/schematic-layout.ts'
    case 'load_skills': return 'apps/pi-runtime/src/prompt-skills.ts'
    case 'design_checkpoint': return 'apps/pi-runtime/src/foreground-review.ts'
  }
}

function visiblePayload(value: unknown) {
  const payload = record(value)
  const fields = ['model', 'messages', 'input', 'instructions', 'tools', 'tool_choice', 'max_tokens', 'max_completion_tokens',
    'max_output_tokens', 'temperature', 'top_p', 'seed', 'reasoning', 'reasoning_effort', 'parallel_tool_calls', 'stream', 'store']
  const observed = Object.fromEntries(fields.filter(key => Object.hasOwn(payload, key)).map(key => [key, payload[key]]))
  if (Object.hasOwn(observed, 'reasoning')) observed.reasoning = { effort: record(observed.reasoning).effort }
  const images = new Set<string>()
  const pending: unknown[] = [observed.messages, observed.input]
  let inspected = 0
  while (pending.length && images.size < 32 && ++inspected < 10000) {
    const item = pending.pop()
    if (typeof item === 'string' && item.startsWith('data:image/png;base64,') && item.length < 16 * 1024 * 1024) images.add(fingerprint(item.slice(22)))
    else if (Array.isArray(item)) pending.push(...item.slice(0, 1000))
    else if (item && typeof item === 'object') pending.push(...Object.values(item).slice(0, 100))
  }
  return { observed, imageDigests: [...images], omittedFields: Object.keys(payload).filter(key => !fields.includes(key)).length }
}

export function observeModelRuntime(runtime: ModelRuntime) {
  if (installed.has(runtime)) return
  installed.add(runtime)
  const stream = runtime.streamSimple.bind(runtime)
  runtime.streamSimple = (model, context, options) => {
    const scope = current.getStore()
    if (!scope) return stream(model, context, options)
    const { run, invocation } = scope
    const request = randomUUID()
    const role = scope.role ?? (run.compaction ? 'compaction' : options?.disableContinuation ? 'auxiliary' : 'primary')
    const retryAttempt = run.retry()
    const started = performance.now()
    const links = { request, invocation }
    let responses = 0
    let reportedUsage = false
    const response = stream(model, context, {
      ...options,
      onPayload: async (payload, providerModel) => {
        if (run.budget && !run.budget.start()) {
          run.note('run.budget_exhausted', { role, unit: 'model_calls_or_reported_tokens' }, undefined, links, true)
          throw new Error('Isolated SCH experiment model budget exhausted')
        }
        const transformed = await options?.onPayload?.(payload, providerModel)
        const view = visiblePayload(transformed ?? payload)
        run.note('model.request', { role, api: providerModel.api, model: providerModel.id, provider: providerModel.provider,
          compactionId: run.compaction, agentRetryAttempt: retryAttempt,
          omittedFields: view.omittedFields, imageDigests: view.imageDigests, observation: 'provider_payload_observed' }, view.observed, links)
        return transformed
      },
      onResponse: async (value, providerModel) => {
        run.note('model.http_response', { status: value.status, observedResponse: ++responses }, undefined, links)
        await options?.onResponse?.(value, providerModel)
      },
      onProviderStreamEvent: async (value, providerModel) => {
        const data = record(value)
        if (data.usage || record(data.response).usage) reportedUsage = true
        await options?.onProviderStreamEvent?.(value, providerModel)
      },
    })
    void response.result().then(result => {
      run.budget?.use(result.usage.totalTokens)
      if (role === 'primary') {
        for (const part of result.content) if (part.type === 'toolCall') run.associate(part.id, request)
      }
      run.note('model.result', { role, model: result.responseModel ?? result.model, stopReason: result.stopReason,
        responseId: result.responseId,
        durationMs: Math.round(performance.now() - started), responses, usageSource: reportedUsage ? 'provider' : emptyUsage(result.usage) ? 'unknown' : 'pi',
        usage: !reportedUsage && emptyUsage(result.usage) ? null : result.usage }, {
        output: result.content.flatMap<Entry>(part => part.type === 'text' ? [{ type: part.type, text: part.text }]
          : part.type === 'toolCall' ? [{ type: part.type, id: part.id, name: part.name, arguments: part.arguments }] : []),
        error: result.errorMessage,
      }, links, true)
    }).catch(() => run.note('capture.gap', { reason: 'model_result_unavailable' }, undefined, links))
    return response
  }
}

export function traceObservation(kind: string, meta: Entry, body?: unknown, at?: number) {
  const scope = current.getStore()
  const important = kind === 'sheet.state' || kind === 'sheet.receipt' || kind === 'sdk.gap' || kind === 'sdk.native' && ['dispatching', 'returned', 'failed'].includes(String(meta.phase))
  scope?.run.note(kind, meta, body, { invocation: scope.invocation, at }, important)
}

export function traceSdkMode() { const scope = current.getStore(); return scope ? scope.run.detail ? 'detail' : 'native' : undefined }
export function traceActive() { return current.getStore() !== undefined }

export function fingerprint(value: string) { return createHash('sha256').update(value).digest('hex') }
