// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { getEncoding } from 'js-tiktoken'

const fields = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {}
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const maxEstimatedChars = 160_000
export type ContextProfileSink = (kind: string, data: Record<string, unknown>) => void
const profileScope = new AsyncLocalStorage<ContextProfileSink>()
const observed = new WeakSet<ModelRuntime>()
let encoding: ReturnType<typeof getEncoding> | undefined

export function withContextProfile<T>(sink: ContextProfileSink | undefined, execute: () => T) {
  return sink ? profileScope.run(sink, execute) : execute()
}

export function observeContextRuntime(runtime: ModelRuntime) {
  if (observed.has(runtime)) return
  observed.add(runtime)
  const stream = runtime.streamSimple.bind(runtime)
  runtime.streamSimple = (model, context, options) => {
    const sink = profileScope.getStore()
    if (!sink) return stream(model, context, options)
    const request = randomUUID()
    const started = performance.now()
    let sent: number | undefined
    let firstTokenMs: number | undefined
    let firstTextMs: number | undefined
    let providerUsage = false
    let statuses: number[] = []
    const response = stream(model, context, {
      ...options,
      onPayload: async (payload, actualModel) => {
        const amended = await options?.onPayload?.(payload, actualModel)
        const sections = context.messages.find(message => message.role === 'system')?.sections
        const before = performance.now()
        try {
          const profile = profileContextPayload(amended ?? payload, { sdk: sections?.boardxSkills ?? '', projectMemory: sections?.boardxProjectMemory ?? '' })
          sink('model.request', { request, api: actualModel.api, model: actualModel.id, contextWindow: actualModel.contextWindow,
            profile, profilingMs: Math.round(performance.now() - before) })
        } catch { sink('model.profile_unavailable', { request }) }
        sent ??= performance.now()
        return amended
      },
      onResponse: async (result, actualModel) => {
        statuses = [...statuses, result.status]
        await options?.onResponse?.(result, actualModel)
      },
      onProviderStreamEvent: async (event, actualModel) => {
        const item = fields(event)
        if (item.usage || fields(item.response).usage) providerUsage = true
        if (sent !== undefined && firstTextMs === undefined) {
          const delta = Array.isArray(item.choices) ? fields(fields(item.choices[0]).delta) : {}
          const text = item.type === 'response.output_text.delta' ? item.delta : delta.content
          const elapsed = Math.round(performance.now() - sent)
          if (typeof text === 'string' && text.length) firstTextMs = elapsed
          if (firstTokenMs === undefined) {
            const streamingDelta = typeof item.type === 'string' && /^response\.(?:output_text|function_call_arguments|reasoning_text|reasoning_summary_text)\.delta$/.test(item.type)
              && typeof item.delta === 'string' && item.delta.length > 0
            const toolDelta = Array.isArray(delta.tool_calls) && delta.tool_calls.some(call => {
              const tool = fields(fields(call).function)
              return Boolean(tool.name || tool.arguments)
            })
            if (firstTextMs !== undefined || streamingDelta || toolDelta || delta.reasoning_content) firstTokenMs = elapsed
          }
        }
        await options?.onProviderStreamEvent?.(event, actualModel)
      },
    })
    void response.result().then(result => {
      const { input, output, cacheRead, cacheWrite, totalTokens, cost } = result.usage
      sink('model.result', { request, stopReason: result.stopReason, statuses, firstTokenMs, firstTextMs, wallMs: Math.round(performance.now() - started),
        usageSource: providerUsage ? 'provider' : totalTokens ? 'pi' : 'unknown',
        usage: providerUsage || totalTokens ? { input, output, cacheRead, cacheWrite, totalTokens } : null,
        providerCost: cost.totalFromProvider ? cost.total : null })
    }).catch(() => sink('model.result_unavailable', { request }))
    return response
  }
}

export function profileContextPayload(value: unknown, projectSections: Readonly<Record<string, string>> = {}) {
  const payload = fields(value)
  const buckets = new Map<string, { chars: number; bytes: number; estimate: number | null }>()
  const images = new Map<string, { occurrences: number; encodedBytes: number; pixels?: [number, number] }>()
  let estimatedChars = 0
  let imageOccurrences = 0
  let imageEncodedBytes = 0
  let remaining = 24_000

  function add(bucket: string, text: string) {
    const result = buckets.get(bucket) ?? { chars: 0, bytes: 0, estimate: 0 }
    result.chars += text.length
    result.bytes += Buffer.byteLength(text)
    if (result.estimate !== null && estimatedChars + text.length <= maxEstimatedChars) {
      encoding ??= getEncoding('o200k_base')
      result.estimate += encoding.encode(text, [], []).length
      estimatedChars += text.length
    } else result.estimate = null
    buckets.set(bucket, result)
  }

  function inspect(bucket: string, node: unknown) {
    if (--remaining < 0) return
    if (typeof node === 'string') {
      const image = /^data:(image\/[\w.+-]+);base64,/.exec(node)
      if (!image) { add(bucket, node); return }
      const base64 = node.slice(image[0].length)
      const id = digest(base64)
      const encodedBytes = Buffer.byteLength(base64)
      const previous = images.get(id)
      imageOccurrences++
      imageEncodedBytes += encodedBytes
      if (previous) { previous.occurrences++; return }
      if (images.size >= 32) return
      const header = image[1] === 'image/png' ? Buffer.from(base64.slice(0, 32), 'base64') : undefined
      const pixels: [number, number] | undefined = header?.length === 24 && header.toString('ascii', 12, 16) === 'IHDR'
        ? [header.readUInt32BE(16), header.readUInt32BE(20)] : undefined
      images.set(id, { occurrences: 1, encodedBytes, pixels })
    } else if (Array.isArray(node)) {
      for (const part of node) { if (remaining <= 0) break; inspect(bucket, part) }
    } else {
      const part = fields(node)
      inspectFields(bucket, part)
    }
  }

  function inspectFields(bucket: string, part: Record<string, unknown>) {
    for (const field of ['text', 'arguments', 'content', 'output', 'image_url', 'url']) {
      if (part[field] !== undefined) inspect(bucket, part[field])
    }
  }

  const tools = JSON.stringify(payload.tools ?? [])
  add('tools', tools)
  const systemDigests: string[] = []
  const historyPrefix = createHash('sha256')
  const messages = payload.input ?? payload.messages
  if (typeof payload.instructions === 'string') {
    add('system', payload.instructions)
    systemDigests.push(digest(payload.instructions))
  }
  if (Array.isArray(messages)) {
    for (const [index, value] of messages.entries()) {
      if (remaining <= 0) break
      const item = fields(value)
      const system = item.role === 'system' || item.role === 'developer'
      if (system && typeof item.content === 'string') {
        systemDigests.push(digest(item.content))
        let text = item.content
        for (const [section, body] of Object.entries(projectSections)) {
          if (body && text.includes(body)) { add(section, body); text = text.replace(body, '') }
        }
        add('system', text)
      } else if (item.type === 'function_call_output' || item.role === 'tool') inspect(system ? 'system' : 'toolResults', item.output ?? item.content)
      else if (item.type === 'function_call') inspect('toolArguments', item.arguments)
      else if (item.role === 'assistant') {
        inspect('assistant', item.content)
        if (Array.isArray(item.tool_calls)) for (const call of item.tool_calls) inspect('toolArguments', fields(fields(call).function).arguments)
      } else inspect(system ? 'system' : item.role === 'user' ? 'user' : 'other', item.content)
      if (index < 8 && !system) historyPrefix.update(JSON.stringify(item)).update('\n')
    }
  } else if (typeof messages === 'string') inspect('user', messages)

  return {
    payloadBytes: Buffer.byteLength(JSON.stringify(value) ?? ''), estimateEncoding: 'o200k_base',
    coverage: remaining <= 0 || [...buckets.values()].some(value => value.estimate === null) ? 'partial' : 'text_fields',
    text: Object.fromEntries(buckets), imageOccurrences, imageEncodedBytes, images: [...images.values()],
    toolsDigest: digest(tools), systemDigest: digest(systemDigests.join(':')), firstHistoryDigest: historyPrefix.digest('hex'),
  }
}
