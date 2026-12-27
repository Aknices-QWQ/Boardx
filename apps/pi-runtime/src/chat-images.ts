// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'

const rasterImageMimeType = /^image\/(png|jpeg|gif|webp|bmp|tiff|avif)$/
const maxPreviewBase64Length = 16 * 1024 * 1024

type PendingImage = { activityId: string; mimeType: string; data: string }
type ImageEvent = { type: 'model_image'; activityId: string; mimeType?: string; data?: string }

export function observeChatImages(send: (event: ImageEvent) => void) {
  let pending: PendingImage[] = []

  return {
    onAgentEvent(event: AgentSessionEvent) {
      if (event.type !== 'message_end' || event.message.role !== 'toolResult') return
      const { content, toolCallId } = event.message
      for (const part of content) {
        if (part.type === 'image' && part.data) {
          pending.push({ activityId: toolCallId, mimeType: part.mimeType, data: part.data })
        }
      }
    },

    onPayload(payload: unknown, supportsImages: boolean) {
      if (pending.length === 0) return

      // Match this turn's tool images against the encoded provider request. Pi can omit
      // images (for example, when switching to a text model or blocking image input).
      const current = pending
      pending = []
      if (!supportsImages) return
      const expected = new Set(current.map((image) => image.data))
      const included = new Set<string>()
      const values = [payload]
      const visited = new WeakSet<object>()
      while (values.length && included.size < expected.size) {
        const value = values.pop()
        if (typeof value === 'string') {
          if (value.startsWith('data:image/')) {
            const separator = value.indexOf(',')
            if (separator !== -1 && value.slice(separator - 7, separator) === ';base64') {
              const data = value.slice(separator + 1)
              if (expected.has(data)) included.add(data)
            }
          }
        } else if (value && typeof value === 'object' && !visited.has(value)) {
          visited.add(value)
          const part = value as Record<string, unknown>
          const mimeType = part.media_type ?? part.mimeType ?? part.mime_type
          if (typeof mimeType === 'string' && mimeType.startsWith('image/') && typeof part.data === 'string' && expected.has(part.data)) {
            included.add(part.data)
          }
          for (const child of Object.values(part)) values.push(child)
        }
      }

      for (const { activityId, mimeType, data } of current) {
        if (!included.has(data)) continue
        if (rasterImageMimeType.test(mimeType) && data.length <= maxPreviewBase64Length) {
          send({ type: 'model_image', activityId, mimeType, data })
        } else {
          send({ type: 'model_image', activityId })
        }
      }
    },
  }
}
