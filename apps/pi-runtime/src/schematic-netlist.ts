// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

export const pinKey = ({ designator, pinNumber }: { designator: string; pinNumber: string }) =>
  `${designator.toUpperCase()}\u0000${pinNumber.toUpperCase()}`

type Member = { designator: string; pinNumber: string; description: string; line: number }
type Network = { id: string; name: string; line: number; members: Member[] }

export function parseProtel2(source: string) {
  const lines = source.split(/\r?\n/)
  const nets: Network[] = []
  const components = new Map<string, { designator: string; line: number; properties: Record<string, string> }>()
  const byPin = new Map<string, Network[]>()
  const duplicateRefs = new Set<string>()
  const result = { lines, nets, components, byPin, duplicateRefs }
  if (!source.trim()) return { ...result, status: 'unavailable' as const }
  const fail = (i: number) => ({ ...result, status: 'parse_error' as const, errorLine: i + 1 })
  if (lines[0].trim() !== 'PROTEL NETLIST 2.0') return fail(0)
  for (let i = 1; i < lines.length; i++) {
    const opener = lines[i].trim()
    if (!opener) continue
    const closer = opener === '[' ? ']' : opener === '(' ? ')' : null
    if (!closer) return fail(i)
    const first = ++i
    while (i < lines.length && lines[i].trim() !== closer) i++
    if (i === lines.length || first === i) return fail(first)
    if (opener === '[') {
      const entries: Array<[string, string]> = []
      for (let j = first; j < i; j += 2) {
        const field = lines[j].trim()
        if (field === '*' || (!field && lines.slice(j, i).every(line => !line.trim() || line.trim() === '*'))) break
        if (!field || j + 1 >= i) return fail(j)
        entries.push([field, lines[j + 1].trim()])
      }
      const properties = Object.fromEntries(entries)
      const designator = properties.DESIGNATOR
      if (!designator) return fail(first)
      const key = designator.toUpperCase()
      if (components.has(key)) duplicateRefs.add(key)
      else components.set(key, { designator, properties, line: first + 1 })
      continue
    }
    const name = lines[first].trim()
    if (!name) return fail(first)
    const net: Network = { id: `net:${nets.length + 1}`, name, line: first + 1, members: [] }
    for (let j = first + 1; j < i; j++) {
      if (!lines[j].trim()) continue
      const match = /^(\S+)-([^\s-]+)\s+(.+)$/.exec(lines[j].trim())
      if (!match) return fail(j)
      const [, designator, pinNumber, description] = match
      const member = { designator, pinNumber, description, line: j + 1 }
      net.members.push(member)
      const key = pinKey(member)
      const memberships = byPin.get(key) ?? []
      if (!memberships.includes(net)) memberships.push(net)
      byPin.set(key, memberships)
    }
    nets.push(net)
  }
  return { ...result, status: 'ok' as const }
}

export type ProtelIndex = ReturnType<typeof parseProtel2>

export function compareJlcSchematicMembership(index: ProtelIndex, raw: unknown, projectUuid: string) {
  const value = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw
  if (!value || typeof value !== 'object') throw new Error('未取得 JLCEDA 实时网表。')
  const { projectId, components } = value as { projectId?: string; components?: Record<string, unknown> }
  if (projectId && projectId !== projectUuid || !components || typeof components !== 'object' || Array.isArray(components)) {
    throw new Error('JLCEDA 网表与目标工程不符或格式不完整。')
  }
  const byNet = new Map<string, Set<string>>()
  const refs = new Set<string>()
  for (const component of Object.values(components)) {
    if (!component || typeof component !== 'object') throw new Error('JLCEDA 网表器件格式无效。')
    const { props, pinInfoMap } = component as { props?: { Designator?: string }; pinInfoMap?: Record<string, { net?: string }> }
    const designator = props?.Designator
    if (!designator) continue
    const ref = designator.toUpperCase()
    if (refs.has(ref)) throw new Error(`JLCEDA 网表位号 ${designator} 不唯一。`)
    refs.add(ref)
    for (const [pinNumber, { net }] of Object.entries(pinInfoMap ?? {})) {
      if (!net?.trim()) continue
      const pins = byNet.get(net) ?? new Set<string>()
      if (!byNet.has(net)) byNet.set(net, pins)
      pins.add(pinKey({ designator, pinNumber }))
    }
  }
  // EDA exporters may name anonymous groups differently. Compare membership
  // partitions; the expected contract separately enforces explicit net names.
  const signature = (pins: Iterable<string>) => JSON.stringify([...new Set(pins)].sort())
  const protel = index.nets.map(net => signature(net.members.map(pinKey))).sort()
  const jlc = [...byNet.values()].map(signature).sort()
  return { matched: index.status === 'ok' && JSON.stringify(protel) === JSON.stringify(jlc), protelNetworks: protel.length, jlcNetworks: jlc.length }
}

export type ExactNetwork = {
  name?: string
  pins: Array<{ designator: string; pinNumber: string }>
}

export function verifyExactSchematicNetworks(index: ProtelIndex, expected: ExactNetwork[], requireAll: boolean,
  isAmbiguous: (pin: ExactNetwork['pins'][number]) => boolean = pin => index.duplicateRefs.has(pin.designator.toUpperCase())) {
  const matched = new Set<string>()
  const checks = expected.map(spec => {
    const keys = new Set(spec.pins.map(pinKey))
    const unavailable = index.status !== 'ok' || spec.pins.some(pin => isAmbiguous(pin) || (index.byPin.get(pinKey(pin))?.length ?? 0) > 1)
    const first = spec.pins[0]
    const found = first && index.byPin.get(pinKey(first))?.[0]
    const actual = new Set(found?.members.map(pinKey))
    const verified = !unavailable && !!found && !matched.has(found.id) && keys.size === spec.pins.length
      && (!spec.name || found.name === spec.name) && keys.size === actual.size && [...keys].every(key => actual.has(key))
    if (verified) matched.add(found.id)
    const status = unavailable ? 'unavailable' as const : verified ? 'passed' as const : 'failed' as const
    return { ...spec, actualName: found?.name, actualPins: found?.members.map(({ designator, pinNumber }) => ({ designator, pinNumber })), status }
  })
  const unavailable = index.status !== 'ok' || checks.some(check => check.status === 'unavailable')
  const unexpected = requireAll && !unavailable ? index.nets.filter(net => !matched.has(net.id)).map(net => net.name) : []
  const status = unexpected.length || checks.some(check => check.status === 'failed') ? 'failed' as const
    : unavailable ? 'unavailable' as const : 'passed' as const
  return { status, checks, unexpected }
}
