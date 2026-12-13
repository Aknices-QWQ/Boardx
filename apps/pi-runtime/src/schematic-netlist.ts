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
