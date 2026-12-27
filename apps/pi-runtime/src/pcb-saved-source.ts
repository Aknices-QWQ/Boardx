// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

type Target = { projectUuid: string; pcbUuid: string }
type Row = Record<string, unknown>
const observedKeys = ['components', 'pads', 'lines', 'polylines', 'vias'] as const
type Category = typeof observedKeys[number]
type Comparable = Record<Category, Map<string, unknown>>
const maps = (): Comparable => ({ components: new Map(), pads: new Map(), lines: new Map(), polylines: new Map(), vias: new Map() })

function record(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('PCB 记录结构无法核验。')
  return value as Row
}
function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('PCB 记录的文本字段无法核验。')
  return value
}
function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error('PCB 记录的层号无法核验。')
  return value
}
function units(value: unknown, scale: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value * scale) > 1e9) {
    throw new Error('PCB 记录的坐标、角度或线宽无法核验。')
  }
  return Math.sign(value) * Math.round(Math.abs(value) * scale) || 0
}
const nm = (value: unknown) => units(value, 25_400)
const angle = (value: unknown) => (units(value, 1_000_000) % 360_000_000 + 360_000_000) % 360_000_000
const net = (value: unknown) => value === null ? '' : text(value)

function put(map: Map<string, unknown>, id: unknown, value: unknown) {
  const key = text(id)
  if (!key.trim() || map.has(key)) throw new Error('PCB 对象标识为空或重复。')
  map.set(key, value)
}

function trace(layer: unknown, name: unknown, width: unknown, startX: unknown, startY: unknown, endX: unknown, endY: unknown) {
  const start = [nm(startX), nm(startY)]
  const end = [nm(endX), nm(endY)]
  const first = start[0]! < end[0]! || start[0] === end[0] && start[1]! <= end[1]!
  return [integer(layer), net(name), nm(width), ...(first ? [start, end] : [end, start])]
}

function polyline(layer: unknown, name: unknown, width: unknown, path: unknown) {
  if (!Array.isArray(path) || path.length < 5 || path[2] !== 'L' || path.length % 2 !== 1) {
    throw new Error('板框折线路径不是受支持的单一直线点列。')
  }
  const points = [path[0], path[1], ...path.slice(3)].map(nm)
  return [integer(layer), net(name), nm(width), points]
}

function throughVia(name: unknown, x: unknown, y: unknown, hole: unknown, diameter: unknown, locked: unknown) {
  const drill = nm(hole)
  const outer = nm(diameter)
  if (drill <= 0 || outer <= drill || typeof locked !== 'boolean') throw new Error('PCB 通孔尺寸或锁定状态无法核验。')
  return [net(name), nm(x), nm(y), drill, outer, locked]
}

function parseSavedBoard(source: string, pcbUuid: string, title: string, boardId: string) {
  const board = maps()
  const designators = new Map<string, unknown>()
  let docFound = false
  let metaFound = false
  let inBoard = false
  let unsupportedVias = false
  const lines = source.trimEnd().split(/\r?\n/)
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue
    const sep = line.indexOf('||')
    const terminated = line.endsWith('|')
    if (sep < 1 || !terminated && index !== lines.length - 1) throw new Error('保存版 PCB 记录格式无法核验。')
    const header = record(JSON.parse(line.slice(0, sep)))
    const body = () => record(JSON.parse(terminated ? line.slice(sep + 2, -1) : line.slice(sep + 2)))
    if (header.type === 'DOCHEAD') {
      const doc = body()
      inBoard = doc.docType === 'PCB' && doc.uuid === pcbUuid
      if (inBoard && docFound) throw new Error('保存版包含重复的目标 PCB 文档。')
      docFound ||= inBoard
    } else if (inBoard) {
      switch (header.type) {
        case 'META': {
          const meta = body()
          if (metaFound || meta.title !== title || meta.board !== boardId) throw new Error('PCB 文件与工程清单归属不一致。')
          metaFound = true
          break
        }
        case 'COMPONENT': {
          const row = body()
          put(board.components, header.id, [integer(row.layerId), nm(row.x), nm(row.y), angle(row.angle)])
          break
        }
        case 'ATTR': {
          const row = body()
          if (row.key === 'Designator' && typeof row.parentId === 'string' && row.parentId) put(designators, row.parentId, text(row.value))
          break
        }
        case 'PAD_NET': {
          const [kind, owner, number, pad] = JSON.parse(text(header.id)) as unknown[]
          if (kind !== 'PAD_NET' || !text(owner) || !text(pad)) throw new Error('保存版焊盘归属无法核验。')
          put(board.pads, `${text(owner)}${text(pad)}`, [owner, text(number), net(body().padNet)])
          break
        }
        case 'LINE': {
          const row = body()
          put(board.lines, header.id, trace(row.layerId, row.netName, row.width, row.startX, row.startY, row.endX, row.endY))
          break
        }
        case 'POLY': {
          const row = body()
          if (row.layerId === 11) put(board.polylines, header.id, polyline(row.layerId, row.netName, row.width, row.path))
          break
        }
        case 'VIA': {
          const row = body()
          if (row.viaType !== 'NORMAL' || row.ruleName !== '' || !Array.isArray(row.unusedInnerLayers) || row.unusedInnerLayers.length) {
            unsupportedVias = true
            break
          }
          put(board.vias, header.id, throughVia(row.netName, row.centerX, row.centerY, row.holeDiameter, row.viaDiameter, row.locked))
          break
        }
      }
    }
  }
  if (!docFound || !metaFound) throw new Error('保存文件缺少目标 PCB 文档或板归属。')
  for (const [id, pose] of board.components) board.components.set(id, [designators.get(id) ?? null, pose])
  return { saved: board, unsupportedVias }
}

async function fileBytes(file: string, limit: number) {
  if (await realpath(file) !== file) throw new Error('保存版 PCB 不能通过重定向路径读取。')
  const first = await stat(file)
  if (!first.isFile() || first.size > limit) throw new Error('保存版 PCB 文件不可用或超出大小上限。')
  const bytes = await readFile(file)
  const second = await stat(file)
  if (bytes.length > limit || first.ino !== second.ino || first.dev !== second.dev || first.mtimeMs !== second.mtimeMs || first.size !== second.size) {
    throw new Error('读取时保存版 PCB 文件已变化。')
  }
  return bytes
}

async function readSavedPcbBaseline(projectPath: string, target: Target, capture: () => Promise<unknown>, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const root = dirname(projectPath)
  if (!projectPath.toLowerCase().endsWith('.eprj3') || createHash('sha256').update(root).digest('hex') !== target.projectUuid) {
    throw new Error('保存版工程路径与 PCB 目标工程 UUID 不一致。')
  }
  const manifest = await fileBytes(projectPath, 4 * 1024 * 1024)
  const { profile, format } = record(JSON.parse(manifest.toString('utf8')))
  if (format !== 'folder') throw new Error('当前仅支持嘉立创文件夹工程。')
  const { pcbs, boards } = record(profile)
  const entries = Object.values(record(pcbs)).map(record)
  const matches = entries.filter(row => row.uuid === target.pcbUuid)
  if (matches.length !== 1) throw new Error('工程清单未唯一关联目标 PCB。')
  const entry = matches[0]!
  const title = text(entry.title)
  if (!title.trim() || /[\\/:*?"<>|\u0000-\u001f]/u.test(title) || title === '.' || title === '..' || /[. ]$/.test(title) ||
      entries.filter(row => typeof row.title === 'string' && row.title.toLowerCase() === title.toLowerCase()).length !== 1) {
    throw new Error('工程清单的 PCB 文件名无效或不唯一。')
  }
  const boardId = text(entry.board)
  const board = record(record(boards)[boardId])
  const boardName = text(board.title)
  if (board.uuid !== boardId || !boardName.trim()) throw new Error('工程清单的 Board 归属不明确。')
  const path = join(root, 'pcb', `${title}.epcb2`)
  const limit = 32 * 1024 * 1024
  const bytes = await fileBytes(path, limit)
  const parsed = parseSavedBoard(new TextDecoder('utf-8', { fatal: true }).decode(bytes), target.pcbUuid, title, boardId)
  const observation = await capture()
  signal?.throwIfAborted()
  if (!(await fileBytes(path, limit)).equals(bytes) || !(await fileBytes(projectPath, 4 * 1024 * 1024)).equals(manifest)) {
    throw new Error('保存文件或工程清单在采集期间变化，请重新核对。')
  }
  const manifestRevision = createHash('sha256').update(manifest).digest('hex')
  const boardRevision = createHash('sha256').update(bytes).digest('hex')
  const sourceRevision = createHash('sha256').update(JSON.stringify([target.projectUuid, target.pcbUuid, manifestRevision, boardRevision])).digest('hex')
  return { observation, title, boardName, sourceRevision, manifestRevision, boardRevision, ...parsed }
}

export async function compareSavedPcb(projectPath: string, target: Target, capture: () => Promise<unknown>, signal?: AbortSignal) {
  const { observation, title, boardName, sourceRevision, manifestRevision, boardRevision, saved, unsupportedVias } = await readSavedPcbBaseline(projectPath, target, capture, signal)
  const live = record(observation)
  const identity = record(live.target)
  if (live.source !== 'live' || live.schemaVersion !== 1 || live.units !== 'mil' || identity.projectUuid !== target.projectUuid ||
      identity.pcbUuid !== target.pcbUuid || live.pcbName !== title || live.boardName !== boardName) {
    throw new Error('活动 PCB 与保存文件的目标或板名不一致。')
  }
  const objects = record(live.objects)
  const unobserved: Category[] = []
  const rows = (kind: Category): Row[] => {
    const category = objects[kind] as { status?: unknown; value?: unknown } | undefined
    if (category?.status === 'observed' && Array.isArray(category.value)) return category.value.map(record)
    unobserved.push(kind)
    return []
  }
  const actual = maps()
  const owned = new Map<string, Row>()
  for (const row of rows('components')) {
    put(actual.components, row.PrimitiveId, [row.Designator, [integer(row.Layer), nm(row.X), nm(row.Y), angle(row.Rotation)]])
    if (!Array.isArray(row.pads)) {
      if (!unobserved.includes('pads')) unobserved.push('pads')
      continue
    }
    for (const pad of row.pads.map(record)) {
      if (pad.ParentComponentPrimitiveId !== row.PrimitiveId || owned.has(text(pad.PrimitiveId))) throw new Error('活动焊盘归属存在歧义。')
      owned.set(text(pad.PrimitiveId), pad)
    }
  }
  for (const row of rows('pads')) {
    const pad = owned.get(text(row.PrimitiveId))
    if (!pad || pad.PadNumber !== row.PadNumber || net(pad.Net) !== net(row.Net)) {
      if (!unobserved.includes('pads')) unobserved.push('pads')
      continue
    }
    put(actual.pads, row.PrimitiveId, [pad.ParentComponentPrimitiveId, text(row.PadNumber), net(row.Net)])
  }
  if (owned.size !== actual.pads.size && !unobserved.includes('pads')) unobserved.push('pads')
  for (const row of rows('lines')) put(actual.lines, row.PrimitiveId, trace(row.Layer, row.Net, row.LineWidth, row.StartX, row.StartY, row.EndX, row.EndY))
  for (const row of rows('polylines')) {
    if (integer(row.Layer) === 11) put(actual.polylines, row.PrimitiveId, polyline(row.Layer, row.Net, row.LineWidth, row.path))
  }
  const vias = rows('vias')
  if (unsupportedVias || vias.some(row => row.ViaType !== 0 || (row.DesignRuleBlindViaName !== '' && row.DesignRuleBlindViaName !== null))) {
    if (!unobserved.includes('vias')) unobserved.push('vias')
  } else {
    for (const row of vias) {
      put(actual.vias, row.PrimitiveId, throughVia(row.Net, row.X, row.Y, row.HoleDiameter, row.Diameter, row.PrimitiveLock))
    }
  }
  const differences: { category: Category; id: string; status: 'savedOnly' | 'canvasOnly' | 'changed' }[] = []
  for (const category of observedKeys) {
    if (unobserved.includes(category)) continue
    const before = saved[category], after = actual[category]
    for (const id of [...new Set([...before.keys(), ...after.keys()])].sort()) {
      if (!after.has(id)) differences.push({ category, id, status: 'savedOnly' })
      else if (!before.has(id)) differences.push({ category, id, status: 'canvasOnly' })
      else if (JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id))) differences.push({ category, id, status: 'changed' })
    }
  }
  signal?.throwIfAborted()
  return { target, pcbName: title, boardName, draftState: live.draftState, sourceRevision, manifestRevision, boardRevision,
    parity: differences.length ? 'different' : unobserved.length ? 'unknown' : 'matched',
    checked: Object.fromEntries(observedKeys.filter(kind => !unobserved.includes(kind)).map(kind => [kind, { saved: saved[kind].size, canvas: actual[kind].size }])),
    unobserved, differenceCount: differences.length, differences: differences.slice(0, 30),
    limits: ['padNetsOnly', 'straightLinesOnly', 'boardOutlinePolylinesOnly', 'plainThroughViaGeometryOnly', 'nativeDrcNotRun', 'notWriteAuthorization'] }
}
