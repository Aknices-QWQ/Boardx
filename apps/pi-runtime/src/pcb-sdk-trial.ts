// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { invokeEasyedaCli, withOfflinePcbTrial } from './easyeda-cli.js'
import { inspectPcbConnection, rectangularPour } from './pcb-connectivity.js'
import { inspectEasyedaPcb, readPcbObservation, summarizeDrc, topPolygonTerminals, verifyFootprintFillCanvas, type PcbInspectTarget } from './pcb-inspect.js'
import { compareSavedPcb, matchRepouredContours, rectangleBounds, type BottomSmdPad, type FootprintFill, type FootprintTrack, type NonPlatedSlot, type PouredContour } from './pcb-saved-source.js'
import { confirmBottomSmdPads, confirmFootprintFills, confirmFootprintTracks, confirmNonPlatedSlots, confirmPouredCopper, exportPcbManufacturingArchive } from './pcb-top-polygon.js'
import { verifyRecordedPlan } from './pcb-sdk.js'
import { registerVerifiedPcbCopy } from './pcb-sdk-publication.js'
import { bottomCopperCells, bottomCopperSpacingRules, bottomTrackWidthRegions, bottomViaRegions, type BottomCopperPair } from './pcb-spacing.js'

const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const id = Type.String({ pattern: '\\S', maxLength: 256 })
const nm = Type.Integer({ minimum: -1_000_000_000, maximum: 1_000_000_000 })
const xy = Type.Tuple([nm, nm])
const diameter = Type.Integer({ minimum: 1, maximum: 100_000_000 })
const patchSchema = Type.Object({
  operations: Type.Array(Type.Union([
    Type.Object({ type: Type.Literal('move'), partId: id, anchorNm: xy, rotationUdeg: Type.Integer({ minimum: 0, maximum: 270_000_000, multipleOf: 90_000_000 }) }),
    Type.Object({ type: Type.Literal('drawTrace'), id, net: id, layer: Type.Union([Type.Literal('Top'), Type.Literal('Bottom')]),
      widthNm: Type.Integer({ minimum: 1, maximum: 100_000_000 }), pointsNm: Type.Array(xy, { minItems: 2, maxItems: 48 }) }),
    Type.Object({ type: Type.Literal('placeThroughVia'), id, net: id, atNm: xy, drillNm: diameter, diameterNm: diameter }),
  ]), { minItems: 1, maxItems: 16 }),
  requiredConnections: Type.Array(Type.Tuple([id, id]), { maxItems: 8 }),
})
const candidateSchema = Type.Object({ candidateId: id, changeSet: patchSchema,
  issues: Type.Optional(Type.Array(Type.Object({ status: Type.Literal('unknown') }))) })

async function copyFixture(source: string, output: string, signal?: AbortSignal) {
  const location = relative(source, output)
  if (!location || (!isAbsolute(location) && location !== '..' && !location.startsWith(`..${sep}`))) {
    throw new Error('隔离副本不能建在源目录内。')
  }
  const inputs = new Map<string, string>()
  let bytesRead = 0
  let entries = 0
  async function copy(directory: string) {
    for (const name of await readdir(directory)) {
      signal?.throwIfAborted()
      if (name === '.git' || name === '.boardx') continue
      if (++entries > 1000) throw new Error('工程文件和目录数量超过试验复制限额。')
      const path = join(directory, name)
      const info = await lstat(path)
      if (info.isSymbolicLink() || await realpath(path) !== path) throw new Error('试验工程不复制链接。')
      const dest = join(output, relative(source, path))
      if (info.isDirectory()) {
        await mkdir(dest)
        await copy(path)
      } else {
        if (!info.isFile() || (bytesRead += info.size) > 128 * 1024 * 1024) {
          throw new Error('工程包含不支持的文件或超过试验复制限额。')
        }
        const buffer = await readFile(path)
        if (buffer.length !== info.size) throw new Error('源文件在复制期间变化。')
        inputs.set(path, digest(buffer))
        await writeFile(dest, buffer, { flag: 'wx' })
      }
    }
  }
  await copy(source)
  return async () => {
    for (const [path, checksum] of inputs) {
      if (await realpath(path) !== path || digest(await readFile(path)) !== checksum) throw new Error('源工程在试验期间变化。')
    }
  }
}

type Observation = Awaited<ReturnType<typeof inspectEasyedaPcb>>
type Operations = typeof patchSchema.static.operations
type ThroughVia = Extract<Operations[number], { type: 'placeThroughVia' }>
const readRegionShapes = `Array.isArray(regions) && regions.length
  ? (await eda.pcb_PrimitiveRegion?.getAll?.())?.map?.(shape=>({PrimitiveId:shape.getState_PrimitiveId(),
      RegionName:shape.getState_RegionName(), Layer:shape.getState_Layer(), RuleType:shape.getState_RuleType(),
      path:shape.getState_ComplexPolygon()?.getSource()}))
  : []`

export async function readViaConstraints(target: PcbInspectTarget, vias: ThroughVia[], invoke = invokeEasyedaCli) {
  type NativeViaRule = { unit: string; form?: Record<string, unknown> }
  const { spacing, spacingRules, rules, selections, regions, shapes } = await invoke<{ spacing: NativeViaRule;
    spacingRules: Record<string, NativeViaRule>;
    rules: Record<string, NativeViaRule>; selections: string[]; regions: unknown; shapes: unknown }>(`
const target=${JSON.stringify(target)};
const nets=${JSON.stringify(vias.map(via => via.net))};
async function guard() {
  const d=await eda.dmt_SelectControl.getCurrentDocumentInfo();
  if (d?.uuid!==target.pcbUuid || d.parentProjectUuid!==target.projectUuid) throw Error('试验 PCB 已失去活动目标。');
}
await guard();
const layers=(await eda.pcb_Layer.getStackup())?.layers?.filter(layer=>layer.kind==='copper').map(layer=>layer.layerId);
const api=eda.pcb_Drc;
const config=(await api.getCurrentRuleConfiguration())?.config;
const networks=await api.getNetRules(), regions=await api.getRegionRules();
const shapes=${readRegionShapes};
await guard();
if (JSON.stringify(layers)!=='[1,2]' || !Array.isArray(networks) || !Array.isArray(regions)) {
  throw Error('通孔试验需要已核验的两层板、网络和区域规则。');
}
function select(category, name) {
  const rows=Object.entries(category??{}).filter(([key,row])=>name===null || name==='default' ? row?.isSetDefault===true : key===name);
  if (rows.length!==1) throw Error('无法唯一解析原生通孔规则。');
  return rows[0];
}
const spacingRules=config?.Spacing?.['Other Spacing'];
const [,spacing]=select(spacingRules,null);
const rules=config?.Physics?.['Via Size'];
const selections=nets.map(net=>{
  const rows=networks.flatMap(row=>Array.isArray(row?.sub)?row.sub.map(member=>({member,parent:row})):[{member:row}])
    .filter(row=>row.member?.name===net);
  if (rows.length!==1) throw Error('无法唯一核对通孔网络规则：'+net);
  const {member,parent}=rows[0], setting=member['Via Size'];
  if ((setting!==null && (typeof setting!=='string' || !setting)) || (parent && parent['Via Size']!==setting)) {
    throw Error('通孔网络与分组尺寸规则不一致：'+net);
  }
  return select(rules,setting)[0];
});
return {spacing,spacingRules,rules,selections,regions,shapes};`, { projectUuid: target.projectUuid, documentId: target.pcbUuid }, { verifiesProject: true, timeoutMs: 25_000 })
  const regional = bottomViaRegions(regions, shapes)
  const toNm = (value: unknown, unit: string | undefined, round: (n: number) => number) => {
    const scale = unit === 'mm' ? 1_000_000 : unit === 'mil' ? 25_400 : 0
    if (!scale || typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value * scale > 1e9) {
      throw new Error('原生通孔规则尺寸无法核验。')
    }
    const scaled = value * scale, nearest = Math.round(scaled)
    return round(Math.abs(scaled - nearest) < 1e-6 ? nearest : scaled)
  }
  const holeSpacingNm = toNm(spacing?.form?.hole2Hole, spacing?.unit, Math.ceil)
  const holeSpacingRegions = regional.holeSpacing.map(region => {
    const value = Object.hasOwn(spacingRules ?? {}, region.rule) ? spacingRules[region.rule] : undefined
    const fields = ['device2device', 'thru2Smd', 'hole2Hole']
    if (!value?.form || !spacing.form || value.unit !== spacing.unit ||
        [value.form, spacing.form].some(form => Object.keys(form).length !== fields.length || fields.some(key => !Object.hasOwn(form, key))) ||
        fields.slice(0, 2).some(key => value.form![key] !== spacing.form![key] || !Number.isFinite(value.form![key]))) {
      throw new Error(`区域 ${region.name} 的其他间距规则 ${region.rule} 不只修改孔距。`)
    }
    return { ...region, clearanceNm: toNm(value.form.hole2Hole, value.unit, Math.ceil) }
  })
  const sizes = vias.flatMap((via, i) => {
    const checks = [{ rule: selections[i]!, regionId: undefined, name: undefined }, ...regional.sizes(via)]
    return checks.map(({ rule, regionId, name }) => {
      const value = Object.hasOwn(rules ?? {}, rule) ? rules[rule] : undefined
      const form = value?.form
      const drillNm: [number, number] = [toNm(form?.viaInnerdiameterMin, value?.unit, Math.ceil), toNm(form?.viaInnerdiameterMax, value?.unit, Math.floor)]
      const diameterNm: [number, number] = [toNm(form?.viaOuterdiameterMin, value?.unit, Math.ceil), toNm(form?.viaOuterdiameterMax, value?.unit, Math.floor)]
      const bounds = { id: via.id, rule, drillNm, diameterNm, ...(regionId ? { regionId, name } : {}) }
      if (drillNm[0] <= 0 || diameterNm[0] <= 0 || drillNm[0] > drillNm[1] || diameterNm[0] > diameterNm[1] ||
          via.drillNm < drillNm[0] || via.drillNm > drillNm[1] || via.diameterNm < diameterNm[0] ||
          via.diameterNm > diameterNm[1] || via.diameterNm <= via.drillNm) {
        throw Object.assign(new Error(`通孔孔径或外径超出原生尺寸规则 ${rule}：${via.id}`), {
          viaSizeViolation: { ...bounds, actualDrillNm: via.drillNm, actualDiameterNm: via.diameterNm },
        })
      }
      return bounds
    })
  })
  return { holeSpacingNm, sizes, ...(holeSpacingRegions.length ? { holeSpacingRegions } : {}) }
}

export function checkDrillSpacing(before: Observation, vias: ThroughVia[], constraints: Awaited<ReturnType<typeof readViaConstraints>>,
  solidTopPolygons: Set<string>, slots: NonPlatedSlot[]) {
  const { pads, vias: existing } = before.objects
  if (pads.status !== 'observed' || existing.status !== 'observed' || !Array.isArray(pads.value) || !Array.isArray(existing.value)) {
    throw new Error('通孔试验缺少焊盘与过孔钻孔清单。')
  }
  const mil = (value: unknown) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value * 25_400) > 1e9) throw new Error('原生钻孔尺寸无法核验。')
    return value * 25_400
  }
  const drill = (id: string, x: unknown, y: unknown, size: number, extra = 0) => {
    if (size <= 0) throw new Error('原生钻孔尺寸无法核验。')
    // Round the bounding radius outward and include center-rounding error.
    const at = [2 * Math.round(mil(x)), 2 * Math.round(mil(y))]
    return { id, a: at, b: at, radius: Math.ceil(size / 2 + extra) + 1 }
  }
  const turn = (x: number, y: number, angle: number) => [[x, y], [-y, x], [-x, -y], [y, -x]][(angle / 90 % 4 + 4) % 4]!
  const known = existing.value.map(row => drill(row.PrimitiveId, row.X, row.Y, mil(row.HoleDiameter)))
  const slotById = new Map(slots.map(slot => [slot.id, slot]))
  for (const pad of pads.value) {
    if (pad.Hole === null || solidTopPolygons.has(pad.PrimitiveId)) continue
    const slot = slotById.get(pad.PrimitiveId)
    if (slot) {
      known.push({ id: slot.id, a: slot.startNm.map(value => 2 * value), b: slot.endNm.map(value => 2 * value),
        radius: Math.ceil(slot.widthNm / 2) + 1 })
      continue
    }
    const hole = pad.Hole
    if (!Array.isArray(hole) || !(hole[0] === 'ROUND' && hole.length === 2 || hole[0] === 'SLOT' && hole.length === 3)) {
      throw new Error('通孔试验不能核对未知的焊盘钻孔。')
    }
    const radiusBound = Math.max(...hole.slice(1).map(mil))
    const offsetBound = Math.abs(mil(pad.HoleOffsetX)) + Math.abs(mil(pad.HoleOffsetY))
    if (hole[0] === 'SLOT' && pad.Layer === 12 && pad.Metallization === true && typeof pad.Rotation === 'number' &&
        typeof pad.HoleRotation === 'number' && pad.Rotation % 90 === 0 && pad.HoleRotation % 90 === 0) {
      const width = mil(hole[1]), length = mil(hole[2])
      if (width <= 0 || length <= width) throw new Error('原生槽孔尺寸无法核验。')
      const [ox, oy] = turn(mil(pad.HoleOffsetX), mil(pad.HoleOffsetY), pad.Rotation)
      const [dx, dy] = turn(Math.round(length - width), 0, pad.Rotation + pad.HoleRotation)
      const x = Math.round(2 * (mil(pad.X) + ox!)), y = Math.round(2 * (mil(pad.Y) + oy!))
      // Canvas pad centers are rounded to a tenth of a mil. Enlarge the drill
      // by 0.1 mil radially, including the diagonal center and endpoint error.
      known.push({ id: pad.PrimitiveId, a: [x - dx!, y - dy!], b: [x + dx!, y + dy!], radius: Math.ceil(width / 2) + 2_540 })
      continue
    }
    known.push(drill(pad.PrimitiveId, pad.X, pad.Y, radiusBound, offsetBound))
  }
  for (const via of vias) {
    const at = via.atNm.map(coord => 2 * coord)
    for (const other of known) {
      const delta = at.map((coord, i) => {
        const lo = Math.min(other.a[i]!, other.b[i]!), hi = Math.max(other.a[i]!, other.b[i]!)
        return BigInt(Math.max(lo - coord, coord - hi, 0))
      })
      const radius = 2 * other.radius
      // Include both drills and the space between them; crossing an unresolved boundary keeps the stricter rule.
      const holeRegions = constraints.holeSpacingRegions ?? []
      const regional = holeRegions.reduce<typeof holeRegions[number] | undefined>((strictest, region) => {
        const applies = at.every((coord, axis) => Math.min(coord - via.drillNm, other.a[axis]! - radius, other.b[axis]! - radius) <= 2 * region.box[axis + 2]! &&
          Math.max(coord + via.drillNm, other.a[axis]! + radius, other.b[axis]! + radius) >= 2 * region.box[axis]!)
        return applies && region.clearanceNm > (strictest?.clearanceNm ?? constraints.holeSpacingNm) ? region : strictest
      }, undefined)
      const squaredDistance = delta[0]! ** 2n + delta[1]! ** 2n
      const clearanceNm = regional?.clearanceNm ?? constraints.holeSpacingNm
      const min = BigInt(via.drillNm + radius + 2 * clearanceNm)
      if (squaredDistance <= min * min) {
        const message = `通孔钻孔间距不足：${via.id} / ${other.id}${regional ? `（${regional.rule}）` : ''}。`
        if (!regional) throw new Error(message)
        const { box, ...rule } = regional
        throw Object.assign(new Error(message), { holeSpacingViolation: { ...rule, viaId: via.id, otherId: other.id,
          lowerBoundGapNm: Math.floor((Math.sqrt(Number(squaredDistance)) - via.drillNm - radius) / 2) } })
      }
    }
    known.push({ id: via.id, a: at, b: at, radius: Math.ceil(via.drillNm / 2) })
  }
}
function unchangedObjects(data: Observation) {
  const netlist = data.netlist.status === 'observed' && data.netlist.value && typeof data.netlist.value === 'object'
    ? data.netlist.value as Record<string, unknown> : undefined
  if (netlist?.projectId !== data.target.projectUuid) throw new Error('原生 PCB 网表的工程身份不明确。')
  return JSON.stringify([data.editorVersion, data.objects, data.stackup, { ...netlist, projectId: null }, data.rules])
}

export async function readTrackConstraints(target: PcbInspectTarget, operations: typeof patchSchema.static.operations, invoke = invokeEasyedaCli,
  holeSpacingVerified = false) {
  const tracks = operations.filter(operation => operation.type === 'drawTrace')
  if (!tracks.length) return []
  type WidthRule = { unit?: string; form?: { status?: number; data?: Record<string, { minValue: number; maxValue: number }> } }
  const { rules, networkSelections, regions, shapes } = await invoke<{ rules: Record<string, WidthRule>;
    networkSelections: string[]; regions: unknown; shapes: unknown }>(`
const target=${JSON.stringify(target)};
const networksToCheck=${JSON.stringify(tracks.map(({ net }) => net))};
async function guard() {
  const doc=await eda.dmt_SelectControl.getCurrentDocumentInfo();
  if (doc?.uuid!==target.pcbUuid || doc.parentProjectUuid!==target.projectUuid) throw Error('试验 PCB 已失去活动目标。');
}
await guard();
const api=eda.pcb_Drc;
const rules=(await api.getCurrentRuleConfiguration())?.config?.Physics?.Track;
const networkRules=await api.getNetRules();
const regions=await api.getRegionRules();
const shapes=${readRegionShapes};
await guard();
if (!rules || typeof rules!=='object' || !Array.isArray(networkRules) || !Array.isArray(regions)) {
  throw Error('无法确认试验走线的网络线宽规则，或存在区域覆盖规则。');
}
const networkSelections=networksToCheck.map(net=>{
  const bindings=networkRules.flatMap(row=>Array.isArray(row?.sub)?row.sub.map(member=>({member,parent:row})):[{member:row}])
    .filter(row=>row.member?.name===net);
  if (bindings.length!==1) throw Error('无法唯一核对走线网络规则：'+net);
  const {member,parent}=bindings[0];
  const setting=member.Track;
  if (setting!==null && typeof setting!=='string' || parent && parent.Track!==setting) throw Error('网络与分组规则未能一致识别：'+net);
  const selected=setting===null || setting==='default' ? Object.entries(rules).filter(([,value])=>value?.isSetDefault===true)
    : Object.entries(rules).filter(([name])=>name===setting);
  if (selected.length!==1) throw Error('无法唯一解析走线规则：'+net);
  return selected[0][0];
});
return {rules,networkSelections,regions,shapes};`, { projectUuid: target.projectUuid, documentId: target.pcbUuid }, { verifiesProject: true, timeoutMs: 25_000 })
  const regionalRules = bottomTrackWidthRegions(regions, shapes, holeSpacingVerified)
  return tracks.flatMap((track, i) => {
    const { net, layer, widthNm } = track
    const assignments = [{ rule: networkSelections[i]!, regionId: undefined, name: undefined, segmentIndices: undefined }, ...regionalRules(track)]
    return assignments.map(({ rule, regionId, name, segmentIndices }) => {
      const config = Object.hasOwn(rules, rule) ? rules[rule] : undefined
      const tables = config?.form?.data
      // EasyEDA uses layer 1 as the reference table when a layer has no override.
      const key = layer === 'Top' ? '1' : '2'
      const entry = Object.hasOwn(tables ?? {}, key) ? tables?.[key] : tables?.['1']
      const scale = config?.unit === 'mm' ? 1_000_000 : config?.unit === 'mil' ? 25_400 : 0
      if (!scale || !entry || (regionId && config?.form?.status !== 1) || !Number.isFinite(entry.minValue) ||
          !Number.isFinite(entry.maxValue) || entry.minValue <= 0 || entry.maxValue < entry.minValue ||
          entry.maxValue * scale > 1e9) throw new Error(`无法核对所选铜层的线宽上下限：${net}/${layer}，${rule}。`)
      const minNm = Math.round(entry.minValue * scale), maxNm = Math.round(entry.maxValue * scale)
      const constraint = { net, layer, rule, widthNm, minNm, maxNm, ...(regionId ? { regionId, name, segmentIndices } : {}) }
      if (widthNm < minNm || widthNm > maxNm) {
        const message = `走线宽度超出原生规则 ${rule}：${net}/${layer}，${widthNm} nm，范围 ${minNm}–${maxNm} nm。`
        throw Object.assign(new Error(message), { widthViolation: { ...constraint, trackId: track.id } })
      }
      return constraint
    })
  })
}

function segmentRectDistance(a: number[], b: number[], center: number[], size: number[]) {
  const low = center.map((x, i) => x - size[i]! / 2)
  const high = center.map((x, i) => x + size[i]! / 2)
  const d = b.map((x, i) => x - a[i]!)
  let enter = 0, exit = 1
  for (const i of [0, 1]) {
    if (!d[i]) {
      if (a[i]! < low[i]! || a[i]! > high[i]!) exit = -1
    } else {
      const t0 = (low[i]! - a[i]!) / d[i]!, t1 = (high[i]! - a[i]!) / d[i]!
      enter = Math.max(enter, Math.min(t0, t1))
      exit = Math.min(exit, Math.max(t0, t1))
    }
  }
  if (enter <= exit) return 0
  const endDistance = (p: number[]) => Math.hypot(...p.map((x, i) => Math.max(low[i]! - x, x - high[i]!, 0)))
  const cornerDistance = (x: number, y: number) => {
    const dx = x - a[0]!, dy = y - a[1]!
    const t = Math.max(0, Math.min(1, (dx * d[0]! + dy * d[1]!) / (d[0]! ** 2 + d[1]! ** 2)))
    return Math.hypot(dx - t * d[0]!, dy - t * d[1]!)
  }
  return Math.min(endDistance(a), endDistance(b), ...[low[0]!, high[0]!].flatMap(x => [low[1]!, high[1]!].map(y => cornerDistance(x, y))))
}

async function readDefaultCopperClearance(target: PcbInspectTarget, nets: string[], layer: 1 | 2,
  pair: BottomCopperPair | 'Track / Track' | 'Track / Fill Region/Teardrop') {
  const cell = pair === 'Track / Track' ? ['Track', 'Track'] : pair === 'Track / Fill Region/Teardrop'
    ? ['Fill Region/Teardrop', 'Track'] : bottomCopperCells[pair]
  const mirror = pair === 'Track / Via' || pair === 'Via / SMD Pad'
  return invokeEasyedaCli<{ rule: string; clearanceNm: number }>(`
const {target,nets,layer,pair,cell,mirror}=${JSON.stringify({ target, nets: [...new Set(nets.filter(Boolean))], layer, pair, cell, mirror })};
async function guard(){const d=await eda.dmt_SelectControl.getCurrentDocumentInfo();if(d?.uuid!==target.pcbUuid||d.parentProjectUuid!==target.projectUuid)throw Error('试验 PCB 已失去活动目标。');}
await guard();
const api=eda.pcb_Drc;
const rules=(await api.getCurrentRuleConfiguration())?.config?.Spacing?.['Safe Spacing'];
const bindings=await api.getNetRules(), regions=await api.getRegionRules(), pairs=(await api.getNetByNetRules())?.['Safe Spacing'];
await guard();
if (!rules || !Array.isArray(bindings) || !Array.isArray(regions) || regions.length || !Array.isArray(pairs) || pairs.length || nets.some(net=>{
  const rows=bindings.filter(item=>item.name===net || item.sub?.some?.(sub=>sub.name===net));
  return rows.length!==1 || rows[0].type!=='net' || rows[0]['Safe Spacing']!=='default';
})) throw Error('无法确认 '+pair+' 使用默认安全间距且无区域覆盖。');
const defaults=Object.entries(rules).filter(([,r])=>r?.isSetDefault===true);
if(defaults.length!==1)throw Error('默认安全间距规则不唯一。');
const [rule,r]=defaults[0];
const table=r.tables?.[String(layer)]??r.tables?.['1'];
const [a,b]=cell;
const nativeGap=table?.content?.[r.row?.indexOf(a)]?.[r.column?.indexOf(b)];
const mirroredGap=mirror?table?.content?.[r.row?.indexOf(b)]?.[r.column?.indexOf(a)]:undefined;
const gaps=mirroredGap===undefined?[nativeGap]:[nativeGap,mirroredGap];
const scale=r.unit==='mm'?1000000:r.unit==='mil'?25400:0;
if(!scale || table?.status!==1 || gaps.some(gap=>!Number.isFinite(gap)||gap<0||gap*scale>1e9))throw Error('无法确认层 '+layer+' '+pair+' 安全间距。');
return {rule,clearanceNm:Math.ceil(Math.max(...gaps)*scale)};`, { projectUuid: target.projectUuid, documentId: target.pcbUuid },
  { verifiesProject: true, timeoutMs: 25_000 })
}

type BottomTrack = Extract<Operations[number], { type: 'drawTrace' }>

async function readBottomCopperClearance(target: PcbInspectTarget, before: Observation, nets: string[],
  pair: BottomCopperPair, holeSpacingVerified: boolean) {
  const rules = before.rules.status === 'observed' ? before.rules.value as { config?: unknown; spacingAssignments?: unknown } : undefined
  if (rules?.spacingAssignments !== undefined) return { select: bottomCopperSpacingRules(rules.config, rules.spacingAssignments,
    before.objects.regions.status === 'observed' ? before.objects.regions.value : undefined, pair, holeSpacingVerified) }
  const fallback = await readDefaultCopperClearance(target, nets, 2, pair)
  return { fallback, select: () => ({ ...fallback, source: 'default' as const }) }
}

async function checkBottomClearance(target: PcbInspectTarget, tracks: BottomTrack[], obstacles: (BottomSmdPad | BottomVia)[],
  before: Observation, copper: 'SMD Pad' | 'Via', holeSpacingVerified: boolean) {
  const foreign = obstacles.filter(obstacle => tracks.some(track => track.net !== obstacle.net))
  if (!foreign.length) return
  const { select, fallback } = await readBottomCopperClearance(target, before, [...tracks.map(track => track.net), ...foreign.map(obstacle => obstacle.net)],
    `Track / ${copper}`, holeSpacingVerified)
  const selected = new Map<string, ReturnType<typeof select>>()
  for (const track of tracks) for (const obstacle of foreign) {
    if (obstacle.net === track.net) continue
    // Obrounds and circular vias are a segment or point swept by a circle.
    const diameter = 'kind' in obstacle ? Math.min(...obstacle.sizeNm) : 0
    const core = obstacle.sizeNm.map(size => size - diameter)
    for (const [i, end] of track.pointsNm.slice(1).entries()) {
      const start = track.pointsNm[i]!
      const gap = segmentRectDistance(start, end, obstacle.centerNm, core) - (track.widthNm + diameter) / 2
      const rule = select(track, start, end, obstacle)
      selected.set(JSON.stringify(rule), rule)
      if (gap > rule.clearanceNm + 1) continue
      const via = copper === 'Via'
      const spacingViolation = { ...rule, trackId: track.id, segmentIndex: i, ...(via ? { viaId: obstacle.id } : { padId: obstacle.id }),
        nets: [track.net, obstacle.net], gapNm: Math.floor(gap) }
      const label = { net: '网络', netClass: '网络类', netPair: '网络对', region: '区域', default: '' }[rule.source]
      const name = 'selectors' in rule && rule.selectors ? rule.selectors.map(selector => selector.name).join(' / ') : 'name' in rule ? rule.name : undefined
      const binding = name ? `，${label} ${name}` : ''
      throw Object.assign(new Error(`底层走线与跨网${via ? '通孔' : '焊盘'}间距不足：${track.net} / ${obstacle.net || '无网络'}，${obstacle.id}，${spacingViolation.gapNm} nm < ${rule.clearanceNm} nm（${rule.rule}${binding}）。`),
        { spacingViolation })
    }
  }
  return fallback ?? [...selected.values()]
}

async function checkBottomViaPadClearance(target: PcbInspectTarget, vias: ThroughVia[], pads: BottomSmdPad[],
  before: Observation, holeSpacingVerified: boolean) {
  const foreign = pads.filter(pad => vias.some(via => via.net !== pad.net))
  if (!foreign.length) return undefined
  const { select, fallback } = await readBottomCopperClearance(target, before, [...vias.map(via => via.net), ...foreign.map(pad => pad.net)],
    'Via / SMD Pad', holeSpacingVerified)
  const selected = new Map<string, ReturnType<typeof select>>()
  for (const via of vias) for (const pad of foreign) {
    if (via.net === pad.net) continue
    const diameter = 'kind' in pad ? Math.min(...pad.sizeNm) : 0
    const delta = via.atNm.map((coordinate, axis) =>
      Math.max(Math.abs(coordinate - pad.centerNm[axis]!) - (pad.sizeNm[axis]! - diameter) / 2, 0))
    const gap = Math.hypot(...delta) - (via.diameterNm + diameter) / 2
    const rule = select({ net: via.net, widthNm: via.diameterNm }, via.atNm, via.atNm, pad)
    selected.set(JSON.stringify(rule), rule)
    if (gap > rule.clearanceNm + 1) continue
    const spacingViolation = { ...rule, viaId: via.id, padId: pad.id, nets: [via.net, pad.net], gapNm: Math.floor(gap) }
    const message = `通孔与底层跨网焊盘间距不足：${via.id} / ${pad.id}，${spacingViolation.gapNm} nm < ${rule.clearanceNm} nm（${rule.rule}）。`
    throw Object.assign(new Error(message), { spacingViolation })
  }
  return fallback ?? [...selected.values()]
}

type BottomVia = { id: string; kind: 'via'; net: string; centerNm: number[]; sizeNm: number[] }

function savedBottomVias(before: Observation): BottomVia[] {
  const existing = before.objects.vias
  if (existing.status !== 'observed' || !Array.isArray(existing.value)) throw new Error('底层走线试验缺少已核验的通孔清单。')
  const mil = (value: unknown) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value * 25_400) > 1e9) throw new Error('底层通孔尺寸或位置无法核验。')
    return value * 25_400
  }
  return existing.value.map((row): BottomVia => {
    if (row.ViaType !== 0 || (row.DesignRuleBlindViaName !== null && row.DesignRuleBlindViaName !== '') ||
        typeof row.PrimitiveId !== 'string' || !row.PrimitiveId || (row.Net !== null && typeof row.Net !== 'string')) {
      throw new Error('底层走线试验仅支持已核验的普通镀通孔。')
    }
    const diameter = mil(row.Diameter)
    const drill = mil(row.HoleDiameter)
    if (drill <= 0 || diameter <= drill) throw new Error('底层通孔孔径或外径不受支持。')
    return { id: row.PrimitiveId, kind: 'via', net: row.Net ?? '', centerNm: [mil(row.X), mil(row.Y)], sizeNm: [diameter, diameter] }
  })
}

function bottomVia({ id, net, atNm, diameterNm }: ThroughVia): BottomVia {
  return { id, kind: 'via', net, centerNm: atNm, sizeNm: [diameterNm, diameterNm] }
}

export async function checkBottomViaSpacing(target: PcbInspectTarget, before: Observation, existing: BottomVia[],
  candidates: BottomVia[], holeSpacingVerified: boolean) {
  const existingCount = existing.length
  const all = [...existing, ...candidates]
  if (!candidates.length || !candidates.some(via => all.some(other => other.net !== via.net))) return
  const { select, fallback } = await readBottomCopperClearance(target, before, all.map(via => via.net), 'Via / Via', holeSpacingVerified)
  const selected = new Map<string, ReturnType<typeof select>>()
  for (const [index, via] of candidates.entries()) for (const other of all.slice(0, existingCount + index)) {
    if (via.net === other.net) continue
    const [x, y] = via.centerNm
    const diameter = via.sizeNm[0]!
    const gap = Math.hypot(x! - other.centerNm[0]!, y! - other.centerNm[1]!) - (diameter + other.sizeNm[0]!) / 2
    const rule = select({ net: via.net, widthNm: diameter }, via.centerNm, via.centerNm, other)
    selected.set(JSON.stringify(rule), rule)
    if (gap > rule.clearanceNm + 1) continue
    const spacingViolation = { ...rule, viaId: via.id, otherViaId: other.id, nets: [via.net, other.net], gapNm: Math.floor(gap) }
    throw Object.assign(new Error(`底层跨网通孔间距不足：${via.id} / ${other.id}，${spacingViolation.gapNm} nm < ${rule.clearanceNm} nm（${rule.rule}）。`),
      { spacingViolation })
  }
  return fallback ?? [...selected.values()]
}

async function checkFootprintTrackClearance(target: PcbInspectTarget, operations: typeof patchSchema.static.operations, tracks: FootprintTrack[]) {
  const additions = operations.filter(op => op.type === 'drawTrace')
  const constraints = []
  for (const layer of [1, 2] as const) {
    const added = additions.filter(op => op.layer === (layer === 1 ? 'Top' : 'Bottom'))
    const foreign = tracks.filter(track => track.layer === layer && added.some(op => op.net !== track.net))
    if (!foreign.length) continue
    const constraint = await readDefaultCopperClearance(target, [...added.map(op => op.net), ...foreign.map(track => track.net)], layer, 'Track / Track')
    for (const op of added) for (const track of foreign) {
      if (op.net === track.net) continue
      const [a, b] = track.pointsNm
      // A horizontal or vertical centerline is a degenerate rectangle.
      const center = a!.map((coord, i) => (coord + b![i]!) / 2)
      const size = a!.map((coord, i) => Math.abs(coord - b![i]!))
      const gap = Math.min(...op.pointsNm.slice(1).map((end, i) => segmentRectDistance(op.pointsNm[i]!, end, center, size))) -
        (op.widthNm + track.widthNm) / 2
      if (gap <= constraint.clearanceNm + 1) {
        throw new Error(`走线与跨网封装铜线间距不足：${op.net} / ${track.net}，${track.id}，${Math.floor(gap)} nm，规则要求 ${constraint.clearanceNm} nm（${constraint.rule}）。`)
      }
    }
    constraints.push({ layer, ...constraint })
  }
  return constraints
}

async function checkFootprintFillClearance(target: PcbInspectTarget, operations: typeof patchSchema.static.operations, fills: FootprintFill[]) {
  const additions = operations.filter(op => op.type === 'drawTrace')
  const constraints = []
  for (const layer of [1, 2] as const) {
    const added = additions.filter(op => op.layer === (layer === 1 ? 'Top' : 'Bottom'))
    const foreign = fills.filter(fill => fill.layer === layer && added.some(op => op.net !== fill.net))
    if (!foreign.length) continue
    const constraint = await readDefaultCopperClearance(target, [...added.map(op => op.net), ...foreign.map(fill => fill.net)], layer, 'Track / Fill Region/Teardrop')
    for (const op of added) for (const fill of foreign) {
      if (op.net === fill.net) continue
      const bounds = rectangleBounds(fill.contourNm)
      if (!bounds) throw new Error(`封装填充 ${fill.id} 不是已核验矩形。`)
      const center = [(bounds[0]! + bounds[2]!) / 2, (bounds[1]! + bounds[3]!) / 2]
      const size = [bounds[2]! - bounds[0]!, bounds[3]! - bounds[1]!]
      const gap = Math.min(...op.pointsNm.slice(1).map((end, i) => segmentRectDistance(op.pointsNm[i]!, end, center, size))) - op.widthNm / 2
      const nativeSize = size.map(value => value + fill.edgeWidthNm)
      const nativeGap = Math.min(...op.pointsNm.slice(1).map((end, i) => segmentRectDistance(op.pointsNm[i]!, end, center, nativeSize))) - op.widthNm / 2
      if (nativeGap <= constraint.clearanceNm + 1) throw new Error(`走线与跨网封装填充间距不足：${op.net} / ${fill.net}，${fill.id}，原生包围盒 ${Math.floor(nativeGap)} nm，Gerber 铜距 ${Math.floor(gap)} nm，规则要求 ${constraint.clearanceNm} nm（${constraint.rule}）。`)
    }
    constraints.push({ layer, ...constraint })
  }
  return constraints
}

async function trialWrite(target: PcbInspectTarget, operations: typeof patchSchema.static.operations) {
  return invokeEasyedaCli<{ changedParts: string[]; addedLines: string[]; addedVias: { id: string; candidateId: string }[]; readbackError?: string }>(`
const target = ${JSON.stringify(target)};
const operations = ${JSON.stringify(operations)};
const component = eda.pcb_PrimitiveComponent;
const lines = eda.pcb_PrimitiveLine;
const vias = eda.pcb_PrimitiveVia;
const moved = [];
const added = [];
const addedVias = [];
async function guard() {
  const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  if (doc?.uuid !== target.pcbUuid || doc?.parentProjectUuid !== target.projectUuid) throw Error('试验副本画布已切换。');
}
const exact = (a,b,scale) => Number.isFinite(a) && Math.abs(a*scale-b)<0.5;
const angleDelta = (a,b) => ((a-b+720)%360);
const toNm = mil => Math.round(mil*25400);
const padsFor = async id => await component.getAllPinsByPrimitiveId(id);
await guard();
// Place landings before their attached traces so the renderer does not rework staged endpoints.
const ordered=[...operations.filter(op=>op.type==='placeThroughVia'),...operations.filter(op=>op.type!=='placeThroughVia')];
for (const op of ordered) {
  if (op.type==='move') {
    const before=await component.get(op.partId);
    if (before?.getState_PrimitiveId()!==op.partId || before.getState_PrimitiveLock()!==false || before.getState_Layer()!==1) {
      throw Error('需要可识别的未锁定顶层器件。');
    }
    const [x,y]=op.anchorNm.map(n=>n/25400);
    const rotation=op.rotationUdeg/1000000;
    const origin=[before.getState_X(),before.getState_Y()].map(toNm);
    const turn=angleDelta(rotation,before.getState_Rotation())/90;
    if (!Number.isInteger(turn)) throw Error('PCB 试验仅支持直角旋转。');
    const expected=new Map();
    for (const pad of await padsFor(op.partId)) {
      if (pad.getState_Hole()!=null || pad.getState_Layer()!==1) throw Error('试验移动仅支持顶层 SMD 器件。');
      const dx=toNm(pad.getState_X())-origin[0],dy=toNm(pad.getState_Y())-origin[1];
      const [rx,ry]=[[dx,dy],[-dy,dx],[-dx,-dy],[dy,-dx]][turn];
      expected.set(pad.getState_PrimitiveId(),[op.anchorNm[0]+rx,op.anchorNm[1]+ry,pad.getState_Net(),pad.getState_PadNumber()]);
    }
    if (expected.size===0) throw Error('试验器件没有可核对的焊盘。');
    await guard();
    const changed=await component.modify(op.partId,{x,y,rotation,layer:1});
    await guard();
    const fresh=await component.get(op.partId);
    if (changed?.getState_PrimitiveId()!==op.partId || fresh?.getState_PrimitiveId()!==op.partId ||
        !exact(fresh.getState_X(),op.anchorNm[0],25400) || !exact(fresh.getState_Y(),op.anchorNm[1],25400) ||
        angleDelta(fresh.getState_Rotation(),rotation)!==0 || fresh.getState_Layer()!==1) throw Error('EDA 量化后器件姿态不符。');
    const pads=await padsFor(op.partId);
    if (pads.length!==expected.size || pads.some(pad=>{
      const p=expected.get(pad.getState_PrimitiveId());
      return !p || !exact(pad.getState_X(),p[0],25400) || !exact(pad.getState_Y(),p[1],25400) || pad.getState_Net()!==p[2] || pad.getState_PadNumber()!==p[3];
    })) throw Error('EDA 移动后的焊盘位置或归属不符。');
    moved.push(op.partId);
  } else if (op.type==='placeThroughVia') {
    await guard();
    const via=await vias.create(op.net,...op.atNm.map(n=>n/25400),op.drillNm/25400,op.diameterNm/25400,0,null,null,false);
    const id=via?.getState_PrimitiveId();
    if (typeof id!=='string' || !id || addedVias.some(row=>row.id===id)) throw Error('原生通孔 ID 不明确。');
    addedVias.push({id,candidateId:op.id});
  } else {
    for (let n=1;n<op.pointsNm.length;n++) {
      const a=op.pointsNm[n-1],b=op.pointsNm[n];
      const layer=op.layer==='Top'?1:2;
      await guard();
      const line=await lines.create(op.net,layer,...a.map(n=>n/25400),...b.map(n=>n/25400),op.widthNm/25400,false);
      const id=line?.getState_PrimitiveId();
      if (!id || added.some(x=>x.id===id)) throw Error('原生试验走线 ID 不明确。');
      added.push({id,candidateId:op.id,net:op.net,layer,width:op.widthNm,a,b});
    }
  }
}
for (const entry of added) {
  await guard();
  const line=await lines.get(entry.id);
  const actual=line && {id:line.getState_PrimitiveId(),layer:line.getState_Layer(),net:line.getState_Net(),width:line.getState_LineWidth(),
    start:[line.getState_StartX(),line.getState_StartY()],end:[line.getState_EndX(),line.getState_EndY()]};
  const matches=(a,b)=>actual.start.every((n,i)=>exact(n,a[i],25400)) && actual.end.every((n,i)=>exact(n,b[i],25400));
  if (actual?.id!==entry.id || actual.net!==entry.net || actual.layer!==entry.layer ||
      !exact(actual.width,entry.width,25400) || !(matches(entry.a,entry.b)||matches(entry.b,entry.a))) {
    return {changedParts:moved,addedLines:added.map(row=>row.id),addedVias,readbackError:'独立走线回读与试验变更不符：'+JSON.stringify({expected:entry,actual})};
  }
}
await guard();
return {changedParts:moved,addedLines:added.map(row=>row.id),addedVias};`, { projectUuid: target.projectUuid, documentId: target.pcbUuid }, { verifiesProject: true, timeoutMs: 55_000 })
}

function trialGroup(target: PcbInspectTarget, action: 'begin' | 'commit' | 'rollback', groupId?: string) {
  return invokeEasyedaCli<string | true>(`
const target = ${JSON.stringify(target)};
const action = ${JSON.stringify(action)};
const groupId = ${JSON.stringify(groupId ?? null)};
const active=await eda.dmt_SelectControl.getCurrentDocumentInfo();
if (active?.uuid!==target.pcbUuid || active.parentProjectUuid!==target.projectUuid) throw Error('试验 PCB 不在活动画布。');
const pcb = eda.pcb_Document;
if (action==='begin') {
  const group = await pcb.beginCommandGroup('Boardx PCB SDK trial');
  if (typeof group?.groupId==='string' && group.groupId) return group.groupId;
  throw Error('原生试验命令组无法开启。');
}
if (typeof groupId!=='string' || !groupId) throw Error('缺少原生试验命令组。');
if (action==='rollback') {
  if (await pcb.rollbackCommandGroup(groupId)!==true) throw Error('试验命令组撤回未确认。');
  return true;
}
if (await pcb.commitCommandGroup(groupId)!==true) throw Error('试验命令组提交未确认。');
const stillActive=await eda.dmt_SelectControl.getCurrentDocumentInfo();
if (stillActive?.uuid!==target.pcbUuid || stillActive.parentProjectUuid!==target.projectUuid) throw Error('提交后活动画布变化，未保存。');
if (await pcb.save()!==true) throw Error('未收到试验副本保存回执。');
return true;`, { projectUuid: target.projectUuid, documentId: target.pcbUuid }, { verifiesProject: true, timeoutMs: 35_000 })
}

async function repourTrial(target: PcbInspectTarget) {
  return invokeEasyedaCli<boolean>(`
const target=${JSON.stringify(target)};
async function guard(){const doc=await eda.dmt_SelectControl.getCurrentDocumentInfo();if(doc?.uuid!==target.pcbUuid||doc.parentProjectUuid!==target.projectUuid)throw Error('重铺时试验画布已切换。');}
await guard();
const rebuilt=await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
await guard();
return Array.isArray(rebuilt) && rebuilt.length>0;`,
  { projectUuid: target.projectUuid, documentId: target.pcbUuid }, { verifiesProject: true, timeoutMs: 95_000 })
}

async function verifyPouredArtwork(target: PcbInspectTarget, observation: Observation, contours: PouredContour[], signal?: AbortSignal) {
  signal?.throwIfAborted()
  const result = confirmPouredCopper(await exportPcbManufacturingArchive(target), contours, true)
  if (result.islands.length !== contours.length) throw new Error('试验覆铜的制造轮廓、描边或钻孔无法核验。')
  const repeated = await inspectEasyedaPcb(target, signal)
  if (unchangedObjects(repeated) !== unchangedObjects(observation)) throw new Error('试验 PCB 在制造导出期间发生变化。')
  return result
}

async function verifyFixedArtwork(target: PcbInspectTarget, observation: Observation, slots: NonPlatedSlot[], pads: BottomSmdPad[], tracks: FootprintTrack[], fills: FootprintFill[], signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (!slots.length && !pads.length && !tracks.length && !fills.length) return {}
  const archive = await exportPcbManufacturingArchive(target)
  const slotArtwork = slots.length ? confirmNonPlatedSlots(archive, slots) : undefined
  const bottomArtwork = pads.length ? confirmBottomSmdPads(archive, pads) : undefined
  const footprintArtwork = tracks.length ? confirmFootprintTracks(archive, tracks) : undefined
  const footprintFillArtwork = fills.length ? confirmFootprintFills(archive, fills) : undefined
  if (footprintFillArtwork) await verifyFootprintFillCanvas(target, fills)
  if (footprintArtwork) {
    const owners = [...new Map(tracks.map(track => [track.ownerId, track.footprintUuid]))]
    const matched = await invokeEasyedaCli<boolean>(`
const {target,owners}=${JSON.stringify({ target, owners })};
async function guard(){const d=await eda.dmt_SelectControl.getCurrentDocumentInfo();if(d?.uuid!==target.pcbUuid||d.parentProjectUuid!==target.projectUuid)throw Error('试验 PCB 已失去活动目标。');}
await guard();
for(const [id,uuid] of owners){
  const part=await eda.pcb_PrimitiveComponent.get(id);
  if(part?.getState_PrimitiveId()!==id || part.getState_Footprint()?.uuid!==uuid) return false;
}
await guard();
return true;`, { projectUuid: target.projectUuid, documentId: target.pcbUuid }, { verifiesProject: true, timeoutMs: 25_000 })
    if (matched !== true) throw new Error('活动画布中的封装铜线归属无法与保存版核对。')
  }
  if (unchangedObjects(await inspectEasyedaPcb(target, signal)) !== unchangedObjects(observation)) {
    throw new Error('试验 PCB 在固定铜形及非镀槽孔制造导出期间发生变化。')
  }
  return { slotArtwork, bottomArtwork, footprintArtwork, footprintFillArtwork }
}

export async function runPcbSdkTrial(workspace: string, sourcePath: string, target: PcbInspectTarget, planId: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const plan = await verifyRecordedPlan(await realpath(workspace), target, planId, signal)
  if (plan.projectionOutdated) throw new Error('PCB 投影已更新。请基于同一快照重新规划，再运行原生试验。')
  const candidate = plan.candidates[0] ?? plan.rejected[0]
  if (!Value.Check(candidateSchema, candidate)) throw new Error('存在硬违规或超出试验变更范围，不运行原生试验。')
  const patch = candidate.changeSet
  const vias = patch.operations.filter(op => op.type === 'placeThroughVia')
  if (vias.length && (vias.some(via => via.diameterNm <= via.drillNm) || !patch.requiredConnections.length ||
      !patch.operations.some(op => op.type === 'drawTrace') || patch.operations.some(op => op.type === 'move'))) {
    throw new Error('通孔原生试验要求孔径小于外径、指定走线与连通端点，且不能同时移动器件。')
  }
  if (patch.operations.reduce((total, op) => total + (op.type === 'drawTrace' ? op.pointsNm.length - 1 : 0), 0) > 48) {
    throw new Error('同一试验最多创建 48 段走线。')
  }
  const observed = await readPcbObservation(workspace, target, plan.snapshotId, signal)
  const source = await realpath(sourcePath)
  const topPolygons = observed.topPolygonEvidence
  const pouredCopper = observed.pouredCopperEvidence
  const baseline = await compareSavedPcb(source, target, async () => observed, signal, !!topPolygons, !!pouredCopper)
  if (baseline.parity !== 'matched') throw new Error('源工程磁盘版本和候选快照不同。')
  if (topPolygons && (topPolygons.boardRevision !== baseline.boardRevision || topPolygons.manifestRevision !== baseline.manifestRevision ||
      topPolygons.padIds.some(id => !baseline.topPolygonContours?.some(pad => pad.id === id)))) {
    throw new Error('已核验的顶层多边形焊盘证据与当前保存版不一致，请重新采集。')
  }
  if (pouredCopper && (pouredCopper.boardRevision !== baseline.boardRevision || pouredCopper.manifestRevision !== baseline.manifestRevision ||
      pouredCopper.islands.some(island => !baseline.pouredContours?.some(contour =>
        contour.id === island.id && contour.edgeWidthNm === island.edgeWidthNm)))) {
    throw new Error('已核验的覆铜证据与当前保存版不一致，请重新采集。')
  }
  const pours = pouredCopper?.islands.length ? baseline.pouredContours ?? [] : []
  const slots = baseline.nonPlatedSlots ?? []
  const bottomPads = [...baseline.bottomRectPads ?? [], ...baseline.bottomOvalPads ?? []]
  const embeddedTracks = baseline.embeddedTracks ?? []
  const footprintFills = baseline.footprintFills ?? []
  if (baseline.unsupportedFootprintCopper) throw new Error('试验无法核验封装中的其他内嵌铜形。')
  const fillEvidence = observed.footprintFillEvidence
  if ((footprintFills.length || fillEvidence?.fills.length) && (!fillEvidence || fillEvidence.boardRevision !== baseline.boardRevision ||
      fillEvidence.manifestRevision !== baseline.manifestRevision || JSON.stringify(fillEvidence.fills) !== JSON.stringify(footprintFills))) {
    throw new Error('封装填充缺少当前保存版的制造证据，请用 pcb_inspect.verifyFootprintFills 重新采集并规划。')
  }
  if ((embeddedTracks.length || footprintFills.length) && patch.operations.some(op => op.type === 'move' ||
      op.type === 'placeThroughVia' && [...embeddedTracks, ...footprintFills].some(copper => op.net !== copper.net))) {
    throw new Error('封装铜形试验只允许新增走线及与全部已核验封装铜形同网的通孔。')
  }
  if (footprintFills.length && patch.operations.some(op => op.type === 'drawTrace' &&
      op.pointsNm.slice(1).some(([x, y], i) => x !== op.pointsNm[i]![0] && y !== op.pointsNm[i]![1]))) {
    throw new Error('封装矩形填充试验仅核验水平和垂直走线。')
  }
  for (const via of vias) for (const fill of footprintFills) {
    const [left, bottom, right, top] = rectangleBounds(fill.contourNm)!
    const [x, y] = via.atNm
    if (Math.hypot(Math.max(left! - x, x - right!, 0), Math.max(bottom! - y, y - top!, 0)) <= via.drillNm / 2 + 20) {
      throw new Error(`新增镀通孔钻孔会与封装填充 ${fill.id} 相交。`)
    }
  }
  if (patch.operations.some(op => op.type === 'move' && slots.some(slot => slot.ownerId === op.partId))) {
    throw new Error('试验不能移动包含固定非镀槽孔的器件。')
  }
  if (pours.length) {
    const verifiedIds = new Set(pouredCopper!.islands.map(island => island.id))
    if (pours.length !== baseline.checked.poured?.saved || verifiedIds.size !== pours.length ||
        pours.some(contour => !verifiedIds.has(contour.id) || !rectangularPour(contour)) || !patch.requiredConnections.length ||
        patch.operations.some(op => op.type !== 'drawTrace' || op.pointsNm.slice(1).some(([x, y], i) => x !== op.pointsNm[i]![0] && y !== op.pointsNm[i]![1]))) {
      throw new Error('重铺试验要求所有铜岛已制造核验且为矩形、只增水平或垂直走线，并指定连通端点。')
    }
  }
  const parent = join(tmpdir(), 'opencode')
  await mkdir(parent, { recursive: true })
  const cloneDir = await realpath(await mkdtemp(join(parent, 'boardx-pcb-trial-')))
  const destination = join(cloneDir, 'project')
  await mkdir(destination)
  const assertSourceUnchanged = await copyFixture(dirname(source), destination, signal)
  await assertSourceUnchanged()
  const dest = join(destination, basename(source))
  const trialTarget = { projectUuid: digest(destination), pcbUuid: target.pcbUuid }
  let trialWriteAttempted = false
  try {
    const copied = await compareSavedPcb(dest, trialTarget, async () => ({ ...observed, target: trialTarget }), signal)
    if (copied.manifestRevision !== baseline.manifestRevision || copied.boardRevision !== baseline.boardRevision) {
      throw new Error('复制前后源工程的保存版本不同，不运行试验。')
    }
    const checked = await checkTrial(dest, trialTarget, observed, patch, vias, pours, slots, bottomPads, embeddedTracks, footprintFills,
      () => { trialWriteAttempted = true }, signal)
    await assertSourceUnchanged()
    const evidence = { planId, candidateId: candidate.candidateId, sourceTarget: target, trialTarget, trialManifest: dest,
      status: 'verified_on_copy', sourceUnchanged: true, trialWriteAttempted, ...checked, readyForWrite: false }
    const publication = await registerVerifiedPcbCopy(workspace, { ...evidence, sourceManifest: source }, signal)
    const receipt = { ...evidence, ...publication }
    await writeFile(join(cloneDir, 'trial-receipt.json'), JSON.stringify(receipt, null, 2), { flag: 'wx' })
    return receipt
  } catch (error) {
    const sourceUnchanged = await assertSourceUnchanged().then(() => true, () => false)
    const failure = { planId, trialTarget, trialManifest: dest, status: 'trial_incomplete', sourceUnchanged, trialWriteAttempted,
      rollbackVerified: error instanceof Error && 'rollbackVerified' in error && error.rollbackVerified === true,
      ...(error instanceof Error && 'spacingViolation' in error ? { spacingViolation: error.spacingViolation } : {}),
      ...(error instanceof Error && 'widthViolation' in error ? { widthViolation: error.widthViolation } : {}),
      ...(error instanceof Error && 'viaSizeViolation' in error ? { viaSizeViolation: error.viaSizeViolation } : {}),
      ...(error instanceof Error && 'holeSpacingViolation' in error ? { holeSpacingViolation: error.holeSpacingViolation } : {}),
      error: error instanceof Error ? error.message : String(error) }
    await writeFile(join(cloneDir, 'trial-failure.json'), JSON.stringify(failure, null, 2), { flag: 'wx' }).catch(() => undefined)
    throw Object.assign(new Error(`${failure.error} 试验记录：${cloneDir}`), { trialFailure: failure })
  }
}

async function checkTrial(dest: string, trialTarget: PcbInspectTarget, observed: Observation, patch: typeof patchSchema.static,
   vias: ThroughVia[], pours: PouredContour[], slots: NonPlatedSlot[], bottomPads: BottomSmdPad[],
   embeddedTracks: FootprintTrack[], footprintFills: FootprintFill[], onWrite: () => void, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const topPolygons = topPolygonTerminals(observed)
  const checked = await withOfflinePcbTrial(dest, trialTarget, async () => {
    const before = await inspectEasyedaPcb(trialTarget, signal, undefined, true)
    if (unchangedObjects(before) !== unchangedObjects(observed)) throw new Error('试验副本的原生几何、规则或网表与候选基线不同。')
    const baselineDrc = summarizeDrc(before)
    if (!baselineDrc || baselineDrc.status === 'unknown') throw new Error('试验副本未取得完整原生 DRC 基线。')
    const fixedArtwork = await verifyFixedArtwork(trialTarget, before, slots, bottomPads, embeddedTracks, footprintFills, signal)
    const viaConstraints = vias.length ? await readViaConstraints(trialTarget, vias) : undefined
    if (viaConstraints) checkDrillSpacing(before, vias, viaConstraints, new Set(topPolygons.map(pad => pad.id)), slots)
    const holeSpacingVerified = !!viaConstraints?.holeSpacingRegions?.length
    const bottomTracks = patch.operations.filter(op => op.type === 'drawTrace').filter(op => op.layer === 'Bottom')
    const bottomPadClearance = await checkBottomClearance(trialTarget, bottomTracks, bottomPads, before, 'SMD Pad', holeSpacingVerified)
    const bottomViaPadClearance = await checkBottomViaPadClearance(trialTarget, vias, bottomPads, before, holeSpacingVerified)
    const fixedVias = bottomTracks.length || vias.length ? savedBottomVias(before) : []
    const candidateVias = vias.map(bottomVia)
    const bottomViaSpacing = await checkBottomViaSpacing(trialTarget, before, fixedVias, candidateVias, holeSpacingVerified)
    const bottomViaClearance = bottomTracks.length ? await checkBottomClearance(trialTarget, bottomTracks,
      [...fixedVias, ...candidateVias], before, 'Via', holeSpacingVerified) : undefined
    const trackConstraints = await readTrackConstraints(trialTarget, patch.operations, invokeEasyedaCli, holeSpacingVerified)
    const footprintTrackClearance = embeddedTracks.length ? await checkFootprintTrackClearance(trialTarget, patch.operations, embeddedTracks) : undefined
    const footprintFillClearance = footprintFills.length ? await checkFootprintFillClearance(trialTarget, patch.operations, footprintFills) : undefined
    signal?.throwIfAborted()
    onWrite()
    const groupId = await trialGroup(trialTarget, 'begin')
    if (typeof groupId !== 'string' || !groupId) throw new Error('试验未收到有效的原生命令组 ID。')
    // The native mutation may outlive an invoke timeout. Never abandon or resend it.
    const applied = await trialWrite(trialTarget, patch.operations)
    const repoured = pours.length && !applied.readbackError ? await repourTrial(trialTarget) : false
    let staged
    try {
      if (applied.readbackError) throw new Error(applied.readbackError)
      if (pours.length && !repoured) throw new Error('未确认原生重铺结果。')
      staged = await checkStagedTrial(trialTarget, before, applied, patch, topPolygons, pours, footprintFills, bottomPads, signal)
      signal?.throwIfAborted()
    } catch (error) {
      // The mutation returned; no subsequent native write has been sent.
      try {
        await trialGroup(trialTarget, 'rollback', groupId)
        const restored = await inspectEasyedaPcb(trialTarget)
        if (unchangedObjects(restored) !== unchangedObjects(before)) throw new Error('撤回后的画布与基线不一致。')
        const disk = await compareSavedPcb(dest, trialTarget, async () => restored)
        if (disk.parity !== 'matched') throw new Error('撤回后保存文件与画布不一致。')
      } catch (rollbackError) {
        throw new Error(`${error instanceof Error ? error.message : String(error)}；试验撤回未核验：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`)
      }
      throw Object.assign(new Error(error instanceof Error ? error.message : String(error), { cause: error }), { rollbackVerified: true })
    }
    await trialGroup(trialTarget, 'commit', groupId)
    let committedDrc: ReturnType<typeof summarizeDrc>
    let committedCanvas: Observation | undefined
    const saved = await compareSavedPcb(dest, trialTarget, async () => {
      const canvas = await inspectEasyedaPcb(trialTarget, signal, undefined, true)
      if (unchangedObjects(canvas) !== unchangedObjects(staged.observation)) throw new Error('试验副本提交后状态与核验结果不同。')
      committedCanvas = canvas
      committedDrc = summarizeDrc(canvas, before, undefined, staged.repour?.ids)
      if (!committedDrc || !('difference' in committedDrc) || committedDrc.difference !== 'no_new_violations') {
        throw new Error(`试验副本提交后 DRC 检查未通过：${JSON.stringify(committedDrc)}`)
      }
      return canvas
    }, signal, topPolygons.length > 0, !!staged.repour)
    if (saved.parity !== 'matched' || topPolygons.some(pad => !saved.topPolygonContours?.some(contour => contour.id === pad.id))) {
      throw new Error('试验副本保存版与实际画布不同。')
    }
    if (staged.repour && JSON.stringify(saved.pouredContours?.sort((a, b) => a.id.localeCompare(b.id))) !== JSON.stringify(staged.repour.contours)) {
      throw new Error('试验保存的覆铜与制造核验结果不一致。')
    }
    if (slots.length && JSON.stringify(saved.nonPlatedSlots) !== JSON.stringify(slots)) throw new Error('保存后的非镀槽孔与基线不同。')
    if (bottomPads.length && JSON.stringify([...saved.bottomRectPads ?? [], ...saved.bottomOvalPads ?? []]) !== JSON.stringify(bottomPads)) {
      throw new Error('保存后的底层贴片焊盘与基线不同。')
    }
    if (saved.unsupportedFootprintCopper || JSON.stringify(saved.embeddedTracks ?? []) !== JSON.stringify(embeddedTracks)) {
      throw new Error('保存后的封装铜形或归属与基线不同。')
    }
    if (JSON.stringify(saved.footprintFills ?? []) !== JSON.stringify(footprintFills)) throw new Error('保存后的封装填充或归属与基线不同。')
    return { applied, saved, groupId, ...staged, committedCanvas, drc: committedDrc, trackConstraints, viaConstraints,
      ...fixedArtwork, bottomPadClearance, bottomViaClearance, bottomViaPadClearance, bottomViaSpacing, footprintTrackClearance, footprintFillClearance }
  })
  signal?.throwIfAborted()
  const reopened = await withOfflinePcbTrial(dest, trialTarget, async () => {
    const checkDrc = !!(checked.repour || slots.length || bottomPads.length || embeddedTracks.length || footprintFills.length)
    const canvas = await inspectEasyedaPcb(trialTarget, signal, undefined, checkDrc)
    if (unchangedObjects(canvas) !== unchangedObjects(checked.observation)) throw new Error('试验副本重开后原生状态不同。')
    const saved = await compareSavedPcb(dest, trialTarget, async () => canvas, signal)
    if (saved.parity !== 'matched' || saved.sourceRevision !== checked.saved.sourceRevision) throw new Error('试验副本重开后保存版本不同。')
    const artwork = checked.repour ? await verifyPouredArtwork(trialTarget, canvas, checked.repour.contours, signal) : undefined
    const fixedArtwork = await verifyFixedArtwork(trialTarget, canvas, slots, bottomPads, embeddedTracks, footprintFills, signal)
    if (checkDrc) {
      const replayDrc = summarizeDrc(canvas, checked.committedCanvas)
      if (!replayDrc || !('removedCount' in replayDrc) || replayDrc.difference !== 'no_new_violations' || replayDrc.removedCount !== 0) {
        throw new Error('试验副本重开后 DRC 与保存时不同。')
      }
    }
    for (const { endpoints, proof } of checked.connections) {
      const repeated = await inspectPcbConnection(trialTarget, endpoints, signal, undefined, topPolygons, checked.repour?.contours, footprintFills, bottomPads)
      if (repeated.status !== 'connected' || JSON.stringify(repeated.path) !== JSON.stringify(proof.path)) {
        throw new Error('试验副本重开后未能重现铜路径。')
      }
    }
    return { revision: saved.sourceRevision, artwork, ...fixedArtwork }
  })
  const bottomPadArtwork = checked.bottomArtwork && { before: checked.bottomArtwork, reopened: reopened.bottomArtwork }
  const rectArtwork = bottomPadArtwork?.before.pads.some(pad => !('kind' in pad)) ? {
    before: { ...bottomPadArtwork.before, pads: bottomPadArtwork.before.pads.filter(pad => !('kind' in pad)) },
    reopened: bottomPadArtwork.reopened && { ...bottomPadArtwork.reopened,
      pads: bottomPadArtwork.reopened.pads.filter(pad => !('kind' in pad)) },
  } : undefined
  return { reopened: reopened.revision, applied: checked.applied, saved: checked.saved, drc: checked.drc, connections: checked.connections.map(row => row.proof),
    ...(checked.repour ? { repour: { islands: checked.repour.contours, currentToOriginalIds: [...checked.repour.ids],
      stagedArtwork: checked.repour.artwork, reopenedArtwork: reopened.artwork, rawDrc: checked.repour.rawDrc } } : {}),
    ...(checked.slotArtwork ? { nonPlatedSlotArtwork: { before: checked.slotArtwork, reopened: reopened.slotArtwork } } : {}),
    ...(rectArtwork ? { bottomRectPadArtwork: rectArtwork } : {}),
    ...(bottomPadArtwork && bottomPads.some(pad => 'kind' in pad) ? { bottomSmdPadArtwork: bottomPadArtwork } : {}),
    ...(bottomPadArtwork ? { bottomPadClearance: checked.bottomPadClearance } : {}),
    ...(checked.bottomViaClearance ? { bottomViaClearance: checked.bottomViaClearance } : {}),
    ...(checked.bottomViaPadClearance ? { bottomViaPadClearance: checked.bottomViaPadClearance } : {}),
    ...(checked.bottomViaSpacing ? { bottomViaSpacing: checked.bottomViaSpacing } : {}),
    ...(checked.footprintArtwork ? { footprintTrackArtwork: { before: checked.footprintArtwork, reopened: reopened.footprintArtwork },
      footprintTrackClearance: checked.footprintTrackClearance } : {}),
    ...(checked.footprintFillArtwork ? { footprintFillArtwork: { before: checked.footprintFillArtwork, reopened: reopened.footprintFillArtwork },
      footprintFillClearance: checked.footprintFillClearance } : {}),
    nativeCommandGroup: { groupId: checked.groupId, status: 'committed' }, trackConstraints: checked.trackConstraints,
    viaConstraints: checked.viaConstraints }
}

async function checkStagedTrial(trialTarget: PcbInspectTarget, before: Observation, applied: Awaited<ReturnType<typeof trialWrite>>,
  patch: typeof patchSchema.static, topPolygons: ReturnType<typeof topPolygonTerminals>, pours: PouredContour[],
  footprintFills: FootprintFill[], bottomPads: BottomSmdPad[], signal?: AbortSignal) {
  const after = await inspectEasyedaPcb(trialTarget, signal, undefined, true)
  for (const kind of ['polylines', 'arcs', 'regions', 'fills', 'pours', 'poured'] as const) {
    if (kind === 'poured' && pours.length) continue
    if (before.objects[kind].status !== 'observed' || JSON.stringify(before.objects[kind]) !== JSON.stringify(after.objects[kind])) {
      throw new Error(`试验不能证明受保护类别 ${kind} 保持不变。`)
    }
  }
  const modifiedPads: string[] = []
  const originalParts = before.objects.components
  if (originalParts.status === 'observed' && Array.isArray(originalParts.value)) {
    for (const part of originalParts.value) if (applied.changedParts.includes(part.PrimitiveId)) {
      if (!Array.isArray(part.pads)) throw new Error('试验基线缺少已移动器件的焊盘归属。')
      modifiedPads.push(...part.pads.map((pad: { PrimitiveId: string }) => pad.PrimitiveId))
    }
  }
  const inventory = { components: applied.changedParts, lines: applied.addedLines, pads: modifiedPads, vias: applied.addedVias.map(via => via.id) }
  for (const kind of ['components', 'lines', 'pads', 'vias'] as const) {
    const changed = inventory[kind]
    const original = before.objects[kind], result = after.objects[kind]
    if (original.status !== 'observed' || result.status !== 'observed' || !Array.isArray(original.value) || !Array.isArray(result.value)) {
      throw new Error(`试验不能独立回读 ${kind}。`)
    }
    const rows = result.value
    const kept = (items: { PrimitiveId: string }[]) => items.filter(row => !changed.includes(row.PrimitiveId))
    if (changed.some(id => rows.filter(row => row.PrimitiveId === id).length !== 1) ||
        JSON.stringify(kept(original.value)) !== JSON.stringify(kept(rows))) {
      throw new Error(`试验副本有预期外的 ${kind} 变化。`)
    }
    if (kind === 'lines' && pours.length) {
      const segments = patch.operations.filter(op => op.type === 'drawTrace').flatMap(op =>
        op.pointsNm.slice(1).map((end, i) => ({ op, points: [op.pointsNm[i]!, end].map(String).sort() })))
      const toNm = (value: number) => Math.sign(value) * Math.round(Math.abs(value) * 25_400)
      if (applied.addedLines.length !== segments.length || segments.some(({ op, points }, i) => {
        const found = rows.find(line => line.PrimitiveId === applied.addedLines[i])
        if (!found || found.Layer !== (op.layer === 'Top' ? 1 : 2) || found.Net !== op.net || toNm(found.LineWidth) !== op.widthNm) return true
        const endpoints = [[found.StartX, found.StartY], [found.EndX, found.EndY]].map(pair => String(pair.map(toNm))).sort()
        return endpoints[0] !== points[0] || endpoints[1] !== points[1]
      })) throw new Error('重铺后走线与候选几何不同。')
    }
  }
  const afterVias = after.objects.vias
  const expectedVias = patch.operations.filter(op => op.type === 'placeThroughVia')
  if (applied.addedVias.length !== expectedVias.length || expectedVias.some(expected => {
    const assigned = applied.addedVias.find(row => row.candidateId === expected.id)
    const row = afterVias.status === 'observed' && Array.isArray(afterVias.value) && afterVias.value.find(row => row.PrimitiveId === assigned?.id)
    const exact = (actual: unknown, nm: number) => typeof actual === 'number' && Math.abs(actual * 25_400 - nm) < 0.5
    return !row || row.ViaType !== 0 || (row.DesignRuleBlindViaName !== '' && row.DesignRuleBlindViaName !== null) ||
      row.Net !== expected.net || row.PrimitiveLock !== false || !exact(row.X, expected.atNm[0]) || !exact(row.Y, expected.atNm[1]) ||
      !exact(row.HoleDiameter, expected.drillNm) || !exact(row.Diameter, expected.diameterNm)
  })) throw new Error('原生通孔的类型、尺寸、位置或网络与试验变更不符。')
  if (JSON.stringify(before.netlist) !== JSON.stringify(after.netlist)) throw new Error('试验副本的 PCB 逻辑网表发生变化。')
  const matched = pours.length ? matchRepouredContours(pours, after.objects) : undefined
  const repour = matched ? { ...matched, artwork: await verifyPouredArtwork(trialTarget, after, matched.contours, signal),
    rawDrc: summarizeDrc(after, before) } : undefined
  const drc = summarizeDrc(after, before, undefined, repour?.ids)
  if (!drc || !('difference' in drc) || drc.difference !== 'no_new_violations') throw new Error(`试验副本 DRC 检查未通过：${JSON.stringify(drc)}`)
  const components = after.objects.components
  const endpoints = new Map<string, { partId: string; padNumber: string }>()
  if (components.status === 'observed' && Array.isArray(components.value)) {
    for (const part of components.value) for (const pad of part.pads ?? []) {
      endpoints.set(pad.PrimitiveId, { partId: part.PrimitiveId, padNumber: pad.PadNumber })
    }
  }
  const connections = []
  const usedVias = new Set<string>()
  for (const [left, right] of patch.requiredConnections) {
    const a = endpoints.get(left), b = endpoints.get(right)
    if (!a || !b) throw new Error('试验连通端点不能在实际焊盘中唯一定位。')
    const proof = await inspectPcbConnection(trialTarget, [a, b], signal, undefined, topPolygons, repour?.contours, footprintFills, bottomPads)
    if (proof.status !== 'connected') {
      throw new Error(`试验副本未取得实际铜线连通证据：${JSON.stringify({ endpoints: [a, b], status: proof.status, reasons: proof.reasons })}。`)
    }
    proof.path?.forEach((node, index, path) => {
      const left = path[index - 1], right = path[index + 1]
      if (node.kind === 'throughVia' && left?.kind === 'line' && right?.kind === 'line' && left.layer !== right.layer) {
        usedVias.add(node.id)
      }
    })
    connections.push({ endpoints: [a, b] as [typeof a, typeof b], proof })
  }
  const unproven = applied.addedVias.filter(via => !usedVias.has(via.id))
  if (unproven.length) {
    const proof = { unproven, paths: connections.map(connection => connection.proof.path) }
    throw new Error(`试验未证明每个新增通孔都在要求的铜路径上完成跨层连接：${JSON.stringify(proof)}。`)
  }
  return { drc, connections, observation: after, repour }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [workspace, manifest, projectUuid, pcbUuid, planId, ...extra] = process.argv.slice(2)
  try {
    if (!workspace || !manifest || !projectUuid || !pcbUuid || !planId || extra.length) {
      throw new Error('用法：npm run pcb_sdk_trial -- <workspace> <manifest.eprj3> <projectUuid> <pcbUuid> <planId>')
    }
    console.log(JSON.stringify(await runPcbSdkTrial(workspace, manifest, { projectUuid, pcbUuid }, planId)))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
