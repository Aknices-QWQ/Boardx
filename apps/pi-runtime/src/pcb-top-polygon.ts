// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { inflateRawSync } from 'node:zlib'
import { digest } from './design-store.js'
import { invokeEasyedaCli } from './easyeda-cli.js'
import type { PcbInspectTarget } from './pcb-inspect.js'
import { rectangleBounds, type BottomSmdPad, type FootprintFill, type FootprintTrack, type NonPlatedSlot, type PouredContour } from './pcb-saved-source.js'

const maxArchive = 2 * 1024 * 1024
const maxLocalArchive = 8 * 1024 * 1024
// A flash origin and its macro vertices are each quantized on the 10 nm export grid.
const exportToleranceNm = 20
const members = ['Gerber_TopLayer.GTL', 'Gerber_BottomLayer.GBL', 'Drill_PTH_Through.DRL', 'Drill_NPTH_Through.DRL'] as const
type Point = number[]
type Box = [number, number, number, number]
type Contour = { id: string; contourNm: number[][] }
export type TopPolygonEvidence = { boardRevision: string; manifestRevision: string; exportDigest: string; padIds: string[] }
export type PouredCopperEvidence = { boardRevision: string; manifestRevision: string; exportDigest: string;
  islands: { id: string; edgeWidthNm: number }[] }

export async function exportPcbManufacturingArchive(target: PcbInspectTarget, invoke = invokeEasyedaCli) {
  const encoded = await invoke<string>(`
const t=${JSON.stringify(target)};
async function guard(){const d=await eda.dmt_SelectControl.getCurrentDocumentInfo();if(d?.uuid!==t.pcbUuid||d.parentProjectUuid!==t.projectUuid)throw Error('制造核对目标已变化。');}
await guard();
const file=await eda.pcb_ManufactureData.getGerberFile('Boardx-local-pcb-evidence');
if(!file || file.size>${maxArchive})throw Error('制造核对包不可用或超出大小限制。');
const data=new Uint8Array(await file.arrayBuffer());
await guard();
let bytes=''; for(let i=0;i<data.length;i+=8192)bytes+=String.fromCharCode(...data.subarray(i,i+8192));
return btoa(bytes);`, { projectUuid: target.projectUuid, documentId: target.pcbUuid }, { verifiesProject: true, uniqueProjectSession: true, timeoutMs: 65_000 })
  if (typeof encoded !== 'string' || encoded.length > Math.ceil(maxArchive / 3) * 4) throw new Error('制造核对包无效。')
  return Buffer.from(encoded, 'base64')
}

function unzipEvidence(archive: Buffer, requested: readonly string[] = members) {
  const invalid = () => new Error('无法核对嘉立创制造包的 ZIP 目录。')
  if (archive.length < 22 || archive.length > maxLocalArchive) throw invalid()
  const end = archive.length - 22
  if (archive.readUInt32LE(end) !== 0x06054b50 || archive.readUInt32LE(end + 4) !== 0 || archive.readUInt16LE(end + 20) !== 0) throw invalid()
  const count = archive.readUInt16LE(end + 10)
  let cursor = archive.readUInt32LE(end + 16)
  if (count > 128 || archive.readUInt16LE(end + 8) !== count || cursor + archive.readUInt32LE(end + 12) !== end) throw invalid()
  const directoryStart = cursor
  const found = new Map<string, string>()
  let expanded = 0
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || archive.readUInt32LE(cursor) !== 0x02014b50) throw invalid()
    const nameEnd = cursor + 46 + archive.readUInt16LE(cursor + 28)
    const next = nameEnd + archive.readUInt16LE(cursor + 30) + archive.readUInt16LE(cursor + 32)
    if (next > end) throw invalid()
    const name = archive.toString('utf8', cursor + 46, nameEnd)
    if (requested.includes(name)) {
      const size = archive.readUInt32LE(cursor + 24), packed = archive.readUInt32LE(cursor + 20)
      const method = archive.readUInt16LE(cursor + 10), entry = archive.readUInt32LE(cursor + 42)
      expanded += size
      if (found.has(name) || size > maxArchive || expanded > 8 * maxArchive || (method !== 0 && method !== 8) ||
          (archive.readUInt16LE(cursor + 8) & 1) !== 0 || entry + 30 > directoryStart || archive.readUInt32LE(entry) !== 0x04034b50) throw invalid()
      const dataAt = entry + 30 + archive.readUInt16LE(entry + 26) + archive.readUInt16LE(entry + 28)
      if (dataAt + packed > directoryStart) throw invalid()
      const bytes = archive.subarray(dataAt, dataAt + packed)
      const data = method === 8 ? inflateRawSync(bytes, { maxOutputLength: maxArchive }) : bytes
      if (data.length !== size) throw invalid()
      found.set(name, new TextDecoder('utf-8', { fatal: true }).decode(data))
    }
    cursor = next
  }
  if (cursor !== end || found.size !== requested.length) throw invalid()
  return requested.map(name => found.get(name)!)
}

const decimal = '-?\\d{1,5}(?:\\.\\d{1,8})?'
const drillPoint = `X(${decimal})Y(${decimal})`
const roundNm = (mm: string) => Math.round(Number(mm) * 1_000_000)
const box = (points: Point[], rx = 0, ry = rx): Box => [Math.min(...points.map(p => p[0]!)) - rx,
  Math.min(...points.map(p => p[1]!)) - ry, Math.max(...points.map(p => p[0]!)) + rx, Math.max(...points.map(p => p[1]!)) + ry]
const touches = (a: Box, b: Box) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3]
const close = (a: Point, b: Point) => a.every((coordinate, i) => Math.abs(coordinate - b[i]!) <= exportToleranceNm)

function drillCuts(source: string, plating: string) {
  const lines = source.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (lines[0] !== `;TYPE=${plating}` || lines.at(-1) !== 'M30') throw new Error('钻孔制造格式无法核验。')
  const diameters = new Map<string, number>()
  const results: { points: Point[]; widthNm: number }[] = []
  let widthNm: number | undefined
  let header = 0
  for (const line of lines.slice(0, -1)) {
    if (line.startsWith(';')) continue
    if (line === ['M48', 'METRIC,LZ,0000.00000', '%', 'G05', 'G90'][header]) { header++; continue }
    const definition = /^T(\d{2})C(\d{1,3}\.\d{1,5})$/.exec(line)
    if (header === 2 && definition && !diameters.has(definition[1]!) && Number(definition[2]) > 0) {
      diameters.set(definition[1]!, roundNm(definition[2]!)); continue
    }
    const tool = /^T(\d{2})$/.exec(line)
    if (header === 5 && tool && diameters.has(tool[1]!)) { widthNm = diameters.get(tool[1]!); continue }
    const cut = new RegExp(`^${drillPoint}(?:G85${drillPoint})?$`).exec(line)
    if (header !== 5 || widthNm === undefined || !cut) throw new Error('钻孔制造指令无法核验。')
    const points = [[roundNm(cut[1]!), roundNm(cut[2]!)]]
    if (cut[3]) points.push([roundNm(cut[3]), roundNm(cut[4]!)])
    results.push({ points, widthNm })
  }
  if (header !== 5) throw new Error('缺少可核对的钻孔制造文件。')
  return results
}

const drillBox = ({ points, widthNm }: ReturnType<typeof drillCuts>[number]) => box(points, Math.ceil(widthNm / 2) + exportToleranceNm)

function drillBounds(source: string, plating: string) {
  return drillCuts(source, plating).map(drillBox)
}

export function confirmNonPlatedSlots(archive: Buffer, slots: NonPlatedSlot[]) {
  const [, , pth, npth] = unzipEvidence(archive)
  const plated = drillBounds(pth!, 'PLATED')
  const unplated = drillCuts(npth!, 'NON_PLATED')
  const used = new Set<number>()
  const verified = slots.map(slot => {
    const points = [slot.startNm, slot.endNm]
    const matches = unplated.flatMap((cut, i) => cut.points.length === 2 && Math.abs(cut.widthNm - slot.widthNm) <= exportToleranceNm &&
      (close(points[0]!, cut.points[0]!) && close(points[1]!, cut.points[1]!) ||
       close(points[0]!, cut.points[1]!) && close(points[1]!, cut.points[0]!)) ? [i] : [])
    if (matches.length !== 1 || used.has(matches[0]!) || plated.some(bounds => touches(bounds, drillBox({ points, widthNm: slot.widthNm })))) {
      throw new Error(`制造钻孔文件无法独立核验非镀槽孔：${slot.id}。`)
    }
    used.add(matches[0]!)
    return slot
  })
  return { exportDigest: digest(archive), slots: verified }
}

type RoundFlash = { centerNm: Point; diameterNm: number }
type CopperOperation = { bounds: Box; contourNm?: Point[]; clear?: boolean; roundFlash?: RoundFlash;
  stroke?: { pointsNm: Point[]; widthNm: number } }

function copperEvidence(source: string, allowClearRegions = false) {
  type Aperture = { polygon?: Point[]; flash?: { shape: 'R' | 'O'; sizeNm: Point }; circleNm?: number; rx: number; ry: number }
  const macros = new Map<string, Point[]>()
  const apertures = new Map<string, Aperture>()
  const flashes: Point[][] = [], operations: CopperOperation[] = []
  const smdFlashes: { centerNm: Point; sizeNm: Point; shape: 'R' | 'O' }[] = []
  const roundFlashes: RoundFlash[] = []
  const tracks: { pointsNm: Point[]; widthNm: number }[] = []
  const regions: Point[][] = []
  let region: Point[] | undefined
  let selected: Aperture | undefined
  let format = false, metric = false, clear = false, last: Point | undefined
  const lines = source.trim().split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('G04'))
  if (lines.pop() !== 'M02*') throw new Error('缺少制造铜层文件结束标记。')
  for (const line of lines) {
    if (line === '%FSLAX45Y45*%' && !format) { format = true; continue }
    if (line === '%MOMM*%' && format && !metric) { metric = true; continue }
    if (!metric) throw new Error('制造铜层单位或精度不受支持。')
    if (region) {
      if (line === 'G37*' && region.length >= 4 && String(region.pop()) === String(region[0])) {
        if (!clear) regions.push(region)
        operations.push({ bounds: box(region, exportToleranceNm), contourNm: region, clear })
        region = undefined
        last = undefined
        continue
      }
      const point = /^G01X(-?\d{1,9})Y(-?\d{1,9})D0([12])\*$/.exec(line)
      if (!point || region.length > 256 || (point[3] === '2') !== !region.length) throw new Error('制造铜层实心区域无法核验。')
      region.push([Number(point[1]) * 10, Number(point[2]) * 10])
      continue
    }
    if (line === 'G36*') { region = []; continue }
    if (line === '%LPD*%' || allowClearRegions && line === '%LPC*%') { clear = line === '%LPC*%'; continue }
    if (line === 'G75*') continue
    const macro = /^%AM(PolygonMacro\d+)\*4,1,(\d+),([^*]+)\*%$/.exec(line)
    if (macro) {
      const coordinates = macro[3]!.split(',')
      const size = Number(macro[2])
      if (macros.has(macro[1]!) || size < 3 || size > 256 || coordinates.length !== 2 * (size + 1) + 1 || coordinates.pop() !== '0' ||
          !coordinates.every(v => new RegExp(`^${decimal}$`).test(v))) throw new Error('制造铜形宏无法核验。')
      const points: Point[] = []
      for (let i = 0; i < coordinates.length; i += 2) points.push([roundNm(coordinates[i]!), roundNm(coordinates[i + 1]!)])
      if (String(points.pop()) !== String(points[0])) throw new Error('制造铜形轮廓未闭合。')
      macros.set(macro[1]!, points); continue
    }
    const aperture = /^%ADD(\d+)(PolygonMacro\d+|[CRO])(?:,([\d.]+)(?:X([\d.]+))?)?\*%$/.exec(line)
    if (aperture && !apertures.has(aperture[1]!)) {
      const polygon = macros.get(aperture[2]!)
      const width = Number(aperture[3]), height = Number(aperture[4] ?? aperture[3])
      if (polygon && !aperture[3]) { apertures.set(aperture[1]!, { polygon, rx: 0, ry: 0 }); continue }
      if (/^[CRO]$/.test(aperture[2]!) && (aperture[2] === 'C' ? !aperture[4] : !!aperture[4]) &&
          [width, height].every(size => Number.isFinite(size) && size > 0)) {
        apertures.set(aperture[1]!, { rx: Math.ceil(width * 500_000), ry: Math.ceil(height * 500_000),
          ...(aperture[2] === 'C' ? { circleNm: roundNm(aperture[3]!) } : {}),
          ...(aperture[2] === 'R' || aperture[2] === 'O' ? { flash: { shape: aperture[2], sizeNm: [roundNm(aperture[3]!), roundNm(aperture[4]!)] } } : {}) }); continue
      }
    }
    const choose = /^G54D(\d+)\*$/.exec(line)
    if (choose && apertures.has(choose[1]!)) { selected = apertures.get(choose[1]!); last = undefined; continue }
    const move = /^G01X(-?\d{1,9})Y(-?\d{1,9})D0([123])\*$/.exec(line)
    if (!move || !selected || clear) throw new Error('制造铜层指令超出可核验范围。')
    const point = [Number(move[1]) * 10, Number(move[2]) * 10]
    if (move[3] === '3' && selected.polygon) {
      const polygon = selected.polygon.map(([x, y]) => [x! + point[0]!, y! + point[1]!])
      flashes.push(polygon); operations.push({ bounds: box(polygon, exportToleranceNm) })
    } else if (move[3] === '3') {
      if (selected.flash) smdFlashes.push({ centerNm: point, ...selected.flash })
      const roundFlash = selected.circleNm ? { centerNm: point, diameterNm: selected.circleNm } : undefined
      if (roundFlash) roundFlashes.push(roundFlash)
      operations.push({ bounds: box([point], selected.rx + exportToleranceNm, selected.ry + exportToleranceNm), roundFlash })
    } else if (move[3] === '1') {
      if (!last || selected.polygon) throw new Error('制造铜层线段无法核验。')
      const stroke = selected.circleNm ? { pointsNm: [last, point], widthNm: selected.circleNm } : undefined
      if (stroke) tracks.push(stroke)
      operations.push({ bounds: box([last, point], selected.rx + exportToleranceNm, selected.ry + exportToleranceNm), stroke })
    }
    last = point
  }
  if (!metric || region) throw new Error('制造铜层单位、精度或区域结束标记不受支持。')
  return { flashes, bounds: operations.map(op => op.bounds), operations, smdFlashes, roundFlashes, tracks, regions }
}

type ViaArtworkTarget = { id: string; centerNm: Point; holeNm: number; landNm: number }
type LaunchArtworkTarget = { id: string; layer: number; pointsNm: [Point, Point]; widthNm: number }

function matchesStroke(a: { pointsNm: Point[]; widthNm: number }, b: { pointsNm: Point[]; widthNm: number }) {
  const [p, q] = a.pointsNm as [Point, Point], [u, v] = b.pointsNm as [Point, Point]
  return Math.abs(a.widthNm - b.widthNm) <= exportToleranceNm && (close(p, u) && close(q, v) || close(p, v) && close(q, u))
}

function matchingPlatedVia(via: ViaArtworkTarget, plated: ReturnType<typeof drillCuts>, nonPlated: Box[]) {
  const viaBounds = box([via.centerNm], via.holeNm / 2 + exportToleranceNm)
  const hits = plated.filter(cut => touches(drillBox(cut), viaBounds))
  const hit = hits[0]
  if (hits.length !== 1 || !hit || hit.points.length !== 1 || !close(hit.points[0]!, via.centerNm) ||
      Math.abs(hit.widthNm - via.holeNm) > exportToleranceNm || nonPlated.some(bounds => touches(bounds, viaBounds))) {
    throw new Error(`制造包无法核验通孔 ${via.id}：没有唯一且尺寸一致的镀通圆孔。`)
  }
  return hit
}

/** Local proof of an ordinary via's outer lands, plated hit and directly attached round strokes. */
export function confirmThroughViaArtwork(archive: Buffer, via: ViaArtworkTarget, traces: LaunchArtworkTarget[]) {
  const [top, bottom, pth, npth] = unzipEvidence(archive)
  const fault = (message: string) => new Error(`制造包无法核验通孔 ${via.id}：${message}。`)
  const selected = matchingPlatedVia(via, drillCuts(pth!, 'PLATED'), drillBounds(npth!, 'NON_PLATED'))
  const layers = [top!, bottom!].map((text, index) => {
    const layer = index + 1
    const { roundFlashes, tracks, regions } = copperEvidence(text)
    const flashes = roundFlashes.filter(flash => close(flash.centerNm, via.centerNm))
    const flash = flashes[0]
    if (flashes.length !== 1 || !flash || Math.abs(flash.diameterNm - via.landNm) > exportToleranceNm) {
      throw fault(`第 ${layer} 层没有唯一且尺寸一致的圆形闪绘`)
    }
    const launches = traces.filter(trace => trace.layer === layer)
    if (launches.some(trace => tracks.filter(stroke => matchesStroke(trace, stroke)).length !== 1)) {
      throw fault(`第 ${layer} 层的接入走线与保存版不一致`)
    }
    return { layer, artworkDigest: digest(Buffer.from(text)), flash, launches, darkRegionCount: regions.length }
  })
  return { exportDigest: digest(archive), platedDrillDigest: digest(Buffer.from(pth!)),
    nonPlatedDrillDigest: digest(Buffer.from(npth!)), platedHit: { centerNm: selected.points[0]!, diameterNm: selected.widthNm }, layers }
}

type ReferencePour = { id: string; ownerId: string; layer: number; net: string; contourNm: Point[]; holesNm: Point[][] }
type InnerCopperMember = { layer: number; name: string }
type ReturnVia = ViaArtworkTarget & { net: string; unusedInnerLayerIds: number[] }
type ReturnIsland = Pick<ReferencePour, 'layer' | 'id' | 'net'>

// A strict containment margin keeps equality/quantization from turning a copper edge into covered area.
const contains = (outer: Box, inner: Box) => inner[0] > outer[0] + exportToleranceNm && inner[1] > outer[1] + exportToleranceNm &&
  inner[2] < outer[2] - exportToleranceNm && inner[3] < outer[3] - exportToleranceNm

/** Check the supported local crop against outer artwork and the independently exported board edge. */
export function confirmViaOuterWindow(archive: Buffer, via: ViaArtworkTarget, traces: LaunchArtworkTarget[],
  outline: Contour, windowNm: Box) {
  const outlineMember = 'Gerber_BoardOutlineLayer.GKO'
  const [top, bottom, edge] = unzipEvidence(archive, [...members.slice(0, 2), outlineMember])
  const outlineBoundsNm = rectangleBounds(outline.contourNm) as Box | undefined
  if (!outlineBoundsNm || !contains(outlineBoundsNm, windowNm)) throw new Error('The audited window is outside the saved rectangular board outline.')
  const { operations, tracks } = copperEvidence(edge!)
  if (operations.length !== 4 || tracks.length !== 4 || outline.contourNm.some((p, i, points) => {
    const q = points[(i + 1) % points.length]!
    return tracks.filter(({ pointsNm: [a, b] }) => close(p, a!) && close(q, b!) || close(p, b!) && close(q, a!)).length !== 1
  })) throw new Error('The manufacturing outline must match the saved rectangle without cutouts.')
  for (const [i, text] of [top!, bottom!].entries()) {
    const local = copperEvidence(text).operations.filter(op => touches(op.bounds, windowNm))
    const trace = traces.find(row => row.layer === i + 1)
    if (!trace || local.length !== 2 ||
        local.filter(op => op.roundFlash && close(op.roundFlash.centerNm, via.centerNm) &&
          Math.abs(op.roundFlash.diameterNm - via.landNm) <= exportToleranceNm).length !== 1 ||
        local.filter(op => op.stroke && matchesStroke(trace, op.stroke)).length !== 1) {
      throw new Error(`Outer copper layer ${i + 1} has geometry in the window beyond the verified land and launch.`)
    }
  }
  return { outlineId: outline.id, outlineBoundsNm, artworkDigest: digest(Buffer.from(edge!)) }
}

function innerMemberNames(innerMembers: InnerCopperMember[]) {
  const names = innerMembers.map(member => member.name)
  if (!names.length || names.some(name => typeof name !== 'string' || !/^[A-Za-z0-9_. -]+\.(?:gbr|g\d+|g\dl)$/i.test(name) ||
        members.some(member => member.toLowerCase() === name.toLowerCase())) ||
      new Set(names.map(name => name.toLowerCase())).size !== names.length || new Set(innerMembers.map(row => row.layer)).size !== names.length) {
    throw new Error('制造包内层成员映射不唯一或无效。')
  }
  return names
}

/** Verify a rectangular plane with one clear rectangular opening and an optional concentric land.
 * The selected window must be free of all other inner artwork and other drilled objects. */
export function confirmViaReferenceArtwork(archive: Buffer, via: ViaArtworkTarget, plane: ReferencePour, windowNm: Box,
  innerMembers: InnerCopperMember[]) {
  const error = (reason: string) => new Error(`通孔 ${via.id} 内层制造回流几何无法核验：${reason}。`)
  const names = innerMemberNames(innerMembers)
  const copperBox = rectangleBounds(plane.contourNm) as Box | undefined
  const opening = plane.holesNm.length === 1 ? rectangleBounds(plane.holesNm[0]!) as Box | undefined : undefined
  const landBounds = box([via.centerNm], via.landNm / 2)
  if (!copperBox || !opening || windowNm.length !== 4 || !windowNm.every(Number.isSafeInteger) ||
      !contains(copperBox, windowNm) || !contains(windowNm, opening) || !contains(opening, landBounds)) {
    throw error('需要完整包住窗口、反焊盘及通孔的正交矩形铜面')
  }
  if (!innerMembers.some(row => row.layer === plane.layer)) throw error('未映射参考铜层')
  const [pth, npth, ...copper] = unzipEvidence(archive, [...members.slice(2), ...names])
  const others = drillCuts(pth!, 'PLATED').filter(cut => cut.points.length !== 1 || !close(cut.points[0]!, via.centerNm) ||
    Math.abs(cut.widthNm - via.holeNm) > exportToleranceNm)
  if ([...others, ...drillCuts(npth!, 'NON_PLATED')].some(cut => touches(windowNm, drillBox(cut)))) {
    throw error('窗口有其它钻孔或回流孔，不能作为单通孔')
  }
  const layers = innerMembers.map(({ layer, name }, index) => {
    const text = copper[index]!
    const { operations } = copperEvidence(text, true)
    const local = operations.filter(op => touches(windowNm, op.bounds))
    const evidence = { layer, name, artworkDigest: digest(Buffer.from(text)) }
    if (layer !== plane.layer) {
      if (local.length) throw error(`第 ${layer} 层窗口内有额外铜或清除指令`)
      return { ...evidence, status: 'empty_in_window' as const }
    }
    const [dark, clear, land] = local
    if (!dark?.contourNm || dark.clear || !sameContour(plane.contourNm, dark.contourNm) ||
        !clear?.contourNm || !clear.clear || !sameContour(plane.holesNm[0]!, clear.contourNm) || local.length > 3 ||
        land && (!land.roundFlash || !close(land.roundFlash.centerNm, via.centerNm) ||
          Math.abs(land.roundFlash.diameterNm - via.landNm) > exportToleranceNm)) {
      throw error('参考层必须按顺序绘制匹配保存版的深色铜面、清除反焊盘、可选同心圆焊盘，窗口内无其它图形')
    }
    return { ...evidence, status: 'reference' as const, innerLand: land?.roundFlash ?? null }
  })
  return { windowNm, artworkToleranceNm: exportToleranceNm, layers, reference: { layer: plane.layer, id: plane.id, ownerId: plane.ownerId, net: plane.net,
    copperBoundsNm: copperBox, antipadBoundsNm: opening, minimumClearanceToLandNm:
      Math.min(landBounds[0] - opening[0], landBounds[1] - opening[1], opening[2] - landBounds[2], opening[3] - landBounds[3]) } }
}

type IslandEdge = { start: Point; end: Point; bounds: Box }

function sideOfEdge({ start, end }: IslandEdge, point: Point) {
  // Gerber coordinates are integer nanometres, but products of coordinate differences can exceed Number's exact range.
  const [x, y] = start.map(BigInt) as [bigint, bigint]
  const [u, v] = end.map(BigInt) as [bigint, bigint]
  return (u - x) * (BigInt(point[1]!) - y) - (v - y) * (BigInt(point[0]!) - x)
}

function simpleIslandEdges(contour: Point[]) {
  if (contour.length < 3 || contour.some(point => point.length !== 2 || !point.every(Number.isSafeInteger)) ||
      new Set(contour.map(String)).size !== contour.length) return
  const edges = contour.map((start, i): IslandEdge => {
    const end = contour[(i + 1) % contour.length]!
    return { start, end, bounds: box([start, end]) }
  })
  const straddles = (edge: IslandEdge, other: IslandEdge) => {
    const a = sideOfEdge(edge, other.start), b = sideOfEdge(edge, other.end)
    return a === 0n || b === 0n || (a < 0n) !== (b < 0n)
  }
  for (const [i, edge] of edges.entries()) {
    if (sideOfEdge(edge, contour[(i + 2) % contour.length]!) === 0n) return
    for (let j = i + 2; j < edges.length; j++) {
      const other = edges[j]!
      if (!(i === 0 && j === edges.length - 1) && touches(edge.bounds, other.bounds) && straddles(edge, other) && straddles(other, edge)) return
    }
  }
  return edges
}

function landAgainstIsland(land: Box, edges: IslandEdge[]) {
  const left = Math.floor(land[0] - exportToleranceNm), low = Math.floor(land[1] - exportToleranceNm)
  const right = Math.ceil(land[2] + exportToleranceNm), high = Math.ceil(land[3] + exportToleranceNm)
  const nearby: Box = [left, low, right, high]
  const corners = [[left, low], [left, high], [right, low], [right, high]]
  const hitsBoundary = edges.some(edge => {
    // The segment must reach the box on both axes, and its supporting line must cut or touch the box.
    if (!touches(edge.bounds, nearby)) return false
    const sides = corners.map(corner => sideOfEdge(edge, corner))
    return sides.some(side => side <= 0n) && sides.some(side => side >= 0n)
  })
  if (hitsBoundary) return 'edge'
  // With the whole land clear of the boundary, one interior sample decides the whole box.
  const x = Math.floor((land[0] + land[2]) / 2), y = Math.floor((land[1] + land[3]) / 2)
  const crossings = edges.filter(edge => {
    if (y < edge.bounds[1] || y >= edge.bounds[3]) return false
    const side = sideOfEdge(edge, [x, y])
    return edge.start[1]! < edge.end[1]! ? side > 0n : side < 0n
  })
  return crossings.length % 2 ? 'inside' : 'outside'
}

function returnContact(via: ReturnVia, plane: ReferencePour, operations: CopperOperation[], window: Box, land: Box, otherDrill: boolean) {
  const unverified = (reason: string) => ({ status: 'unverified' as const, reason })
  const savedEdges = simpleIslandEdges(plane.contourNm)
  if (!savedEdges || !touches(window, box(plane.contourNm)) || plane.holesNm.some(hole => !rectangleBounds(hole))) {
    return unverified('island_requires_simple_straight_outline_and_rectangular_openings')
  }
  const dark = operations.filter(op => !op.clear && op.contourNm && sameContour(plane.contourNm, op.contourNm))
  const region = dark[0]
  if (dark.length !== 1 || !region?.contourNm) return unverified('missing_or_ambiguous_island_region')
  const artworkEdges = simpleIslandEdges(region.contourNm)
  if (!artworkEdges) return unverified('unsupported_artwork_island_outline')
  const copper = box(region.contourNm)
  if (otherDrill) return unverified('other_drill_near_land')

  const holes = plane.holesNm.filter(hole => touches(box(hole, 2 * exportToleranceNm), land))
  const local = operations.filter(op => op !== region && touches(op.bounds, land))
  const clear = local.filter(op => op.clear)
  const additions = local.filter(op => !op.clear)
  const clearContours = clear.flatMap(op => op.contourNm && rectangleBounds(op.contourNm) && operations.indexOf(op) > operations.indexOf(region)
    ? [op.contourNm] : [])
  if (holes.length !== clear.length || clear.length !== clearContours.length ||
      holes.some(hole => clearContours.filter(contour => sameContour(hole, contour)).length !== 1) ||
      clearContours.some(contour => !holes.some(hole => sameContour(hole, contour)))) {
    return unverified('missing_changed_or_out_of_order_clearance')
  }
  const flash = additions[0]?.roundFlash
  const unused = via.unusedInnerLayerIds.includes(plane.layer)
  if (additions.length && (additions.length !== 1 || !flash || unused || !close(flash.centerNm, via.centerNm) ||
      Math.abs(flash.diameterNm - via.landNm) > exportToleranceNm || clear.some(op => local.indexOf(op) > local.indexOf(additions[0]!)))) {
    return unverified('unexpected_copper_near_land')
  }
  // The expanded land bounds include drill and registration margins. A clear region must strictly separate
  // even a matching land flash from the island; a flash alone never establishes contact.
  const opening = clearContours.map(contour => rectangleBounds(contour) as Box).find(bounds => contains(bounds, land))
  const savedLocation = landAgainstIsland(land, savedEdges)
  const artworkLocation = landAgainstIsland(land, artworkEdges)
  if (opening || savedLocation === 'outside' && artworkLocation === 'outside') {
    return { status: 'cleared' as const, innerLand: flash ?? null, copperBoundsNm: copper, openingNm: opening ?? null }
  }
  if (savedLocation !== artworkLocation || artworkLocation === 'edge') return unverified('land_near_island_edge')
  if (clear.length || unused || via.net !== plane.net) {
    return unverified('no_proven_same_net_annular_contact')
  }
  return { status: 'connected' as const, innerLand: flash ?? null, copperBoundsNm: copper }
}

/** Audit local contact only, independently of signal launches and full-wave model assumptions. */
export function confirmViaReturnContacts(archive: Buffer, windowNm: Box, innerMembers: InnerCopperMember[], vias: ReturnVia[],
  islands: ReturnIsland[], savedPours: ReferencePour[] | null) {
  const names = innerMemberNames(innerMembers)
  const [pth, npth, ...copper] = unzipEvidence(archive, [...members.slice(2), ...names])
  const plated = drillCuts(pth!, 'PLATED'), nonPlated = drillBounds(npth!, 'NON_PLATED')
  const targets = vias.map(via => {
    const hit = matchingPlatedVia(via, plated, nonPlated)
    const land = box([via.centerNm], via.landNm / 2 + 2 * exportToleranceNm)
    if (via.landNm - hit.widthNm <= 4 * exportToleranceNm || !contains(windowNm, land)) {
      throw new Error(`回流孔 ${via.id} 缺少可核验的环宽或超出局部窗口。`)
    }
    return { via, land, platedHit: { centerNm: hit.points[0]!, diameterNm: hit.widthNm },
      otherDrill: plated.some(cut => cut !== hit && touches(land, drillBox(cut))) || nonPlated.some(bounds => touches(land, bounds)) }
  })
  const layers = innerMembers.map(({ layer, name }, index) => {
    const text = copper[index]!
    const selected = islands.filter(island => island.layer === layer)
    let operations: CopperOperation[] | undefined
    let artworkError: string | undefined
    if (selected.length) {
      try { operations = copperEvidence(text, true).operations }
      catch (error) { artworkError = error instanceof Error ? error.message : String(error) }
    }
    const contacts = selected.flatMap(island => {
      const plane = savedPours?.find(row => row.id === island.id && row.layer === layer && row.net === island.net)
      return targets.map(({ via, land, otherDrill }) => ({ viaId: via.id, viaNet: via.net, islandId: island.id,
        ownerId: plane?.ownerId ?? null, islandNet: island.net, landBoundsNm: land,
        ...(plane && operations ? returnContact(via, plane, operations, windowNm, land, otherDrill)
          : { status: 'unverified' as const, reason: !plane ? 'saved_island_missing_or_unsupported' : 'unsupported_layer_artwork' }) }))
    })
    return { layer, name, artworkDigest: digest(Buffer.from(text)), ...(artworkError && { artworkError }), contacts }
  })
  return { windowNm, artworkToleranceNm: exportToleranceNm, platedDrillDigest: digest(Buffer.from(pth!)),
    nonPlatedDrillDigest: digest(Buffer.from(npth!)), layers,
    vias: targets.map(({ via, platedHit }) => ({ ...via, platedHit })) }
}

export function confirmFootprintFills(archive: Buffer, fills: FootprintFill[]) {
  const layers = unzipEvidence(archive)
  const drills = [...drillBounds(layers[2]!, 'PLATED'), ...drillBounds(layers[3]!, 'NON_PLATED')]
  for (const layer of [1, 2]) {
    const expected = fills.filter(fill => fill.layer === layer)
    if (!expected.length) continue
    const { regions } = copperEvidence(layers[layer - 1]!)
    const used = new Set<number>()
    for (const { id, contourNm } of expected) {
      const hits = regions.flatMap((ring, i) => sameContour(contourNm, ring) ? [i] : [])
      if (hits.length !== 1 || used.has(hits[0]!) || drills.some(drill => touches(box(contourNm, exportToleranceNm), drill))) {
        throw new Error(`制造包无法核验封装实心填充：${id}。`)
      }
      used.add(hits[0]!)
    }
  }
  return { exportDigest: digest(archive), fills }
}

export function confirmFootprintTracks(archive: Buffer, tracks: FootprintTrack[]) {
  const layers = unzipEvidence(archive)
  const drills = [...drillBounds(layers[2]!, 'PLATED'), ...drillBounds(layers[3]!, 'NON_PLATED')]
  for (const layer of [1, 2]) {
    const expected = tracks.filter(track => track.layer === layer)
    if (!expected.length) continue
    const artwork = copperEvidence(layers[layer - 1]!).tracks
    const used = new Set<number>()
    for (const track of expected) {
      const hits = artwork.flatMap((stroke, i) => matchesStroke(track, stroke) ? [i] : [])
      if (hits.length !== 1 || used.has(hits[0]!) || drills.some(drill =>
        touches(drill, box(track.pointsNm, track.widthNm / 2 + exportToleranceNm)))) {
        throw new Error(`制造包无法核验封装铜线：${track.id}。`)
      }
      used.add(hits[0]!)
    }
  }
  return { exportDigest: digest(archive), tracks }
}

export function confirmBottomSmdPads<T extends BottomSmdPad>(archive: Buffer, pads: T[]) {
  const [, bottom, pth, npth] = unzipEvidence(archive)
  const { smdFlashes } = copperEvidence(bottom!)
  const drills = [...drillBounds(pth!, 'PLATED'), ...drillBounds(npth!, 'NON_PLATED')]
  const used = new Set<number>()
  for (const pad of pads) {
    const oval = 'kind' in pad
    const matches = smdFlashes.flatMap((flash, index) => flash.shape === (oval ? 'O' : 'R') && (['centerNm', 'sizeNm'] as const).every(key =>
      pad[key].every((coord, i) => Math.abs(coord - flash[key][i]!) <= exportToleranceNm)) ? [index] : [])
    if (matches.length !== 1 || used.has(matches[0]!) || drills.some(drill =>
      touches(drill, box([pad.centerNm], pad.sizeNm[0]! / 2 + exportToleranceNm, pad.sizeNm[1]! / 2 + exportToleranceNm)))) {
      throw new Error(`底层 Gerber ${oval ? '椭圆' : '矩形'}焊盘闪绘无法核验：${pad.id}。`)
    }
    used.add(matches[0]!)
  }
  return { exportDigest: digest(archive), pads }
}

function sameContour(a: Point[], b: Point[]) {
  return a.length === b.length && b.some((_, offset) => [1, -1].some(step =>
    a.every(([x, y], i) => {
      const [u, v] = b[(offset + step * i + b.length) % b.length]!
      return Math.abs(x! - u!) <= exportToleranceNm && Math.abs(y! - v!) <= exportToleranceNm
    })))
}

export function confirmSolidTopPolygons(archive: Buffer, contours: Contour[]) {
  const [top, bottom, pth, npth] = unzipEvidence(archive)
  const topCopper = copperEvidence(top!), lower = copperEvidence(bottom!)
  const exclude = [...lower.bounds, ...drillBounds(pth!, 'PLATED'), ...drillBounds(npth!, 'NON_PLATED')]
  const padIds = contours.filter(({ contourNm }) => {
    const outer = box(contourNm, exportToleranceNm)
    return !exclude.some(bounds => touches(bounds, outer)) && topCopper.flashes.filter(flash => sameContour(contourNm, flash)).length === 1
  }).map(({ id }) => id).sort()
  return { exportDigest: digest(archive), padIds }
}

function pouredCopperArtwork(source: string) {
  const lines = source.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const start = lines.indexOf('G04 Copper Start*'), end = lines.indexOf('G04 Copper End*')
  if (start < 0 || end <= start || start !== lines.lastIndexOf('G04 Copper Start*') || end !== lines.lastIndexOf('G04 Copper End*') ||
      !lines.includes('%FSLAX45Y45*%') || !lines.includes('%MOMM*%') || lines.at(-1) !== 'M02*' ||
      lines.some(line => /^%(?:LPC|LM|LR|LS|OF|SF|IP|MI|AS|SR)/.test(line))) throw new Error('制造包覆铜输出格式无法核验。')
  const apertures = new Map<string, number>()
  for (const line of lines.slice(0, start)) {
    const circle = /^%ADD(\d+)C,(\d+(?:\.\d+)?)\*%$/.exec(line)
    if (circle) {
      if (apertures.has(circle[1]!)) throw new Error('制造包覆铜描边孔径重复。')
      apertures.set(circle[1]!, roundNm(circle[2]!))
    }
  }
  const solids: Point[][] = [], strokes: { vertices: Point[]; width: number }[] = []
  let width: number | undefined
  let region = false
  let points: Point[] = []
  const close = () => {
    if (points.length < 4 || points.length > 256 || String(points.pop()) !== String(points[0])) {
      throw new Error('制造包覆铜轮廓无法核验。')
    }
    if (region) solids.push(points)
    else if (width && width > 0) strokes.push({ vertices: points, width })
    else throw new Error('制造包覆铜描边孔径无法核验。')
    points = []
  }
  for (const line of lines.slice(start + 1, end)) {
    if (line === 'G36*' && !region && !points.length && width === undefined) { region = true; continue }
    if (line === 'G37*' && region) { close(); region = false; continue }
    const aperture = /^G54D(\d+)\*$/.exec(line)
    if (aperture && !region && apertures.has(aperture[1]!)) {
      if (points.length) close()
      width = apertures.get(aperture[1]!)
      continue
    }
    const coordinate = /^G01X(-?\d{1,9})Y(-?\d{1,9})D0([12])\*$/.exec(line)
    if (!coordinate) throw new Error('制造包覆铜含有未支持的指令。')
    if (coordinate[3] === '2' && points.length && !region) close()
    if ((coordinate[3] === '2') !== !points.length || (!region && width === undefined)) throw new Error('制造包覆铜路径无法核验。')
    points.push([Number(coordinate[1]) * 10, Number(coordinate[2]) * 10])
  }
  if (region) throw new Error('制造包覆铜区域没有结束标记。')
  if (points.length) close()
  return { solids, strokes }
}

export function confirmPouredCopper(archive: Buffer, contours: Pick<PouredContour, 'id' | 'layer' | 'contourNm' | 'edgeWidthNm'>[], withoutDrills = false) {
  const layers = unzipEvidence(archive)
  const drills = withoutDrills ? [...drillBounds(layers[2]!, 'PLATED'), ...drillBounds(layers[3]!, 'NON_PLATED')] : []
  const islands: PouredCopperEvidence['islands'] = []
  for (const layer of [1, 2]) {
    const expected = contours.filter(item => item.layer === layer)
    if (!expected.length) continue
    const { solids, strokes } = pouredCopperArtwork(layers[layer - 1]!)
    for (const { id, contourNm, edgeWidthNm } of expected) {
      const region = solids.filter(ring => sameContour(contourNm, ring))
      const outlines = strokes.filter(outline => sameContour(contourNm, outline.vertices))
      if (region.length === 1 && outlines.length === 1 && outlines[0]!.width === edgeWidthNm &&
          !drills.some(drill => touches(box(contourNm, edgeWidthNm / 2 + exportToleranceNm), drill))) islands.push({ id, edgeWidthNm })
    }
  }
  return { exportDigest: digest(archive), islands: islands.sort((a, b) => a.id.localeCompare(b.id)) }
}
