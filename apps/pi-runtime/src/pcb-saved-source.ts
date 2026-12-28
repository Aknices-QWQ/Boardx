// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

type Target = { projectUuid: string; pcbUuid: string }
type Row = Record<string, unknown>
export type PlacementIdentityTarget = { deviceUuid: string; libraryUuid: string; x: number; y: number; rotation?: number; layer: number }
export type PouredContour = { id: string; ownerId: string; net: string; layer: number; contourNm: number[][]; edgeWidthNm: number }
export type NonPlatedSlot = { id: string; startNm: number[]; endNm: number[]; widthNm: number; ownerId?: string }
export type BottomRectPad = { id: string; ownerId: string; net: string; centerNm: number[]; sizeNm: number[] }
export type BottomOvalPad = BottomRectPad & { kind: 'oval' }
export type BottomSmdPad = BottomRectPad | BottomOvalPad
export type FootprintTrack = { id: string; ownerId: string; footprintUuid: string; localId: string;
  layer: 1 | 2; net: string; widthNm: number; pointsNm: [number[], number[]] }
export type FootprintFill = Omit<PouredContour, 'layer'> & { footprintUuid: string; layer: 1 | 2 }
type SlotRecord = Omit<NonPlatedSlot, 'id'> & { number: string; landNm: number; locked: boolean }
const observedKeys = ['components', 'pads', 'lines', 'polylines', 'vias', 'throughPads', 'platedSlots', 'nonPlatedHoles', 'poured'] as const
const optionalGeometry = new Set<string>(['throughPads', 'platedSlots', 'nonPlatedHoles', 'poured'])
type Category = typeof observedKeys[number]
type Comparable = Record<Category, Map<string, unknown>>
const maps = (): Comparable => ({ components: new Map(), pads: new Map(), lines: new Map(), polylines: new Map(), vias: new Map(),
  throughPads: new Map(), platedSlots: new Map(), nonPlatedHoles: new Map(), poured: new Map() })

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

const straightPolyline = (path: unknown): path is unknown[] => Array.isArray(path) && path.length >= 5 && path[2] === 'L' && path.length % 2 === 1

function polyline(layer: unknown, name: unknown, width: unknown, path: unknown) {
  if (!straightPolyline(path)) {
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

function roundNonPlatedHole(x: unknown, y: unknown, drill: unknown, land: unknown, number: unknown, locked: unknown) {
  const hole = nm(drill), outer = nm(land)
  if (hole > 0 && outer > 0 && typeof locked === 'boolean') return [text(number), nm(x), nm(y), hole, outer, locked]
}

function slottedNonPlatedHole(x: unknown, y: unknown, width: unknown, length: unknown, land: unknown,
  rotation: unknown, holeRotation: unknown, number: unknown, locked: unknown): SlotRecord | undefined {
  const widthNm = nm(width), landNm = nm(land), span = nm(length) - widthNm
  const padAngle = angle(rotation), slotAngle = (padAngle + angle(holeRotation)) % 180_000_000
  if (padAngle % 90_000_000 || slotAngle % 90_000_000 || widthNm <= 0 || landNm <= 0 || landNm > widthNm ||
      span <= 0 || span % 2 || typeof locked !== 'boolean') return
  const cx = nm(x), cy = nm(y)
  const dx = slotAngle === 0 ? span / 2 : 0, dy = slotAngle === 0 ? 0 : span / 2
  return { startNm: [cx - dx, cy - dy], endNm: [cx + dx, cy + dy], widthNm, number: text(number), landNm, locked }
}

function savedNonPlatedHole(row: Row) {
  const hole = row.hole as Row | undefined
  const land = row.defaultPad as Row | undefined
  if (row.layerId !== 12 || row.plated !== false || row.netName !== '' || row.padType !== 'NORMAL' ||
      row.padOffsetX !== 0 || row.padOffsetY !== 0 || !Array.isArray(row.specialPad) || row.specialPad.length ||
      !Array.isArray(row.unusedInnerLayers) || row.unusedInnerLayers.length || land?.padType !== 'ELLIPSE' || land.width !== land.height) return
  if (hole?.holeType === 'ROUND' && hole.width === hole.height) return roundNonPlatedHole(row.centerX, row.centerY, hole.width, land.width, row.num, row.locked)
  if (hole?.holeType === 'SLOT') return slottedNonPlatedHole(row.centerX, row.centerY, hole.height, hole.width, land.width,
    row.padAngle, row.relativeAngle, row.num, row.locked)
}

function canvasNonPlatedHole(row: Row, ownerId?: string) {
  const { Hole: hole, Pad: land } = row
  if (row.Layer !== 12 || row.Metallization !== false || row.Net !== '' ||
      row.HoleOffsetX !== 0 || row.HoleOffsetY !== 0 || !Array.isArray(row.SpecialPad) || row.SpecialPad.length ||
      !Array.isArray(hole) ||
      !Array.isArray(land) || land.length !== 3 || land[0] !== 'ELLIPSE' || land[1] !== land[2]) return
  if (!ownerId && hole[0] === 'ROUND' && hole.length === 2) return roundNonPlatedHole(row.X, row.Y, hole[1], land[1], row.PadNumber, row.PrimitiveLock)
  if (hole[0] === 'SLOT' && hole.length === 3) {
    const slot = slottedNonPlatedHole(row.X, row.Y, hole[1], hole[2], land[1], row.Rotation, row.HoleRotation, row.PadNumber, row.PrimitiveLock)
    if (slot) return { ...slot, ...(ownerId ? { ownerId } : {}) }
  }
}

function plainThroughPad(shape: unknown, drill: unknown, x: unknown, y: unknown, rotation: unknown) {
  if (!Array.isArray(shape)) return
  const [kind, width, height, radius] = shape
  if (!(kind === 'ELLIPSE' && shape.length === 3 && width === height ||
        kind === 'RECT' && shape.length === 4 && radius === 0)) return
  const hole = nm(drill)
  if (hole <= 0 || Math.min(nm(width), nm(height)) <= hole) return
  // This renderer exposes pad centers and default copper to 0.1 mil; ROUND drill size has finer precision.
  return [kind, units(x, 10), units(y, 10), units(width, 10), units(height, 10), hole,
    kind === 'RECT' ? angle(rotation) % 180_000_000 : 0]
}

function platedSlot(shape: unknown, hole: unknown[], x: unknown, y: unknown, rotation: unknown, holeRotation: unknown,
  offsetX: unknown, offsetY: unknown) {
  if (!Array.isArray(shape) || shape.length !== 3 || shape[0] !== 'OVAL' || hole.length !== 3) return
  const landRotation = angle(rotation)
  // Both native APIs store the slot angle and offset relative to the land.
  const slotRotation = (angle(holeRotation) + landRotation) % 360_000_000
  const [width, length] = hole.slice(1).map(nm)
  if (landRotation % 90_000_000 || slotRotation % 90_000_000 || width! <= 0 || length! <= width! ||
      Math.min(nm(shape[1]), nm(shape[2])) <= width!) return
  return [units(x, 10), units(y, 10), units(shape[1], 10), units(shape[2], 10), landRotation % 180_000_000,
    width, length, slotRotation % 180_000_000, nm(offsetX), nm(offsetY)]
}

function polygonContour(path: unknown, place: (x: number, y: number) => number[]) {
  if (!Array.isArray(path) || path.length < 9 || path.length > 513 || path.length % 2 !== 1 || path[2] !== 'L') return
  const coordinates = [path[0], path[1], ...path.slice(3)]
  const points: number[][] = []
  for (let i = 0; i < coordinates.length; i += 2) {
    const x = coordinates[i], y = coordinates[i + 1]
    if (typeof x !== 'number' || typeof y !== 'number') return
    points.push(place(x, y).map(nm))
  }
  if (String(points.pop()) !== String(points[0])) return
  // The renderer can reorder the start point and winding of the same footprint contour.
  if (new Set(points.map(String)).size !== points.length) return
  const start = points.reduce((best, point, i) => point[0]! < points[best]![0]! ||
    point[0] === points[best]![0] && point[1]! < points[best]![1]! ? i : best, 0)
  const ring = [...points.slice(start), ...points.slice(0, start)]
  const reverse = [ring[0], ...ring.slice(1).reverse()]
  return JSON.stringify(ring) < JSON.stringify(reverse) ? ring : reverse
}

export function rectangleBounds(points: number[][]) {
  if (points.length !== 4 || points.some((p, i) => p.filter((v, j) => v === points[(i + 1) % 4]![j]).length !== 1)) return
  const xs = points.map(p => p[0]!), ys = points.map(p => p[1]!)
  if (new Set(xs).size !== 2 || new Set(ys).size !== 2 || new Set(points.map(String)).size !== 4) return
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

function polygonThroughPad(path: unknown, drill: unknown, x: unknown, y: unknown, place: (x: number, y: number) => number[]) {
  const ring = polygonContour(path, place)
  const hole = nm(drill)
  if (ring && hole > 0) return ['polygon', units(x, 10), units(y, 10), hole, ring]
}

function materializedPour(fills: unknown, ownerId: string, layer: unknown, name: unknown, saved: boolean, into: Comparable['poured']) {
  if (!Array.isArray(fills) || fills.length > 256 || !ownerId || !Number.isSafeInteger(layer) || typeof name !== 'string' || !name) return false
  for (const item of fills) {
    const fill = record(item)
    if (fill.fill !== true || fill[saved ? 'strokeWidth' : 'lineWidth'] !== 0 || !Array.isArray(fill.path) || !fill.path.length) return false
    const paths = Array.isArray(fill.path[0]) ? fill.path : [fill.path]
    if (paths.length > 32) return false
    // Both saved and reopened POURED contours use ten mils per unit.
    const rings = paths.map(path => polygonContour(path, (x, y) => [x * 10, y * 10]))
    if (rings.some(ring => !ring)) return false
    const [outer, ...holes] = rings.map(ring => JSON.stringify(ring))
    put(into, fill.id, [ownerId, layer, name, outer, holes.sort()])
  }
  return true
}

function placeContour(component: Row, rotation: number) {
  return (x: number, y: number) => {
    const [rx, ry] = [[x, y], [-y, x], [-x, -y], [y, -x]][rotation / 90_000_000]!
    return [rx! + (component.x as number), ry! + (component.y as number)]
  }
}

function canvasThroughPad(item: Row) {
  if (item.Layer !== 12 || item.Metallization !== true || !Array.isArray(item.Hole) ||
      !Array.isArray(item.SpecialPad) || item.SpecialPad.length !== 0) return
  if (item.Hole[0] === 'SLOT') return platedSlot(item.Pad, item.Hole, item.X, item.Y, item.Rotation, item.HoleRotation, item.HoleOffsetX, item.HoleOffsetY)
  if (item.Hole.length === 2 && item.Hole[0] === 'ROUND' && item.HoleOffsetX === 0 && item.HoleOffsetY === 0) {
    if (Array.isArray(item.Pad) && item.Pad.length === 2 && item.Pad[0] === 'POLYGON') {
      return polygonThroughPad(item.Pad[1], item.Hole[1], item.X, item.Y, (x, y) => [x, y])
    }
    return plainThroughPad(item.Pad, item.Hole[1], item.X, item.Y, item.Rotation)
  }
}

function savedThroughPad(pad: Row, pose: number[], component: Row) {
  const hole = pad.hole as Row | null | undefined
  const land = pad.defaultPad as Row | null | undefined
  if (pad.layerId !== 12 || pad.padType !== 'NORMAL' || pad.plated !== true || !hole || !land ||
      !Array.isArray(pad.specialPad) || pad.specialPad.length !== 0) return
  const [layer, x, y, rotation] = pose as [number, number, number, number]
  if (layer !== 1 || rotation % 90_000_000) return
  const dx = nm(pad.centerX), dy = nm(pad.centerY)
  const offsets = [[dx, dy], [-dy, dx], [-dx, -dy], [dy, -dx]]
  const [rx, ry] = offsets[rotation / 90_000_000]!
  const shape = [land.padType, land.width, land.height, ...(land.padType === 'RECT' ? [land.radius] : [])]
  const position = [(x + rx!) / 25_400, (y + ry!) / 25_400, (angle(pad.padAngle) + rotation) / 1_000_000] as const
  if (hole.holeType === 'SLOT') {
    // The footprint stores length in width; the canvas exposes [minor, major].
    const geometry = platedSlot(shape, ['SLOT', hole.height, hole.width], ...position,
      pad.relativeAngle, pad.padOffsetX, pad.padOffsetY)
    if (geometry) return { category: 'platedSlots' as const, geometry }
  } else if (hole.holeType === 'ROUND' && hole.width === hole.height && pad.padOffsetX === 0 && pad.padOffsetY === 0) {
    let geometry
    if (land.padType === 'POLYGON' && angle(pad.padAngle) === 0) {
      geometry = polygonThroughPad(land.path, hole.width, position[0], position[1], placeContour(component, rotation))
    } else {
      geometry = plainThroughPad(shape, hole.width, ...position)
    }
    if (geometry) return { category: 'throughPads' as const, geometry }
  }
}

function orthogonalSmd(x: unknown, y: unknown, width: unknown, height: unknown, rotation: number) {
  if (rotation % 90_000_000) return
  const sizeNm = [nm(width), nm(height)]
  if (sizeNm.some(size => size <= 0)) return
  if (rotation % 180_000_000) sizeNm.reverse()
  return { centerNm: [nm(x), nm(y)], sizeNm }
}

function parseSavedBoard(source: string, pcbUuid: string, title: string, boardId: string, checkTopPolygons: boolean, readPhysical = false) {
  const board = maps()
  const designators = new Map<string, unknown>()
  const componentFootprints = new Map<string, unknown>()
  const componentDevices = new Map<string, unknown[]>()
  const componentRows = new Map<string, Row>()
  const footprints = new Map<string, Map<string, unknown>>()
  const footprintLines = new Map<string, Map<string, unknown>>()
  const footprintFillRows = new Map<string, Map<string, unknown>>()
  const footprintFills: FootprintFill[] = []
  const footprintsWithUnsupportedCopper = new Set<string>()
  const embeddedTracks: FootprintTrack[] = []
  const padLinks: { id: string; owner: string; number: string; pin: string; emptyRecord: boolean }[] = []
  const solidTopPolygons = new Map<string, number[][]>()
  const bottomRectPads: BottomRectPad[] = []
  const bottomOvalPads: BottomOvalPad[] = []
  const pourOwners = new Map<string, unknown>()
  const pourResults = new Map<string, unknown>()
  const layerDefinitions = new Map<number, Row>()
  const layerProperties = new Map<number, Row>()
  const viaPadstacks: { id: string; net: string; centerNm: number[]; holeNm: number; landNm: number; unusedInnerLayerIds: number[] }[] = []
  let savedArcCount = 0
  let unsupportedOutline = false
  let docFound = false
  let metaFound = false
  let inBoard = false
  let footprint: Map<string, unknown> | undefined
  let footprintUuid: string | undefined
  let unsupportedVias = false
  let unsupportedNpth = false
  const deleted = new Set<string>()
  const active = new Set<string>()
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
      footprint = undefined
      footprintUuid = undefined
      if (doc.docType === 'FOOTPRINT') {
        footprint = new Map()
        put(footprints, doc.uuid, footprint)
        footprintUuid = text(doc.uuid)
      }
      inBoard = doc.docType === 'PCB' && doc.uuid === pcbUuid
      if (inBoard && docFound) throw new Error('保存版包含重复的目标 PCB 文档。')
      docFound ||= inBoard
    } else if (footprint && header.type === 'PAD') {
      put(footprint, header.id, body())
    } else if (footprintUuid && header.type === 'LINE') {
      const line = body()
      if (line.layerId === 1 || line.layerId === 2) {
        const lines = footprintLines.get(footprintUuid) ?? new Map<string, unknown>()
        put(lines, header.id, line)
        footprintLines.set(footprintUuid, lines)
      }
    } else if (footprintUuid && header.type === 'FILL') {
      const fill = body()
      if (fill.layerId === 1 || fill.layerId === 2) {
        const entries = footprintFillRows.get(footprintUuid) ?? new Map<string, unknown>()
        put(entries, header.id, fill)
        footprintFillRows.set(footprintUuid, entries)
      }
    } else if (footprintUuid && ['POLY', 'ARC', 'REGION', 'POUR', 'VIA'].includes(text(header.type))) {
      const { layerId } = body()
      if (layerId === 1 || layerId === 2 || header.type === 'VIA') footprintsWithUnsupportedCopper.add(footprintUuid)
    } else if (inBoard) {
      if (readPhysical && ['LINE', 'COMPONENT', 'ATTR'].includes(String(header.type))) {
        const key = JSON.stringify([header.type, text(header.id)])
        const empty = line.slice(sep) === '|||'
        if (empty && Number.isSafeInteger(header.ticket) && Number(header.ticket) > 0) {
          if (active.has(key) || deleted.has(key)) throw new Error('保存版 PCB 同一对象同时出现空记录与活动记录。')
          deleted.add(key)
          continue
        }
        if (deleted.has(key)) throw new Error('保存版 PCB 同一对象同时出现空记录与活动记录。')
        active.add(key)
      }
      switch (header.type) {
        case 'LAYER':
        case 'LAYER_PHYS': {
          if (!readPhysical) break
          const [kind, id] = JSON.parse(text(header.id)) as unknown[]
          const key = integer(id)
          const rows = header.type === 'LAYER' ? layerDefinitions : layerProperties
          if (kind !== header.type || rows.has(key)) throw new Error('保存版叠层标识有歧义。')
          rows.set(key, body())
          break
        }
        case 'ARC':
          savedArcCount += 1
          break
        case 'META': {
          const meta = body()
          if (metaFound || meta.title !== title || meta.board !== boardId) throw new Error('PCB 文件与工程清单归属不一致。')
          metaFound = true
          break
        }
        case 'COMPONENT': {
          const row = body()
          put(board.components, header.id, [integer(row.layerId), nm(row.x), nm(row.y), angle(row.angle)])
          componentRows.set(text(header.id), row)
          break
        }
        case 'ATTR': {
          const row = body()
          if (row.key === 'Designator' && typeof row.parentId === 'string' && row.parentId) put(designators, row.parentId, text(row.value))
          if (row.key === 'Footprint' && typeof row.parentId === 'string' && row.parentId) put(componentFootprints, row.parentId, text(row.value))
          if (row.key === 'Device' && typeof row.parentId === 'string' && row.parentId) {
            const devices = componentDevices.get(row.parentId) ?? []
            devices.push(row.value)
            componentDevices.set(row.parentId, devices)
          }
          break
        }
        case 'PAD_NET': {
          const [kind, owner, number, pad] = JSON.parse(text(header.id)) as unknown[]
          if (kind !== 'PAD_NET' || !text(owner) || !text(pad)) throw new Error('保存版焊盘归属无法核验。')
          const id = `${text(owner)}${text(pad)}`
          // A native save may drop the body of an empty mounting-slot binding, while retaining its identity.
          const emptyRecord = line.slice(sep) === '|||'
          put(board.pads, id, [owner, text(number), emptyRecord ? '' : net(body().padNet)])
          padLinks.push({ id, owner: text(owner), number: text(number), pin: text(pad), emptyRecord })
          break
        }
        case 'PAD': {
          const row = body()
          const hole = savedNonPlatedHole(row)
          if (hole) put(board.nonPlatedHoles, header.id, hole)
          else if (row.layerId === 12 && row.plated === false) unsupportedNpth = true
          break
        }
        case 'LINE': {
          const row = body()
          put(board.lines, header.id, trace(row.layerId, row.netName, row.width, row.startX, row.startY, row.endX, row.endY))
          break
        }
        case 'POLY': {
          const row = body()
          if (readPhysical && row.layerId === 11 && !straightPolyline(row.path)) {
            unsupportedOutline = true
            break
          }
          if (row.layerId === 11) put(board.polylines, header.id, polyline(row.layerId, row.netName, row.width, row.path))
          break
        }
        case 'VIA': {
          const row = body()
          if (readPhysical && row.viaType === 'NORMAL' && row.ruleName === '' &&
              Array.isArray(row.unusedInnerLayers) && row.unusedInnerLayers.every(Number.isSafeInteger)) {
            viaPadstacks.push({ id: text(header.id), net: net(row.netName), centerNm: [nm(row.centerX), nm(row.centerY)],
              holeNm: nm(row.holeDiameter), landNm: nm(row.viaDiameter), unusedInnerLayerIds: row.unusedInnerLayers })
          }
          if (row.viaType !== 'NORMAL' || row.ruleName !== '' || !Array.isArray(row.unusedInnerLayers) || row.unusedInnerLayers.length) {
            unsupportedVias = true
            break
          }
          put(board.vias, header.id, throughVia(row.netName, row.centerX, row.centerY, row.holeDiameter, row.viaDiameter, row.locked))
          break
        }
        case 'POUR':
          put(pourOwners, header.id, body())
          break
        case 'POURED': {
          const [kind, owner] = JSON.parse(text(header.id)) as unknown[]
          if (kind !== 'POURED') throw new Error('保存版覆铜填充归属无法核验。')
          put(pourResults, owner, body().pourFill)
          break
        }
      }
    }
  }
  if (!docFound || !metaFound) throw new Error('保存文件缺少目标 PCB 文档或板归属。')
  for (const [owner, component] of componentRows) {
    const footprintId = componentFootprints.get(owner)
    if (typeof footprintId !== 'string') continue
    const footprint = footprints.get(footprintId)
    if (!footprint) continue
    const rotation = angle(component.angle)
    const mirror = component.layerId === 2 ? -1 : 1
    for (const [localId, value] of footprintFillRows.get(footprintId) ?? []) {
      const fill = record(value)
      const id = owner + localId
      if ((component.layerId !== 1 && component.layerId !== 2) || rotation % 90_000_000 ||
          fill.fillStyle !== 'SOLID' || typeof fill.netName !== 'string' || !fill.netName ||
          fill.isBridgingCopper !== false || !Array.isArray(fill.networkList) || fill.networkList.length ||
          !Array.isArray(fill.refs) || fill.refs.some(ref => ref !== null) ||
          !Array.isArray(fill.path) || fill.path.length !== 1 || typeof fill.width !== 'number' || fill.width < 0) {
        footprintsWithUnsupportedCopper.add(footprintId)
        continue
      }
      const place = placeContour(component, rotation)
      const contourNm = polygonContour(fill.path[0], (x, y) => place(x, mirror * y))
      if (!contourNm || !rectangleBounds(contourNm)) {
        footprintsWithUnsupportedCopper.add(footprintId)
        continue
      }
      const layer = (mirror === 1 ? fill.layerId : 3 - (fill.layerId as number)) as 1 | 2
      footprintFills.push({ id, ownerId: owner, footprintUuid: footprintId, layer, net: fill.netName,
        contourNm, edgeWidthNm: nm(fill.width) })
    }
    for (const [localId, value] of footprintLines.get(footprintId) ?? []) {
      const line = record(value)
      if ((component.layerId !== 1 && component.layerId !== 2) || rotation % 90_000_000 ||
          typeof line.netName !== 'string' || !line.netName || nm(line.width) <= 0) {
        throw new Error('保存版封装铜线的层、网络或变换无法核验。')
      }
      const side = component.layerId === 2 ? -1 : 1
      const transform = placeContour(component, rotation)
      const a = transform(nm(line.startX) / 25_400, side * nm(line.startY) / 25_400)
      const b = transform(nm(line.endX) / 25_400, side * nm(line.endY) / 25_400)
      if ((a[0] === b[0]) === (a[1] === b[1])) throw new Error('暂只核对非零水平或垂直封装铜线。')
      const layer = (side === 1 ? line.layerId : 3 - (line.layerId as number)) as 1 | 2
      const id = owner + localId
      put(board.lines, id, trace(layer, line.netName, line.width, a[0], a[1], b[0], b[1]))
      embeddedTracks.push({ id, ownerId: owner, footprintUuid: footprintId, localId, layer, net: line.netName,
        widthNm: nm(line.width), pointsNm: [a.map(nm), b.map(nm)] })
    }
    for (const [pin, value] of footprint) {
      const pad = record(value)
      if (pad.layerId !== 12 || pad.plated !== false) continue
      if ((component.layerId !== 1 && component.layerId !== 2) || rotation % 90_000_000 || (pad.hole as Row | undefined)?.holeType !== 'SLOT') {
        unsupportedNpth = true
        continue
      }
      // The saved footprint remains unmirrored. EasyEDA flips its local Y axis before applying the component rotation.
      const mirror = component.layerId === 2 ? -1 : 1
      const [x, y] = placeContour(component, rotation)(nm(pad.centerX) / 25_400, mirror * nm(pad.centerY) / 25_400)
      const geometry = savedNonPlatedHole({ ...pad, centerX: x, centerY: y,
        padAngle: (rotation + mirror * angle(pad.padAngle)) / 1_000_000, relativeAngle: mirror * angle(pad.relativeAngle) / 1_000_000 })
      const id = owner + pin
      const binding = board.pads.get(id)
      const expected = [owner, text(pad.num), '']
      if (!geometry || Array.isArray(geometry) || JSON.stringify(binding) !== JSON.stringify(expected)) {
        unsupportedNpth = true
        continue
      }
      put(board.nonPlatedHoles, id, { ...geometry, ownerId: owner })
    }
  }
  for (const { id, owner, number, pin, emptyRecord } of padLinks) {
    if (readPhysical && emptyRecord && deleted.has(JSON.stringify(['COMPONENT', owner]))) continue
    if (emptyRecord && !board.nonPlatedHoles.has(id) && !readPhysical) throw new Error('保存版仅允许已核验封装非镀槽孔的空网络记录。')
    const footprintId = componentFootprints.get(owner)
    const pose = board.components.get(owner) as number[] | undefined
    const pad = typeof footprintId === 'string' ? footprints.get(footprintId)?.get(pin) as Row | undefined : undefined
    if (!pose || !pad || pad.num !== number) continue
    const land = pad.defaultPad as Row | undefined
    const hole = pad.hole as Row | undefined
    if (pose[0] === 2 && pose[3]! % 90_000_000 === 0 && pad.layerId === 1 && pad.padType === 'NORMAL' && hole === null &&
        (land?.padType === 'RECT' && land.radius === 0 || land?.padType === 'OVAL') && Array.isArray(pad.specialPad) && !pad.specialPad.length) {
      const [x, y] = placeContour(componentRows.get(owner)!, pose[3]!)(nm(pad.centerX) / 25_400, -nm(pad.centerY) / 25_400)
      const geometry = orthogonalSmd(x, y, land.width, land.height, pose[3]! - angle(pad.padAngle))
      if (geometry) {
        const evidence = { id, ownerId: owner, net: (board.pads.get(id) as [string, string, string])[2], ...geometry }
        if (land.padType === 'OVAL' && geometry.sizeNm[0] !== geometry.sizeNm[1]) bottomOvalPads.push({ ...evidence, kind: 'oval' })
        if (land.padType === 'RECT') bottomRectPads.push(evidence)
      }
    }
    if (checkTopPolygons && pad.layerId === 1 && pose[0] === 1 && pose[3]! % 90_000_000 === 0 && pad.padType === 'NORMAL' &&
        land?.padType === 'POLYGON' && hole?.holeType === 'ROUND' && hole.width === 0 && hole.height === 0 &&
        pad.padAngle === 0 && Array.isArray(pad.specialPad) && pad.specialPad.length === 0) {
      const ring = polygonContour(land.path, placeContour(componentRows.get(owner)!, pose[3]!))
      if (ring) solidTopPolygons.set(id, ring)
    }
    const geometry = savedThroughPad(pad, pose, componentRows.get(owner)!)
    if (geometry) put(board[geometry.category], id, geometry.geometry)
  }
  for (const [id, pose] of board.components) board.components.set(id, [designators.get(id) ?? null, pose])
  let unsupportedPoured = false
  const pouredContours: PouredContour[] = []
  for (const [ownerId, fills] of pourResults) {
    const owner = pourOwners.get(ownerId) as Row | undefined
    const settings = owner?.pourType as Row | undefined
    const geometry = new Map<string, unknown>()
    if (!owner || settings?.pourType !== 'SOLID' || !materializedPour(fills, ownerId, owner.layerId, owner.netName, true, geometry)) {
      unsupportedPoured = true
      continue
    }
    for (const [id, shape] of geometry) {
      put(board.poured, id, shape)
      const [, layer, net, outer, holes] = shape as [string, number, string, string, string[]]
      if ([1, 2].includes(layer) && !holes.length && typeof settings.fineness === 'number' && settings.fineness > 0) {
        pouredContours.push({ id, ownerId, net, layer, contourNm: JSON.parse(outer) as number[][], edgeWidthNm: nm(settings.fineness) })
      }
    }
  }
  return { saved: board, unsupportedVias, unsupportedNpth, unsupportedPoured, solidTopPolygons, pouredContours, componentDevices, componentFootprints,
    ...(readPhysical && { layerDefinitions, layerProperties, viaPadstacks, savedArcCount, unsupportedOutline }),
    bottomRectPads, bottomOvalPads, embeddedTracks: embeddedTracks.sort((a, b) => a.id.localeCompare(b.id)),
    footprintFills: footprintFills.sort((a, b) => a.id.localeCompare(b.id)),
    unsupportedFootprintCopper: [...componentFootprints.values()].some(id => typeof id === 'string' && footprintsWithUnsupportedCopper.has(id)) }
}

function observedPours(pours: unknown, poured: Row[], into: Comparable['poured']) {
  const definitions = pours as { status?: unknown; value?: unknown } | undefined
  const parents = new Map<string, unknown>()
  if (definitions?.status === 'observed' && Array.isArray(definitions.value)) {
    for (const value of definitions.value) {
      const parent = record(value)
      put(parents, parent.PrimitiveId, parent)
    }
  }
  return poured.every(row => {
    const parentId = text(row.PourPrimitiveId)
    const parent = parents.get(parentId) as Row | undefined
    return parent?.PourFillMethod === 'solid' && parent.Layer === row.Layer && parent.Net === row.Net &&
      materializedPour(row.paths, parentId, row.Layer, row.Net, false, into)
  })
}

export function matchRepouredContours(baseline: PouredContour[], objects: { pours: unknown; poured: unknown }) {
  const poured = objects.poured as { status?: unknown; value?: unknown } | undefined
  const current = new Map<string, unknown>()
  const key = ({ ownerId, layer, net, contourNm }: PouredContour) => JSON.stringify([ownerId, layer, net, JSON.stringify(contourNm), []])
  const previous = new Map(baseline.map(contour => [key(contour), contour]))
  if (!baseline.length || previous.size !== baseline.length || poured?.status !== 'observed' || !Array.isArray(poured.value) ||
      !observedPours(objects.pours, poured.value.map(record), current) || current.size !== baseline.length) {
    throw new Error('重铺前后的已核验铜岛无法一一对应。')
  }
  const contours: PouredContour[] = []
  const ids = new Map<string, string>()
  for (const [id, shape] of current) {
    const existing = previous.get(JSON.stringify(shape))
    // Do not accept ID reuse across islands as identity evidence.
    if (!existing || baseline.some(contour => contour.id === id && contour !== existing)) throw new Error('重铺改变了已核验的铜岛轮廓或归属。')
    previous.delete(JSON.stringify(shape))
    contours.push({ ...existing, id })
    ids.set(id, existing.id)
  }
  return { contours: contours.sort((a, b) => a.id.localeCompare(b.id)), ids }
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

async function readSavedPcbBaseline<T>(projectPath: string, target: Target, capture: (parsed: ReturnType<typeof parseSavedBoard>) => Promise<T>, checkTopPolygons: boolean,
  signal?: AbortSignal, readPhysical = false) {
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
  const parsed = parseSavedBoard(new TextDecoder('utf-8', { fatal: true }).decode(bytes), target.pcbUuid, title, boardId, checkTopPolygons, readPhysical)
  const observation = await capture(parsed)
  signal?.throwIfAborted()
  if (!(await fileBytes(path, limit)).equals(bytes) || !(await fileBytes(projectPath, 4 * 1024 * 1024)).equals(manifest)) {
    throw new Error('保存文件或工程清单在采集期间变化，请重新核对。')
  }
  const manifestRevision = createHash('sha256').update(manifest).digest('hex')
  const boardRevision = createHash('sha256').update(bytes).digest('hex')
  const sourceRevision = createHash('sha256').update(JSON.stringify([target.projectUuid, target.pcbUuid, manifestRevision, boardRevision])).digest('hex')
  return { observation, title, boardName, sourceRevision, manifestRevision, boardRevision, manifest, bytes, ...parsed }
}

/** Bind a native export to one unrotated, persisted PCB placement and exact input bytes. */
export async function withSavedPcbExport<T>(manifest: string, target: Target, designator: string,
  capture: (placement: { instanceId: string; xNm: number; yNm: number }) => Promise<T>, signal?: AbortSignal) {
  const { observation, title, manifestRevision, boardRevision, manifest: manifestBytes, bytes } =
    await readSavedPcbBaseline(manifest, target, async ({ saved }) => {
      const placements = [...saved.components].flatMap(([instanceId, value]) => {
        const [name, [, xNm, yNm, rotation]] = value as [string | null, [number, number, number, number]]
        return name === designator ? [{ instanceId, xNm, yNm, rotation }] : []
      })
      if (placements.length !== 1 || placements[0]!.rotation !== 0) throw new Error('保存版 PCB 未唯一包含指定的零旋转器件。')
      const { instanceId, xNm, yNm } = placements[0]!
      return capture({ instanceId, xNm, yNm })
    }, false, signal)
  return { observation, manifestBytes, pcbBytes: bytes, pcbFileName: `${title}.epcb2`, manifestRevision, boardRevision }
}

/** A distinct, read-only SI/PI observation from the folder project. It is not a canvas snapshot. */
export async function readSavedPcbAnalysis(manifest: string, pcbUuid: string, boundProject?: string, signal?: AbortSignal,
  includeReferencePours = false) {
  const projectPath = await realpath(manifest)
  const projectUuid = createHash('sha256').update(dirname(projectPath)).digest('hex')
  if (boundProject && projectUuid !== boundProject) throw new Error('保存版 PCB 路径不属于当前绑定的嘉立创文件夹工程。')
  const target = { projectUuid, pcbUuid }
  const data = await readSavedPcbBaseline(projectPath, target, async () => undefined, false, signal, true)
  const isCopper = (row: Row | undefined) => row?.use === true && ['TOP', 'BOTTOM', 'SIGNAL', 'PLANE'].includes(String(row.layerType))
  const enabledCopperLayerIds = [...(data.layerDefinitions ?? [])].filter(([, row]) => isCopper(row)).map(([id]) => id)
  const layers = [...(data.layerProperties ?? [])].map(([layerId, physical]) => {
    const definition = data.layerDefinitions?.get(layerId)
    const layerType = definition?.layerType
    const kind = layerType === 'SUBSTRATE' ? 'dielectric'
      : isCopper(definition) ? 'copper' : 'other'
    if (!definition || definition.layerId !== layerId || typeof layerType !== 'string') throw new Error('保存版物理层无可核验的层定义。')
    return { ...physical, kind, layerId, layerType, layerName: definition.layerName }
  })
  const mil = (value: number) => value / 25_400
  const observed = (value: unknown) => ({ status: 'observed', value })
  const unknown = { status: 'unavailable', reason: 'outside saved-file SI/PI projection' }
  const lines = [...data.saved.lines].map(([PrimitiveId, value]) => {
    const [Layer, Net, LineWidth, [sx, sy], [ex, ey]] = value as [number, string, number, [number, number], [number, number]]
    return { PrimitiveId, Layer, Net, LineWidth: mil(LineWidth), StartX: mil(sx), StartY: mil(sy), EndX: mil(ex), EndY: mil(ey) }
  })
  const polylines = [...data.saved.polylines].map(([PrimitiveId, value]) => {
    const [Layer, Net, LineWidth, [x, y, ...tail]] = value as [number, string, number, number[]]
    return { PrimitiveId, Layer, Net, LineWidth: mil(LineWidth), path: [mil(x!), mil(y!), 'L', ...tail.map(mil)] }
  })
  const vias = [...data.saved.vias].map(([PrimitiveId, value]) => {
    const [Net, x, y, hole, outer] = value as [string, number, number, number, number]
    return { PrimitiveId, Net, X: mil(x), Y: mil(y), HoleDiameter: mil(hole), Diameter: mil(outer), ViaType: 0 }
  })
  const referencePours = includeReferencePours && !data.unsupportedPoured ? [...data.saved.poured].map(([id, value]) => {
    const [ownerId, layer, net, outer, holes] = value as [string, number, string, string, string[]]
    return { id, ownerId, layer, net, contourNm: JSON.parse(outer) as number[][],
      holesNm: holes.map(hole => JSON.parse(hole) as number[][]) }
  }) : null
  return { manifestRevision: data.manifestRevision, boardRevision: data.boardRevision, sourceRevision: data.sourceRevision,
    observation: { schemaVersion: 1, source: 'saved', units: 'mil', target, pcbName: data.title, boardName: data.boardName,
      stackup: layers.length ? observed({ layers, unit: 'mil', enabledCopperLayerIds }) : unknown,
      ...(includeReferencePours && { referencePours, viaPadstacks: data.viaPadstacks }),
      objects: { lines: observed(lines), polylines: data.unsupportedOutline ? unknown : observed(polylines), vias: data.unsupportedVias ? unknown : observed(vias),
        arcs: data.savedArcCount ? unknown : observed([]), pads: unknown, components: unknown, regions: unknown,
        fills: unknown, pours: unknown, poured: unknown },
      limits: ['saved-file only; canvas, draft, manufactured copper and DRC not checked',
        ...(data.savedArcCount ? ['saved arcs not projected'] : []), ...(data.unsupportedOutline ? ['saved outline uses unsupported path primitives'] : []),
        ...(data.unsupportedVias ? ['saved vias include unsupported stack geometry'] : [])] },
  }
}

export async function compareSavedPcb(projectPath: string, target: Target, capture: () => Promise<unknown>, signal?: AbortSignal,
  checkTopPolygons = false, checkPouredCopper = false, placement?: PlacementIdentityTarget) {
  const { observation, title, boardName, sourceRevision, manifestRevision, boardRevision, saved,
    unsupportedVias, unsupportedNpth, unsupportedPoured, solidTopPolygons, pouredContours, componentDevices, componentFootprints,
    bottomRectPads, bottomOvalPads, embeddedTracks, footprintFills, unsupportedFootprintCopper } =
    await readSavedPcbBaseline(projectPath, target, capture, checkTopPolygons, signal)
  const live = record(observation)
  const identity = record(live.target)
  if (live.source !== 'live' || live.schemaVersion !== 1 || live.units !== 'mil' || identity.projectUuid !== target.projectUuid ||
      identity.pcbUuid !== target.pcbUuid || live.pcbName !== title || live.boardName !== boardName) {
    throw new Error('活动 PCB 与保存文件的目标或板名不一致。')
  }
  const objects = record(live.objects)
  const unobserved: Category[] = []
  const rows = (kind: Exclude<Category, 'throughPads' | 'platedSlots' | 'nonPlatedHoles'>): Row[] => {
    const category = objects[kind] as { status?: unknown; value?: unknown } | undefined
    if (category?.status === 'observed' && Array.isArray(category.value)) return category.value.map(record)
    unobserved.push(kind)
    return []
  }
  const actual = maps()
  const padRows = rows('pads')
  if (unsupportedNpth || unobserved.includes('pads')) unobserved.push('nonPlatedHoles')
  const owned = new Map<string, Row>()
  const topPolygonContours: { id: string; contourNm: number[][] }[] = []
  const topOwners = new Set<string>()
  const slotOwners = new Set<string>()
  const liveFootprintIds = new Map<unknown, unknown>()
  const components = rows('components')
  for (const row of components) {
    put(actual.components, row.PrimitiveId, [row.Designator, [integer(row.Layer), nm(row.X), nm(row.Y), angle(row.Rotation)]])
    if (Object.hasOwn(row, 'Footprint')) liveFootprintIds.set(row.PrimitiveId, (row.Footprint as Row | undefined)?.uuid)
    if (angle(row.Rotation) % 90_000_000 === 0) {
      if (row.Layer === 1) topOwners.add(text(row.PrimitiveId))
      if (row.Layer === 1 || row.Layer === 2) slotOwners.add(text(row.PrimitiveId))
    }
    if (!Array.isArray(row.pads)) {
      if (!unobserved.includes('pads')) unobserved.push('pads')
      continue
    }
    for (const pad of row.pads.map(record)) {
      if (pad.ParentComponentPrimitiveId !== row.PrimitiveId || owned.has(text(pad.PrimitiveId))) throw new Error('活动焊盘归属存在歧义。')
      owned.set(text(pad.PrimitiveId), pad)
    }
  }
  let placementIdentity
  if (placement) {
    const matches = components.filter(row => row.Layer === placement.layer && nm(row.X) === nm(placement.x) &&
      nm(row.Y) === nm(placement.y) && angle(row.Rotation) === angle(placement.rotation ?? 0))
    if (matches.length !== 1) throw new Error('请求位置没有唯一可核对的 PCB 器件，保持写入暂停。')
    const row = matches[0]!
    const id = text(row.PrimitiveId)
    const device = record(row.Component), footprint = record(row.Footprint)
    // In an embedded project library the canvas may return the DeviceName object instead of its UUID string.
    const deviceUuid = typeof device.uuid === 'string' ? device.uuid : record(device.uuid).uuid
    const savedDevices = componentDevices.get(id)
    if (deviceUuid !== placement.deviceUuid || device.libraryUuid !== placement.libraryUuid || savedDevices?.length !== 1 ||
        savedDevices[0] !== placement.deviceUuid || typeof footprint.uuid !== 'string' || !footprint.uuid || componentFootprints.get(id) !== footprint.uuid) {
      throw new Error('器件或封装身份无法与保存版及原请求核对，保持写入暂停。')
    }
    placementIdentity = { type: 'placeComponent' as const, id, ref: row.Designator === null ? null : text(row.Designator),
      x: row.X as number, y: row.Y as number, rotation: row.Rotation as number, layer: placement.layer,
      deviceUuid: placement.deviceUuid, libraryUuid: placement.libraryUuid, footprintUuid: footprint.uuid }
  }
  for (const row of padRows) {
    const pad = owned.get(text(row.PrimitiveId))
    if (!pad && row.ParentComponentPrimitiveId === null) {
      const hole = canvasNonPlatedHole(row)
      if (hole) {
        put(actual.nonPlatedHoles, row.PrimitiveId, hole)
        continue
      }
      if (saved.nonPlatedHoles.has(text(row.PrimitiveId))) continue // Report the absent supported geometry below.
    }
    if (!pad || pad.PadNumber !== row.PadNumber || net(pad.Net) !== net(row.Net)) {
      if (!unobserved.includes('pads')) unobserved.push('pads')
      continue
    }
    put(actual.pads, row.PrimitiveId, [pad.ParentComponentPrimitiveId, text(row.PadNumber), net(row.Net)])
    if ([pad, row].some(item => item.Layer === 12 && item.Metallization === false) || saved.nonPlatedHoles.has(text(row.PrimitiveId))) {
      const owner = text(pad.ParentComponentPrimitiveId)
      const local = slotOwners.has(owner) ? canvasNonPlatedHole(pad, owner) : undefined
      const global = row.ParentComponentPrimitiveId === null || row.ParentComponentPrimitiveId === owner ? canvasNonPlatedHole(row, owner) : undefined
      if (local && JSON.stringify(local) === JSON.stringify(global)) put(actual.nonPlatedHoles, row.PrimitiveId, local)
      else if (!saved.nonPlatedHoles.has(text(row.PrimitiveId)) && !unobserved.includes('nonPlatedHoles')) unobserved.push('nonPlatedHoles')
    }
    if (checkTopPolygons && solidTopPolygons.has(text(row.PrimitiveId))) {
      const contourNm = solidTopPolygons.get(text(row.PrimitiveId))!
      const canvas = (item: Row) => item.Layer === 1 && Array.isArray(item.SpecialPad) && item.SpecialPad.length === 0 &&
        Array.isArray(item.Pad) && item.Pad.length === 2 && item.Pad[0] === 'POLYGON'
        ? polygonContour(item.Pad[1], (x, y) => [x, y]) : undefined
      if ([pad, row].every(item => JSON.stringify(canvas(item)) === JSON.stringify(contourNm))) {
        topPolygonContours.push({ id: text(row.PrimitiveId), contourNm })
      }
    }
    if (topOwners.has(text(pad.ParentComponentPrimitiveId))) {
      const geometry = canvasThroughPad(pad)
      const globalGeometry = canvasThroughPad(row)
      const kind = (item: Row): 'platedSlots' | 'throughPads' => Array.isArray(item.Hole) && item.Hole[0] === 'SLOT' ? 'platedSlots' : 'throughPads'
      const expected = kind(pad), reported = kind(row)
      if (JSON.stringify(geometry) !== JSON.stringify(globalGeometry) || expected !== reported) {
        for (const key of [expected, reported]) if (!unobserved.includes(key)) unobserved.push(key)
      } else if (geometry) put(actual[expected], row.PrimitiveId, geometry)
    }
  }
  if (owned.size !== actual.pads.size && !unobserved.includes('pads')) unobserved.push('pads')
  for (const key of ['throughPads', 'platedSlots'] as const) {
    if (saved[key].size && unobserved.includes('pads') && !unobserved.includes(key)) unobserved.push(key)
  }
  for (const row of rows('lines')) put(actual.lines, row.PrimitiveId, trace(row.Layer, row.Net, row.LineWidth, row.StartX, row.StartY, row.EndX, row.EndY))
  for (const row of rows('polylines')) {
    if (integer(row.Layer) === 11) put(actual.polylines, row.PrimitiveId, polyline(row.Layer, row.Net, row.LineWidth, row.path))
  }
  if (saved.poured.size || unsupportedPoured || objects.poured !== undefined) {
    const matched = observedPours(objects.pours, rows('poured'), actual.poured)
    if ((!matched || unsupportedPoured) && !unobserved.includes('poured')) unobserved.push('poured')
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
  const nonPlatedSlots: NonPlatedSlot[] = []
  for (const [id, value] of saved.nonPlatedHoles) {
    if (Array.isArray(value)) continue // Round openings use the existing tuple representation.
    const { startNm, endNm, widthNm, ownerId } = value as SlotRecord
    nonPlatedSlots.push({ id, startNm, endNm, widthNm, ...(ownerId ? { ownerId } : {}) })
  }
  nonPlatedSlots.sort((a, b) => a.id.localeCompare(b.id))
  const globalPads = new Map(padRows.map(row => [row.PrimitiveId, row]))
  const matchesBottomPad = (expected: BottomSmdPad) => {
    const matches = (row: Row | undefined) => {
      if (!row || row.Layer !== 2 || row.Net !== expected.net || row.Hole !== null || !Array.isArray(row.SpecialPad) || row.SpecialPad.length ||
          !Array.isArray(row.Pad)) return false
      const shape = row.Pad
      if ('kind' in expected ? shape.length !== 3 || shape[0] !== 'OVAL' || shape[1] === shape[2]
        : shape.length !== 4 || shape[0] !== 'RECT' || shape[3] !== 0) return false
      const geometry = orthogonalSmd(row.X, row.Y, shape[1], shape[2], angle(row.Rotation))
      // The renderer reports nominal pad centers and widths rounded to 0.1 mil.
      return geometry && (['centerNm', 'sizeNm'] as const).every(key => geometry[key].every((value, i) =>
        Math.abs(value - expected[key][i]!) <= 1_270))
    }
    const local = owned.get(expected.id), global = globalPads.get(expected.id)
    return local?.ParentComponentPrimitiveId === expected.ownerId &&
      (global?.ParentComponentPrimitiveId === null || global?.ParentComponentPrimitiveId === expected.ownerId) && matches(local) && matches(global)
  }
  const checkedBottomRects = bottomRectPads.filter(matchesBottomPad)
  const checkedBottomOvals = bottomOvalPads.filter(matchesBottomPad)
  const checkedBottom = new Set<BottomSmdPad>([...checkedBottomRects, ...checkedBottomOvals])
  for (const pad of [...bottomRectPads, ...bottomOvalPads]) if (!checkedBottom.has(pad)) {
    differences.push({ category: 'pads', id: pad.id, status: 'changed' })
  }
  const footprintMatches = (track: FootprintTrack) => !liveFootprintIds.has(track.ownerId) || liveFootprintIds.get(track.ownerId) === track.footprintUuid
  const checkedTracks = embeddedTracks.filter(track => footprintMatches(track) &&
    actual.lines.has(track.id) && JSON.stringify(actual.lines.get(track.id)) === JSON.stringify(saved.lines.get(track.id)))
  for (const ownerId of new Set(embeddedTracks.filter(track => !footprintMatches(track)).map(track => track.ownerId))) {
    differences.push({ category: 'components', id: ownerId, status: 'changed' })
  }
  signal?.throwIfAborted()
  return { target, pcbName: title, boardName, draftState: live.draftState, sourceRevision, manifestRevision, boardRevision,
    ...(nonPlatedSlots.length ? { nonPlatedSlots } : {}),
    ...(bottomRectPads.length ? { bottomRectPads: checkedBottomRects } : {}),
    ...(bottomOvalPads.length ? { bottomOvalPads: checkedBottomOvals } : {}),
    ...(embeddedTracks.length ? { embeddedTracks: checkedTracks } : {}),
    ...(footprintFills.length ? { footprintFills } : {}),
    ...(unsupportedFootprintCopper ? { unsupportedFootprintCopper: true } : {}),
    ...(placementIdentity ? { placementIdentity } : {}),
    ...(checkTopPolygons ? { topPolygonContours } : {}),
    ...(checkPouredCopper ? { pouredContours } : {}),
    parity: differences.length ? 'different' : unobserved.length ? 'unknown' : 'matched',
    checked: Object.fromEntries(observedKeys.filter(kind => !unobserved.includes(kind) &&
      (!optionalGeometry.has(kind) || saved[kind].size || actual[kind].size)).map(kind => [kind, { saved: saved[kind].size, canvas: actual[kind].size }])),
    unobserved, differenceCount: differences.length, differences: differences.slice(0, 30),
    limits: ['padNetsAndSupportedDrilledPadGeometryOnly', 'padCanvasCopperAndCentersAtTenthMil', 'straightLinesOnly',
      'boardOutlinePolylinesOnly', 'plainThroughViaGeometryOnly', 'nativeDrcNotRun', 'notWriteAuthorization'] }
}
