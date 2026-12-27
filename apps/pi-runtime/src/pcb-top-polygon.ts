// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { inflateRawSync } from 'node:zlib'
import { digest } from './design-store.js'
import { invokeEasyedaCli } from './easyeda-cli.js'
import type { PcbInspectTarget } from './pcb-inspect.js'
import type { BottomSmdPad, FootprintFill, FootprintTrack, NonPlatedSlot, PouredContour } from './pcb-saved-source.js'

const maxArchive = 2 * 1024 * 1024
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

function unzipEvidence(archive: Buffer) {
  const invalid = () => new Error('无法核对嘉立创制造包的 ZIP 目录。')
  if (archive.length < 22 || archive.length > maxArchive) throw invalid()
  const end = archive.length - 22
  if (archive.readUInt32LE(end) !== 0x06054b50 || archive.readUInt32LE(end + 4) !== 0 || archive.readUInt16LE(end + 20) !== 0) throw invalid()
  const count = archive.readUInt16LE(end + 10)
  let cursor = archive.readUInt32LE(end + 16)
  if (count > 128 || archive.readUInt16LE(end + 8) !== count || cursor + archive.readUInt32LE(end + 12) !== end) throw invalid()
  const directoryStart = cursor
  const found = new Map<string, string>()
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || archive.readUInt32LE(cursor) !== 0x02014b50) throw invalid()
    const nameEnd = cursor + 46 + archive.readUInt16LE(cursor + 28)
    const next = nameEnd + archive.readUInt16LE(cursor + 30) + archive.readUInt16LE(cursor + 32)
    if (next > end) throw invalid()
    const name = archive.toString('utf8', cursor + 46, nameEnd)
    if (members.some(member => member === name)) {
      const size = archive.readUInt32LE(cursor + 24), packed = archive.readUInt32LE(cursor + 20)
      const method = archive.readUInt16LE(cursor + 10), entry = archive.readUInt32LE(cursor + 42)
      if (found.has(name) || size > maxArchive || (method !== 0 && method !== 8) ||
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
  if (cursor !== end || found.size !== members.length) throw invalid()
  return members.map(name => found.get(name)!)
}

const decimal = '-?\\d{1,5}(?:\\.\\d{1,8})?'
const drillPoint = `X(${decimal})Y(${decimal})`
const roundNm = (mm: string) => Math.round(Number(mm) * 1_000_000)
const box = (points: Point[], rx = 0, ry = rx): Box => [Math.min(...points.map(p => p[0]!)) - rx,
  Math.min(...points.map(p => p[1]!)) - ry, Math.max(...points.map(p => p[0]!)) + rx, Math.max(...points.map(p => p[1]!)) + ry]
const touches = (a: Box, b: Box) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3]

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
    const close = (a: Point, b: Point) => a.every((coord, i) => Math.abs(coord - b[i]!) <= exportToleranceNm)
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

function copperEvidence(source: string) {
  type Aperture = { polygon?: Point[]; flash?: { shape: 'R' | 'O'; sizeNm: Point }; circleNm?: number; rx: number; ry: number }
  const macros = new Map<string, Point[]>()
  const apertures = new Map<string, Aperture>()
  const flashes: Point[][] = [], bounds: Box[] = []
  const smdFlashes: { centerNm: Point; sizeNm: Point; shape: 'R' | 'O' }[] = []
  const tracks: { pointsNm: Point[]; widthNm: number }[] = []
  const regions: Point[][] = []
  let region: Point[] | undefined
  let selected: Aperture | undefined
  let format = false, metric = false, last: Point | undefined
  const lines = source.trim().split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('G04'))
  if (lines.pop() !== 'M02*') throw new Error('缺少制造铜层文件结束标记。')
  for (const line of lines) {
    if (line === '%FSLAX45Y45*%' && !format) { format = true; continue }
    if (line === '%MOMM*%' && format && !metric) { metric = true; continue }
    if (!metric) throw new Error('制造铜层单位或精度不受支持。')
    if (region) {
      if (line === 'G37*' && region.length >= 4 && String(region.pop()) === String(region[0])) {
        regions.push(region)
        bounds.push(box(region, exportToleranceNm))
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
    if (line === 'G75*' || line === '%LPD*%') continue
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
    if (!move || !selected) throw new Error('制造铜层指令超出可核验范围。')
    const point = [Number(move[1]) * 10, Number(move[2]) * 10]
    if (move[3] === '3' && selected.polygon) {
      const polygon = selected.polygon.map(([x, y]) => [x! + point[0]!, y! + point[1]!])
      flashes.push(polygon); bounds.push(box(polygon, exportToleranceNm))
    } else if (move[3] === '3') {
      if (selected.flash) smdFlashes.push({ centerNm: point, ...selected.flash })
      bounds.push(box([point], selected.rx + exportToleranceNm, selected.ry + exportToleranceNm))
    } else if (move[3] === '1') {
      if (!last || selected.polygon) throw new Error('制造铜层线段无法核验。')
      if (selected.circleNm) tracks.push({ pointsNm: [last, point], widthNm: selected.circleNm })
      bounds.push(box([last, point], selected.rx + exportToleranceNm, selected.ry + exportToleranceNm))
    }
    last = point
  }
  if (!metric || region) throw new Error('制造铜层单位、精度或区域结束标记不受支持。')
  return { flashes, bounds, smdFlashes, tracks, regions }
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
  const close = (a: Point, b: Point) => a.every((coordinate, i) => Math.abs(coordinate - b[i]!) <= exportToleranceNm)
  for (const layer of [1, 2]) {
    const expected = tracks.filter(track => track.layer === layer)
    if (!expected.length) continue
    const artwork = copperEvidence(layers[layer - 1]!).tracks
    const used = new Set<number>()
    for (const track of expected) {
      const [a, b] = track.pointsNm as [Point, Point]
      const hits = artwork.flatMap(({ pointsNm: [u, v], widthNm }, i) => Math.abs(widthNm - track.widthNm) <= exportToleranceNm &&
        (close(a, u!) && close(b, v!) || close(a, v!) && close(b, u!)) ? [i] : [])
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
