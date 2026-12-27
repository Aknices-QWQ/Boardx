// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { readMarkersScript } from './schematic-markers.js'
import { edaDocumentTabStateScript } from './easyeda-document-state.js'

export type Bounds = { minX: number; minY: number; maxX: number; maxY: number }
export type SheetInfo = { uuid: string; name: string; parentSchematicUuid: string }
export type Instance = {
  id: string; designator: string; name: string; componentType: string; uniqueId?: string
  x: number; y: number; rotation: number; bounds?: Bounds
  manufacturerPart?: string; supplierPart?: string; subPartName?: string; net?: string
  device?: LibraryLink; symbol?: LibraryLink; footprint?: LibraryLink; properties?: Record<string, unknown>
  pins?: Array<{ number: string; name: string; x: number; y: number }>
}
type LibraryLink = { uuid: string; libraryUuid: string; name?: string }
type LibraryTarget = { id: string; libraryUuid: string; type: 'device' | 'symbol' | 'footprint'; pins?: boolean }
export type QuerySource = {
  project: { uuid: string; name: string }
  schematicUuid: string
  schematicName?: string
  sheets: Array<SheetInfo & { netlist?: string; components?: Instance[]; wires?: Array<{ id: string; net: string; line: number[] | number[][]; width: number | null }>; obstacles?: Array<{ id: string; name?: string; type: string; bounds: Bounds }> }>
  coverageIssues: string[]
  capturesNetlist?: boolean
  source?: 'saved_file'
  sourceRevision?: string
  sourcePath?: string
  libraryObjects?: Array<LibraryTarget & { status: string; object?: Record<string, unknown> }>
  edaApiCalls: number
}
export type SourcePlan = {
  projectUuid?: string; schematicUuid?: string; sheetIds?: string[]; sheetNames?: string[]
  netlist?: boolean; components?: boolean; properties?: boolean; pins?: boolean; geometry?: boolean
  wireGeometry?: boolean; graphicGeometry?: boolean
  regions?: Array<Bounds & { sheetId: string }>
  nearbyAnchors?: Array<{ sheetId?: string; designator?: string; componentId?: string; pinNumber?: string; radius: number }>
  allPages?: boolean; designators?: string[]; pinDesignators?: string[]
  libraryObjects?: LibraryTarget[]
  savedGeometry?: boolean
  savedFileOnly?: boolean
  preferCanvas?: boolean
  preserveActiveSheet?: boolean
}

export function querySourceScript(plan: SourcePlan) {
  return `${edaDocumentTabStateScript}
const plan = ${JSON.stringify(plan)};
let edaApiCalls = 0;
const read = async fn => { edaApiCalls++; return await fn(); };
const project = await read(() => eda.dmt_Project.getCurrentProjectInfo());
if (!project?.uuid || (plan.projectUuid && project.uuid !== plan.projectUuid)) throw Error('当前 EDA 工程与查询目标不一致。');
const current = () => read(() => eda.dmt_SelectControl.getCurrentDocumentInfo());
const original = await current();
const schematicApi = eda.dmt_Schematic;
let schematic = plan.schematicUuid ? await read(() => schematicApi.getSchematicInfo(plan.schematicUuid)) : undefined;
if (plan.schematicUuid && (!schematic || (schematic.parentProjectUuid && schematic.parentProjectUuid !== project.uuid))) {
  return {status:'not_found', edaApiCalls};
}
const eligible = pages => pages.filter(page => page && (!plan.schematicUuid || page.parentSchematicUuid === plan.schematicUuid));
const directory = async () => eligible(schematic?.page ?? await read(() => schematicApi.getAllSchematicPagesInfo()));
const byId = async id => {
  try {
    const page = await read(() => schematicApi.getSchematicPageInfo(id));
    return page?.uuid === id ? page : undefined;
  } catch {
    return undefined;
  }
};
let selected;
if (plan.sheetNames) {
  selected = (await directory()).filter(page => plan.sheetIds?.includes(page.uuid) || plan.sheetNames.includes(page.name));
} else if (plan.sheetIds) {
  selected = eligible(await Promise.all([...new Set(plan.sheetIds)].map(byId)));
} else {
  const active = original?.uuid && (!original.parentProjectUuid || original.parentProjectUuid === project.uuid)
    ? eligible([await byId(original.uuid)])[0] : undefined;
  selected = active ? [active] : await directory();
}
if (!selected.length) return {status:'not_found', edaApiCalls};
const candidates = selected.map(({uuid,name,parentSchematicUuid}) => ({uuid,name,parentSchematicUuid}));
const ambiguous = plan.sheetNames?.some(name => selected.filter(page => page.name === name).length > 1);
const groups = [...new Set(selected.map(page => page.parentSchematicUuid))];
if (ambiguous || groups.length > 1 || (!plan.allPages && !plan.sheetIds && !plan.sheetNames && selected.length > 1)) {
  return {status:'ambiguous', candidates, edaApiCalls};
}
const schematicUuid = groups[0];
schematic ??= await read(() => schematicApi.getSchematicInfo(schematicUuid));
if (schematic?.parentProjectUuid && schematic.parentProjectUuid !== project.uuid) throw Error('查询图页不属于当前 EDA 工程。');
const schematicName = schematic?.name;
const scope = plan.allPages
  ? (schematic?.page ?? await directory()).filter(page => page.parentSchematicUuid === schematicUuid)
  : selected;
const coverageIssues = [
  ...(plan.sheetIds || []).filter(id => !selected.some(page => page.uuid === id)).map(id => 'sheet_not_found:' + id),
  ...(plan.sheetNames || []).filter(name => !selected.some(page => page.name === name)).map(name => 'sheet_not_found:' + name),
];
const sheets = scope.map(({uuid,name,parentSchematicUuid}) => ({uuid,name,parentSchematicUuid}));
let switchingTo;
try {
  for (const sheet of (plan.netlist || plan.components || plan.wireGeometry || plan.graphicGeometry) ? sheets : []) {
    const active = await current();
    if (active?.uuid !== (switchingTo ?? original?.uuid)) throw Error('查询期间活动图页发生变化，未切换图页。');
    if (active?.uuid !== sheet.uuid) {
      if (plan.preserveActiveSheet) throw Error('该查询需要目标页处于活动状态；没有切换用户的图页。');
      if (!original?.tabId) throw Error('无法恢复当前文档，不能切换图页读取。');
      await read(assertEdaMaySwitchTabs);
      switchingTo = sheet.uuid;
      const tab = await read(() => eda.dmt_EditorControl.openDocument(sheet.uuid));
      if (!tab) throw Error('无法打开查询图页。');
      if (eda.dmt_EditorControl.waitForDocumentReady && !await read(() => eda.dmt_EditorControl.waitForDocumentReady(tab, 5000))) {
        throw Error('查询图页未就绪。');
      }
      if (!await read(() => eda.dmt_EditorControl.activateDocument(tab))) throw Error('无法激活查询图页。');
    }
    if ((await current())?.uuid !== sheet.uuid) throw Error('活动图页与查询目标不一致。');
    let regions = plan.regions?.filter(region => region.sheetId === sheet.uuid) ?? [];
    const anchors = plan.nearbyAnchors?.filter(anchor => !anchor.sheetId || anchor.sheetId === sheet.uuid) ?? [];
    let scopedGeometry = regions.length > 0 || anchors.length > 0;
    const overlaps = bounds => regions.some(region => bounds.minX <= region.maxX && bounds.maxX >= region.minX && bounds.minY <= region.maxY && bounds.maxY >= region.minY);
    async function collectBounds(items, id, output) {
      if (!items.length) return;
      const bounds = await read(() => eda.sch_Primitive.getPrimitivesBBox(items.map(id)));
      if (items.length === 1) {
        if (bounds) {
          if (overlaps(bounds)) output.set(id(items[0]), bounds);
        } else coverageIssues.push('bounds:' + sheet.uuid + ':' + id(items[0]));
        return;
      }
      if (bounds && !overlaps(bounds)) return;
      const mid = Math.ceil(items.length / 2);
      await collectBounds(items.slice(0, mid), id, output);
      await collectBounds(items.slice(mid), id, output);
    }
    if (plan.netlist && !sheets.some(item => item.netlist)) {
      try {
        const file = await read(() => eda.sch_ManufactureData.getNetlistFile('Boardx-query','Protel2'));
        sheet.netlist = await file?.text() || '';
      } catch { sheet.netlist = ''; }
    }
    if (plan.components) {
      const all = await read(() => eda.sch_PrimitiveComponent.getAll());
      if (!Array.isArray(all)) coverageIssues.push('components:' + sheet.uuid);
      const partCounts = new Map();
      for (const item of Array.isArray(all) ? all : []) if (item.getState_ComponentType() === 'part') {
        const ref = (item.getState_Designator() || '').toUpperCase();
        partCounts.set(ref, (partCounts.get(ref) || 0) + 1);
      }
      sheet.components = [];
      let items = Array.isArray(all) ? all : [];
      const localBounds = new Map();
      const anchorPins = new Map();
      const anchorIds = new Set();
      let incompleteAnchor = false;
      for (const anchor of anchors) {
        const matches = items.filter(item => anchor.componentId ? item.getState_PrimitiveId() === anchor.componentId
          : (item.getState_Designator() || '').toUpperCase() === anchor.designator);
        if (!matches.length) {
          incompleteAnchor = true;
          continue;
        }
        for (const item of matches) {
          const id = item.getState_PrimitiveId();
          anchorIds.add(id);
          if (anchor.pinNumber === undefined) {
            const bounds = await read(() => eda.sch_Primitive.getPrimitivesBBox([id]));
            if (bounds) {
              localBounds.set(id, bounds);
              regions.push({ sheetId: sheet.uuid, minX: bounds.minX - anchor.radius, minY: bounds.minY - anchor.radius,
                maxX: bounds.maxX + anchor.radius, maxY: bounds.maxY + anchor.radius });
            } else incompleteAnchor = true;
            continue;
          }
          let pins = anchorPins.get(id);
          if (!pins) {
            pins = await read(() => eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id));
            if (!Array.isArray(pins)) {
              incompleteAnchor = true;
              continue;
            }
            anchorPins.set(id, pins);
          }
          const matchingPins = pins.filter(pin => String(pin.getState_PinNumber()).toUpperCase() === anchor.pinNumber)
          if (!matchingPins.length) incompleteAnchor = true
          for (const pin of matchingPins) {
            const x = pin.getState_X(), y = pin.getState_Y()
            if (!Number.isFinite(x) || !Number.isFinite(y)) {
              incompleteAnchor = true
              continue
            }
            regions.push({ sheetId: sheet.uuid, minX: x - anchor.radius, minY: y - anchor.radius,
              maxX: x + anchor.radius, maxY: y + anchor.radius });
          }
        }
      }
      if (incompleteAnchor) {
        coverageIssues.push('nearby_anchor_unavailable:' + sheet.uuid);
        scopedGeometry = false;
      }
      if (regions.length && plan.geometry) {
        const sorted = [...items].sort((a, b) => a.getState_X() - b.getState_X() || a.getState_Y() - b.getState_Y());
        await collectBounds(sorted, item => item.getState_PrimitiveId(), localBounds);
      }
      if (scopedGeometry) items = items.filter(item => anchorIds.has(item.getState_PrimitiveId()) || localBounds.has(item.getState_PrimitiveId()));
      for (const item of items) {
        const designator = item.getState_Designator() || '';
        const ref = designator.toUpperCase();
        if (plan.designators && !plan.designators.includes(ref)) continue;
        const id = item.getState_PrimitiveId();
        const info = {id, designator, uniqueId:item.getState_UniqueId(), name:item.getState_Name() || '', componentType:item.getState_ComponentType(), x:item.getState_X(), y:item.getState_Y(), rotation:item.getState_Rotation()};
        if (plan.properties) {
          info.device = item.getState_Component();
          info.symbol = item.getState_Symbol();
          info.footprint = item.getState_Footprint();
          info.manufacturerPart = item.getState_ManufacturerId();
          info.supplierPart = item.getState_SupplierId();
          info.subPartName = item.getState_SubPartName();
          info.properties = item.getState_OtherProperty();
        }
        if (['netflag', 'netport'].includes(info.componentType.toLowerCase())) info.net = item.getState_Net();
        if (info.componentType === 'part' && (anchorPins.has(id) || (plan.pins && (!plan.pinDesignators || plan.pinDesignators.includes(ref))) || (plan.netlist && partCounts.get(ref) > 1))) {
          const cachedPins = anchorPins.get(id);
          const pins = cachedPins ?? await read(() => eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id));
          if (Array.isArray(pins)) info.pins = pins.map(pin => ({number:String(pin.getState_PinNumber()),name:pin.getState_PinName() || '',x:pin.getState_X(),y:pin.getState_Y()}));
          else coverageIssues.push('pins:' + sheet.uuid + ':' + id);
        }
        if (plan.geometry) {
          info.bounds = scopedGeometry ? localBounds.get(id) : await read(() => eda.sch_Primitive.getPrimitivesBBox([id]));
          if (!info.bounds && !scopedGeometry) coverageIssues.push('bounds:' + sheet.uuid + ':' + id);
        }
        sheet.components.push(info);
      }
    }
    if (plan.wireGeometry) {
      const wires = await read(() => eda.sch_PrimitiveWire.getAll());
      if (!Array.isArray(wires)) coverageIssues.push('geometry:' + sheet.uuid + ':wire');
      sheet.wires = (Array.isArray(wires) ? wires : []).flatMap(wire => {
        const rawLine = wire.getState_Line();
        const line = Array.isArray(rawLine) ? rawLine.flat() : [];
        if (line.length < 2 || line.length % 2 || line.some(value => !Number.isFinite(value))) {
          coverageIssues.push('geometry:' + sheet.uuid + ':wire:' + wire.getState_PrimitiveId());
          return [];
        }
        const halfWidth = Math.max(0, wire.getState_LineWidth() || 0) / 2;
        const bounds = { minX: Math.min(...line.filter((_, index) => index % 2 === 0)) - halfWidth,
          maxX: Math.max(...line.filter((_, index) => index % 2 === 0)) + halfWidth,
          minY: Math.min(...line.filter((_, index) => index % 2 === 1)) - halfWidth,
          maxY: Math.max(...line.filter((_, index) => index % 2 === 1)) + halfWidth };
        if (scopedGeometry && !overlaps(bounds)) return [];
        return [{ id: wire.getState_PrimitiveId(), net: wire.getState_Net() || '', line, width: wire.getState_LineWidth() }];
      });
    }
    if (plan.graphicGeometry) {
      sheet.obstacles = [];
      const markerIds = new Set((await (${readMarkersScript})()).map(m=>m.id));
      for (const [type, api] of [['rectangle',eda.sch_PrimitiveRectangle],['circle',eda.sch_PrimitiveCircle],['polygon',eda.sch_PrimitivePolygon],['arc',eda.sch_PrimitiveArc],['text',eda.sch_PrimitiveText],['bus',eda.sch_PrimitiveBus],['object',eda.sch_PrimitiveObject]]) {
        try {
          const ids = await read(() => api.getAllPrimitiveId());
          const boxes = new Map();
          if (scopedGeometry) await collectBounds(ids || [], id => id, boxes);
          for (const id of scopedGeometry ? boxes.keys() : ids || []) {
            if (markerIds.has(id)) continue;
            const bounds = scopedGeometry ? boxes.get(id) : await read(() => eda.sch_Primitive.getPrimitivesBBox([id]));
            const item = type === 'text' ? await read(() => api.get(id)) : undefined;
            if (bounds) sheet.obstacles.push({id,type,bounds,name:item?.getState_Content?.()});
            else coverageIssues.push('bounds:' + sheet.uuid + ':' + id);
          }
        } catch { coverageIssues.push('geometry:' + sheet.uuid + ':' + type); }
      }
    }
    if ((await current())?.uuid !== sheet.uuid) throw Error('读取期间活动图页发生变化，请重试。');
    if (!plan.components && !plan.wireGeometry && !plan.graphicGeometry && sheet.netlist) break;
  }
} finally {
  if (switchingTo && switchingTo !== original?.uuid && (await current())?.uuid === switchingTo) {
    if (!await read(() => eda.dmt_EditorControl.activateDocument(original.tabId)) || (await current())?.uuid !== original.uuid) throw Error('无法恢复查询前的活动文档。');
  }
}
if ((await read(() => eda.dmt_Project.getCurrentProjectInfo()))?.uuid !== project.uuid) throw Error('读取期间 EDA 工程发生变化，请重试。');
const libraryObjects = [];
for (const target of plan.libraryObjects || []) {
  const api = {device:eda.lib_Device,symbol:eda.lib_Symbol,footprint:eda.lib_Footprint}[target.type];
  try {
    const item = await read(() => api.get(target.id,target.libraryUuid));
    const object = item ? {name:item.name,description:item.description,properties:{...item.property,...item.otherProperty,...item.property?.otherProperty},association:item.association} : {};
    if (target.pins) {
      const symbol = target.type === 'symbol' ? {uuid:target.id,libraryUuid:target.libraryUuid} : item?.association?.symbol;
      const metadata = target.type === 'symbol' ? item : symbol && await read(() => eda.lib_Symbol.get(symbol.uuid,symbol.libraryUuid));
      const parts = metadata?.subPartNames?.length ? metadata.subPartNames : [undefined];
      const geometry = [];
      if (symbol) for (const subPart of parts) {
        const result = await read(() => eda.lib_Symbol.getGeometry(symbol.uuid, symbol.libraryUuid, subPart));
        if (result) geometry.push(result);
      }
      object.symbolGeometry = geometry;
      object.pins = geometry.flatMap(part => part.pins.map(pin => ({...pin,subPartName:part.subPartName})));
      object.pinStatus = geometry.length === parts.length ? 'ok' : geometry.length ? 'partial' : 'unavailable';
    }
    libraryObjects.push({...target,status:item ? 'ok' : 'unavailable',object});
  } catch { libraryObjects.push({...target,status:'unavailable'}); }
}
return {project:{uuid:project.uuid,name:project.friendlyName || project.name || ''},schematicUuid,schematicName,sheets,libraryObjects,coverageIssues,capturesNetlist:!!plan.netlist,edaApiCalls};`;
}
