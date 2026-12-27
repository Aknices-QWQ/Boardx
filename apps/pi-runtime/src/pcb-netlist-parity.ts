// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { invokeEasyedaCli } from './easyeda-cli.js'
import type { PcbInspectTarget } from './pcb-inspect.js'

type Row = Record<string, unknown>
const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined

export function comparePcbPinNetworks(target: PcbInspectTarget, pcbParts: unknown[], schematicData: unknown) {
  const schematic = object(schematicData)
  const components = object(schematic?.components)
  if (schematic?.projectId !== target.projectUuid || !components || !Object.keys(components).length) {
    throw new Error('原理图网表为空、项目不符或格式不支持。')
  }
  type Pin = { ref: string; number: string; net: string }
  const fromSchematic = new Map<string, Pin>()
  const fromPcb = new Map<string, Pin>()
  const add = (pins: Map<string, Pin>, ref: unknown, number: unknown, net: unknown) => {
    if (typeof ref !== 'string' || !ref.trim() || typeof number !== 'string' || !number.trim() || typeof net !== 'string') {
      throw new Error('引脚位号、编号或网络记录不完整。')
    }
    const key = JSON.stringify([ref, number])
    if (pins.has(key)) throw new Error(`引脚 ${ref}.${number} 有多个对应项，无法唯一核对。`)
    pins.set(key, { ref, number, net })
  }

  const schematicRefs = new Set<string>()
  for (const raw of Object.values(components)) {
    const component = object(raw)
    const ref = object(component?.props)?.Designator
    const pins = object(component?.pinInfoMap ?? component?.pins)
    if (typeof ref !== 'string' || !ref.trim() || !pins || schematicRefs.has(ref)) throw Error('原理图位号重复或引脚网表不完整。')
    schematicRefs.add(ref)
    for (const [number, rawPin] of Object.entries(pins)) {
      const pin = object(rawPin)
      add(fromSchematic, ref, number, pin?.net ?? pin?.netName)
    }
  }
  const pcbRefs = new Set<string>()
  for (const raw of pcbParts) {
    const part = object(raw)
    const ref = part?.Designator
    if (typeof ref !== 'string' || !ref.trim() || pcbRefs.has(ref) || !Array.isArray(part?.pads)) {
      throw new Error('PCB 位号重复或焊盘枚举不完整。')
    }
    pcbRefs.add(ref)
    for (const rawPad of part.pads) {
      const pad = object(rawPad)
      if (typeof part.PrimitiveId !== 'string' || pad?.ParentComponentPrimitiveId !== part.PrimitiveId) {
        throw new Error('PCB 焊盘归属无法确认。')
      }
      add(fromPcb, ref, pad.PadNumber, pad.Net === null ? '' : pad.Net)
    }
  }
  if (!fromSchematic.size || !fromPcb.size) throw new Error('原理图或 PCB 没有可核对的引脚。')
  const differences: { ref: string; number: string; schematic: string | null; pcb: string | null }[] = []
  let matched = 0
  for (const key of [...new Set([...fromSchematic.keys(), ...fromPcb.keys()])].sort()) {
    const a = fromSchematic.get(key), b = fromPcb.get(key)
    if (a && b && a.net === b.net) matched++
    else {
      const pin = (a ?? b)!
      differences.push({ ref: pin.ref, number: pin.number, schematic: a?.net ?? null, pcb: b?.net ?? null })
    }
  }
  const schematicOnlyRefs = [...schematicRefs].filter(ref => !pcbRefs.has(ref)).sort()
  const pcbOnlyRefs = [...pcbRefs].filter(ref => !schematicRefs.has(ref)).sort()
  return { parity: differences.length || schematicOnlyRefs.length || pcbOnlyRefs.length ? 'different' : 'matched',
    schematicPins: fromSchematic.size, pcbPads: fromPcb.size, matched, differenceCount: differences.length,
    differences: differences.slice(0, 50), schematicOnlyRefs, pcbOnlyRefs }
}

export async function inspectPcbSchematicParity(target: PcbInspectTarget, parts: unknown[], signal?: AbortSignal, invoke = invokeEasyedaCli) {
  signal?.throwIfAborted()
  const result = await invoke<{ schematicUuid: string; pageUuid: string; netlist: unknown }>(`
const target = ${JSON.stringify(target)};
async function guard() {
  const project = await eda.dmt_Project.getCurrentProjectInfo();
  const active = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  if (project?.uuid !== target.projectUuid || active?.parentProjectUuid !== target.projectUuid) throw Error('原理图活动工程与 PCB 快照不一致。');
  const boards = (await eda.dmt_Board.getAllBoardsInfo()).filter(board => board.pcb?.uuid === target.pcbUuid && board.schematic?.uuid);
  if (boards.length !== 1) throw Error('PCB 未唯一关联原理图。');
  const schematicUuid = boards[0].schematic.uuid;
  const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo(schematicUuid);
  if (!pages.some(page => page.uuid === active.uuid && page.parentSchematicUuid === schematicUuid)) {
    throw Error('保存 PCB 快照后请使对应原理图页处于活动状态；对照不切页。');
  }
  return {schematicUuid,pageUuid:active.uuid};
}
const before = await guard();
const first = await eda.sch_Netlist.getNetlist('JLCEDA');
const during = await guard();
const second = await eda.sch_Netlist.getNetlist('JLCEDA');
const after = await guard();
if (!first || first !== second || JSON.stringify(before) !== JSON.stringify(during) || JSON.stringify(before) !== JSON.stringify(after)) {
  throw Error('原理图网表或活动文档在读取期间变化。');
}
return {...after,netlist:JSON.parse(second)};`, { projectUuid: target.projectUuid }, { verifiesProject: true, uniqueProjectSession: true })
  signal?.throwIfAborted()
  if (!result?.schematicUuid || !result.pageUuid) throw new Error('无法核对原理图活动页身份。')
  return { schematicUuid: result.schematicUuid, pageUuid: result.pageUuid, ...comparePcbPinNetworks(target, parts, result.netlist),
    limits: ['cachedPcb', 'componentPadsOnly', 'logicalNetNamesOnly', 'noPhysicalConnectivityCheck', 'notWriteAuthorization'] }
}
