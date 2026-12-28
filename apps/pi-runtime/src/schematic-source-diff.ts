// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash } from 'node:crypto'

type SourcePrimitive = { type: string; id: string; data: Record<string, unknown> }
export type AddedSchematicPrimitive = { type: 'COMPONENT' | 'WIRE' | 'TEXT'; id: string }

function readPage(bytes: Buffer, sheetId: string) {
  const records = new Map<string, SourcePrimitive>()
  let inPage = false
  let found = false
  for (const line of bytes.toString('utf8').split(/\r?\n/)) {
    const text = line.trim().replace(/^\uFEFF/, '')
    if (!text) continue
    const delimiter = text.indexOf('||')
    if (delimiter < 0) throw new Error('原理图源码记录不完整。')
    const header = JSON.parse(text.slice(0, delimiter)) as { type: string; id?: string }
    const body = text.endsWith('|') ? text.slice(delimiter + 2, -1) : text.slice(delimiter + 2)
    if (header.type === 'DOCHEAD') {
      const meta = JSON.parse(body) as { docType?: string; uuid?: string }
      inPage = meta.docType === 'SCH_PAGE' && meta.uuid === sheetId
      if (inPage && found) throw new Error('原理图源码含多个目标图页。')
      found ||= inPage
    } else if (inPage) {
      if (header.type === 'META') continue
      if (!header.id || !header.type) throw new Error('无法确认原理图图元身份。')
      const id = JSON.stringify([header.type, header.id])
      if (!body || body === 'null') records.delete(id)
      else records.set(id, { type: header.type, id: header.id, data: JSON.parse(body) })
    }
  }
  if (!found) throw new Error('原理图文件不含目标图页。')
  return records
}

function stableData(record: SourcePrimitive) {
  const { zIndex, ...data } = record.data
  // Source API can re-number sibling draw-order indices when it inserts or
  // removes a primitive. The snapshot retains the untouched raw bytes as well.
  return JSON.stringify(Object.entries(data).sort(([a], [b]) => a.localeCompare(b)))
}

export function savedSchematicComponentSymbols(bytes: Buffer, sheetId: string) {
  const rows = [...readPage(bytes, sheetId).values()]
  const components = new Set(rows.filter(row => row.type === 'COMPONENT').map(row => row.id))
  const symbols = new Map<string, string>()
  for (const { type, data } of rows) {
    if (type !== 'ATTR' || data.key !== 'Symbol' || typeof data.parentId !== 'string' || !components.has(data.parentId)) continue
    if (typeof data.value !== 'string' || !data.value || symbols.has(data.parentId)) throw new Error('保存版器件的符号关联不唯一或为空。')
    symbols.set(data.parentId, data.value)
  }
  return symbols
}

export function savedPageBodyRevision(bytes: Buffer, sheetId: string) {
  const hash = createHash('sha256')
  for (const [key, record] of [...readPage(bytes, sheetId)].sort(([a], [b]) => a.localeCompare(b))) {
    hash.update(JSON.stringify([key, stableData(record)]))
  }
  return hash.digest('hex')
}

export function addedSchematicPrimitives(before: Buffer, after: Buffer, sheetId: string): AddedSchematicPrimitive[] {
  const base = readPage(before, sheetId), current = readPage(after, sheetId)
  for (const [key, record] of base) {
    const next = current.get(key)
    if (!next || stableData(record) !== stableData(next)) throw new Error('后台改动触及原有图元；保留恢复点并暂停该页。')
  }
  const added = [...current].filter(([key]) => !base.has(key)).map(([, record]) => record)
  const topLevel = added.filter((item): item is SourcePrimitive & AddedSchematicPrimitive => ['COMPONENT', 'WIRE', 'TEXT'].includes(item.type))
  const parents = new Map(topLevel.map(item => [item.id, item.type]))
  for (const item of added) {
    if (['COMPONENT', 'WIRE', 'TEXT'].includes(item.type)) continue
    if (item.type === 'ATTR' && parents.has(String(item.data.parentId))) continue
    if (item.type === 'LINE' && parents.get(String(item.data.lineGroup)) === 'WIRE') continue
    throw new Error('后台改动含无法安全撤回的图元。')
  }
  return topLevel.map(({ type, id }) => ({ type, id }))
}

export function compareSavedSheetToCanvas(saved: Buffer, canvas: string, sheetId: string) {
  // The canvas exporter and folder format use opposite Y conventions. Only
  // compare established fields, not document headers or renderer metadata.
  const project = (bytes: Buffer, defaultDirection: 'up' | 'down') => {
    const rows = []
    for (const record of readPage(bytes, sheetId).values()) {
      const { type, id, data } = record
      const direction = (data.yAxisDirection ?? defaultDirection) === 'down' ? -1 : 1
      const y = (v: unknown) => typeof v === 'number' ? v * direction : null
      const identity = { type, id }
      if (type === 'COMPONENT') rows.push({ ...identity, partId: data.partId, x: data.x, y: y(data.y), rotation: data.rotation, mirror: data.isMirror })
      // getDocumentSource can blank the internal embedded-device UUID even on
      // a freshly opened, unchanged sheet. Compare the part and other attrs.
      if (type === 'ATTR' && data.key !== 'Device') rows.push({ ...identity, parentId: data.parentId, key: data.key, value: data.value, x: data.x, y: y(data.y) })
      if (type === 'TEXT') rows.push({ ...identity, x: data.x, y: y(data.y), value: data.value, rotation: data.rotation })
      if (type === 'WIRE') rows.push(identity)
      if (type === 'LINE') rows.push({ ...identity, lineGroup: data.lineGroup, x: data.startX, y: y(data.startY), endX: data.endX, endY: y(data.endY) })
    }
    return new Map(rows.map(row => [JSON.stringify([row.type, row.id]), row]))
  }
  const before = project(saved, 'up'), after = project(Buffer.from(canvas), 'down')
  const changes = []
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const prior = before.get(id), next = after.get(id)
    if (JSON.stringify(prior) !== JSON.stringify(next)) changes.push({ before: prior, after: next })
  }
  return changes
}
