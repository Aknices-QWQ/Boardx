// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { invokeEasyedaCli } from './easyeda-cli.js'
import type { PcbInspectTarget } from './pcb-inspect.js'
import { rectangleBounds, type BottomSmdPad, type FootprintFill, type PouredContour } from './pcb-saved-source.js'

type Connection = { partId: string; padNumber: string }
type Terminal = { id: string; net: string; layer: number; foundLines: string[]; drillDiameter?: number;
  slot?: { width: number; length: number; rotation: number; offset: number[] } }
type Copper = { id: string; kind: 'line' | 'pouredCopper' | 'footprintFill'; layer: number } | { id: string; kind: 'throughVia' | 'throughPad' }
type Node = Copper & { neighbors: string[] }
type Capture = { terminals: [Terminal, Terminal]; nodes: Node[]; reasons: string[] }

export function rectangularPour(contour: PouredContour) {
  const bounds = rectangleBounds(contour.contourNm)
  if (!bounds) return
  return { id: contour.id, layer: contour.layer, net: contour.net, edgeWidthNm: contour.edgeWidthNm,
    bounds }
}

export async function inspectPcbConnection(target: PcbInspectTarget, terminals: [Connection, Connection], signal?: AbortSignal,
  invoke = invokeEasyedaCli, topPolygons: { id: string; net: string; shape: unknown; center: number[]; rotation: number }[] = [],
   pours: PouredContour[] = [], footprintFills: FootprintFill[] = [], bottomPads: BottomSmdPad[] = []) {
  if (terminals[0].partId === terminals[1].partId && terminals[0].padNumber === terminals[1].padNumber) throw new Error('需要两个不同的 PCB 焊盘。')
  signal?.throwIfAborted()
  const captured = await invoke<Capture>(`
const target = ${JSON.stringify(target)};
const terminals = ${JSON.stringify(terminals)};
const topPolygons = new Map(${JSON.stringify(topPolygons)}.map(pad=>[pad.id,JSON.stringify(pad)]));
const rectangles = ${JSON.stringify(pours.map(rectangularPour).filter(Boolean))};
const fixed = ${JSON.stringify(footprintFills.map(fill => ({ ...rectangularPour(fill), ownerId: fill.ownerId,
  edgeWidthNm: 0 })).filter(fill => fill.bounds))};
const bottomPads = new Map(${JSON.stringify(bottomPads.map(pad => [pad.id, pad]))});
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
  function hitsRectangleNm([x1,y1,x2,y2,width], rectangle) {
    if (x1!==x2 && y1!==y2) return false;
    const [left,bottom,right,top]=rectangle.bounds.map(BigInt);
    const gap=(a,b,low,high)=>a>high && b>high ? (a<b?a:b)-high : a<low && b<low ? low-(a>b?a:b) : 0n;
    const dx=gap(x1,x2,left,right), dy=gap(y1,y2,bottom,top);
    // Require positive overlap beyond the 20 nm Gerber contour tolerance.
    const diameter=width+BigInt(rectangle.edgeWidthNm)-40n;
    return diameter>0n && 4n*(dx**2n+dy**2n)<diameter**2n;
  }
  const hitsRectangle=(line,rectangle)=>hitsRectangleNm(line.map(nm),rectangle);
  function fixedPadContacts(p, owner) {
    const saved=bottomPads.get(p.id);
    if (!saved || p.layer!==2 || p.net!==saved.net || saved.ownerId!==owner) return [];
    const oval=saved.kind==='oval';
    if (!Array.isArray(p.shape) || p.shape[0] !== (oval?'OVAL':'RECT') || p.shape.length!==(oval?3:4) ||
        !oval && p.shape[3]!==0 || ![...p.center,p.shape[1],p.shape[2],p.rotation].every(Number.isFinite) || p.rotation%90) return [];
    const size=p.shape.slice(1,3).map(nm);
    if(p.rotation%180)size.reverse();
    const center=p.center.map(nm);
    const close=(a,b)=>a.every((v,i)=>v-BigInt(b[i])<=1270n && BigInt(b[i])-v<=1270n);
    if(!close(center,saved.centerNm)||!close(size,saved.sizeNm))return [];
    const [x,y]=saved.centerNm.map(BigInt), [w,h]=saved.sizeNm.map(v=>BigInt(v));
    return fixed.filter(fill=>{
      if(fill.layer!==p.layer || fill.net!==p.net || fill.ownerId!==owner)return false;
      const [left,bottom,right,top]=fill.bounds.map(BigInt);
      if(!oval)return 2n*x+w>2n*left+40n && 2n*x-w<2n*right-40n && 2n*y+h>2n*bottom+40n && 2n*y-h<2n*top-40n;
      const diameter=w<h?w:h, dx=(w-diameter)/2n, dy=(h-diameter)/2n;
      return hitsRectangleNm([x-dx,y-dy,x+dx,y+dy,diameter],fill);
    }).map(fill=>fill.id);
  }
  const observedError=nm(0.3); // Bound tenth-mil center/land rounding and drill endpoint quantization.
  const quarter=angle=>((angle/90)%4+4)%4;
  const turn=(x,y,angle)=>[[x,y],[-y,x],[-x,-y],[y,-x]][quarter(angle)];
  function capsule(x,y,angle,length,width) {
    const [dx,dy]=turn(length-width,0n,angle);
    return {a:[2n*x-dx,2n*y-dy],b:[2n*x+dx,2n*y+dy],radius:width};
  }
  function distanceSq([x,y], {a,b}) {
    const clamp=(v,l,r)=>v<l?l:v>r?r:v;
    const [lx,rx]=a[0]<=b[0]?[a[0],b[0]]:[b[0],a[0]], [by,ty]=a[1]<=b[1]?[a[1],b[1]]:[b[1],a[1]];
    return (x-clamp(x,lx,rx))**2n+(y-clamp(y,by,ty))**2n;
  }
  function opening(plated) {
    const [x,y,rotation,,hole,slot]=plated;
    if (!slot) return capsule(nm(x),nm(y),0,nm(hole[1]),nm(hole[1]));
    const [dx,dy]=turn(nm(slot.offset[0]),nm(slot.offset[1]),rotation);
    return capsule(nm(x)+dx,nm(y)+dy,rotation+slot.rotation,nm(slot.length),nm(slot.width));
  }
  function polygonContainsDrill(path,x,y,diameter) {
    if (!Array.isArray(path) || path.length<9 || path.length>129 || path.length%2!==1 || path[2]!=='L' ||
        path[0]!==path.at(-2) || path[1]!==path.at(-1)) return false;
    const coordinates=[path[0],path[1],...path.slice(3,-2)];
    if (!coordinates.every(v=>Number.isFinite(v) && Math.abs(v*25400)<=1e9)) return false;
    const points=[];
    for (let i=0;i<coordinates.length;i+=2) points.push([2n*nm(coordinates[i]),2n*nm(coordinates[i+1])]);
    if (new Set(points.map(String)).size!==points.length) return false;
    const edges=points.map((a,i)=>({a,b:points[(i+1)%points.length]}));
    const center=[2n*nm(x),2n*nm(y)], radius=nm(diameter)+observedError;
    const min=(a,b)=>a<b?a:b, max=(a,b)=>a>b?a:b;
    let inside=false;
    for (const [i,{a,b}] of edges.entries()) {
      if (a[0]!==b[0] && a[1]!==b[1] || distanceSq(center,{a,b})<=radius**2n) return false;
      const c=edges[(i+1)%edges.length].b;
      if (a[0]===b[0] && b[0]===c[0] && (b[1]-a[1])*(c[1]-b[1])<0n ||
          a[1]===b[1] && b[1]===c[1] && (b[0]-a[0])*(c[0]-b[0])<0n) return false;
      for (let j=i+2;j<edges.length;j++) {
        if (i===0 && j===edges.length-1) continue;
        const {a:c,b:d}=edges[j];
        if ([0,1].every(axis=>max(min(a[axis],b[axis]),min(c[axis],d[axis]))<=min(max(a[axis],b[axis]),max(c[axis],d[axis])))) return false;
      }
      if ((a[1]>center[1])!==(b[1]>center[1]) && a[0]>center[0]) inside=!inside;
    }
    return inside;
  }
  function platedPad(item) {
    const hole=item.getState_Hole?.(), pad=item.getState_Pad?.(), special=item.getState_SpecialPad?.();
    const x=item.getState_X?.(), y=item.getState_Y?.(), rotation=item.getState_Rotation?.();
    if (!twoLayer || item.getState_Layer?.()!==12 || item.getState_Metallization?.()!==true ||
        !Array.isArray(special) || special.length || !Array.isArray(hole) || !Array.isArray(pad) ||
        !Number.isFinite(rotation) || ![x,y,hole[1]].every(v=>Number.isFinite(v) && Math.abs(v*25400)<=1e9) || hole[1]<=0) return null;
    const [shape,width,height,radius]=pad;
    const offset=[item.getState_HoleOffsetX?.(),item.getState_HoleOffsetY?.()];
    if (shape==='POLYGON' && pad.length===2 && hole.length===2 && hole[0]==='ROUND' && offset.every(value=>value===0)) {
      return polygonContainsDrill(width,x,y,hole[1]) ? [x,y,rotation,pad,hole] : null;
    }
    if (![width,height].every(v=>Number.isFinite(v) && Math.abs(v*25400)<=1e9) || Math.min(width,height)<=hole[1]) return null;
    if (hole[0]==='SLOT' && hole.length===3 && shape==='OVAL' && pad.length===3 && width!==height && rotation%90===0) {
      const angle=item.getState_HoleRotation?.();
      if (!Number.isFinite(angle) || angle%90!==0 || ![hole[2],...offset].every(v=>Number.isFinite(v) && Math.abs(v*25400)<=1e9) ||
          hole[2]<=hole[1]) return null;
      const plated=[x,y,rotation,pad,hole,{width:hole[1],length:hole[2],rotation:angle,offset}];
      const cut=opening(plated), land=capsule(nm(x),nm(y),rotation+(height>width?90:0),nm(Math.max(width,height)),nm(Math.min(width,height)));
      const allowed=land.radius-cut.radius-observedError;
      return allowed>0n && [cut.a,cut.b].every(p=>distanceSq(p,land)<allowed**2n) ? plated : null;
    }
    if (hole.length!==2 || hole[0]!=='ROUND' || offset.some(value=>value!==0)) return null;
    if (!(shape==='ELLIPSE' && pad.length===3 && width===height ||
          shape==='RECT' && pad.length===4 && radius===0 && rotation%90===0)) return null;
    return [x,y,rotation,pad,hole];
  }
  function outsideOpening(line, plated) {
    const [x1,y1,x2,y2,width]=line.map(nm);
    const cut=opening(plated);
    const limit=cut.radius-width+(plated[5] || plated[3][0]==='POLYGON' ? observedError : 0n);
    if (limit<=0n) return true;
    return [[2n*x1,2n*y1],[2n*x2,2n*y2]].some(p=>distanceSq(p,cut)>=limit**2n);
  }
  // The renderer does not always return pad adjacency for a drawn line.
  // A line from the center to outside the opening must cross a complete annulus.
  function crossesCenteredAnnulus(line, plated) {
    const [x,y,,shape,,slot]=plated;
    if (!validLine(line)) return false;
    const cx=nm(x), cy=nm(y), [x1,y1,x2,y2]=line.map(nm);
    const start=x1===cx && y1===cy, end=x2===cx && y2===cy;
    if (start===end) return false;
    const cut=opening(plated), at=[2n*cx,2n*cy];
    if (!slot && shape[0]!=='POLYGON' && nm(Math.min(shape[1],shape[2]))<=cut.radius+observedError) return false;
    if (cut.radius<=observedError || distanceSq(at,cut)>=(cut.radius-observedError)**2n) return false;
    return distanceSq(start ? [2n*x2,2n*y2] : [2n*x1,2n*y1],cut)>(cut.radius+observedError)**2n;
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
    const special=pin.getState_SpecialPad?.();
    const confirmedTop=p.layer===1 && Array.isArray(special) && special.length===0 &&
      JSON.stringify({id:p.id,net:p.net,center:p.center,rotation:p.rotation,shape:p.shape})===topPolygons.get(p.id);
    if (typeof p.id!=='string' || typeof p.net!=='string' || !p.net ||
        !plated && !confirmedTop && (![1,2].includes(p.layer) || pin.getState_Hole()!=null)) {
      throw Error('连通核对要求有网名的单层贴片焊盘或受支持的镀通孔焊盘。');
    }
    const contact=plated ? {...p,kind:'throughPad',plated} : p;
    const fixedContacts=!plated && pin.getState_Hole()==null && Array.isArray(special) && special.length===0 ? fixedPadContacts(p,endpoint.partId) : [];
    // The native pad wrapper cannot decode component-owned polygon fills. For these layers,
    // use native track/via adjacency and prove fill contacts from the verified copper shapes.
    const adjacent=[...await pin.getConnectedPrimitives(fixed.some(fill=>fill.layer===p.layer))];
    padData.push({...p,...(plated ? plated[5] ? {slot:plated[5]} : {drillDiameter:plated[4][1]} : {}),
      foundLines:[...new Set([...adjacent.map(item=>identify(item,p.net,contact)).filter(Boolean),...fixedContacts])].sort()});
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
    for (const [rectangle,kind] of [...rectangles.map(row=>[row,'pouredCopper']),...fixed.map(row=>[row,'footprintFill'])]) {
      if (rectangle.net!==padData[0].net) continue;
      const lines=queue.filter(({item,node})=>node.kind==='line' && node.layer===rectangle.layer && hitsRectangle(lineGeometry(item),rectangle));
      if (!lines.length && !padData.some(p=>p.foundLines.includes(rectangle.id))) continue;
      if (observed.has(rectangle.id)) throw Error('固定铜形与走线图元 ID 冲突。');
      observed.set(rectangle.id,{id:rectangle.id,kind,layer:rectangle.layer,neighbors:lines.map(({node})=>node.id).sort()});
      for (const {node} of lines) node.neighbors.push(rectangle.id);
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
  const limits = ['straightTracesAndPlainPlatedThroughGeometryOnly', 'platedThroughGeometryOnTwoLayerBoardsOnly', 'noWholeBoardConnectivityClaim',
    pours.length ? 'gerberVerifiedRectangularPouredCopperContactsOnly' : 'noCopperPours',
    ...(footprintFills.length ? ['gerberVerifiedRectangularFootprintFillContactsOnly'] : [])]
  if (from.net !== to.net) return { target, status: 'different_nets' as const, terminals: captured.terminals, limits }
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
      return { target, status: 'connected' as const, terminals: captured.terminals, path,
        lineIds: path.filter(node => node.kind === 'line').map(node => node.id),
        viaIds: path.filter(node => node.kind === 'throughVia').map(node => node.id),
        ...(pours.length ? { pouredCopperIds: path.filter(node => node.kind === 'pouredCopper').map(node => node.id) } : {}),
        ...(footprintFills.length ? { footprintFillIds: path.filter(node => node.kind === 'footprintFill').map(node => node.id) } : {}),
        throughPadIds: path.filter(node => node.kind === 'throughPad').map(node => node.id), reasons: captured.reasons, limits }
    }
    for (const next of nodes.get(id)?.neighbors ?? []) {
      if (parents.has(next) || !nodes.get(next)?.neighbors.includes(id)) continue
      parents.set(next, id)
      queue.push(next)
    }
  }
  return { target, status: 'unknown' as const, terminals: captured.terminals, reasons: captured.reasons, limits }
}
