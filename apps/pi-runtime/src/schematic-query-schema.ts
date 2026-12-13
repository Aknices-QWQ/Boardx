import { Type, type Static } from '@sinclair/typebox'

const text = Type.String({ minLength: 1, maxLength: 256 })
const alias = Type.String({ pattern: '^[A-Za-z][A-Za-z0-9_]{0,31}$' })
const list = (maxItems: number) => Type.Array(text, { minItems: 1, maxItems })
const object = { additionalProperties: false }
export const kinds = ['project', 'schematic', 'sheet', 'component', 'pin', 'net', 'wire', 'label', 'obstacle', 'library_object'] as const
const kind = Type.Union(kinds.map(value => Type.Literal(value)))
const scalar = Type.Union([text, Type.Number(), Type.Boolean()])
const filter = Type.Union([
  Type.Object({ field: text, op: Type.Literal('eq'), value: scalar }, object),
  Type.Object({ field: text, op: Type.Literal('in'), value: Type.Array(scalar, { minItems: 1, maxItems: 100 }) }, object),
  Type.Object({ field: text, op: Type.Literal('contains'), value: text }, object),
])
const selector = Type.Object({
  kind, where: Type.Optional(Type.Array(filter, { maxItems: 12 })),
  unique: Type.Optional(Type.Boolean({ description: 'Require a single match. Otherwise all matches are valid.' })),
}, object)
const reference = Type.Object({ from: alias, output: alias, kind, type: Type.Optional(Type.Union([Type.Literal('objects'), Type.Literal('paths')])) }, object)
const walk = Type.Object({
  edge: Type.Union(['contains', 'has_pin', 'on_net', 'other_pin', 'documented_function', 'library', 'nearby', 'match'].map(value => Type.Literal(value)), {
    description: 'match binds a second selector for comparison. other_pin means common ownership. documented_function traverses supplied references between pins without asserting net connectivity.',
  }),
  direction: Type.Optional(Type.Union([Type.Literal('out'), Type.Literal('in'), Type.Literal('both')])),
  to: selector, as: alias, optional: Type.Optional(Type.Boolean()),
  repeat: Type.Optional(Type.Object({ min: Type.Integer({ minimum: 1, maximum: 4 }), max: Type.Integer({ minimum: 1, maximum: 4 }) }, object)),
  radius: Type.Optional(Type.Number({ minimum: 0, maximum: 10000, description: 'For nearby only, distance in schematic coordinate units.' })),
}, object)
const projection = Type.Object({ from: alias, as: alias, fields: Type.Optional(list(24)) }, object)
const constraint = Type.Object({
  left: alias, right: alias, op: Type.Union([Type.Literal('same'), Type.Literal('different'), Type.Literal('same_net'), Type.Literal('different_net'), Type.Literal('different_sheet')]),
}, object)
const placement = Type.Object({
  from: alias,
  width: Type.Number({ exclusiveMinimum: 0, maximum: 2000 }),
  height: Type.Number({ exclusiveMinimum: 0, maximum: 2000 }),
  clearance: Type.Number({ minimum: 0, maximum: 1000 }),
  distance: Type.Optional(Type.Number({ minimum: 0, maximum: 1000 })),
}, object)
const match = Type.Object({
  id: alias, start: Type.Union([selector, Type.Array(selector, { minItems: 1, maxItems: 50 }), reference]),
  walk: Type.Optional(Type.Array(walk, { maxItems: 12 })),
  where: Type.Optional(Type.Array(constraint, { maxItems: 12 })),
  select: Type.Optional(Type.Array(projection, { minItems: 1, maxItems: 16 })),
  emit: Type.Optional(Type.Array(Type.Object({ name: alias, from: alias, type: Type.Optional(Type.Union([Type.Literal('objects'), Type.Literal('paths')])) }, object), { maxItems: 10 })),
  groupBy: Type.Optional(Type.Object({ from: alias, fields: list(5) }, object)),
  placement: Type.Optional({ ...placement, description: 'Check four axis-aligned candidate bounds near an anchor. Dimensions and clearance use 10mil units.' }),
  region: Type.Optional(Type.Object({
    sheetId: text, minX: Type.Number(), minY: Type.Number(), maxX: Type.Number(), maxY: Type.Number(),
  }, { ...object, description: 'Filter start objects whose bounds overlap this sheet rectangle, in 10mil units.' })),
  includePath: Type.Optional(Type.Boolean()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000 })),
}, object)
const target = Type.Object({
  projectUuid: Type.Optional(text), schematicUuid: Type.Optional(text), sheetIds: Type.Optional(list(20)), sheetNames: Type.Optional(list(20)),
}, { ...object, description: 'Omit sheet IDs and names to query the active schematic page. Explicit sheet IDs or names query only those pages unless crossSheet is true.' })
export const graphRequestSchema = Type.Object({
  version: Type.Literal(1), target: Type.Optional(target), snapshotId: Type.Optional(text),
  crossSheet: Type.Optional(Type.Boolean({ description: 'Expand the active or explicitly selected pages to all pages in the containing schematic.' })),
  steps: Type.Optional(Type.Array(match, { minItems: 1, maxItems: 16 })),
  evidenceRefs: Type.Optional(list(40)),
  libraryObjects: Type.Optional(Type.Array(Type.Object({
    type: Type.Union([Type.Literal('device'), Type.Literal('symbol'), Type.Literal('footprint')]),
    id: text, libraryUuid: text, pins: Type.Optional(Type.Boolean()),
  }, object), { minItems: 1, maxItems: 20 })),
  documentedRelations: Type.Optional(Type.Array(Type.Object({
    sheetId: text, componentId: text, model: text, fromPin: text, toPin: text, description: text,
    source: Type.Object({ url: Type.String({ pattern: '^https?://[^\\s]+$', maxLength: 2048 }), locator: text }, object),
  }, object), { minItems: 1, maxItems: 32, description: 'Functional relationships cited by the caller. Available on a new snapshot after model and pin matching. Boardx preserves the reference without interpreting the document.' })),
  format: Type.Optional(Type.Union([Type.Literal('json'), Type.Literal('toon')])),
  evidence: Type.Optional(Type.Union([Type.Literal('refs'), Type.Literal('none')])),
  measure: Type.Optional(Type.Boolean({ description: 'Measure UTF-8 bytes and o200k_base/cl100k_base tokens for both encodings.' })),
}, object)

export type GraphRequest = Static<typeof graphRequestSchema>
export type MatchStep = Static<typeof match>
export type Selector = Static<typeof selector>
export type Walk = Static<typeof walk>
export type DocumentedRelation = NonNullable<GraphRequest['documentedRelations']>[number]
export type Kind = typeof kinds[number]
