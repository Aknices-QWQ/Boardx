// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { invokeEasyedaCli } from './easyeda-cli.js'
import type { PcbInspectTarget } from './pcb-inspect.js'

type Connection = { partId: string; padNumber: string }
type Terminal = { id: string; net: string; layer: number; foundLines: string[] }
type Copper = { id: string; kind: 'line'; layer: number } | { id: string; kind: 'throughVia' }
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
      geometry=[item.getState_StartX(),item.getState_StartY(),item.getState_EndX(),item.getState_EndY(),item.getState_LineWidth()];
      if ([1,2].includes(layer) && (contact.kind==='throughVia' || layer===contact.layer) &&
          geometry.every(Number.isFinite) && geometry[4]>0 && (geometry[0]!==geometry[2] || geometry[1]!==geometry[3])) {
        node={id,kind:'line',layer};
      }
    } else if (type==='Via' && contact.kind==='line') {
      const rule=item.getState_DesignRuleBlindViaName?.();
      geometry=[item.getState_X?.(),item.getState_Y?.(),item.getState_HoleDiameter?.(),item.getState_Diameter?.()];
      if (twoLayer && item.getState_ViaType?.()===0 && (rule==='' || rule===null) &&
          geometry.every(Number.isFinite) && geometry[2]>0 && geometry[3]>geometry[2]) {
        node={id,kind:'throughVia'};
      }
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
    if (typeof p.id!=='string' || typeof p.net!=='string' || !p.net || ![1,2].includes(p.layer) || pin.getState_Hole() != null) {
      throw Error('首版连通核对要求有网名的单层贴片焊盘。');
    }
    padData.push({...p,foundLines:[...new Set((await pin.getConnectedPrimitives(false)).map(item=>identify(item,p.net,p)).filter(Boolean))].sort()});
  }
  if (padData[0].id === padData[1].id) throw Error('两个端点对应同一个焊盘。');
  if (padData[0].net===padData[1].net) {
    for (const {item,node,net} of queue) {
      await guard();
      const adjacent=await item.getAdjacentPrimitives();
      node.neighbors=[...new Set(adjacent.map(next=>identify(next,net,node)).filter(next=>next && next!==node.id))].sort();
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
  const limits = ['straightTracesAndPlainThroughViasOnly', 'throughViasOnTwoLayerBoardsOnly', 'noWholeBoardConnectivityClaim', 'noCopperPours']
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
        viaIds: path.filter(node => node.kind === 'throughVia').map(node => node.id), reasons: captured.reasons, limits }
    }
    for (const next of nodes.get(id)?.neighbors ?? []) {
      if (parents.has(next) || !nodes.get(next)?.neighbors.includes(id)) continue
      parents.set(next, id)
      queue.push(next)
    }
  }
  return { target, status: 'unknown', terminals: captured.terminals, reasons: captured.reasons, limits }
}
