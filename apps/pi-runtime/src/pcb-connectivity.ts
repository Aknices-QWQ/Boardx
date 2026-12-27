// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { invokeEasyedaCli } from './easyeda-cli.js'
import type { PcbInspectTarget } from './pcb-inspect.js'

type Connection = { partId: string; padNumber: string }
type Terminal = { id: string; net: string; layer: number; foundLines: string[]; drillDiameter?: number }
type Copper = { id: string; kind: 'line'; layer: number } | { id: string; kind: 'throughVia' | 'throughPad' }
type Node = Copper & { neighbors: string[] }
type Capture = { terminals: [Terminal, Terminal]; nodes: Node[]; reasons: string[] }

export async function inspectPcbConnection(target: PcbInspectTarget, terminals: [Connection, Connection], signal?: AbortSignal, invoke = invokeEasyedaCli) {
  if (terminals[0].partId === terminals[1].partId && terminals[0].padNumber === terminals[1].padNumber) throw new Error('需要两个不同的 PCB 焊盘。')
  signal?.throwIfAborted()
  const captured = await invoke<Capture>(`
const target = ${JSON.stringify(target)};
const terminals = ${JSON.stringify(terminals)};
async function guard() {
  const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  if (doc?.uuid !== target.pcbUuid || doc.parentProjectUuid !== target.projectUuid) throw Error('目标 PCB 未激活；核对时不切页。');
}
await guard();
if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid !== target.projectUuid) throw Error('活动工程不一致。');
const info = await eda.dmt_Pcb.getPcbInfo(target.pcbUuid);
if (info?.uuid !== target.pcbUuid || info?.parentProjectUuid !== target.projectUuid) throw Error('目标 PCB 不属于该工程。');
async function capture() {
  const reasons = new Set();
  const observed = new Map();
  const queue = [];
  const fingerprints = new Map();
  let copperLayers;
  try {
    const stackup=await eda.pcb_Layer?.getStackup?.();
    copperLayers=stackup?.layers?.filter(layer=>layer.kind==='copper').map(layer=>layer.layerId);
  } catch { /* Missing stackup is allowed for same-layer line evidence. */ }
  const twoLayer=copperLayers?.length===2 && copperLayers[0]===1 && copperLayers[1]===2;
  const nm=value=>BigInt(Math.sign(value)*Math.round(Math.abs(value)*25400));
  const lineGeometry=item=>[item.getState_StartX(),item.getState_StartY(),item.getState_EndX(),item.getState_EndY(),item.getState_LineWidth()];
  const validLine=g=>g.every(v=>Number.isFinite(v) && Math.abs(v*25400)<=1e9) && g[4]>0 && (g[0]!==g[2] || g[1]!==g[3]);
  function platedPad(item) {
    const hole=item.getState_Hole?.(), pad=item.getState_Pad?.(), special=item.getState_SpecialPad?.();
    const x=item.getState_X?.(), y=item.getState_Y?.(), rotation=item.getState_Rotation?.();
    if (!twoLayer || item.getState_Layer?.()!==12 || item.getState_Metallization?.()!==true ||
        item.getState_HoleOffsetX?.()!==0 || item.getState_HoleOffsetY?.()!==0 || !Array.isArray(special) || special.length ||
        !Array.isArray(hole) || hole.length!==2 || hole[0]!=='ROUND' || !Array.isArray(pad) ||
        !Number.isFinite(rotation) || ![x,y,hole[1],pad[1],pad[2]].every(v=>Number.isFinite(v) && Math.abs(v*25400)<=1e9) ||
        hole[1]<=0 || Math.min(pad[1],pad[2])<=hole[1]) return null;
    const [shape,width,height,radius]=pad;
    if (!(shape==='ELLIPSE' && pad.length===3 && width===height ||
          shape==='RECT' && pad.length===4 && radius===0 && rotation%90===0)) return null;
    return [x,y,rotation,pad,hole];
  }
  function outsideOpening(line, plated) {
    const [x,y,,,hole]=plated;
    const [x1,y1,x2,y2,width]=line.map(nm);
    const limit=nm(hole[1])-width;
    if (limit<=0n) return true;
    return [[x1,y1],[x2,y2]].some(([px,py])=>4n*((px-nm(x))**2n+(py-nm(y))**2n)>=limit**2n);
  }
  // The renderer does not always return pad adjacency for a drawn line.
  // A line from the center to outside the opening must cross a complete annulus.
  function crossesCenteredAnnulus(line, plated) {
    const [x,y,,shape,hole]=plated;
    if (!validLine(line)) return false;
    const cx=nm(x), cy=nm(y), [x1,y1,x2,y2]=line.map(nm);
    const start=x1===cx && y1===cy, end=x2===cx && y2===cy;
    if (start===end) return false;
    // Allow for the native tenth-mil pad center and copper quantization.
    const observedError=nm(0.3);
    const holeLimit=nm(hole[1])+observedError;
    if (nm(Math.min(shape[1],shape[2]))<=holeLimit) return false;
    const dx=(start ? x2 : x1)-cx, dy=(start ? y2 : y1)-cy;
    return 4n*(dx*dx+dy*dy)>holeLimit**2n;
  }
  const barrelPins=new Map();
  let barrelPads;
  async function knownBarrels() {
    if (barrelPads) return barrelPads;
    let inventory;
    try { if (twoLayer) inventory=await eda.pcb_PrimitivePad?.getAll?.(); }
    catch { reasons.add('platedPadInventoryUnavailable'); }
    if (Array.isArray(inventory) && inventory.length>4096) reasons.add('platedPadInventoryLimit');
    barrelPads=new Map();
    const standalone=Array.isArray(inventory) && inventory.length<=4096 ? inventory : [];
    const candidates=standalone.filter(item=>platedPad(item));
    const needsOwner=item=>typeof item.getConnectedPrimitives!=='function';
    // Global pad objects can expose geometry only; the owning pin supplies
    // contact evidence. A prefix narrows the lookup, never proves ownership.
    let components;
    try {
      if (candidates.some(needsOwner)) components=await eda.pcb_PrimitiveComponent.getAll?.();
    } catch { reasons.add('platedPadOwnersUnavailable'); }
    const owners=new Set(Array.isArray(components) && components.length<=4096
      ? components.map(item=>item.getState_PrimitiveId()) : []);
    for (const item of candidates) {
      const plated=platedPad(item);
      const id=item.getState_PrimitiveId?.();
      if (typeof id!=='string' || !id) continue;
      if (needsOwner(item)) {
        const owner=item.getState_ParentComponentPrimitiveId?.() || /^([a-f0-9]{16})e[0-9]+$/.exec(id)?.[1];
        if (!owners.has(owner)) continue;
        if (!barrelPins.has(owner)) {
          try { barrelPins.set(owner,await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(owner)); }
          catch { barrelPins.set(owner,null); reasons.add('platedPadOwnersUnavailable'); }
        }
        const pins=barrelPins.get(owner);
        const matching=Array.isArray(pins) ? pins.filter(pin=>pin.getState_PrimitiveId()===id && pin.getState_ParentComponentPrimitiveId()===owner) : [];
        if (matching.length!==1 || matching[0].getState_Net()!==item.getState_Net() ||
            JSON.stringify(platedPad(matching[0]))!==JSON.stringify(plated)) continue;
        addBarrel(matching[0],plated);
      } else {
        addBarrel(item,plated);
      }
    }
    return barrelPads;
    function addBarrel(item,plated) {
      if (typeof item.getConnectedPrimitives!=='function') return;
      const key=centerKey(plated[0],plated[1]);
      if (!barrelPads.has(key)) barrelPads.set(key,[]);
      barrelPads.get(key).push({item,plated});
    }
  }
  const centerKey=(x,y)=>nm(x)+','+nm(y);
  function identify(item, net, contact) {
    const id=item?.getState_PrimitiveId?.();
    const type=item?.getState_PrimitiveType?.();
    if (typeof id !== 'string' || !id || item?.getState_Net?.()!==net) {
      reasons.add('unsupportedOrDifferentNetAdjacency');
      return null;
    }
    let node, geometry;
    if (type==='Line') {
      const layer=item.getState_Layer();
      geometry=lineGeometry(item);
      if ([1,2].includes(layer) && (contact.kind==='throughVia' || contact.kind==='throughPad' || layer===contact.layer) &&
          validLine(geometry) &&
          (contact.kind!=='throughPad' || outsideOpening(geometry,contact.plated))) {
        node={id,kind:'line',layer};
      }
    } else if (type==='Via' && contact.kind==='line') {
      const rule=item.getState_DesignRuleBlindViaName?.();
      geometry=[item.getState_X?.(),item.getState_Y?.(),item.getState_HoleDiameter?.(),item.getState_Diameter?.()];
      if (twoLayer && item.getState_ViaType?.()===0 && (rule==='' || rule===null) &&
          geometry.every(Number.isFinite) && geometry[2]>0 && geometry[3]>geometry[2]) {
        node={id,kind:'throughVia'};
      }
    } else if ((type==='ComponentPad' || type==='Pad') && contact.kind==='line') {
      geometry=platedPad(item);
      if (geometry && typeof item.getConnectedPrimitives==='function') node={id,kind:'throughPad'};
    }
    if (!node) {
      reasons.add('unsupportedOrDifferentNetAdjacency');
      return null;
    }
    const shape=JSON.stringify([node,net,geometry]);
    if (fingerprints.has(id) && fingerprints.get(id)!==shape) throw Error('连通图元在读取时发生变化。');
    fingerprints.set(id,shape);
    if (!observed.has(id)) {
      if (observed.size>=64) {
        fingerprints.delete(id);
        reasons.add('copperTraversalLimit');
        return null;
      }
      const entry={...node,neighbors:[]};
      observed.set(id,entry);
      queue.push({item,node:entry,net});
    }
    return id;
  }
  const padData=[];
  for (const endpoint of terminals) {
    await guard();
    const pins=await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(endpoint.partId);
    const matches=pins?.filter(p=>p.getState_PadNumber()===endpoint.padNumber && p.getState_ParentComponentPrimitiveId()===endpoint.partId);
    if (matches?.length !== 1) throw Error('未找到唯一对应的器件焊盘。');
    const pin=matches[0];
    const p={id:pin.getState_PrimitiveId(),net:pin.getState_Net(),layer:pin.getState_Layer(),
      center:[pin.getState_X(),pin.getState_Y()],shape:pin.getState_Pad(),rotation:pin.getState_Rotation()};
    const plated=platedPad(pin);
    if (typeof p.id!=='string' || typeof p.net!=='string' || !p.net ||
        !plated && (![1,2].includes(p.layer) || pin.getState_Hole()!=null)) {
      throw Error('连通核对要求有网名的单层贴片焊盘或受支持的圆形镀通孔焊盘。');
    }
    const contact=plated ? {...p,kind:'throughPad',plated} : p;
    const adjacent=[...await pin.getConnectedPrimitives(false)];
    padData.push({...p,...(plated ? {drillDiameter:plated[4][1]} : {}),
      foundLines:[...new Set(adjacent.map(item=>identify(item,p.net,contact)).filter(Boolean))].sort()});
  }
  if (padData[0].id === padData[1].id) throw Error('两个端点对应同一个焊盘。');
  if (padData[0].net===padData[1].net) {
    for (const {item,node,net} of queue) {
      await guard();
      const adjacent=[...(node.kind==='throughPad' ? await item.getConnectedPrimitives(false) : await item.getAdjacentPrimitives())];
      const plated=node.kind==='throughPad' ? platedPad(item) : undefined;
      if (plated===null) throw Error('PCB 镀通孔焊盘在读取时发生变化。');
      const contact=plated ? {...node,plated} : node;
      if (node.kind==='line') {
        const geometry=lineGeometry(item);
        const barrels=await knownBarrels();
        const atEnds=[...(barrels.get(centerKey(geometry[0],geometry[1])) ?? []),...(barrels.get(centerKey(geometry[2],geometry[3])) ?? [])];
        for (const barrel of atEnds) {
          if (barrel.item.getState_Net()===net && crossesCenteredAnnulus(geometry,barrel.plated)) adjacent.push(barrel.item);
        }
      }
      node.neighbors=[...new Set(adjacent.map(next=>identify(next,net,contact)).filter(next=>next && next!==node.id))].sort();
    }
  }
  await guard();
  return {terminals:padData,nodes:[...observed.values()].sort((a,b)=>a.id.localeCompare(b.id)), copperLayers,
    fingerprints:[...fingerprints].sort(([a],[b])=>a.localeCompare(b)),reasons:[...reasons].sort()};
}
const first=await capture();
const second=await capture();
if (JSON.stringify(first)!==JSON.stringify(second)) throw Error('PCB 连通证据在两次读取之间变化。');
return second;`, { projectUuid: target.projectUuid, documentId: target.pcbUuid }, { verifiesProject: true, uniqueProjectSession: true, timeoutMs: 55_000 })
  signal?.throwIfAborted()
  if (!Array.isArray(captured?.terminals) || captured.terminals.length !== 2 || !Array.isArray(captured.nodes) || !Array.isArray(captured.reasons)) {
    throw new Error('EDA 未返回可核对的连通证据。')
  }
  const [from, to] = captured.terminals
  const limits = ['straightTracesAndPlainPlatedThroughGeometryOnly', 'platedThroughGeometryOnTwoLayerBoardsOnly', 'noWholeBoardConnectivityClaim', 'noCopperPours']
  if (from.net !== to.net) return { target, status: 'different_nets', terminals: captured.terminals, limits }
  const nodes = new Map(captured.nodes.map(node => [node.id, node]))
  if (nodes.size !== captured.nodes.length) throw new Error('连通检查发现重复的铜图元 ID。')
  const parents = new Map(from.foundLines.map(id => [id, null as string | null]))
  const queue = [...parents.keys()]
  const ends = new Set(to.foundLines)
  for (const id of queue) {
    if (ends.has(id) && nodes.has(id)) {
      const path: Copper[] = []
      for (let step: string | null | undefined = id; step != null; step = parents.get(step)) {
        const { neighbors: _neighbors, ...node } = nodes.get(step)!
        path.push(node)
      }
      path.reverse()
      return { target, status: 'connected', terminals: captured.terminals, path,
        lineIds: path.filter(node => node.kind === 'line').map(node => node.id),
        viaIds: path.filter(node => node.kind === 'throughVia').map(node => node.id),
        throughPadIds: path.filter(node => node.kind === 'throughPad').map(node => node.id), reasons: captured.reasons, limits }
    }
    for (const next of nodes.get(id)?.neighbors ?? []) {
      if (parents.has(next) || !nodes.get(next)?.neighbors.includes(id)) continue
      parents.set(next, id)
      queue.push(next)
    }
  }
  return { target, status: 'unknown', terminals: captured.terminals, reasons: captured.reasons, limits }
}
