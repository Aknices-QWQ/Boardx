// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { open, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { digest } from './design-store.js'
import { compareJlcSchematicMembership, parseProtel2 } from './schematic-netlist.js'
import { mapArchivedSchematicInstances } from './simulation-hierarchy-mapping.js'
import { compileCircuit } from './spice-circuit.js'

const id = Type.String({ minLength: 1, maxLength: 120 })
const name = Type.String({ maxLength: 120 })
const designator = Type.String({ minLength: 1, maxLength: 120, pattern: '^[A-Za-z][A-Za-z0-9_]*$' })
const pinNumber = Type.String({ minLength: 1, maxLength: 120, pattern: '^[^\\s\\u0000-\\u001f-]+$' })
const pin = Type.Object({ number: pinNumber, name }, { additionalProperties: false })
const component = Type.Object({ id, ref: designator, uniqueId: Type.Optional(id), manufacturerPart: Type.Optional(name),
  value: name, pins: Type.Array(pin, { minItems: 1, maxItems: 200 }) }, { additionalProperties: false })
const snapshotProtel = Type.String({ minLength: 17, maxLength: 900_000 })
const sha256 = Type.String({ pattern: '^[a-f0-9]{64}$' })
const snapshotSchema = Type.Object({
  schema: Type.Literal(1), projectUuid: id, projectName: id, schematicUuid: id, rootSheetId: id,
  sheets: Type.Array(Type.Object({ id, name: id, parts: Type.Array(component, { maxItems: 200 }) }, { additionalProperties: false }), { minItems: 1, maxItems: 16 }),
  protel2: snapshotProtel,
  jlceda: Type.Object({ projectId: id, components: Type.Record(id, Type.Object({ props: Type.Object({ Designator: designator }),
    pinInfoMap: Type.Record(pinNumber, Type.Object({ net: Type.String({ maxLength: 512 }) }), { additionalProperties: false }) })) }),
  ports: Type.Optional(Type.Array(Type.Object({ sheetId: id, id, label: id, ref: designator, pin: pinNumber }, { additionalProperties: false }), { maxItems: 128 })),
  hiddenPower: Type.Array(Type.Object({ sheetId: id, instanceId: id, number: pinNumber, name: id,
    evidence: Type.String({ minLength: 1, maxLength: 500, pattern: '\\S' }) }, { additionalProperties: false }), { maxItems: 200 }),
  native: Type.Optional(Type.Object({ manifestHash: Type.String({ pattern: '^[a-f0-9]{64}$' }),
    pages: Type.Array(Type.Object({ sheetId: id, savedHash: Type.String({ pattern: '^[a-f0-9]{64}$' }),
      protelHash: Type.String({ pattern: '^[a-f0-9]{64}$' }), jlcHash: Type.String({ pattern: '^[a-f0-9]{64}$' }) },
    { additionalProperties: false }), { minItems: 1, maxItems: 16 }) }, { additionalProperties: false })),
}, { additionalProperties: false })

const hierarchyExports = {
  protel2: snapshotProtel,
  jlceda: Type.Object({ projectId: id, components: Type.Record(id, Type.Object({
    props: Type.Object({ Designator: id, 'Unique ID': id, 'Group ID': Type.Optional(name), 'Reuse Block': Type.Optional(name), Value: name }),
    pinInfoMap: Type.Record(pinNumber, Type.Object({ net: Type.String({ maxLength: 512 }) }), { maxProperties: 200 }),
  }), { maxProperties: 200 }) }),
}
const archivedHierarchySchema = Type.Object({
  schema: Type.Literal(2), projectUuid: id, projectName: id,
  source: Type.Literal('archived_hierarchy'), archiveReportHash: sha256,
  root: Type.Object({ ...hierarchyExports, schematicId: id, sheetId: id, name: id, blocks: Type.Array(Type.Object({
    id: Type.String({ minLength: 1, maxLength: 48 }), ref: designator, symbolId: id, pins: Type.Array(pin, { minItems: 1, maxItems: 200 }),
  }, { additionalProperties: false }), { minItems: 1, maxItems: 15 }) }, { additionalProperties: false }),
  template: Type.Object({ ...hierarchyExports, sheetId: id, name: id, symbolId: id,
    parts: Type.Array(Type.Object({ id, ref: designator, value: name, pins: Type.Array(pin, { minItems: 1, maxItems: 200 }) },
      { additionalProperties: false }), { minItems: 1, maxItems: 200 }),
    ports: Type.Array(id, { minItems: 1, maxItems: 200 }) }, { additionalProperties: false }),
}, { additionalProperties: false })

export const MAX_SIMULATION_SNAPSHOT_BYTES = 2_000_000

export async function readSimulationSnapshot(workspace: string, snapshotPath: string, signal?: AbortSignal) {
  if (isAbsolute(snapshotPath) || !snapshotPath.toLowerCase().endsWith('.json') || snapshotPath.includes(':')) throw new Error('需要项目内的相对 JSON 快照路径。')
  const path = await realpath(resolve(workspace, snapshotPath))
  const ref = relative(workspace, path)
  if (!ref || ref === '..' || ref.startsWith(`..${sep}`) || isAbsolute(ref)) throw new Error('仿真快照不能位于工作区之外。')
  signal?.throwIfAborted()
  const file = await open(path, 'r')
  let bytes: Buffer
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size < 1 || info.size > MAX_SIMULATION_SNAPSHOT_BYTES) throw new Error('仿真快照必须是 2 MB 以内的普通文件。')
    const buffer = Buffer.alloc(info.size + 1)
    let bytesRead = 0
    while (bytesRead < buffer.length) {
      signal?.throwIfAborted()
      const read = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead)
      if (!read.bytesRead) break
      bytesRead += read.bytesRead
    }
    const after = await file.stat()
    if (bytesRead !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs) throw new Error('仿真快照在读取期间变化。')
    bytes = buffer.subarray(0, bytesRead)
  } finally { await file.close() }
  signal?.throwIfAborted()
  return { ...compileSimulationSnapshot(bytes), snapshotPath: ref, snapshotBytes: bytes }
}

export function compileSimulationSnapshot(bytes: Buffer) {
  if (bytes.length > MAX_SIMULATION_SNAPSHOT_BYTES) throw new Error('仿真快照超过 2 MB。')
  const snapshot: unknown = JSON.parse(bytes.toString('utf8'))
  if (snapshot && typeof snapshot === 'object' && 'schema' in snapshot && snapshot.schema === 2) {
    if (!Value.Check(archivedHierarchySchema, snapshot)) throw new Error('归档层级快照缺少完整的模板、原生网表或来源证据。')
    return compileArchivedHierarchy(snapshot, digest(bytes))
  }
  if (!Value.Check(snapshotSchema, snapshot)) throw new Error('仿真快照需要完整且版本化的图页、Protel2 与 JLCEDA 证据。')
  const { projectUuid, projectName, rootSheetId, schematicUuid, sheets, protel2, jlceda, hiddenPower, ports, native } = snapshot
  const sheetIds = new Set(sheets.map(sheet => sheet.id))
  if (!sheetIds.has(rootSheetId) || sheetIds.size !== sheets.length ||
    sheets.some(sheet => new Set(sheet.parts.map(part => part.id)).size !== sheet.parts.length) ||
    sheets.reduce((sum, sheet) => sum + sheet.parts.length, 0) > 200) throw new Error('仿真快照图页或实例身份不唯一，或超过范围上限。')
  const parity = compareJlcSchematicMembership(parseProtel2(protel2), jlceda, projectUuid)
  if (!parity.matched) throw new Error('Protel2 与 JLCEDA 的逐脚连接分组不一致，不能按端口或隐藏电源构建仿真电路。')
  const circuit = compileCircuit({ project: { uuid: projectUuid, name: projectName }, schematicUuid, coverageIssues: [], edaApiCalls: 0,
    sheets: sheets.map(sheet => ({ uuid: sheet.id, name: sheet.name, parentSchematicUuid: schematicUuid,
      components: sheet.parts.map(part => ({ id: part.id, uniqueId: part.uniqueId, designator: part.ref, manufacturerPart: part.manufacturerPart,
        name: part.ref, componentType: 'part', x: 0, y: 0, rotation: 0, properties: { Value: part.value },
        pins: part.pins.map(pin => ({ ...pin, x: 0, y: 0 })) })) })) }, { projectUuid, sheetId: rootSheetId }, protel2, { snapshotHash: digest(bytes), hiddenPower })
  const partsByRef = new Map(circuit.parts.map(part => [part.ref, part]))
  const exported = Object.values(jlceda.components)
  if (exported.length !== circuit.parts.length || exported.some(({ props, pinInfoMap }) => {
    const part = partsByRef.get(props.Designator.toUpperCase())
    if (!part) return true
    const observed = new Set(part.pins.map(pin => pin.pin.toUpperCase()))
    const pins = Object.keys(pinInfoMap).map(number => number.toUpperCase())
    return new Set(pins).size !== pins.length || pins.some(number => !observed.has(number))
  })) throw new Error('JLCEDA 器件或引脚清单与快照不符。')
  const keys = new Set<string>()
  const portMappings = (ports ?? []).map(port => {
    const key = JSON.stringify([port.sheetId, port.id])
    const part = partsByRef.get(port.ref.toUpperCase())
    const pin = part?.pins.find(pin => pin.pin.toUpperCase() === port.pin.toUpperCase())
    if (keys.has(key) || part?.sheetId !== port.sheetId || pin?.origin !== 'canvas' || !pin.netId) throw new Error(`图页端口 ${port.label} 缺少唯一的已连接本页引脚证据。`)
    keys.add(key)
    return { ...port, instanceId: part.id, netId: pin.netId, net: pin.net, node: pin.node }
  })
  if (native && (native.pages.length !== sheetIds.size || new Set(native.pages.map(page => page.sheetId)).size !== sheetIds.size ||
    native.pages.some(page => !sheetIds.has(page.sheetId)))) throw new Error('原生仿真快照的源文件证据与图页不符。')
  return { ...circuit, schematicUuid, parity, ports: portMappings, ...(native && { native }) }
}

function compileArchivedHierarchy(snapshot: Static<typeof archivedHierarchySchema>, snapshotHash: string) {
  const { projectUuid, projectName, root, template, archiveReportHash } = snapshot
  const mapping = mapArchivedSchematicInstances(snapshot)
  const nativeRefs = new Map<string, string>()
  const values = ({ components }: typeof root.jlceda) => new Map(Object.values(components).map(({ props }) => [props.Designator.toUpperCase(), props.Value]))
  const instanceValues = values(root.jlceda), templateValues = values(template.jlceda)
  const templateParts = new Map(template.parts.map(part => [part.id, part]))
  const sheets = mapping.instances.map(({ blockRef, expectedPath, parts }) => ({
    uuid: expectedPath, name: blockRef, parentSchematicUuid: root.schematicId,
    components: parts.map(part => {
      const ref = part.nativeRef.replace('$', '_').toUpperCase()
      if (ref.length > 120 || nativeRefs.has(ref)) throw new Error(`${ref} 的 SPICE 位号过长或冲突。`)
      nativeRefs.set(ref, part.nativeRef)
      const source = templateParts.get(part.templatePartId)!
      if (instanceValues.get(part.nativeRef.toUpperCase()) !== source.value || templateValues.get(part.templateRef.toUpperCase()) !== source.value) {
        throw new Error(`${part.nativeRef} 的模板画布与 JLCEDA 器件值不符。`)
      }
      return { id: part.templatePartId, uniqueId: part.nativeUniqueId, designator: ref, name: part.templateRef,
        componentType: 'part', x: 0, y: 0, rotation: 0, properties: { Value: source.value }, pins: source.pins.map(p => ({ ...p, x: 0, y: 0 })) }
    }),
  }))
  const schematicUuid = root.schematicId
  const rootSheet = { uuid: root.sheetId, name: root.name, parentSchematicUuid: schematicUuid, components: [] }
  const circuit = compileCircuit({ project: { uuid: projectUuid, name: projectName }, schematicUuid, coverageIssues: [], edaApiCalls: 0,
    sheets: [rootSheet, ...sheets] }, { projectUuid, sheetId: root.sheetId }, root.protel2, { snapshotHash, hiddenPower: [], nativeRefs })
  const hierarchy = { archiveReportHash, pathEvidence: mapping.pathEvidence, pinEvidence: mapping.pinEvidence, templateSheetId: template.sheetId,
    instances: mapping.instances.map(({ parts: _parts, ...instance }) => instance) }
  return { ...circuit, schematicUuid, parity: mapping.parity, ports: [], hierarchy }
}
