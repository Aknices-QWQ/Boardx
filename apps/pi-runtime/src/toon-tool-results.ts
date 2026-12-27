// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { isDeepStrictEqual } from 'node:util'
import type { ContextEvent, ExtensionFactory } from '@earendil-works/pi-coding-agent'
import { decode, encode } from '@toon-format/toon'

// Compare decimal digits before and after JS number parsing, allowing 1.0, 1e0, etc.
function decimalKey(literal: string) {
  const [mantissa, exponent = '0'] = literal.toLowerCase().split('e')
  const [whole, fraction = ''] = mantissa.split('.')
  const digits = (whole + fraction).replace(/^-?0*/, '')
  if (!digits) return '0'
  const significant = digits.replace(/0+$/, '')
  return `${significant}e${Number(exponent) - fraction.length + digits.length - significant.length}`
}

function projectText(raw: string) {
  if (!/^\s*[\[{]/.test(raw)) return raw
  try {
    // A TOON round trip alone cannot catch precision already lost in JSON.parse.
    const value = JSON.parse(raw, (_key, part: unknown, context?: { source?: string }) => {
      if (typeof part === 'number') {
        const source = context?.source
        if (!Number.isFinite(part) || !source || (source !== String(part) && decimalKey(source) !== decimalKey(String(part)))) {
          throw new RangeError('Inexact JSON number')
        }
      }
      return part
    })
    const text = encode(value)
    // Empty TOON is a valid object but providers replace it with "no tool output".
    return text && isDeepStrictEqual(decode(text), value) ? text : raw
  } catch {
    return raw
  }
}

export function toonToolResultContentForLlm(value: unknown) {
  if (!value || typeof value !== 'object') return []
  const content = (value as { content?: unknown }).content
  if (!Array.isArray(content)) return []
  const message = {
    role: 'toolResult' as const,
    toolCallId: 'preview',
    toolName: 'preview',
    content,
    isError: Boolean((value as { isError?: unknown }).isError),
    timestamp: 0,
  } as ContextEvent['messages'][number]
  const projected = toonToolResultsForLlm([message])[0]
  return projected?.role === 'toolResult' ? projected.content : content
}

export function toonToolResultsForLlm(messages: ContextEvent['messages']) {
  return messages.map((message) => {
    if (message.role !== 'toolResult') return message

    // Only content is model-visible. details can contain receipts and private metadata.
    const { details, ...result } = message
    const content = result.content.map((item) => {
      if (item.type !== 'text') return item
      const text = projectText(item.text)
      return text === item.text ? item : { ...item, text }
    })
    return details === undefined && content.every((item, i) => item === message.content[i]) ? message : { ...result, content }
  })
}

export const toonToolResults: ExtensionFactory = (pi) => {
  pi.on('context_with_system', ({ messages }) => ({ messages: toonToolResultsForLlm(messages) }))
  // Pi builds summary prompts separately from regular agent requests.
  pi.on('session_before_compact', ({ preparation }) => {
    preparation.messagesToSummarize = toonToolResultsForLlm(preparation.messagesToSummarize)
    preparation.turnPrefixMessages = toonToolResultsForLlm(preparation.turnPrefixMessages)
  })
}
