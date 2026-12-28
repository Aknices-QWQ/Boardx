// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { compareJlcSchematicMembership, parseProtel2, pinKey, type ProtelIndex } from './schematic-netlist.js'

type Pin = { number: string; name: string }
type Part = { id: string; ref: string; pins: Pin[] }
type Jlc = { projectId: string; components: Record<string, {
  props: { Designator: string; 'Unique ID': string; 'Group ID'?: string; 'Reuse Block'?: string }
  pinInfoMap: Record<string, { net: string }>
}> }
type Exports = { protel2: string; jlceda: Jlc }
type Evidence = {
  projectUuid: string
  root: Exports & { schematicId: string; sheetId: string; blocks: Array<Part & { symbolId: string }> }
  template: Exports & { sheetId: string; symbolId: string; name: string; parts: Part[]; ports: string[] }
}

function checkUnique(values: string[], label: string) {
  if (!values.length || values.some(value => !value) || new Set(values.map(value => value.toUpperCase())).size !== values.length) {
    throw new Error(`${label}缺失或不唯一。`)
  }
}

function readExports({ protel2, jlceda }: Exports, projectUuid: string) {
  const index = parseProtel2(protel2)
  const parity = compareJlcSchematicMembership(index, jlceda, projectUuid)
  if (jlceda.projectId !== projectUuid || !parity.matched || index.duplicateRefs.size) throw new Error('层级网表工程或逐脚分组不符。')
  const components = new Map(Object.entries(jlceda.components).map(([uniqueId, component]) => {
    const ref = component.props.Designator
    if (!uniqueId || component.props['Unique ID'] !== uniqueId || index.components.get(ref.toUpperCase())?.properties['Unique ID'] !== uniqueId) {
      throw new Error(`${ref} 的双网表器件身份不符。`)
    }
    return [ref.toUpperCase(), { ...component, uniqueId }] as const
  }))
  if (components.size !== index.components.size) throw new Error('层级双网表的器件清单不符。')
  return { index, parity, components }
}

function network(index: ProtelIndex, designator: string, pinNumber: string) {
  const memberships = index.byPin.get(pinKey({ designator, pinNumber })) ?? []
  if (memberships.length > 1) throw new Error(`${designator}.${pinNumber} 在多个原生网络中。`)
  return memberships[0]
}

function checkPins(ref: string, observed: Pin[], exported: Record<string, unknown>) {
  const numbers = observed.map(pin => pin.number)
  checkUnique(numbers, `${ref} 的画布脚号`)
  const pins = Object.keys(exported)
  if (pins.length !== numbers.length || !numbers.every(pin => Object.hasOwn(exported, pin))) throw new Error(`${ref} 的画布与网表脚号不符。`)
}

// The currently attested design shape is one root page with repeated blocks of
// one template page. The root export provides electrical membership; the path
// is constructed from saved identities and is not an instance-canvas receipt.
export function mapArchivedSchematicInstances({ projectUuid, root, template }: Evidence) {
  if (!projectUuid || ![root.schematicId, root.sheetId, template.sheetId, template.symbolId].every(id => /^[a-f0-9]{16}$/.test(id)) ||
      root.sheetId === template.sheetId || root.blocks.some(block => !/^[A-Za-z0-9_]+$/.test(block.id) ||
        !/^[A-Za-z][A-Za-z0-9_]*$/.test(block.ref) || block.symbolId !== template.symbolId)) throw new Error('层级模板或父块身份不符。')
  checkUnique(root.blocks.map(block => block.ref), '父块位号')
  checkUnique(root.blocks.map(block => block.id), '父块 ID')
  checkUnique(template.parts.map(part => part.ref), '模板位号')
  checkUnique(template.parts.map(part => part.id), '模板器件 ID')
  checkUnique(template.ports, '模板端口')
  const flat = readExports(root, projectUuid), local = readExports(template, projectUuid)
  if (local.components.size !== template.parts.length || flat.components.size !== root.blocks.length * template.parts.length) {
    throw new Error('层级器件数量与画布证据不符。')
  }
  const localPins = template.parts.map(part => {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(part.ref)) throw new Error('模板位号不能唯一映射到展平位号。')
    const exported = local.components.get(part.ref.toUpperCase())
    if (!exported) throw new Error(`${part.ref} 缺少模板网表器件。`)
    checkPins(part.ref, part.pins, exported.pinInfoMap)
    return { ...part, pins: part.pins.map(pin => ({ ...pin, net: network(local.index, part.ref, pin.number) })) }
  })
  const groups = new Set<string>()
  const instances = root.blocks.map(block => {
    checkUnique(block.pins.map(pin => pin.number), `${block.ref} 的父块脚号`)
    checkUnique(block.pins.map(pin => pin.name), `${block.ref} 的父块端口`)
    if (block.pins.length !== template.ports.length || !block.pins.every(pin => template.ports.includes(pin.name))) {
      throw new Error(`${block.ref} 的父块引脚与模板端口不符。`)
    }
    const observedGroups = new Set<string>()
    const parts = localPins.map(part => {
      const nativeRef = `${part.ref}$${block.ref}`
      const exported = flat.components.get(nativeRef.toUpperCase())
      const group = exported?.props['Group ID']
      if (!exported || !group || exported.props['Reuse Block'] !== template.name) throw new Error(`${nativeRef} 缺少原生实例身份。`)
      observedGroups.add(group)
      checkPins(nativeRef, part.pins, exported.pinInfoMap)
      const pins = part.pins.map(({ number, name, net }) => {
        const actual = network(flat.index, nativeRef, number)
        if (!!net !== !!actual) throw new Error(`${nativeRef}.${number} 的模板与实例连接范围不符。`)
        if (net && actual && !template.ports.includes(net.name)) {
          const expected = new Set(net.members.map(member => pinKey({ ...member, designator: `${member.designator}$${block.ref}` })))
          if (actual.members.length !== expected.size || !actual.members.every(member => expected.has(pinKey(member))) ||
              new Set(actual.members.map(pinKey)).size !== expected.size) throw new Error(`${nativeRef}.${number} 的局部网络成员不符。`)
        }
        return { number, name, templateNet: net?.name, nativeNet: actual?.name, nativeNetId: actual?.id }
      })
      return { templatePartId: part.id, templateRef: part.ref, nativeRef, nativeUniqueId: exported.uniqueId, pins }
    })
    const [group] = observedGroups
    if (observedGroups.size !== 1 || groups.has(group)) throw new Error(`${block.ref} 的原生实例分组不唯一。`)
    groups.add(group)
    const ports = block.pins.map(pin => {
      const nets = new Map(parts.flatMap(part => part.pins).filter(p => p.templateNet === pin.name).map(p => [p.nativeNetId, p.nativeNet]))
      if (nets.size !== 1) throw new Error(`${block.ref}.${pin.number} 的端口没有唯一的原生网络。`)
      const [[nativeNetId, nativeNet]] = nets
      return { ...pin, nativeNetId, nativeNet }
    })
    return { blockId: block.id, blockRef: block.ref, group, expectedPath: `${root.schematicId}_$${root.sheetId}~${block.id}_$${template.sheetId}`,
      ports, parts }
  })
  return { projectUuid, rootSheetId: root.sheetId, templateSheetId: template.sheetId, pathEvidence: 'derived_from_saved_ids' as const,
    pinEvidence: 'template_canvas_and_native_netlists' as const, parity: flat.parity, templateParity: local.parity, instances }
}
