// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { invokeEasyedaCli, withEasyedaPcbFolder } from './easyeda-cli.js'
import { edaDocumentTabStateScript } from './easyeda-document-state.js'
import { compareSavedPcb, rectangleBounds, type FootprintFill, type PlacementIdentityTarget } from './pcb-saved-source.js'
import { inspectPcbSchematicParity } from './pcb-netlist-parity.js'
import { inspectPcbConnection } from './pcb-connectivity.js'
import { confirmFootprintFills, confirmPouredCopper, confirmSolidTopPolygons, exportPcbManufacturingArchive,
  type PouredCopperEvidence, type TopPolygonEvidence } from './pcb-top-polygon.js'

const targetSchema = Type.Object({ projectUuid: Type.String({ pattern: '\\S', maxLength: 128 }), pcbUuid: Type.String({ pattern: '\\S', maxLength: 128 }) }, { additionalProperties: false })
const endpoint = Type.Object({ partId: Type.String({ pattern: '\\S', maxLength: 128 }), padNumber: Type.String({ pattern: '\\S', maxLength: 128 }) }, { additionalProperties: false })
const schema = Type.Object({
  target: targetSchema,
  snapshotId: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
  compareSaved: Type.Optional(Type.Boolean({ description: '对照当前活动画布和本地文件夹工程保存版；不可与 snapshotId 同传。' })),
  verifyTopPolygons: Type.Optional(Type.Boolean({ description: '从活动两层文件夹工程导出本地制造证据，核验无孔单层多边形焊盘。' })),
  verifyPouredCopper: Type.Optional(Type.Boolean({ description: '从活动两层文件夹工程核验实心覆铜岛的填充轮廓与圆形描边。' })),
  verifyFootprintFills: Type.Optional(Type.Boolean({ description: '从活动两层文件夹工程核验封装内嵌实心矩形填充，供 Python 规划使用。' })),
  compareSchematic: Type.Optional(Type.Boolean({ description: '用绑定 PCB 的活动原理图实时网表核对指定 PCB 快照。' })),
  checkDrc: Type.Optional(Type.Boolean({ description: '在两次采集之间运行原生详细 DRC；仅用于活动 PCB。' })),
  compareDrcTo: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$', description: '可选的、含有原生 DRC 的旧快照 ID。' })),
  connection: Type.Optional(Type.Tuple([endpoint, endpoint], { description: '读取活动 PCB 上两个贴片焊盘的直线连通证据；两层板支持普通通孔跨层。' })),
}, { additionalProperties: false })
export type PcbInspectTarget = Static<typeof targetSchema>

const inventories = ['components', 'pads', 'lines', 'polylines', 'arcs', 'vias', 'regions', 'fills', 'pours', 'poured'] as const
type Inventory = typeof inventories[number]
type Observation = { status: 'observed'; value: unknown } | { status: 'unavailable'; reason: string }
type NativeBoard = {
  schemaVersion: 1; source: 'live'; units: 'mil'; target: PcbInspectTarget; editorVersion: string | null
  pcbName: string | null; boardName: string | null; draftState: string
  objects: Record<Inventory, Observation>
  stackup: Observation; netlist: Observation; rules: Observation
  nativeDrc?: Observation
  topPolygonEvidence?: TopPolygonEvidence
  pouredCopperEvidence?: PouredCopperEvidence
  footprintFillEvidence?: { boardRevision: string; manifestRevision: string; exportDigest: string; fills: FootprintFill[] }
  limits: string[]
}

const manufacturingRevisions = {
  boardRevision: Type.String({ pattern: '^[a-f0-9]{64}$' }), manifestRevision: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  exportDigest: Type.String({ pattern: '^[a-f0-9]{64}$' }),
}
const topPolygonEvidenceSchema = Type.Object({ ...manufacturingRevisions,
  padIds: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 1000, uniqueItems: true }),
}, { additionalProperties: false })
const pouredCopperEvidenceSchema = Type.Object({ ...manufacturingRevisions,
  islands: Type.Array(Type.Object({ id: Type.String({ minLength: 1, maxLength: 128 }),
    edgeWidthNm: Type.Integer({ minimum: 1, maximum: 1_000_000_000 }) }, { additionalProperties: false }), { maxItems: 256 }),
}, { additionalProperties: false })
const fillId = Type.String({ minLength: 1, maxLength: 128 })
const coordinateNm = Type.Integer({ minimum: -1_000_000_000, maximum: 1_000_000_000 })
const footprintFillEvidenceSchema = Type.Object({ ...manufacturingRevisions, fills: Type.Array(Type.Object({
  id: fillId, ownerId: fillId, footprintUuid: fillId, layer: Type.Union([Type.Literal(1), Type.Literal(2)]), net: fillId,
  contourNm: Type.Array(Type.Tuple([coordinateNm, coordinateNm]), { minItems: 4, maxItems: 4 }),
  edgeWidthNm: Type.Integer({ minimum: 0, maximum: 1_000_000_000 }),
}, { additionalProperties: false }), { maxItems: 256 }) }, { additionalProperties: false })

function inspectionScript(target: PcbInspectTarget, checkDrc: boolean, readComponentIdentity: boolean) {
  return `
${edaDocumentTabStateScript}
const target = ${JSON.stringify(target)};
async function guard() {
  const active = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  if (active?.uuid !== target.pcbUuid || active?.parentProjectUuid !== target.projectUuid) {
    throw Error('目标 PCB 不在当前活动画布；为保护人工草稿，读取不会切页。');
  }
}
await guard();
if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid !== target.projectUuid) throw Error('目标 PCB 与当前工程不一致。');
const board = await eda.dmt_Pcb.getPcbInfo(target.pcbUuid);
if (board?.uuid !== target.pcbUuid || board.parentProjectUuid !== target.projectUuid) throw Error('找不到当前工程中的目标 PCB。');

const fields = (item, names) => Object.fromEntries(names.split(' ').map(key => [key, item['getState_'+key]?.() ?? null]));
const polygon = (item, name) => item['getState_'+name]?.()?.getSource?.() ?? null;
const sortById = rows => rows.sort((a,b) => a.PrimitiveId < b.PrimitiveId ? -1 : a.PrimitiveId > b.PrimitiveId ? 1 : 0);
const padFields = 'PrimitiveId ParentComponentPrimitiveId PadNumber X Y Layer Rotation Net Pad Hole HoleOffsetX HoleOffsetY HoleRotation Metallization SpecialPad PrimitiveLock';
const pad = item => fields(item,padFields);

async function observe(run) {
  await guard();
  let result;
  try { result = {status:'observed',value:await run()}; }
  catch { result = {status:'unavailable',reason:'接口不可用或返回结构无法确认'}; }
  await guard();
  return result;
}
function identified(items) {
  if (!Array.isArray(items) || items.some(item => typeof item.PrimitiveId !== 'string' || !item.PrimitiveId) ||
      new Set(items.map(item=>item.PrimitiveId)).size !== items.length) throw Error('IDs cannot be verified');
  return sortById(items);
}
const polygonFields = (item, names, name='ComplexPolygon') => ({...fields(item,names), path:polygon(item,name)});
const readers = {
  components: observeComponents,
  pads: () => all('PCB_PrimitivePad',pad),
  lines: () => all('PCB_PrimitiveLine',item=>fields(item,'PrimitiveId Layer Net StartX StartY EndX EndY LineWidth PrimitiveLock')),
  polylines: () => all('PCB_PrimitivePolyline',item=>polygonFields(item,'PrimitiveId Layer Net LineWidth PrimitiveLock','Polygon')),
  arcs: () => all('PCB_PrimitiveArc',item=>fields(item,'PrimitiveId Layer Net StartX StartY EndX EndY ArcAngle LineWidth PrimitiveLock')),
  vias: () => all('PCB_PrimitiveVia',item=>fields(item,'PrimitiveId Net X Y Diameter HoleDiameter ViaType DesignRuleBlindViaName PrimitiveLock')),
  regions: () => all('PCB_PrimitiveRegion',item=>polygonFields(item,'PrimitiveId Layer RuleType RegionName LineWidth PrimitiveLock')),
  fills: () => all('PCB_PrimitiveFill',item=>polygonFields(item,'PrimitiveId Layer Net FillMode LineWidth PrimitiveLock')),
  pours: () => all('PCB_PrimitivePour',item=>polygonFields(item,'PrimitiveId Layer Net PourFillMethod PourName PourPriority LineWidth PrimitiveLock')),
  poured: () => all('PCB_PrimitivePoured',item=>({...fields(item,'PrimitiveId PourPrimitiveId Layer Net'),
      paths:item.getState_PourFills?.()?.map(fill=>({id:fill?.id ?? null,path:fill?.path?.getSource?.() ?? null,
      fill:fill?.fill ?? null,lineWidth:fill?.lineWidth ?? null})) ?? null})),
};
async function all(kind, mapper) {
  const key = 'pcb_' + kind.slice(4);
  return identified((await eda[key].getAll()).map(mapper));
}
async function observeComponents() {
  const allComponents = identified((await eda.pcb_PrimitiveComponent.getAll()).map(p=>fields(p,
    'PrimitiveId Designator X Y Rotation Layer PrimitiveLock UniqueId${readComponentIdentity ? ' Component Footprint' : ''}')));
  for (const component of allComponents) {
    await guard();
    try {
      component.pads = identified((await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(component.PrimitiveId)).map(pad));
      if (component.pads.some(p=>p.ParentComponentPrimitiveId !== component.PrimitiveId)) throw Error('Pad parent mismatch');
    } catch { component.pads = null; }
  }
  return allComponents;
}
async function capture() {
  const objects = {};
  for (const [kind, read] of Object.entries(readers)) objects[kind] = await observe(read);
  const stackup = await observe(async () => {
    const data = await eda.pcb_Layer.getStackup();
    if (!Array.isArray(data?.layers)) throw Error('No stackup');
    return data;
  });
  const netlist = await observe(async () => {
    const data = JSON.parse(await eda.pcb_Net.getNetlist());
    if (!data?.components || typeof data.components !== 'object' || Array.isArray(data.components)) throw Error('No netlist');
    return data;
  });
  const rules = await observe(async () => {
    const api = eda.pcb_Drc;
    const value = await api.getCurrentRuleConfiguration();
    if (!value?.config) throw Error('No rule configuration');
    const nets = await api.getNetRules?.();
    const regions = await api.getRegionRules?.();
    const pairs = (await api.getNetByNetRules?.())?.['Safe Spacing'];
    const overridden = row => (row?.['Safe Spacing'] != null && row['Safe Spacing'] !== 'default') || row.sub?.some?.(overridden);
    const hasOverrides = nets?.some?.(overridden) || regions?.length || pairs?.length;
    if (hasOverrides && (!Array.isArray(nets) || !Array.isArray(regions) || !Array.isArray(pairs))) throw Error('Incomplete rule assignments');
    return hasOverrides ? {...value, spacingAssignments:{nets,regions,pairs}} : value;
  });
  const tab = await edaDocumentTabState({projectUuid:target.projectUuid,documentId:target.pcbUuid});
  await guard();
  return {objects, stackup, netlist, rules, draftState:tab.state};
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
  return value;
}
const first = await capture();
const nativeDrc = ${checkDrc} ? await observe(async () => {
  const result = await eda.pcb_Drc.checkDetailed({includeGroups:false});
  if (!Array.isArray(result?.violations) || !Number.isSafeInteger(result.totalCount) || !Number.isSafeInteger(result.failedItems)) {
    throw Error('Incomplete DRC output');
  }
  return {state:result.state ?? null,totalCount:result.totalCount,failedItems:result.failedItems,violations:result.violations};
}) : undefined;
const second = await capture();
if (JSON.stringify(canonical(first)) !== JSON.stringify(canonical(second))) throw Error('目标 PCB 在两次读取之间发生变化，请重新采集。');
const latestBoard = await eda.dmt_Pcb.getPcbInfo(target.pcbUuid);
if (latestBoard?.uuid !== target.pcbUuid || latestBoard.parentProjectUuid !== target.projectUuid ||
    latestBoard.name !== board.name || latestBoard.parentBoardName !== board.parentBoardName) throw Error('目标 PCB 目录状态变化。');
await guard();
return canonical({schemaVersion:1,source:'live',units:'mil',target,
  editorVersion:eda.sys_Environment?.getEditorCurrentVersion?.(true) ?? null,
  pcbName:board.name ?? null,boardName:board.parentBoardName ?? null,...second,
  ...(nativeDrc ? {nativeDrc} : {}),
  limits:['footprintEmbeddedCopperNotExpanded','schematicParityNotChecked',
     ...(!nativeDrc ? ['nativeDrcNotRun'] : nativeDrc.status !== 'observed' ? ['nativeDrcUnavailable'] : []),'savedStateNotChecked']});`
}

function isObservation(value: unknown): value is Observation {
  if (!value || typeof value !== 'object' || !('status' in value)) return false
  if (value.status === 'observed') return 'value' in value && value.value != null
  return value.status === 'unavailable' && 'reason' in value && typeof value.reason === 'string'
}

export async function inspectEasyedaPcb(target: PcbInspectTarget, signal?: AbortSignal, invoke = invokeEasyedaCli, checkDrc = false,
  readComponentIdentity = false) {
  signal?.throwIfAborted()
  const data = await invoke<NativeBoard>(inspectionScript(target, checkDrc, readComponentIdentity), { projectUuid: target.projectUuid, documentId: target.pcbUuid },
    { verifiesProject: true, uniqueProjectSession: true, timeoutMs: 55_000 })
  signal?.throwIfAborted()
  return checkObservation(data, target)
}

export async function inspectSavedPcb(target: PcbInspectTarget, signal?: AbortSignal, invoke = invokeEasyedaCli,
  withFolder = withEasyedaPcbFolder, verifyCanvas?: (data: NativeBoard) => void, placement?: PlacementIdentityTarget) {
  return withFolder(target, path => compareSavedPcb(path, target, async () => {
    const data = await inspectEasyedaPcb(target, signal, invoke, false, placement !== undefined)
    verifyCanvas?.(data)
    return data
  }, signal, false, false, placement))
}

function checkObservation(data: NativeBoard, target: PcbInspectTarget) {
  if (data?.schemaVersion !== 1 || data.source !== 'live' || data.units !== 'mil'
      || data.target?.projectUuid !== target.projectUuid || data.target.pcbUuid !== target.pcbUuid
      || !inventories.every(kind => {
        const row = data.objects?.[kind]
        return isObservation(row) && (row.status !== 'observed' || Array.isArray(row.value))
       }) || ![data.stackup, data.netlist, data.rules].every(isObservation) || data.nativeDrc !== undefined && !isObservation(data.nativeDrc) ||
       data.topPolygonEvidence !== undefined && !Value.Check(topPolygonEvidenceSchema, data.topPolygonEvidence) ||
        data.pouredCopperEvidence !== undefined && !Value.Check(pouredCopperEvidenceSchema, data.pouredCopperEvidence) ||
        data.footprintFillEvidence !== undefined && !Value.Check(footprintFillEvidenceSchema, data.footprintFillEvidence)) {
    throw new Error('EDA 未返回可核对的目标 PCB 快照。')
  }
  return data
}

export function topPolygonTerminals(data: NativeBoard) {
  const ids = new Set(data.topPolygonEvidence?.padIds ?? [])
  const { pads } = data.objects
  if (!ids.size || pads.status !== 'observed' || !Array.isArray(pads.value)) return []
  return pads.value.filter(pad => ids.has(pad.PrimitiveId)).map(pad => ({ id: pad.PrimitiveId, net: pad.Net,
    center: [pad.X, pad.Y], rotation: pad.Rotation, shape: pad.Pad }))
}

export async function verifyFootprintFillCanvas(target: PcbInspectTarget, fills: FootprintFill[], invoke = invokeEasyedaCli) {
  const expected = fills.map(({ id, ownerId, footprintUuid, layer, net, contourNm, edgeWidthNm }) => ({
    id, ownerId, footprintUuid, layer, net, contourNm, bounds: rectangleBounds(contourNm), edgeWidthNm,
  }))
  const matched = await invoke<boolean>(`
const {target,expected}=${JSON.stringify({ target, expected })};
async function guard(){const d=await eda.dmt_SelectControl.getCurrentDocumentInfo();if(d?.uuid!==target.pcbUuid||d.parentProjectUuid!==target.projectUuid)throw Error('封装填充核验已失去活动目标。');}
await guard();
const page=await eda.pcb_Primitive.findPrimitives({types:['Fill'],layers:[1,2],limit:1000});
if(page?.hasMore!==false || !Array.isArray(page.items))return false;
const owned=page.items.filter(row=>row.componentId);
if(owned.length!==expected.length || new Set(expected.map(row=>row.id)).size!==expected.length)return false;
const selection=eda.pcb_SelectControl;
const owners=new Map();
const nm=v=>Math.sign(v)*Math.round(Math.abs(v)*25400);
function sameContour(path,expected){
  const ring=Array.isArray(path)&&path.length===1?path[0]:null;
  if(!Array.isArray(ring)||ring.length!==11||ring[2]!=='L')return false;
  const coordinates=[...ring.slice(0,2),...ring.slice(3)];
  if(!coordinates.every(Number.isFinite))return false;
  const points=Array.from({length:5},(_,i)=>[nm(coordinates[2*i]),nm(coordinates[2*i+1])]);
  if(String(points.pop())!==String(points[0]))return false;
  return expected.some((_,offset)=>[1,-1].some(step=>points.every((p,i)=>String(p)===String(expected[(offset+i*step+4)%4]))));
}
for(const fill of expected){
  const hits=owned.filter(row=>row.primitiveId===fill.id);
  const row=hits[0];
  if(hits.length!==1 || row.type!=='Fill' || row.componentId!==fill.ownerId || row.layerId!==fill.layer || row.net!==fill.net || !fill.bounds)return false;
  if(!owners.has(fill.ownerId)){
    const part=await eda.pcb_PrimitiveComponent.get(fill.ownerId);
    owners.set(fill.ownerId,part?.getState_PrimitiveId()===fill.ownerId ? part.getState_Footprint()?.uuid : null);
  }
  if(owners.get(fill.ownerId)!==fill.footprintUuid)return false;
  const bounds=[row.bbox?.left,row.bbox?.bottom,row.bbox?.right,row.bbox?.top];
  if(!bounds.every((v,i)=>Number.isFinite(v) && Math.abs(v*25400-fill.bounds[i]-(i<2?-1:1)*fill.edgeWidthNm/2)<=1))return false;
  await guard();
  const existing=await selection.getAllSelectedPrimitives_PrimitiveId();
  if(!Array.isArray(existing)||existing.length)throw Error('封装填充轮廓核验需要活动画布没有选中的图元。');
  try {
    if(await selection.doSelectPrimitives(fill.id)!==true)return false;
    const items=await selection.getSelectedPrimitives();
    const item=items?.[0];
    if(items?.length!==1 || item.globalIndex!==fill.id || item.pcbItemPrimitiveType!=='Polygon' || item.type!=='Fill Region' ||
       item.layerId!==fill.layer || item.net!==fill.net || nm(item.strokeWidth)!==fill.edgeWidthNm ||
       !sameContour(item.pathString,fill.contourNm))return false;
  } finally {
    await guard();
    await selection.clearSelected();
  }
}
await guard();return true;`, { projectUuid: target.projectUuid, documentId: target.pcbUuid }, { verifiesProject: true, timeoutMs: 30_000 })
  if (matched !== true) throw new Error('原生画布无法确认封装实心填充的归属、网络、图层或边界。')
}

async function inspectManufacturingEvidence(target: PcbInspectTarget, signal: AbortSignal | undefined, invoke: typeof invokeEasyedaCli,
   withFolder: typeof withEasyedaPcbFolder, topPolygons: boolean, pouredCopper: boolean, footprintFills = false) {
  return withFolder(target, async path => {
    let data: NativeBoard | undefined
    let archive: Buffer | undefined
    const saved = await compareSavedPcb(path, target, async () => {
      data = await inspectEasyedaPcb(target, signal, invoke)
      const layers = data.stackup.status === 'observed' ? (data.stackup.value as { layers?: { kind: string; layerId: number }[] }).layers : undefined
      if (!Array.isArray(layers) || JSON.stringify(layers.filter(layer => layer.kind === 'copper').map(layer => layer.layerId)) !== '[1,2]' ||
          !['clean', 'unmarked'].includes(data.draftState)) throw new Error('制造几何核验要求活动两层文件夹 PCB，并且无已知未保存草稿。')
      if (data.topPolygonEvidence || data.pouredCopperEvidence || data.footprintFillEvidence) throw new Error('活动画布不能自行提供制造核验证据。')
      archive = await exportPcbManufacturingArchive(target, invoke)
      if (JSON.stringify(data) !== JSON.stringify(await inspectEasyedaPcb(target, signal, invoke))) {
        throw new Error('活动 PCB 在制造导出期间发生变化。')
      }
      return data
    }, signal, topPolygons, pouredCopper)
    if (!data || !archive || saved.parity !== 'matched') throw new Error('制造几何核验未取得一致的活动 PCB 与保存版。')
    const revisions = { boardRevision: saved.boardRevision, manifestRevision: saved.manifestRevision }
    let footprintFillEvidence
    if (footprintFills) {
      if (saved.unsupportedFootprintCopper) throw new Error('存在无法核验的封装内嵌铜形。')
      await verifyFootprintFillCanvas(target, saved.footprintFills ?? [], invoke)
      const confirmed = await compareSavedPcb(path, target, async () => {
        const current = await inspectEasyedaPcb(target, signal, invoke)
        if (JSON.stringify(current) !== JSON.stringify(data)) throw new Error('封装填充核验期间画布发生变化。')
        return current
      }, signal)
      if (confirmed.parity !== 'matched' || confirmed.sourceRevision !== saved.sourceRevision) throw new Error('封装填充核验期间保存版发生变化。')
      footprintFillEvidence = { ...confirmFootprintFills(archive, saved.footprintFills ?? []), ...revisions }
    }
    return checkObservation({ ...data,
      ...(topPolygons ? { topPolygonEvidence: { ...confirmSolidTopPolygons(archive, saved.topPolygonContours ?? []), ...revisions } } : {}),
      ...(pouredCopper ? { pouredCopperEvidence: { ...confirmPouredCopper(archive, saved.pouredContours ?? []), ...revisions } } : {}),
      ...(footprintFillEvidence ? { footprintFillEvidence } : {}),
    }, target)
  })
}

type Violation = { ruleName?: unknown; errorType?: unknown; layerIds?: unknown; obj1?: unknown; obj2?: unknown;
  obj1Type?: unknown; obj2Type?: unknown; minDistance?: unknown; clearance?: unknown; position?: { x?: unknown; y?: unknown } }

function completeDrc(data: NativeBoard) {
  const native = data.nativeDrc
  if (native?.status !== 'observed') return undefined
  const result = native.value as { state?: unknown; totalCount?: unknown; failedItems?: unknown; violations?: unknown }
  if (!Array.isArray(result.violations) || result.totalCount !== result.violations.length || result.failedItems !== 0 ||
      result.state !== (result.violations.length ? 'failed' : 'passed') ||
      !result.violations.every(item => item && typeof item.ruleName === 'string' && typeof item.errorType === 'string' &&
        Array.isArray(item.layerIds) && item.layerIds.every(Number.isSafeInteger))) return undefined
  return { state: result.state, violations: result.violations as Violation[] }
}

function drcKey(item: Violation, confirmedIslands?: ReadonlyMap<string, string>) {
  const toNm = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
    ? Math.sign(value) * Math.round(Math.abs(value) * 25_400) : null
  const position = [toNm(item.position?.x), toNm(item.position?.y)]
  const island = item.errorType === 'No Connection' && item.obj1Type === 'Copper Region(Filled)' && item.obj2 == null &&
    typeof item.obj1 === 'string' && !position.includes(null) ? confirmedIslands?.get(item.obj1) : undefined
  const subjects = [[island ?? item.obj1 ?? null, item.obj1Type ?? null], [item.obj2 ?? null, item.obj2Type ?? null]]
    .map(subject => JSON.stringify(subject)).sort()
  return JSON.stringify([item.ruleName, item.errorType, [...item.layerIds as number[]].sort((a, b) => a - b), subjects,
    [item.minDistance, item.clearance].map(toNm), ...(island ? [position] : [])])
}

export function summarizeDrc(data: NativeBoard, baseline?: NativeBoard, baselineId?: string, confirmedIslands?: ReadonlyMap<string, string>) {
  if (data.nativeDrc === undefined) return undefined
  const current = completeDrc(data)
  const result = current ? { status: current.violations.length ? 'violations' : 'clear', violationCount: current.violations.length, nativeState: current.state }
    : { status: 'unknown' }
  if (!baseline) return result
  const prior = completeDrc(baseline)
  if (!current || !prior || !data.editorVersion || data.editorVersion !== baseline.editorVersion ||
      data.rules.status !== 'observed' || baseline.rules.status !== 'observed' || JSON.stringify(data.rules.value) !== JSON.stringify(baseline.rules.value) ||
      data.stackup.status !== 'observed' || baseline.stackup.status !== 'observed' || JSON.stringify(data.stackup.value) !== JSON.stringify(baseline.stackup.value)) {
    return { ...result, baselineId, difference: 'unknown' }
  }
  const counts = new Map<string, number>()
  const originalIslands = confirmedIslands && new Map([...confirmedIslands.values()].map(id => [id, id]))
  for (const violation of prior.violations) {
    const key = drcKey(violation, originalIslands)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const added = current.violations.filter(item => {
    const key = drcKey(item, confirmedIslands), count = counts.get(key) ?? 0
    if (!count) return true
    counts.set(key, count - 1)
    return false
  })
  return { ...result, baselineId, difference: added.length ? 'new_violations' : 'no_new_violations',
    baselineCount: prior.violations.length, addedCount: added.length, removedCount: [...counts.values()].reduce((a, b) => a + b, 0),
    added: added.slice(0, 30) }
}

const maxSnapshotBytes = 16 * 1024 * 1024
const idOf = (content: string) => createHash('sha256').update(content).digest('hex')

async function snapshotDirectory(workspace: string, create: boolean) {
  const root = await realpath(workspace)
  let directory = root
  for (const name of ['.boardx', 'pcb', 'snapshots']) {
    const child = join(directory, name)
    if (create) await mkdir(child).catch(error => { if (error?.code !== 'EEXIST') throw error })
    directory = await realpath(child)
    const rel = relative(root, directory)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || directory !== child) {
      throw new Error('PCB 快照目录必须在当前项目内部，不能经链接重定向。')
    }
  }
  return directory
}

async function readSnapshotFile(file: string) {
  if (await realpath(file) !== file) throw new Error('PCB 快照文件不能经链接重定向。')
  const info = await stat(file)
  if (!info.isFile() || info.size > maxSnapshotBytes) throw new Error('PCB 快照文件不可用或超出大小上限。')
  const source = await readFile(file, 'utf8')
  if (Buffer.byteLength(source, 'utf8') > maxSnapshotBytes) throw new Error('PCB 快照文件超出大小上限。')
  return source
}

const snapshotPath = (snapshotId: string) => `.boardx/pcb/snapshots/${snapshotId}.json`

export async function readPcbObservation(workspace: string, target: PcbInspectTarget, snapshotId: string, signal?: AbortSignal) {
  if (!/^[a-f0-9]{64}$/.test(snapshotId)) throw new Error('PCB 快照 ID 无效。')
  const directory = await snapshotDirectory(workspace, false)
  const source = await readSnapshotFile(join(directory, `${snapshotId}.json`))
  if (idOf(source) !== snapshotId) throw new Error('PCB 快照与内容摘要不一致，请重新采集。')
  signal?.throwIfAborted()
  return checkObservation(JSON.parse(source) as NativeBoard, target)
}

async function storeSnapshot(workspace: string, data: NativeBoard, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const directory = await snapshotDirectory(workspace, true)
  const source = JSON.stringify(data)
  if (Buffer.byteLength(source, 'utf8') > maxSnapshotBytes) throw new Error('PCB 快照超出大小上限。')
  const snapshotId = idOf(source)
  const name = `${snapshotId}.json`
  const destination = join(directory, name)
  const existing = await realpath(destination).catch(error => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  })
  if (existing !== undefined) {
    if (await readSnapshotFile(destination) !== source) throw new Error('现有 PCB 快照与内容摘要不一致。')
  } else {
    const temporary = join(directory, `${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, source, { flag: 'wx' })
      signal?.throwIfAborted()
      await rename(temporary, destination)
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined)
    }
  }
  signal?.throwIfAborted()
  return snapshotId
}

export function createPcbInspectTool(workspace: string, projectUuid: string, invoke = invokeEasyedaCli, withFolder = withEasyedaPcbFolder): ToolDefinition<typeof schema> {
  return {
    name: 'pcb_inspect', label: 'PCB 快照', executionMode: 'sequential',
    description: '只读采集当前活动 PCB。指定 snapshotId 时离线读取历史快照；compareSaved 可对照本地活动画布与磁盘文件，不切页或保存。',
    promptSnippet: '板级规划优先用 pcb_inspect 获取已绑定的活动 PCB 快照；后续读取同一版本传 snapshotId。只报告实际覆盖，不能把快照当作已核验保存或完整 DRC。目录查询和写操作仍用 pcb_operations。',
    parameters: schema,
    async execute(_id, input, signal) {
      const respond = (details: unknown, isError = false) => ({ content: [{ type: 'text' as const, text: JSON.stringify(details) }], details, isError })
      try {
        if (!Value.Check(schema, input) || input.target.projectUuid !== projectUuid || !projectUuid) {
          throw new Error('PCB 快照必须显式指定当前 Boardx 绑定的工程与目标 PCB。')
        }
        signal?.throwIfAborted()
        const checkDrc = !!input.checkDrc || !!input.compareDrcTo
        const requestedProofs = [input.verifyTopPolygons, input.verifyPouredCopper, input.verifyFootprintFills].filter(Boolean)
        const verifyManufacturing = requestedProofs.length > 0
        if (requestedProofs.length > 1) throw new Error('请分别核验实心多边形焊盘、覆铜和封装实心填充。')
        if (verifyManufacturing && (input.snapshotId || input.compareSaved || input.compareSchematic || checkDrc ||
            (input.verifyPouredCopper || input.verifyFootprintFills) && input.connection)) {
          throw new Error('制造几何证据只能随新采集的活动 PCB 或单独的连通核对获取。')
        }
        if (input.connection) {
          if (checkDrc || input.snapshotId || input.compareSaved || input.compareSchematic) throw new Error('连通核对只能单独用于活动 PCB。')
          if (!input.verifyTopPolygons) return respond(await inspectPcbConnection(input.target, input.connection, signal, invoke))
          const verified = await inspectManufacturingEvidence(input.target, signal, invoke, withFolder, true, false)
          return respond(await inspectPcbConnection(input.target, input.connection, signal, invoke, topPolygonTerminals(verified)))
        }
        if (checkDrc && (input.snapshotId || input.compareSaved || input.compareSchematic)) {
          throw new Error('原生 DRC 仅用于新采集活动 PCB；compareDrcTo 用于指定历史 DRC 基线。')
        }
        if (input.compareSaved) {
          if (input.snapshotId || input.compareSchematic) throw new Error('保存版对照需要当前活动 PCB，不能与历史快照 ID 或原理图对照一起使用。')
          const result = await inspectSavedPcb(input.target, signal, invoke, withFolder)
          return respond(result)
        }
        if (input.compareSchematic) {
          if (!input.snapshotId) throw new Error('原理图对照需要已采集的 PCB 快照 ID。')
          const data = await readPcbObservation(workspace, input.target, input.snapshotId, signal)
          const parts = data.objects.components
          if (parts.status !== 'observed' || !Array.isArray(parts.value)) throw new Error('PCB 快照没有可核对的器件及焊盘归属。')
          return respond({ target: input.target, snapshotId: input.snapshotId, ...await inspectPcbSchematicParity(input.target, parts.value, signal, invoke) })
        }
        const cached = input.snapshotId !== undefined
        const baseline = input.compareDrcTo ? await readPcbObservation(workspace, input.target, input.compareDrcTo, signal) : undefined
        const data = input.snapshotId ? await readPcbObservation(workspace, input.target, input.snapshotId, signal)
          : verifyManufacturing ? await inspectManufacturingEvidence(input.target, signal, invoke, withFolder,
            !!input.verifyTopPolygons, !!input.verifyPouredCopper, !!input.verifyFootprintFills)
            : await inspectEasyedaPcb(input.target, signal, invoke, checkDrc)
        const snapshotId = input.snapshotId ?? await storeSnapshot(workspace, data, signal)
        const summarize = (r: Observation) => r.status === 'observed' && Array.isArray(r.value) ? { status: r.status, count: r.value.length }
          : r.status === 'unavailable' ? r : { status: r.status }
        return respond({ snapshotId, snapshotPath: snapshotPath(snapshotId), cached, target: data.target, pcbName: data.pcbName, boardName: data.boardName, source: data.source,
          editorVersion: data.editorVersion, units: data.units, draftState: data.draftState,
          counts: Object.fromEntries(inventories.map(kind => [kind, summarize(data.objects[kind])])),
          stackup: data.stackup.status, netlist: data.netlist.status, rules: data.rules.status, limits: data.limits,
          nativeDrc: summarizeDrc(data, baseline, input.compareDrcTo), topPolygonEvidence: data.topPolygonEvidence,
          pouredCopperEvidence: data.pouredCopperEvidence, footprintFillEvidence: data.footprintFillEvidence, readyForWrite: false })
      } catch (error) {
        signal?.throwIfAborted()
        return respond({ error: error instanceof Error ? error.message : String(error) }, true)
      }
    },
  }
}
