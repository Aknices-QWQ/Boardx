// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash, randomUUID } from 'node:crypto'
import { Type, type Static } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { schematicReviewEnabled, schematicWritesEnabled } from '../../../shared/schematic-review.js'
import { invokeEasyedaCli, withEasyedaSdkProject } from './easyeda-cli.js'
import { createSchematicImageResult, schematicImageScript, type ExportedSheet } from './easyeda-schematic-image.js'
import { traceActive, traceObservation } from './sch-dev/capture.js'
import { compareJlcSchematicMembership, parseProtel2, pinKey, verifyExactSchematicNetworks, type ExactNetwork } from './schematic-netlist.js'
import { readMarkersScript } from './schematic-markers.js'
import { querySourceScript, type QuerySource, type SourcePlan } from './schematic-query-source.js'
import { graphRequestSchema } from './schematic-query-schema.js'
import { createGraphQuery, graphToolResult, normalizeQueryGraphToolInput } from './schematic-query.js'
import { edaDocumentTabStateScript } from './easyeda-document-state.js'
import { readBoundSavedSheet, readSavedSchematicGeometry, type SavedSheetLocation } from './schematic-saved-source.js'
import { compareSavedSheetToCanvas, savedPageBodyRevision } from './schematic-source-diff.js'
import { assertNoBackgroundWritePending, undoBackgroundSchematic, verifyBackgroundSchematic } from './schematic-background.js'
import type { DrawingMode, SheetAction, SheetMark, SheetReceipt } from '../../../shared/schematic-history.js'
import { asciiJson, documentBody, placementSettlingScript, SheetHistory, sheetScript, showSheetMarks, stableBody, type SheetVersion } from './schematic-history.js'

type Target = { projectUuid: string; sheetId: string }
type Point = { x: number; y: number }
type Bounds = { minX: number; minY: number; maxX: number; maxY: number; estimated?: boolean }
type Pin = { number: string; name: string; x: number; y: number; rotation: number }
type PrimitiveObstacle = { id: string; type: string; bounds: Bounds }
type Component = {
  id: string
  componentType: string
  uniqueId: string
  designator: string
  name: string
  value?: string | number | boolean
  properties?: Record<string, unknown>
  device?: { uuid: string; libraryUuid: string; name?: string }
  x: number
  y: number
  rotation: number
  mirror?: boolean
  bounds?: Bounds
  pins: Pin[]
  labels?: Array<{ id: string; key: string; value: string; x: number; y: number; rotation: number }>
}
type Wire = { id: string; net: string; width: number | null; color: string | null; lineType: string | number | null; line: number[]; paths: number[][]; bounds: Bounds }
type Snapshot = { projectUuid: string; projectName: string; sheetId: string; sheetName: string; coordinateUnit: string; gridSpacing: number | null; components: Component[]; wires: Wire[]; obstacles: PrimitiveObstacle[]; netlist: string; hash: string }
type CanvasReadState = 'dirty' | 'clean' | 'closed' | 'unknown' | 'unmarked'
type Endpoint = { componentId?: string; designator?: string; pinNumber?: string; x?: number; y?: number }
type PinIdentity = { designator: string; pinNumber: string }
type GroupMovePin = PinIdentity & { componentId: string }
type MoveComponentGroupOperation = { type: 'moveComponentGroup'; componentIds: string[]; dx: number; dy: number }
type GroupMoveComponent = { id: string; designator: string; before: Point; after: Point }
type GroupMoveWire = { id: string; net: string; beforeRoute: number[]; afterRoute: number[]; pins: GroupMovePin[] }
type GroupMoveBoundary = { id: string; net: string; beforeRoute: number[]; pins: GroupMovePin[]; reason: string }
type GroupMoveUnprocessed = { id: string; net: string; beforeRoute: number[]; selectedPins: GroupMovePin[]; unselectedPins: GroupMovePin[]; reason: string }
type GroupMovePlan = {
  operationIndex: number
  operationKey: string
  componentIds: string[]
  dx: number
  dy: number
  components: GroupMoveComponent[]
  internalWires: GroupMoveWire[]
  disconnected: GroupMoveBoundary[]
  unprocessed: GroupMoveUnprocessed[]
}
type Operation =
  | { type: 'placeComponent'; deviceUuid: string; libraryUuid: string; x: number; y: number; rotation?: number; mirror?: boolean; tempId: string; addIntoBom?: boolean; addIntoPcb?: boolean }
  | { type: 'connect'; from: Endpoint; to: Endpoint; via?: Point[]; netName?: string; lineWidth?: number }
  | { type: 'placeNetSymbol'; kind: 'Power' | 'Ground' | 'AnalogGround' | 'ProtectGround' | 'Port'; netName: string; x: number; y: number; rotation?: number; direction?: 'IN' | 'OUT' | 'BI' }
  | MoveComponentGroupOperation
  | { type: 'modifyObject'; objectType: 'component' | 'wire'; objectId: string; patch: Record<string, unknown> }
  | { type: 'removeObject'; objectType: 'component' | 'wire'; objectId: string }
type AtomicOperation = Exclude<Operation, MoveComponentGroupOperation>
type ManagedObjectType = 'board' | 'schematic' | 'page' | 'pcb' | 'device' | 'symbol' | 'footprint'
type ManagedOperation = { type: 'management'; action: 'create' | 'rename' | 'delete'; objectType: ManagedObjectType; objectId?: string; name?: string; newName?: string; boardName?: string; schematicUuid?: string; pcbUuid?: string; libraryUuid?: string; symbolUuid?: string; footprintUuid?: string; symbolLibraryUuid?: string; footprintLibraryUuid?: string; description?: string }
type ExpectedConnection = { from: { designator: string; pinNumber: string }; to: { designator: string; pinNumber: string } }
type ExpectedConnectivity = {
  sameNet?: ExpectedConnection[]; separateNet?: ExpectedConnection[]; disconnected?: PinIdentity[]; netNames?: string[]
  exactNetworks?: { scope: 'specified' | 'schematic'; networks: ExactNetwork[] }
}
type GridRule = { spacing: number; originX?: number; originY?: number }
type ReviewStatus = 'draft' | 'pendingReview' | 'approved' | 'rejected' | 'applying' | 'applied' | 'stale' | 'failed' | 'needsReconcile'
type ReviewChange = { operation: Operation | ManagedOperation; label: string; bounds: Bounds; beforeBounds?: Bounds; afterBounds?: Bounds; oldValue?: unknown; newValue?: unknown; route?: number[]; beforeRoute?: number[]; warnings?: string[] }
type Review = {
  reviewId: string
  requestId: string
  target?: Target
  kind?: 'schematic' | 'management'
  managementProjectUuid?: string
  scopeLabel?: string
  managementOperations?: ManagedOperation[]
  managementBaseHash?: string
  projectName: string
  sheetName: string
  coordinateUnit: string
  baseHash: string
  status: ReviewStatus
  operations: Operation[]
  expectedConnectivity: ExpectedConnectivity
  grid?: GridRule
  baseNetMembership?: Record<string, string[]>
  changes: ReviewChange[]
  groupMoves?: GroupMovePlan[]
  createdAt: string
  result?: Record<string, unknown>
  receipt?: SheetReceipt
}

const endpointSchema = Type.Object({
  componentId: Type.Optional(Type.String()),
  designator: Type.Optional(Type.String()),
  pinNumber: Type.Optional(Type.String()),
  x: Type.Optional(Type.Number()),
  y: Type.Optional(Type.Number()),
})

const moveComponentGroupSchema = Type.Object({
  type: Type.Literal('moveComponentGroup'),
  componentIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 2, maxItems: 50, description: 'Stable primitive IDs from get_context; select parts, not designators.' }),
  dx: Type.Number({ description: 'Shared horizontal displacement in the schematic coordinateUnit.' }),
  dy: Type.Number({ description: 'Shared vertical displacement in the schematic coordinateUnit.' }),
})

const operationSchema = Type.Union([
  Type.Object({ type: Type.Literal('placeComponent'), deviceUuid: Type.String(), libraryUuid: Type.String(), x: Type.Number(), y: Type.Number(), rotation: Type.Optional(Type.Number()), mirror: Type.Optional(Type.Boolean()), tempId: Type.String(), addIntoBom: Type.Optional(Type.Boolean()), addIntoPcb: Type.Optional(Type.Boolean()) }),
  Type.Object({ type: Type.Literal('connect'), from: endpointSchema, to: endpointSchema, via: Type.Optional(Type.Array(Type.Object({ x: Type.Number(), y: Type.Number() }))), netName: Type.Optional(Type.String()), lineWidth: Type.Optional(Type.Number({ minimum: 1, maximum: 10 })) }),
  Type.Object({ type: Type.Literal('placeNetSymbol'), kind: Type.Union([Type.Literal('Power'), Type.Literal('Ground'), Type.Literal('AnalogGround'), Type.Literal('ProtectGround'), Type.Literal('Port')]), netName: Type.String(), x: Type.Number(), y: Type.Number(), rotation: Type.Optional(Type.Number()), direction: Type.Optional(Type.Union([Type.Literal('IN'), Type.Literal('OUT'), Type.Literal('BI')])) }),
  moveComponentGroupSchema,
  Type.Object({ type: Type.Literal('modifyObject'), objectType: Type.Union([Type.Literal('component'), Type.Literal('wire')]), objectId: Type.String(), patch: Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Array(Type.Number()), Type.Null()])) }),
  Type.Object({ type: Type.Literal('removeObject'), objectType: Type.Union([Type.Literal('component'), Type.Literal('wire')]), objectId: Type.String() }),
])

const managedOperationSchema = Type.Object({
  action: Type.Union([Type.Literal('create'), Type.Literal('rename'), Type.Literal('delete')]),
  objectType: Type.Union([Type.Literal('board'), Type.Literal('schematic'), Type.Literal('page'), Type.Literal('pcb'), Type.Literal('device'), Type.Literal('symbol'), Type.Literal('footprint')]),
  objectId: Type.Optional(Type.String()),
  name: Type.Optional(Type.String()),
  newName: Type.Optional(Type.String()),
  boardName: Type.Optional(Type.String()),
  schematicUuid: Type.Optional(Type.String()),
  pcbUuid: Type.Optional(Type.String()),
  libraryUuid: Type.Optional(Type.String()),
  symbolUuid: Type.Optional(Type.String()),
  footprintUuid: Type.Optional(Type.String()),
  symbolLibraryUuid: Type.Optional(Type.String()),
  footprintLibraryUuid: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
})

const readActions = [
  Type.Literal('query_graph'), Type.Literal('read_image'), Type.Literal('get_context'),
  Type.Literal('get_target', { description: 'Resolve project and sheet IDs without reading geometry or netlists, changing tabs, or settling an earlier write.' }),
  Type.Literal('list_objects'), Type.Literal('get_simulation_netlist'), Type.Literal('get_connectivity'),
  Type.Literal('search_devices'), Type.Literal('compare_saved'), Type.Literal('get_saved_revision'),
] as const
const reviewActions = [Type.Literal('preview_edits'), Type.Literal('preview_management'), Type.Literal('list_reviews')]
const maxDeviceQueries = 6

const readProperties = {
  graph: Type.Optional(graphRequestSchema),
  preserveActiveSheet: Type.Optional(Type.Boolean({ description: 'Do not switch the active EDA page for live context, connectivity or image reads.' })),
  contextFields: Type.Optional(Type.Array(Type.Union([Type.Literal('components'), Type.Literal('wires'), Type.Literal('obstacles'), Type.Literal('netlist')]), { minItems: 1, maxItems: 4 })),
  directoryOnly: Type.Optional(Type.Boolean({ description: 'For list_objects, skip library searches and return the project directory.' })),
  netlistSummary: Type.Optional(Type.Boolean()),
  hotspot: Type.Optional(Type.Union([
    Type.Object({ regionId: Type.String({ minLength: 1, maxLength: 30 }) }),
    Type.Object({ designators: Type.Array(Type.String({ minLength: 1, maxLength: 80 }), { minItems: 1, maxItems: 30 }) }),
    Type.Object({ label: Type.String({ minLength: 1, maxLength: 48 }) }),
    Type.Object({ rectangle: Type.Object({
      x: Type.Number({ minimum: 0, maximum: 1 }),
      y: Type.Number({ minimum: 0, maximum: 1 }),
      width: Type.Number({ exclusiveMinimum: 0, maximum: 1 }),
      height: Type.Number({ exclusiveMinimum: 0, maximum: 1 }),
    }) }),
  ], { description: 'Optional detail region for read_image. Rectangle coordinates are fractions of the overview, measured from its top-left corner.' })),
  query: Type.Optional(Type.String()),
  queries: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { minItems: 1, maxItems: maxDeviceQueries,
    description: 'For search_devices only: search several terms in one call instead of query. limit applies to each term.' })),
  pins: Type.Optional(Type.Array(Type.Object({ designator: Type.String(), pinNumber: Type.String() }), { maxItems: 100 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  target: Type.Optional(Type.Object({ projectUuid: Type.String(), sheetId: Type.String() }, {
    description: 'Omit to use the active schematic page. Supply both real IDs only when selecting a known target; never fill unused fields with empty strings or placeholders.',
  })),
}

const requestSchema = Type.Object({
  action: Type.Union([...readActions, ...reviewActions]),
  ...readProperties,
  reviewFilter: Type.Optional(Type.Object({ reviewId: Type.Optional(Type.String()), projectUuid: Type.Optional(Type.String()), sheetId: Type.Optional(Type.String()), status: Type.Optional(Type.String()), summary: Type.Optional(Type.Boolean()) })),
  managementOperations: Type.Optional(Type.Array(managedOperationSchema, { minItems: 1, maxItems: 20 })),
  operations: Type.Optional(Type.Array(operationSchema, { minItems: 1, maxItems: 50 })),
  grid: Type.Optional(Type.Object({ spacing: Type.Number({ exclusiveMinimum: 0 }), originX: Type.Optional(Type.Number()), originY: Type.Optional(Type.Number()) })),
  expectedConnectivity: Type.Optional(Type.Object({
    sameNet: Type.Optional(Type.Array(Type.Object({ from: Type.Object({ designator: Type.String(), pinNumber: Type.String() }), to: Type.Object({ designator: Type.String(), pinNumber: Type.String() }) }))),
    separateNet: Type.Optional(Type.Array(Type.Object({ from: Type.Object({ designator: Type.String(), pinNumber: Type.String() }), to: Type.Object({ designator: Type.String(), pinNumber: Type.String() }) }))),
    disconnected: Type.Optional(Type.Array(Type.Object({ designator: Type.String(), pinNumber: Type.String() }))),
    netNames: Type.Optional(Type.Array(Type.String())),
    exactNetworks: Type.Optional(Type.Object({
      scope: Type.Union([Type.Literal('specified'), Type.Literal('schematic')], { description: 'specified checks complete members of each listed net; schematic also rejects any extra nets in the containing schematic.' }),
      networks: Type.Array(Type.Object({ name: Type.Optional(Type.String({ minLength: 1 })), pins: Type.Array(Type.Object({
        designator: Type.String({ minLength: 1 }), pinNumber: Type.String({ minLength: 1 }),
      }), { minItems: 1, maxItems: 1024 }) }, { additionalProperties: false }), { maxItems: 1024 }),
    }, { additionalProperties: false })),
  })),
})

const toolSchema = Type.Object({
  action: Type.Union([...readActions, Type.Literal('list_reviews')]), ...readProperties,
  reviewFilter: requestSchema.properties.reviewFilter,
})
const writeSchema = Type.Object({
  target: Type.Object({ projectUuid: Type.String({ minLength: 1 }), sheetId: Type.String({ minLength: 1 }) }),
  operations: Type.Array(operationSchema, { minItems: 1, maxItems: 50 }),
  grid: requestSchema.properties.grid,
  expectedConnectivity: requestSchema.properties.expectedConnectivity,
}, { additionalProperties: false })
export const schematicExpectedConnectivitySchema = requestSchema.properties.expectedConnectivity
type SchematicRequest = Static<typeof requestSchema>

function normalizeReadTarget({ action, target, graph, hotspot }: SchematicRequest) {
  if (target == null) return undefined
  const { projectUuid, sheetId } = target
  if (typeof projectUuid !== 'string' || typeof sheetId !== 'string') {
    throw new Error('target 必须同时提供有效的 projectUuid 和 sheetId；读取当前活动页时请省略 target。')
  }
  const project = projectUuid.trim()
  const sheet = sheetId.trim()
  if (!project && !sheet) return undefined
  // Detect a repeated filler across unrelated fields before Pi drops them.
  const context = action === 'get_context'
  const repeated = context && graph?.snapshotId === project && graph.target?.schematicUuid === project
    && hotspot && typeof hotspot === 'object' && 'label' in hotspot && hotspot.label === project
  const placeholder = (id: string) => context && /^(unused|x)$/i.test(id)
  if (project === sheet && (placeholder(project) || repeated)) return undefined
  if (!project || !sheet || placeholder(project) || placeholder(sheet)) {
    throw new Error('target 不完整：必须同时提供有效的 projectUuid 和 sheetId；读取当前活动页时请省略 target。')
  }
  return target
}

export const schematicReviewDisabledMessage = '原理图 Review 审批已取消，请使用 schematic_write 直接写入、核验并保存。'
const reviews = new Map<string, Review>()
const writeResults = new Map<string, Review>()
const requestResults = new Map<string, Record<string, unknown>>()
const pendingReadback = new Set<string>()
const targetKey = (target: Target) => JSON.stringify([target.projectUuid, target.sheetId])
const MAX_REVIEWS = 40
let bridgeQueue = Promise.resolve()

function asJsonLiteral(value: unknown) {
  return JSON.stringify(JSON.stringify(value))
}

function queueEasyeda<T>(run: () => Promise<T>): Promise<T> {
  const queued = traceActive() ? performance.now() : undefined
  const current = bridgeQueue.then(() => {
    if (queued !== undefined) traceObservation('eda.queue', { durationMs: Math.round(performance.now() - queued) })
    return run()
  })
  bridgeQueue = current.then(() => undefined, () => undefined)
  return current
}

async function executeOnEasyeda<T>(code: string, extensionRequest?: { method: string; params: unknown }): Promise<T> {
  return queueEasyeda(() => runEasyedaCode<T>(code, extensionRequest?.params))
}

const graphQuery = createGraphQuery((plan, onCommand, signal) => queueEasyeda(async () => {
  signal?.throwIfAborted()
  if (activeReviewWrites) throw new Error('原理图正在写入，请在回读完成后重试查询。')
  const hasSavedTarget = plan.savedGeometry && plan.projectUuid && plan.sheetIds?.length === 1
  if (plan.savedFileOnly && !hasSavedTarget) throw new Error('保存版图形查询只支持单页器件、引脚和导线的显式字段；不支持区域、边框或标签筛选。后台写入只需要版本时，请用 get_saved_revision。')
  if (hasSavedTarget && !plan.preferCanvas) {
    const saved = await readSavedSchematicGeometry(plan, onCommand, signal)
    if (saved) return saved
    if (plan.savedFileOnly) throw new Error('无法确认目标页的已保存几何，可能有草稿、正在落盘或使用了未支持的符号。未切换图页；如需实时画布请指定 canvas。')
  }
  return invokeEasyedaCli(querySourceScript(plan), { projectUuid: plan.projectUuid, sheetId: plan.sheetIds?.length === 1 ? plan.sheetIds[0] : undefined }, { verifiesProject: true, onCommand })
}))
let activeReviewWrites = 0

export function readDesignSheet(projectUuid: string, sheetId?: string) {
  return queueEasyeda(() => {
    if (activeReviewWrites) throw new Error('原理图写入中，请稍后读取。')
    const plan = { projectUuid, sheetIds: sheetId ? [sheetId] : undefined, components: true, properties: true, netlist: true }
    return invokeEasyedaCli<QuerySource>(querySourceScript(plan), { projectUuid, sheetId }, { verifiesProject: true })
  })
}

/** Reads real component/pin/wire geometry for schematic_layout without changing the sheet. */
export function readSchematicLayoutSource(target: Target): Promise<QuerySource> {
  return queueEasyeda(() => {
    if (activeReviewWrites) throw new Error('原理图写入中，请稍后读取。')
    const plan: SourcePlan = {
      projectUuid: target.projectUuid,
      sheetIds: [target.sheetId],
      components: true,
      properties: true,
      geometry: true,
      pins: true,
      wireGeometry: true,
    }
    return invokeEasyedaCli<QuerySource>(querySourceScript(plan), target, { verifiesProject: true })
  })
}

export async function duringReviewWrite<T>(run: () => Promise<T>, target?: Target) {
  if (activeReviewWrites) throw new Error('另一批原理图改动正在写入，请稍后重试。')
  activeReviewWrites++
  graphQuery.invalidate(target)
  try {
    return await run()
  } finally {
    activeReviewWrites--
    graphQuery.invalidate(target)
  }
}

async function runEasyedaCode<T>(code: string, params: unknown): Promise<T> {
  const values = params && typeof params === 'object' ? params as Record<string, unknown> : undefined
  const nestedTarget = values?.target && typeof values.target === 'object' ? values.target as Record<string, unknown> : undefined
  const target = nestedTarget ?? values
  return await invokeEasyedaCli<T>(code, target)
}

const resolveSchematicPageScript = `async (project, currentDocument, requested) => {
const describePage = (page, targetSource) => ({
  target:{projectUuid:project.uuid,sheetId:page.uuid}, targetSource, selectionRequired:false,
  projectName:project.friendlyName||project.name||'', sheetName:page.name, schematicUuid:page.parentSchematicUuid,
});
if (requested.projectUuid) {
  if (project.uuid !== requested.projectUuid) throw Error('当前嘉立创 EDA 工程与目标工程不一致。');
  const page = await eda.dmt_Schematic.getSchematicPageInfo(requested.sheetId);
  if (page?.uuid !== requested.sheetId) throw Error('目标原理图页不存在。');
  return describePage(page, 'explicit-page');
}
let currentPage;
if (currentDocument?.uuid && (!currentDocument.parentProjectUuid || currentDocument.parentProjectUuid === project.uuid)) {
  try { currentPage = await eda.dmt_Schematic.getSchematicPageInfo(currentDocument.uuid); } catch {}
}
if (currentPage && currentPage.uuid === currentDocument?.uuid) {
  return describePage(currentPage, 'active-schematic-page');
}
const allPages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
if (allPages.length === 1) return describePage(allPages[0], 'single-page-fallback');
const pages = allPages.map(page => ({
  projectUuid:project.uuid, schematicUuid:page.parentSchematicUuid, sheetId:page.uuid, sheetName:page.name,
}));
return {project:{uuid:project.uuid,friendlyName:project.friendlyName,name:project.name},currentDocument,pages,target:null,
  targetSource:null,selectionRequired:pages.length > 1};
}`

export function getOperationScript(action: string, input: unknown) {
  const encodedInput = asJsonLiteral(input)
  if (action === 'resolve-page') {
    return `const requested = JSON.parse(${encodedInput});
const project = await eda.dmt_Project.getCurrentProjectInfo();
if (!project?.uuid) throw Error('嘉立创 EDA 当前没有打开工程。');
const currentDocument = requested.projectUuid ? undefined : await eda.dmt_SelectControl.getCurrentDocumentInfo();
return (${resolveSchematicPageScript})(project, currentDocument, requested);`
  }
  if (action === 'list-objects') {
    return `const input=JSON.parse(${encodedInput});const context=await (async()=>{const project=await eda.dmt_Project.getCurrentProjectInfo();if(!project?.uuid)throw new Error("嘉立创 EDA 当前没有打开工程。");if(input.target?.projectUuid&&input.target.projectUuid!==project.uuid)throw new Error("当前嘉立创 EDA 工程与目标工程不一致。");const [boards,schematics,pages,pcbs]=await Promise.all([eda.dmt_Board.getAllBoardsInfo(),eda.dmt_Schematic.getAllSchematicsInfo(),eda.dmt_Schematic.getAllSchematicPagesInfo(),eda.dmt_Pcb.getAllPcbsInfo()]);const libraries=await eda.lib_LibrariesList.getAllLibrariesList();return {project,boards,schematics,pages,pcbs,libraries}})();const libraryUuids=[...new Set([await eda.lib_LibrariesList.getProjectLibraryUuid(),await eda.lib_LibrariesList.getPersonalLibraryUuid(),await eda.lib_LibrariesList.getSystemLibraryUuid(),await eda.lib_LibrariesList.getFavoriteLibraryUuid()].filter(Boolean))];const libraryResults=[];for(const libraryUuid of libraryUuids){const [devices,symbols,footprints]=await Promise.all([eda.lib_Device.search(input.query||"",libraryUuid,undefined,undefined,input.limit,1).catch(()=>[]),eda.lib_Symbol.search(input.query||"",libraryUuid,undefined,undefined,input.limit,1).catch(()=>[]),eda.lib_Footprint.search(input.query||"",libraryUuid,undefined,input.limit,1).catch(()=>[])]);libraryResults.push({libraryUuid,devices:(devices||[]).map(item=>({id:item.uuid,libraryUuid:item.libraryUuid,name:item.name,symbolUuid:item.symbolUuid,footprintUuid:item.footprintUuid})),symbols:(symbols||[]).map(item=>({id:item.uuid,libraryUuid:item.libraryUuid,name:item.name})),footprints:(footprints||[]).map(item=>({id:item.uuid,libraryUuid:item.libraryUuid,name:item.name}))})}return {...context,libraryResults}`
  }
  if (action === 'directory') {
    return `const target=${encodedInput};const input=JSON.parse(target);const project=await eda.dmt_Project.getCurrentProjectInfo();if(!project?.uuid||input?.projectUuid&&input.projectUuid!==project.uuid)throw Error('当前 EDA 工程与查询目标不一致。');const [boards,schematics,pages,pcbs,currentDocument]=await Promise.all([eda.dmt_Board.getAllBoardsInfo(),eda.dmt_Schematic.getAllSchematicsInfo(),eda.dmt_Schematic.getAllSchematicPagesInfo(),eda.dmt_Pcb.getAllPcbsInfo(),eda.dmt_SelectControl.getCurrentDocumentInfo()]);return {project,boards,schematics,pages,pcbs,currentDocument}`
  }
  if (action === 'management') {
    return `const input=JSON.parse(${encodedInput});const op=input.operation;const project=await eda.dmt_Project.getCurrentProjectInfo();if(!project?.uuid)throw new Error("当前没有打开的嘉立创 EDA 工程。");if(input.projectUuid&&input.projectUuid!==project.uuid)throw new Error("当前嘉立创 EDA 工程与管理 Review 目标不一致。");let id;let name=op.name||op.objectId||"";if(op.objectType==="board"){const boards=await eda.dmt_Board.getAllBoardsInfo();const board=boards.find(item=>item.name===op.objectId||item.uuid===op.objectId);if(op.action!=="create"&&!board)throw new Error("找不到目标 Board。");if(op.action==="create")id=await eda.dmt_Board.createBoard(op.schematicUuid,op.pcbUuid);else if(op.action==="rename"){if(!op.newName)throw new Error("重命名 Board 必须提供新名称。");if(await eda.dmt_Board.modifyBoardName(board.name,op.newName))id=op.newName}else if(await eda.dmt_Board.deleteBoard(board.name))id=board.name}else if(op.objectType==="schematic"){if(op.action==="create")id=await eda.dmt_Schematic.createSchematic(op.boardName);else if(op.action==="rename"){if(await eda.dmt_Schematic.modifySchematicName(op.objectId,op.newName))id=op.objectId}else if(await eda.dmt_Schematic.deleteSchematic(op.objectId))id=op.objectId}else if(op.objectType==="page"){if(op.action==="create")id=await eda.dmt_Schematic.createSchematicPage(op.schematicUuid);else if(op.action==="rename"){if(await eda.dmt_Schematic.modifySchematicPageName(op.objectId,op.newName))id=op.objectId}else if(await eda.dmt_Schematic.deleteSchematicPage(op.objectId))id=op.objectId}else if(op.objectType==="pcb"){if(op.action==="create")id=await eda.dmt_Pcb.createPcb(op.boardName);else if(op.action==="rename"){if(await eda.dmt_Pcb.modifyPcbName(op.objectId,op.newName))id=op.objectId}else if(await eda.dmt_Pcb.deletePcb(op.objectId))id=op.objectId}else{const libraryUuid=op.libraryUuid||await eda.lib_LibrariesList.getProjectLibraryUuid();if(!libraryUuid)throw new Error("无法确定目标器件库 ID。");const api=op.objectType==="device"?eda.lib_Device:op.objectType==="symbol"?eda.lib_Symbol:eda.lib_Footprint;if(op.action==="create"){if(op.objectType==="device")id=await eda.lib_Device.create(libraryUuid,op.name,undefined,{symbol:op.symbolUuid&&op.symbolLibraryUuid?{uuid:op.symbolUuid,libraryUuid:op.symbolLibraryUuid}:undefined,footprint:op.footprintUuid&&op.footprintLibraryUuid?{uuid:op.footprintUuid,libraryUuid:op.footprintLibraryUuid}:undefined},op.description);else if(op.objectType==="symbol")id=await eda.lib_Symbol.create(libraryUuid,op.name,undefined,undefined,op.description);else id=await eda.lib_Footprint.create(libraryUuid,op.name,undefined,op.description)}else{const current=await api.get(op.objectId,libraryUuid);if(!current)throw new Error("找不到目标库对象。");name=current.name;if(op.action==="rename"){if(await api.modify(op.objectId,libraryUuid,op.newName))id=op.objectId}else if(await api.delete(op.objectId,libraryUuid))id=op.objectId}}if(!id)throw new Error("嘉立创 EDA 未能完成工程对象管理操作。");await eda.dmt_Project.waitForReady(project.uuid);return {action:op.action,objectType:op.objectType,id,name:op.action==="rename"?op.newName:name,projectUuid:project.uuid}`
  }
  if (action === 'simulation-netlist') {
    return `${edaDocumentTabStateScript}
const input = JSON.parse(${encodedInput});
const project = await eda.dmt_Project.getCurrentProjectInfo();
if (project?.uuid !== input.projectUuid) throw Error('当前嘉立创 EDA 工程与目标工程不一致。');
const page = await eda.dmt_Schematic.getSchematicPageInfo(input.sheetId);
if (page?.uuid !== input.sheetId) throw Error('目标原理图页不存在。');
const current = () => eda.dmt_SelectControl.getCurrentDocumentInfo();
const original = await current();
const switched = original?.uuid !== page.uuid;
if (switched && input.preserveActiveSheet) throw Error('活动图页已切换，未打开其他图页。');
if (switched && !original?.tabId) throw Error('无法恢复当前文档，不能切换图页读取。');
if (switched) await assertEdaMaySwitchTabs();
try {
  if (switched) {
    const tab = await eda.dmt_EditorControl.openDocument(page.uuid);
    if (!tab) throw Error('无法打开目标原理图页。');
    if (eda.dmt_EditorControl.waitForDocumentReady && !await eda.dmt_EditorControl.waitForDocumentReady(tab, 5000)) {
      throw Error('目标原理图页未就绪。');
    }
    if (!await eda.dmt_EditorControl.activateDocument(tab)) throw Error('无法激活目标原理图页。');
  }
  if ((await current())?.uuid !== page.uuid) throw Error('活动图页与查询目标不一致。');
  const file = await eda.sch_ManufactureData.getSimulationNetlistFile('Boardx-simulation.cir', 'Ngspice');
  if (!file) throw Error('嘉立创 EDA 未能导出 ngspice 仿真网表。');
  const netlist = await file.text();
  if ((await current())?.uuid !== page.uuid) throw Error('读取期间活动图页发生变化，请重试。');
  return {projectUuid:project.uuid, projectName:project.friendlyName||project.name||'', sheetId:page.uuid, sheetName:page.name, netlist};
} finally {
  if (switched && (await current())?.uuid === page.uuid && (!await eda.dmt_EditorControl.activateDocument(original.tabId) || (await current())?.uuid !== original.uuid)) {
    throw Error('无法恢复查询前的活动文档。');
  }
}`
  }
  if (action === 'context') {
    return `${edaDocumentTabStateScript}
const input=JSON.parse(${encodedInput});
const project=await eda.dmt_Project.getCurrentProjectInfo();
if(!project?.uuid)throw Error('嘉立创 EDA 当前没有打开工程。');
const current=()=>eda.dmt_SelectControl.getCurrentDocumentInfo();
if(input.projectUuid && project.uuid!==input.projectUuid)throw Error('当前嘉立创 EDA 工程与目标工程不一致。');
const explicitPage=input.sheetId ? await eda.dmt_Schematic.getSchematicPageInfo(input.sheetId) : undefined;
if(input.sheetId && explicitPage?.uuid!==input.sheetId)throw Error('目标原理图页不存在。');
const original=await current();
const resolved=explicitPage ? undefined : await (${resolveSchematicPageScript})(project, original, {});
if(resolved && !resolved.target)return {selectionRequired:resolved.selectionRequired,context:resolved};
const page=explicitPage ?? {uuid:resolved.target.sheetId,name:resolved.sheetName};
const switched=original?.uuid!==page.uuid;
if(switched&&input.activeOnly)throw Error('活动图页已切换，未打开其他图页。');
if(switched)await assertEdaMaySwitchTabs();
  const wants=field=>!input.fields||input.fields.includes(field);
  const components=[],wires=[],obstacles=[];
let netlist='';
let source;
let canvasState;
try {
  if(switched){
    if(!original?.tabId)throw Error('无法恢复当前文档，不能切换图页读取。');
    const tab=await eda.dmt_EditorControl.openDocument(page.uuid);
    if(!tab)throw Error('无法打开目标原理图页。');
    if(eda.dmt_EditorControl.waitForDocumentReady&&!await eda.dmt_EditorControl.waitForDocumentReady(tab,5000))throw Error('目标原理图页未就绪。');
    if(!await eda.dmt_EditorControl.activateDocument(tab))throw Error('无法激活目标原理图页。');
  }
  if((await current())?.uuid!==page.uuid)throw Error('活动图页与查询目标不一致。');
  if(input.capture || input.includeCanvasState && typeof eda.sys_FileManager?.getDocumentSource==='function'){
    if(input.capture&&typeof eda.sys_FileManager?.setDocumentSource!=='function')throw Error('当前 EDA 不支持恢复图页。');
    source=await eda.sys_FileManager.getDocumentSource();
    if(input.capture&&!source)throw Error('无法建立图页恢复点。');
  }
  const attributes=wants('components') ? await eda.sch_PrimitiveAttribute.getAll()||[] : [];
  if(wants('components')) for(const component of await eda.sch_PrimitiveComponent.getAll()||[]){
    const id=component.getState_PrimitiveId();
    const pins=await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id);
     const labels=attributes.filter(a=>a.getState_ParentPrimitiveId()===id&&a.getState_ValueVisible()).map(a=>({id:a.getState_PrimitiveId(),key:a.getState_Key(),value:a.getState_Value(),x:a.getState_X(),y:a.getState_Y(),rotation:a.getState_Rotation()}));
    let bounds;try{bounds=await eda.sch_Primitive.getPrimitivesBBox([id])}catch{}
    const properties=component.getState_ComponentType()==='part'?component.getState_OtherProperty():undefined;
    components.push({id,properties:properties&&Object.fromEntries(Object.entries(properties).sort(([a],[b])=>a.localeCompare(b))),componentType:component.getState_ComponentType(),uniqueId:component.getState_UniqueId()||'',designator:component.getState_Designator()||'',
      name:component.getState_Name()||'',value:component.getState_OtherProperty?.()?.Value,device:component.getState_Component?.(),x:component.getState_X(),y:component.getState_Y(),rotation:component.getState_Rotation(),mirror:component.getState_Mirror?.()??false,bounds,labels,
      pins:(pins||[]).map(pin=>({number:pin.getState_PinNumber(),name:pin.getState_PinName(),x:pin.getState_X(),y:pin.getState_Y(),rotation:pin.getState_Rotation()})),
      });
  }
  if(wants('wires')) for(const wire of await eda.sch_PrimitiveWire.getAll()||[]){
    wires.push({id:wire.getState_PrimitiveId(),net:wire.getState_Net()||'',width:wire.getState_LineWidth(),color:wire.getState_Color(),lineType:wire.getState_LineType(),line:wire.getState_Line()});
  }
  const markerIds=new Set(wants('obstacles')?(await (${readMarkersScript})(source)).map(m=>m.id):[]);
  if(wants('obstacles')) for(const [type,api] of [['rectangle',eda.sch_PrimitiveRectangle],['circle',eda.sch_PrimitiveCircle],['polygon',eda.sch_PrimitivePolygon],['arc',eda.sch_PrimitiveArc],['text',eda.sch_PrimitiveText]]){
    try{
      if(typeof api?.getAllPrimitiveId!=='function')continue;
      for(const id of await api.getAllPrimitiveId()||[]){
        if(markerIds.has(id))continue;
        const bounds=await eda.sch_Primitive.getPrimitivesBBox([id]);
        if(bounds)obstacles.push({id,type,bounds});
      }
    }catch{}
  }
  if(wants('netlist'))try{
    const file=await eda.sch_ManufactureData.getNetlistFile('Boardx-review','Protel2');
    netlist=await file?.text()||'';
  }catch{}
  if(source){
    const latest=await eda.sys_FileManager.getDocumentSource();
    const stable=${stableBody.toString()};
    if(!latest||stable(latest.slice(latest.indexOf('|\\n')))!==stable(source.slice(source.indexOf('|\\n'))))throw Error('读取期间原理图内容发生变化。');
  }
  if (input.includeCanvasState && typeof eda.dmt_EditorControl?.getSplitScreenTree === 'function') {
    canvasState=(await edaDocumentTabState({projectUuid:project.uuid,documentId:page.uuid})).state;
  }
  if((await current())?.uuid!==page.uuid)throw Error('读取期间活动图页发生变化，请重试。');
  if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==project.uuid)throw Error('读取期间工程发生变化，请重试。');
} finally {
  if(switched&&original?.tabId&&(await eda.dmt_Project.getCurrentProjectInfo())?.uuid===project.uuid&&
    (await current())?.uuid===page.uuid&&(!await eda.dmt_EditorControl.activateDocument(original.tabId)||(await current())?.uuid!==original.uuid))throw Error('无法恢复查询前的活动文档。');
}
const encodedSource=typeof source==='string'?(${asciiJson.toString()})(source):undefined;
return {projectUuid:project.uuid,projectName:project.friendlyName||project.name||'',sheetId:page.uuid,sheetName:page.name,coordinateUnit:'10mil',gridSpacing:null,components,wires,obstacles,netlist,encodedSource,canvasState}`
  }
  if (action === 'search') {
    return `const input=JSON.parse(${encodedInput});
const currentProject = async () => (await eda.dmt_Project.getCurrentProjectInfo())?.uuid;
const projectUuid = input.projectUuid ?? await currentProject();
async function assertProject() {
  if (await currentProject() !== projectUuid) throw Error('当前嘉立创 EDA 工程与目标工程不一致。');
}
async function search(query) {
  const items=await eda.lib_Device.search(query,undefined,undefined,undefined,input.limit,1);
  return (items||[]).map(item=>({uuid:item.uuid,libraryUuid:item.libraryUuid,name:item.name,symbolName:item.symbolName,symbolUuid:item.symbolUuid,footprintName:item.footprintName,footprintUuid:item.footprintUuid,manufacturer:item.manufacturer,manufacturerId:item.manufacturerId,supplier:item.supplier,supplierId:item.supplierId,description:item.description}));
}
await assertProject();
if (!input.queries) {
  const devices = await search(input.query);
  await assertProject();
  return devices;
}
const results=[];
for (const query of input.queries) {
  try { results.push({query,devices:await search(query)}); }
  catch (error) { results.push({query,error:error instanceof Error ? error.message : String(error)}); }
  await assertProject();
}
return results;`
  }
  throw new Error('未知的嘉立创 EDA 操作。')
}

// Pro returns independent paths for a merged wire. Keep the flat coordinates
// for existing consumers and bounds, never for traversing a junction.
export function wirePaths(line: number[] | number[][]): number[][] {
  if (Array.isArray(line[0])) return line as number[][]
  // getAll() on Pro 4.1 serializes the same segments as flat x1,y1,x2,y2 tuples.
  const flat = line as number[]
  if (flat.length % 4) return [flat]
  const paths: number[][] = []
  for (let i = 0; i < flat.length; i += 4) paths.push(flat.slice(i, i + 4))
  return paths
}

function boundsFromLine(line: number[]): Bounds {
  const xs: number[] = []
  const ys: number[] = []
  for (let index = 0; index < line.length; index += 2) {
    xs.push(line[index] ?? 0)
    ys.push(line[index + 1] ?? 0)
  }
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) }
}

function validateLineShape(line: number[], grid?: GridRule) {
  if (line.length < 4 || line.length % 2 !== 0) throw new Error('导线路径至少需要两个坐标点。')
  const points: Point[] = []
  for (let index = 0; index < line.length; index += 2) points.push({ x: line[index], y: line[index + 1] })
  for (let index = 0; index < points.length - 1; index += 1) {
    const first = points[index]
    const second = points[index + 1]
    if (first.x === second.x && first.y === second.y) throw new Error('走线路径包含重复点。')
    if (first.x !== second.x && first.y !== second.y) throw new Error('走线每一段必须水平或垂直。')
  }
  if (grid && points.some(point => !pointOnGrid(point, grid))) throw new Error(`路径折点不符合 ${grid.spacing} 单位的栅格约束。`)
  return points
}

function getSnapshotHash(snapshot: Omit<Snapshot, 'hash'>) {
  return createHash('sha256').update(JSON.stringify({
    projectUuid: snapshot.projectUuid,
    sheetId: snapshot.sheetId,
    coordinateUnit: snapshot.coordinateUnit,
    components: snapshot.components,
    wires: snapshot.wires,
    obstacles: snapshot.obstacles,
    netlist: snapshot.netlist,
  })).digest('hex')
}

type SnapshotFields = Array<'components' | 'wires' | 'obstacles' | 'netlist'>
type ReadSnapshot = Snapshot & { source?: string; canvasState?: CanvasReadState; canvasRevision?: string }
type SnapshotSelection = { selectionRequired: boolean; context: unknown }

async function readSnapshot(target: Target, fields?: SnapshotFields, capture?: boolean, activeOnly?: boolean,
  includeCanvasState?: boolean, signal?: AbortSignal): Promise<ReadSnapshot>
async function readSnapshot(target: Target | undefined, fields?: SnapshotFields, capture?: boolean, activeOnly?: boolean,
  includeCanvasState?: boolean, signal?: AbortSignal): Promise<ReadSnapshot | SnapshotSelection>
async function readSnapshot(target: Target | undefined, fields?: SnapshotFields, capture = false, activeOnly = false,
  includeCanvasState = false, signal?: AbortSignal): Promise<ReadSnapshot | SnapshotSelection> {
  const script = getOperationScript('context', { ...target, fields, capture, activeOnly, includeCanvasState })
  const raw = await queueEasyeda(() => {
    signal?.throwIfAborted()
    return invokeEasyedaCli<SnapshotSelection | {
      projectUuid: string
      projectName: string
      sheetId: string
      sheetName: string
      coordinateUnit: string
      gridSpacing: number | null
      components: Array<Omit<Component, 'mirror' | 'labels'> & { mirror?: boolean; labels?: Component['labels'] }>
      wires: Array<Omit<Wire, 'line' | 'paths' | 'bounds'> & { line: number[] | number[][] }>
      obstacles: PrimitiveObstacle[]
      netlist: string
      encodedSource?: string
      canvasState?: CanvasReadState
    }>(script, target, { verifiesProject: true })
  })
  signal?.throwIfAborted()
  if ('selectionRequired' in raw) {
    if (target) throw new Error('原理图回读未确认目标图页。')
    return raw
  }
  if (target && (raw.projectUuid !== target.projectUuid || raw.sheetId !== target.sheetId)) throw new Error('原理图回读与目标图页不一致。')
  const components = raw.components.map(component => ({ ...component, mirror: component.mirror ?? false, labels: (component.labels ?? []).sort((a, b) => a.id.localeCompare(b.id)), pins: [...component.pins].sort((a, b) => a.number.localeCompare(b.number)) })).sort((a, b) => a.id.localeCompare(b.id))
  const wires = raw.wires.map(wire => {
    const paths = wirePaths(wire.line)
    const line = paths.flat()
    return { ...wire, line, paths, bounds: boundsFromLine(line) }
  }).sort((a, b) => a.id.localeCompare(b.id))
  const obstacles = raw.obstacles.sort((a, b) => a.id.localeCompare(b.id))
  const { encodedSource, ...context } = raw
  const source = encodedSource === undefined ? undefined : JSON.parse(encodedSource) as string
  const snapshotWithoutHash = { ...context, components, wires, obstacles }
  const canvasRevision = includeCanvasState && source ? createHash('sha256').update(stableBody(documentBody(source, raw))).digest('hex') : undefined
  return { ...snapshotWithoutHash, ...(capture && { source }), ...(canvasRevision && { canvasRevision }), hash: getSnapshotHash(snapshotWithoutHash) }
}

async function readManagedObjects(query = '', limit = 20, target?: { projectUuid: string; sheetId?: string }) {
  const safeLimit = Math.min(50, Math.max(1, Math.floor(limit)))
  return await executeOnEasyeda<Record<string, unknown>>(getOperationScript('list-objects', { query, limit: safeLimit }), { method: 'listObjects', params: { query, limit: safeLimit, target } })
}

async function resolveTargetOrSelection(target?: Target) {
  if (target) return { target }
  const context = await readSchematicTarget()
  return { target: context.target, selectionRequired: context.selectionRequired, context }
}

async function readSchematicTarget(target?: Target, signal?: AbortSignal) {
  return queueEasyeda(() => {
    signal?.throwIfAborted()
    return invokeEasyedaCli<{ target: Target | null; selectionRequired: boolean }>(getOperationScript('resolve-page', target ?? {}), target, { verifiesProject: true })
  })
}

export async function getSchematicSimulationNetlist(target: Target, preserveActiveSheet?: boolean) {
  const exported = await executeOnEasyeda<{
    projectUuid: string
    projectName: string
    sheetId: string
    sheetName: string
    netlist: string
  }>(getOperationScript('simulation-netlist', { ...target, preserveActiveSheet }), { method: 'getSimulationNetlist', params: target })
  const netlist = exported.netlist.trim()
  if (!netlist) throw new Error('嘉立创 EDA 导出的 ngspice 网表为空。')
  const netlistHash = createHash('sha256').update(netlist).digest('hex')
  return { ...exported, netlist, netlistHash }
}

function makeBounds(x: number, y: number, radius = 24): Bounds {
  return { minX: x - radius, minY: y - radius, maxX: x + radius, maxY: y + radius, estimated: true }
}

function overlaps(bounds: Bounds, other: Bounds) {
  return bounds.maxX >= other.minX && bounds.minX <= other.maxX && bounds.maxY >= other.minY && bounds.minY <= other.maxY
}

function pointOnGrid(point: Point, grid: GridRule) {
  const xSteps = (point.x - (grid.originX ?? 0)) / grid.spacing
  const ySteps = (point.y - (grid.originY ?? 0)) / grid.spacing
  return Math.abs(xSteps - Math.round(xSteps)) <= 1e-6 && Math.abs(ySteps - Math.round(ySteps)) <= 1e-6
}

function wireContainsPoint(wire: Wire, point: Point) {
  return wire.paths.some(line => pathContainsPoint(line, point))
}

function pathContainsPoint(line: number[], point: Point) {
  for (let index = 0; index < line.length - 2; index += 2) {
    const x1 = line[index]
    const y1 = line[index + 1]
    const x2 = line[index + 2]
    const y2 = line[index + 3]
    if (y1 === y2 && point.y === y1 && point.x >= Math.min(x1, x2) && point.x <= Math.max(x1, x2)) return true
    if (x1 === x2 && point.x === x1 && point.y >= Math.min(y1, y2) && point.y <= Math.max(y1, y2)) return true
  }
  return false
}

function lineHitsBounds(line: number[], bounds: Bounds) {
  for (let index = 0; index < line.length - 2; index += 2) {
    const x1 = line[index]
    const y1 = line[index + 1]
    const x2 = line[index + 2]
    const y2 = line[index + 3]
    if (y1 === y2 && y1 >= bounds.minY && y1 <= bounds.maxY && Math.max(Math.min(x1, x2), bounds.minX) <= Math.min(Math.max(x1, x2), bounds.maxX)) return true
    if (x1 === x2 && x1 >= bounds.minX && x1 <= bounds.maxX && Math.max(Math.min(y1, y2), bounds.minY) <= Math.min(Math.max(y1, y2), bounds.maxY)) return true
  }
  return false
}

function segmentsIntersect(first: number[], second: number[]) {
  for (let firstIndex = 0; firstIndex < first.length - 2; firstIndex += 2) {
    const ax1 = first[firstIndex]
    const ay1 = first[firstIndex + 1]
    const ax2 = first[firstIndex + 2]
    const ay2 = first[firstIndex + 3]
    for (let secondIndex = 0; secondIndex < second.length - 2; secondIndex += 2) {
      const bx1 = second[secondIndex]
      const by1 = second[secondIndex + 1]
      const bx2 = second[secondIndex + 2]
      const by2 = second[secondIndex + 3]
      const firstHorizontal = ay1 === ay2
      const secondHorizontal = by1 === by2
      if (firstHorizontal && !secondHorizontal) {
        if (by1 >= Math.min(ay1, ay2) && by1 <= Math.max(ay1, ay2) && ax1 >= Math.min(bx1, bx2) && ax1 <= Math.max(bx1, bx2)) return true
      } else if (!firstHorizontal && secondHorizontal) {
        if (ay1 >= Math.min(by1, by2) && ay1 <= Math.max(by1, by2) && bx1 >= Math.min(ax1, ax2) && bx1 <= Math.max(ax1, ax2)) return true
      } else if (firstHorizontal && secondHorizontal && ay1 === by1 && Math.max(Math.min(ax1, ax2), Math.min(bx1, bx2)) <= Math.min(Math.max(ax1, ax2), Math.max(bx1, bx2))) return true
      else if (!firstHorizontal && !secondHorizontal && ax1 === bx1 && Math.max(Math.min(ay1, ay2), Math.min(by1, by2)) <= Math.min(Math.max(ay1, ay2), Math.max(by1, by2))) return true
    }
  }
  return false
}

function findComponent(snapshot: Snapshot, endpoint: Endpoint) {
  if (!endpoint.componentId && !endpoint.designator) return
  const matches = snapshot.components.filter(item => item.componentType === 'part' && (!endpoint.componentId || item.id === endpoint.componentId) && (!endpoint.designator || item.designator === endpoint.designator))
  if (matches.length !== 1) throw new Error('器件 ID 与位号冲突或目标不唯一，请重新读取。')
  return matches[0]
}

function normalizeEndpoint(snapshot: Snapshot, endpoint: Endpoint): Endpoint {
  const { x, y } = endpoint
  if (x === undefined && y === undefined) return endpoint
  if (x === undefined || y === undefined) throw new Error('导线端点坐标不完整。')
  const matches = snapshot.components.flatMap(c => c.componentType !== 'part' ? [] : c.pins
    .filter(p => p.x === x && p.y === y).map(p => ({ componentId: c.id, designator: c.designator, pinNumber: p.number })))
  if (matches.length > 1) throw new Error('端点坐标对应多个引脚，无法唯一核验。')
  const match = matches[0]
  if ((endpoint.componentId && endpoint.componentId !== match?.componentId) || (endpoint.designator && endpoint.designator !== match?.designator)
    || (endpoint.pinNumber && endpoint.pinNumber !== match?.pinNumber)) throw new Error('端点坐标与指定器件或引脚冲突。')
  return match ?? endpoint
}

function wireEndpoints(snapshot: Snapshot, line: number[]) {
  return [0, line.length - 2].map(i => normalizeEndpoint(snapshot, { x: line[i], y: line[i + 1] }))
}

function resolveEndpoint(snapshot: Snapshot, endpoint: Endpoint): { point: Point; component?: Component } {
  if (typeof endpoint.x === 'number' && typeof endpoint.y === 'number' && !endpoint.pinNumber) return { point: { x: endpoint.x, y: endpoint.y } }
  const component = findComponent(snapshot, endpoint)
  if (!component || !endpoint.pinNumber) throw new Error(`无法在当前图页解析引脚 ${endpoint.designator ?? endpoint.componentId ?? ''}:${endpoint.pinNumber ?? ''}。`)
  const pin = component.pins.find(item => item.number === endpoint.pinNumber)
  if (!pin) throw new Error(`器件 ${component.designator} 不存在引脚 ${endpoint.pinNumber}。`)
  return { point: { x: pin.x, y: pin.y }, component }
}

function buildRoute(snapshot: Snapshot, operation: Extract<Operation, { type: 'connect' }>, grid?: GridRule) {
  const from = resolveEndpoint(snapshot, operation.from)
  const to = resolveEndpoint(snapshot, operation.to)
  const points = [from.point, ...(operation.via ?? []), to.point]
  const line = points.flatMap(point => [point.x, point.y])
  validateLineShape(line, grid)
  const endpointIds = new Set([from.component?.id, to.component?.id].filter(Boolean))
  const conflicts = snapshot.components.filter(component => component.componentType === 'part' && component.bounds && !endpointIds.has(component.id) && lineHitsBounds(line, component.bounds))
  const graphicConflicts = snapshot.obstacles.filter(obstacle => lineHitsBounds(line, obstacle.bounds))
  if (graphicConflicts.length) throw new Error(`路径穿过图面障碍：${graphicConflicts.map(item => item.type).join(', ')}。`)
  if (conflicts.length) throw new Error(`路径穿过器件边界：${conflicts.map(component => component.designator || component.id).join(', ')}。`)
  const nets = [operation.netName, endpointNet(snapshot, operation.from), endpointNet(snapshot, operation.to)].filter(Boolean)
  if (new Set(nets).size > 1) throw new Error('导线端点与目标网络冲突，请先核对已有连接。')
  const intendedNet = nets[0]
  const crossesOtherNet = snapshot.wires.filter(wire => wire.paths.some(path => segmentsIntersect(line, path)) && (!intendedNet || wireNetwork(snapshot, wire) !== intendedNet))
  if (crossesOtherNet.length) throw new Error(`路径与已有导线相交，网络可能冲突：${crossesOtherNet.map(wire => wire.net || '未命名网络').join(', ')}。`)
  return line
}

function findObject(snapshot: Snapshot, operation: Extract<Operation, { type: 'modifyObject' | 'removeObject' }>) {
  const objects = operation.objectType === 'component' ? snapshot.components : snapshot.wires
  const object = objects.find(item => item.id === operation.objectId)
  if (!object) throw new Error(`找不到图元 ${operation.objectId}。`)
  if (operation.objectType === 'component' && (object as Component).componentType === 'sheet') throw new Error('图纸边框不能作为器件图元修改或删除。')
  return object
}

function pointKey(point: Point) {
  return `${point.x},${point.y}`
}

type GroupMoveRouteResult = { ok: true; route: number[] } | { ok: false; error: string }

function groupMoveRoute(wire: Wire): GroupMoveRouteResult {
  const adjacency = new Map<string, Point[]>()
  const edges: Array<{ first: Point; second: Point }> = []
  const addNeighbor = (point: Point, neighbor: Point) => {
    const key = pointKey(point)
    const neighbors = adjacency.get(key) ?? []
    neighbors.push(neighbor)
    adjacency.set(key, neighbors)
  }
  for (const path of wire.paths) {
    try {
      const points = validateLineShape(path)
      for (let index = 0; index < points.length - 1; index += 1) {
        const first = points[index]
        const second = points[index + 1]
        edges.push({ first, second })
        addNeighbor(first, second)
        addNeighbor(second, first)
      }
    } catch {
      return { ok: false, error: '导线几何不是有效的水平/垂直路径。' }
    }
  }
  if (!edges.length || [...adjacency.values()].some(neighbors => neighbors.length > 2)) {
    return { ok: false, error: '导线包含分叉或空几何，无法安全平移。' }
  }
  const endpoints = [...adjacency].filter(([, neighbors]) => neighbors.length === 1).map(([key]) => key)
  if (endpoints.length !== 2) return { ok: false, error: '导线不是具有两个明确端点的简单路径。' }
  const route: Point[] = []
  const visited = new Set<string>()
  let currentKey = endpoints[0]
  let previousKey = ''
  while (currentKey) {
    if (visited.has(currentKey)) return { ok: false, error: '导线路径包含回环，无法安全平移。' }
    visited.add(currentKey)
    const [x, y] = currentKey.split(',').map(Number)
    route.push({ x, y })
    const next = (adjacency.get(currentKey) ?? []).find(point => pointKey(point) !== previousKey)
    if (!next) break
    previousKey = currentKey
    currentKey = pointKey(next)
  }
  if (visited.size !== adjacency.size || route.length !== edges.length + 1) return { ok: false, error: '导线路径包含互不连接的部分。' }
  return { ok: true, route: route.flatMap(point => [point.x, point.y]) }
}

function groupMovePinIdentity(pin: GroupMovePin): PinIdentity {
  return { designator: pin.designator, pinNumber: pin.pinNumber }
}

type GroupMoveNetworkResult = { ok: true; network: ReturnType<typeof parseProtel2>['nets'][number]; members: Set<string> } | { ok: false; error: string }

function groupMoveNetwork(snapshot: Snapshot, wire: Wire, pins: GroupMovePin[]): GroupMoveNetworkResult {
  const index = snapshotNetlist(snapshot)
  if (index.status !== 'ok') return { ok: false, error: 'Protel2 网表不可用，无法核验导线网络成员。' }
  let matching: typeof index.nets
  if (wire.net) {
    matching = index.nets.filter(net => net.name === wire.net)
  } else {
    const memberships = pins.map(pin => index.byPin.get(pinKey(pin)) ?? [])
    if (!pins.length || memberships.some(list => list.length !== 1)) {
      return { ok: false, error: `网络 ${wire.net || '(未命名)'} 无法唯一对应网表。` }
    }
    const ids = new Set(memberships.map(list => list[0].id))
    matching = ids.size === 1 ? [memberships[0][0]] : []
  }
  if (matching.length !== 1) return { ok: false, error: `网络 ${wire.net || '(未命名)'} 无法唯一对应网表。` }
  const network = matching[0]
  if (!network) return { ok: false, error: `网络 ${wire.net || '(未命名)'} 无法唯一对应网表。` }
  if (network.members.some(member => index.duplicateRefs.has(member.designator.toUpperCase()))) {
    return { ok: false, error: `网络 ${wire.net} 包含重复位号，无法安全处理。` }
  }
  const memberSet = new Set(network.members.map(member => pinKey(member)))
  if (memberSet.size !== network.members.length) return { ok: false, error: `网络 ${wire.net} 在网表中包含重复引脚成员。` }
  const attached = new Set(pins.map(pin => pinKey(pin)))
  if (attached.size !== pins.length || [...attached].some(pin => !memberSet.has(pin))) return { ok: false, error: `网表未确认导线 ${wire.id} 的全部端点。` }
  for (const pin of pins) {
    const owners = snapshot.components.filter(component => component.designator.toUpperCase() === pin.designator.toUpperCase())
    if (owners.length !== 1 || owners[0].id !== pin.componentId
      || !owners[0].pins.some(item => item.number.toUpperCase() === pin.pinNumber.toUpperCase())) {
      return { ok: false, error: `引脚 ${pin.designator}:${pin.pinNumber} 的器件归属不唯一。` }
    }
    const ref = pin.designator.toUpperCase()
    const netlistId = index.components.get(ref)?.properties['Unique ID']
    if (netlistId && netlistId !== owners[0].uniqueId) return { ok: false, error: `引脚 ${pin.designator}:${pin.pinNumber} 的网表器件 ID 与图页不符。` }
    const memberships = index.byPin.get(pinKey(pin)) ?? []
    if (memberships.length !== 1 || memberships[0].id !== network.id) {
      return { ok: false, error: `引脚 ${pin.designator}:${pin.pinNumber} 的网络归属不唯一。` }
    }
  }
  return { ok: true, network, members: memberSet }
}

export function planSchematicGroupMove(snapshot: Snapshot, operation: MoveComponentGroupOperation, operationIndex = 0, grid?: GridRule): GroupMovePlan {
  if (operation.componentIds.length < 2 || operation.componentIds.length > 50) throw new Error('器件组必须包含 2 到 50 个器件。')
  if (!Number.isFinite(operation.dx) || !Number.isFinite(operation.dy) || (!operation.dx && !operation.dy)) {
    throw new Error('器件组位移必须是有限且非零的 dx、dy。')
  }
  if (new Set(operation.componentIds).size !== operation.componentIds.length) throw new Error('器件组包含重复的器件 ID。')
  const selected = operation.componentIds.map(id => {
    const component = snapshot.components.find(item => item.id === id && item.componentType === 'part')
    if (!component) throw new Error(`找不到稳定 ID 对应的器件：${id}。`)
    return component
  })
  const selectedIds = new Set(operation.componentIds)
  const components = selected.map(component => ({
    id: component.id,
    designator: component.designator,
    before: { x: component.x, y: component.y },
    after: { x: component.x + operation.dx, y: component.y + operation.dy },
  }))
  if (components.some(component => !Number.isFinite(component.before.x) || !Number.isFinite(component.before.y)
    || !Number.isFinite(component.after.x) || !Number.isFinite(component.after.y))) {
    throw new Error('器件组包含无效坐标，无法安全计算整体位移。')
  }
  if (grid && components.some(component => !pointOnGrid(component.after, grid))) {
    throw new Error(`器件组移动后的坐标不符合 ${grid.spacing} 单位的栅格约束。`)
  }
  const internalWires: GroupMoveWire[] = []
  const disconnected: GroupMoveBoundary[] = []
  const unprocessed: GroupMoveUnprocessed[] = []
  for (const wire of snapshot.wires) {
    const selectedPins = snapshot.components.filter(component => selectedIds.has(component.id))
      .flatMap(component => component.pins.filter(pin => wireContainsPoint(wire, pin)).map(pin => ({
        componentId: component.id, designator: component.designator, pinNumber: pin.number,
      })))
    if (!selectedPins.length) continue
    const routeResult = groupMoveRoute(wire)
    const fail = (reason: string, unselectedPins: GroupMovePin[] = []) => {
      unprocessed.push({ id: wire.id, net: wire.net, beforeRoute: routeResult.ok ? routeResult.route : wire.line, selectedPins, unselectedPins, reason })
    }
    if (!routeResult.ok) {
      fail(routeResult.error)
      continue
    }
    const route = routeResult.route
    const first = { x: route[0], y: route[1] }
    const last = { x: route[route.length - 2], y: route[route.length - 1] }
    const attachedPins = snapshot.components.flatMap(component => component.pins
      .filter(pin => wireContainsPoint(wire, pin))
      .map(pin => ({ componentId: component.id, designator: component.designator, pinNumber: pin.number })))
    const unselectedPins = attachedPins.filter(pin => !selectedIds.has(pin.componentId))
    const externalAnchors = snapshot.components.filter(component => component.componentType !== 'part' && component.componentType !== 'sheet'
      && wireContainsPoint(wire, { x: component.x, y: component.y }))
    const interiorPins = attachedPins.filter(pin => {
      const component = snapshot.components.find(item => item.id === pin.componentId)!
      const point = component.pins.find(item => item.number === pin.pinNumber)!
      return !((point.x === first.x && point.y === first.y) || (point.x === last.x && point.y === last.y))
    })
    const endpointPins = attachedPins.filter(pin => !interiorPins.includes(pin))
    const endpointKeys = new Set(endpointPins.map(pin => `${pin.componentId}\0${pin.pinNumber}`))
    const pinsAt = (point: Point) => attachedPins.filter(pin => {
      const component = snapshot.components.find(item => item.id === pin.componentId)!
      const attached = component.pins.find(item => item.number === pin.pinNumber)!
      return attached.x === point.x && attached.y === point.y
    })
    const firstEndPins = pinsAt(first)
    const lastEndPins = pinsAt(last)
    const hasBothEnds = wireContainsPoint(wire, first) && wireContainsPoint(wire, last)
      && firstEndPins.length === 1 && lastEndPins.length === 1 && endpointPins.length === 2 && endpointKeys.size === 2
      && (firstEndPins[0].componentId !== lastEndPins[0].componentId || firstEndPins[0].pinNumber !== lastEndPins[0].pinNumber)
    if (externalAnchors.length) {
      fail(`导线连接到未选中的网络符号或其他图元：${externalAnchors.map(component => component.designator || component.name || component.id).join('、')}。`, unselectedPins)
      continue
    }
    if (interiorPins.length || endpointPins.some(pin => !pin.designator
      || snapshot.components.find(item => item.id === pin.componentId)?.componentType !== 'part')) {
      fail('导线端点并非唯一的两个器件引脚，可能存在分叉、共享连接或符号连接。', unselectedPins)
      continue
    }
    if (!hasBothEnds) {
      fail('导线端点并非唯一的两个器件引脚，可能存在分叉、共享连接或符号连接。', unselectedPins)
      continue
    }
    const networkResult = groupMoveNetwork(snapshot, wire, endpointPins)
    if (!networkResult.ok) {
      fail(networkResult.error, unselectedPins)
      continue
    }
    const networkMembers = networkResult.network.members.map(pin => pinKey(pin))
    const allMembersSelected = networkMembers.every(member => snapshot.components.some(component => selectedIds.has(component.id)
      && component.designator && component.pins.some(pin => pinKey({ designator: component.designator, pinNumber: pin.number }) === member)))
    const selectedCount = endpointPins.filter(pin => selectedIds.has(pin.componentId)).length
    if (selectedCount === 2 && allMembersSelected) {
      const shifted = route.map((coordinate, index) => coordinate + (index % 2 === 0 ? operation.dx : operation.dy))
      if (grid) validateLineShape(shifted, grid)
      internalWires.push({ id: wire.id, net: networkResult.network.name, beforeRoute: route, afterRoute: shifted, pins: endpointPins })
    } else if (selectedCount === 1 && unselectedPins.length === 1 && networkMembers.length === 2
      && new Set(networkMembers).size === 2 && endpointPins.every(pin => networkResult.members.has(pinKey(pin)))) {
      disconnected.push({ id: wire.id, net: networkResult.network.name, beforeRoute: route, pins: endpointPins, reason: '仅连接一个选中器件和一个未选中器件，且网表确认该网络只有这两个引脚。' })
    } else {
      fail('网表显示该网络还包含其他成员，不能安全断开或平移。', unselectedPins)
    }
  }
  for (const candidate of [...internalWires, ...disconnected]) {
    const route = candidate.beforeRoute
    const touches = snapshot.wires.filter(wire => wire.id !== candidate.id && wire.paths.some(path => segmentsIntersect(route, path)))
    if (touches.length) {
      unprocessed.push({ id: candidate.id, net: candidate.net, beforeRoute: candidate.beforeRoute,
        selectedPins: candidate.pins.filter(pin => selectedIds.has(pin.componentId)),
        unselectedPins: candidate.pins.filter(pin => !selectedIds.has(pin.componentId)),
        reason: `导线与其他导线相交或共享路径，无法确认是否存在连接：${touches.map(wire => wire.id).join(', ')}。` })
    }
  }
  return {
    operationIndex,
    operationKey: `group-${operationIndex}`,
    componentIds: operation.componentIds,
    dx: operation.dx,
    dy: operation.dy,
    components,
    internalWires,
    disconnected,
    unprocessed,
  }
}

function createChanges(snapshot: Snapshot, operations: Operation[], grid?: GridRule) {
  if (operations.some(op => op.type === 'connect') && operations.some(op => op.type === 'modifyObject' && op.objectType === 'component' && ['x','y','rotation','mirror','designator','uniqueId'].some(key => key in op.patch))) {
    throw new Error('请先单独完成器件位置或身份修改，回读实际引脚后再连接。')
  }
  const tempIds = new Set<string>()
  const changes: ReviewChange[] = []
  const normalizedOperations: Operation[] = []
  const groupMoves: GroupMovePlan[] = []
  for (const [operationIndex, operation] of operations.entries()) {
    if (operation.type === 'placeComponent') {
      if (tempIds.has(operation.tempId)) throw new Error(`临时器件 ID 重复：${operation.tempId}。`)
      tempIds.add(operation.tempId)
      const bounds = makeBounds(operation.x, operation.y, 38)
      if (grid && !pointOnGrid({ x: operation.x, y: operation.y }, grid)) throw new Error(`器件 ${operation.tempId} 的位置不符合 ${grid.spacing} 单位的栅格约束。`)
      const componentOverlaps = snapshot.components.filter(component => component.componentType === 'part' && component.bounds && overlaps(bounds, component.bounds))
      const obstacleOverlaps = snapshot.obstacles.filter(obstacle => overlaps(bounds, obstacle.bounds))
      const warnings = componentOverlaps.length || obstacleOverlaps.length
        ? ['器件外框为预估值，放置区域可能与现有图元重叠。']
        : ['器件外框为预估范围，实际大小以 EDA 放置后的图元为准。']
      changes.push({ operation, label: `新增器件 ${operation.tempId}`, bounds, afterBounds: bounds, newValue: { x: operation.x, y: operation.y, rotation: operation.rotation ?? 0, mirror: operation.mirror ?? false }, warnings })
      normalizedOperations.push(operation)
    } else if (operation.type === 'connect') {
      const connection = { ...operation, from: normalizeEndpoint(snapshot, operation.from), to: normalizeEndpoint(snapshot, operation.to) }
      const route = buildRoute(snapshot, connection, grid)
      const bounds = boundsFromLine(route)
      changes.push({ operation, label: '新增导线', bounds, afterBounds: bounds, route, newValue: { lineWidth: operation.lineWidth ?? null, netName: operation.netName ?? '' } })
      normalizedOperations.push(connection)
    } else if (operation.type === 'placeNetSymbol') {
      const bounds = makeBounds(operation.x, operation.y, 25)
      changes.push({ operation, label: `新增网络符号 ${operation.netName}`, bounds, afterBounds: bounds, newValue: { kind: operation.kind, netName: operation.netName } })
      normalizedOperations.push(operation)
    } else if (operation.type === 'moveComponentGroup') {
      if (operations.length !== 1) throw new Error('器件组移动必须单独提交，以便独立核验其导线和网络变化。')
      const plan = planSchematicGroupMove(snapshot, operation, operationIndex, grid)
      if (plan.unprocessed.length) {
        throw new GroupMovePreflightError({
          error: '器件组移动预检发现无法安全处理的连接，未写入任何图元。',
          groupMove: { ...plan, status: 'notApplied', writeStatus: 'none', readbackVerified: false, saved: false },
        })
      }
      groupMoves.push(plan)
      const bounds = plan.components.reduce((result, component) => ({
        minX: Math.min(result.minX, component.before.x, component.after.x),
        minY: Math.min(result.minY, component.before.y, component.after.y),
        maxX: Math.max(result.maxX, component.before.x, component.after.x),
        maxY: Math.max(result.maxY, component.before.y, component.after.y),
      }), { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity })
      changes.push({ operation, label: `整体移动 ${plan.components.length} 个器件`, bounds, beforeBounds: bounds, afterBounds: bounds,
        oldValue: { components: plan.components, internalWires: plan.internalWires, boundaryWires: plan.disconnected },
        newValue: { dx: plan.dx, dy: plan.dy, components: plan.components, internalWires: plan.internalWires },
        warnings: ['移动计划会删除经网表确认的简单边界导线。'] })
      normalizedOperations.push(operation)
    } else {
      const object = findObject(snapshot, operation)
      if (operation.type === 'removeObject') {
        const bounds = object.bounds ?? makeBounds((object as Component).x, (object as Component).y)
        const component = operation.objectType === 'component' ? object as Component : undefined
        const connectedWireIds = component?.pins.length ? snapshot.wires.filter(wire => component.pins.some(pin => wireContainsPoint(wire, pin))).map(wire => wire.id) : []
        changes.push({ operation, label: `删除${operation.objectType === 'wire' ? '导线' : '器件'} ${operation.objectId}`, bounds, beforeBounds: bounds, beforeRoute: operation.objectType === 'wire' ? (object as Wire).line : undefined, oldValue: object, warnings: connectedWireIds.length ? [`器件删除后，${connectedWireIds.length} 条现有导线不会自动删除或重连。`] : undefined })
        normalizedOperations.push(operation)
      } else if (operation.objectType === 'wire') {
        const wire = object as Wire
        const allowedFields = new Set(['line', 'net', 'color', 'lineWidth', 'lineType'])
        const unknownFields = Object.keys(operation.patch).filter(field => !allowedFields.has(field))
        if (unknownFields.length) throw new Error(`不支持修改导线字段：${unknownFields.join(', ')}。`)
        if ('lineWidth' in operation.patch && (typeof operation.patch.lineWidth !== 'number' || operation.patch.lineWidth < 1 || operation.patch.lineWidth > 10)) throw new Error('导线线宽范围为 1 到 10。')
        const nextLine = Array.isArray(operation.patch.line) ? operation.patch.line as number[] : wire.line
        if ('line' in operation.patch) {
          if (!Array.isArray(operation.patch.line)) throw new Error('导线路径必须是坐标数组。')
          const points = validateLineShape(nextLine, grid)
          const endpointPoints = [points[0], points[points.length - 1]]
          const endpointComponents = new Set(snapshot.components.filter(component => component.componentType === 'part' && component.pins.some(pin => endpointPoints.some(point => point.x === pin.x && point.y === pin.y))).map(component => component.id))
          const componentConflicts = snapshot.components.filter(component => component.componentType === 'part' && component.bounds && !endpointComponents.has(component.id) && lineHitsBounds(nextLine, component.bounds))
          const obstacleConflicts = snapshot.obstacles.filter(obstacle => lineHitsBounds(nextLine, obstacle.bounds))
          const wireConflicts = snapshot.wires.filter(existing => existing.id !== wire.id && existing.paths.some(path => segmentsIntersect(nextLine, path)) && (!wire.net || !existing.net || wire.net !== existing.net))
          if (componentConflicts.length) throw new Error(`修改后的导线穿过器件：${componentConflicts.map(component => component.designator || component.id).join(', ')}。`)
          if (obstacleConflicts.length) throw new Error(`修改后的导线穿过图面障碍：${obstacleConflicts.map(item => item.type).join(', ')}。`)
          if (wireConflicts.length) throw new Error(`修改后的导线与其他网络相交：${wireConflicts.map(item => item.net || '未命名网络').join(', ')}。`)
        }
        const nextBounds = boundsFromLine(nextLine)
        changes.push({ operation, label: `修改导线 ${operation.objectId}`, bounds: { minX: Math.min(wire.bounds.minX, nextBounds.minX), minY: Math.min(wire.bounds.minY, nextBounds.minY), maxX: Math.max(wire.bounds.maxX, nextBounds.maxX), maxY: Math.max(wire.bounds.maxY, nextBounds.maxY) }, beforeBounds: wire.bounds, afterBounds: nextBounds, beforeRoute: wire.line, route: nextLine, oldValue: { lineWidth: wire.width, line: wire.line, netName: wire.net }, newValue: operation.patch })
        normalizedOperations.push(operation)
      } else {
        const component = object as Component
        for (const [key, value] of Object.entries(operation.patch)) {
          if (!['nameX', 'nameY', 'designatorX', 'designatorY'].includes(key)) continue
          const labelKey = key.startsWith('name') ? 'Name' : 'Designator'
          if (!Number.isFinite(value) || component.componentType !== 'part' || component.labels?.filter(label => label.key === labelKey).length !== 1) throw new Error(`${key} 需要有限坐标和唯一可见的 ${labelKey} 属性。`)
        }
        const allowedFields = new Set(['x', 'y', 'rotation', 'designator', 'name', 'uniqueId', 'value', 'designatorX', 'designatorY', 'nameX', 'nameY'])
        if ('value' in operation.patch && (typeof operation.patch.value !== 'string' || !operation.patch.value.trim())) throw new Error('器件值不能为空。')
        const unknownFields = Object.keys(operation.patch).filter(field => !allowedFields.has(field))
        if (unknownFields.length) throw new Error(`不支持修改器件字段：${unknownFields.join(', ')}。`)
        const movesComponent = 'x' in operation.patch || 'y' in operation.patch || 'rotation' in operation.patch
         if (movesComponent && (component.componentType !== 'part' || snapshot.wires.some(wire => component.pins.some(pin => wireContainsPoint(wire, pin))))) throw new Error(`器件 ${component.designator || component.id} 已连接导线或不是可安全移动的元件。请先安排拆线和重新连接。`)
        const newX = typeof operation.patch.x === 'number' ? operation.patch.x : component.x
        const newY = typeof operation.patch.y === 'number' ? operation.patch.y : component.y
        const bounds = component.bounds ?? makeBounds(component.x, component.y)
        const movedBounds = { minX: bounds.minX + newX - component.x, minY: bounds.minY + newY - component.y, maxX: bounds.maxX + newX - component.x, maxY: bounds.maxY + newY - component.y }
        changes.push({ operation, label: `修改器件 ${component.designator || component.id}`, bounds: { minX: Math.min(bounds.minX, movedBounds.minX), minY: Math.min(bounds.minY, movedBounds.minY), maxX: Math.max(bounds.maxX, movedBounds.maxX), maxY: Math.max(bounds.maxY, movedBounds.maxY) }, beforeBounds: bounds, afterBounds: movedBounds, oldValue: { x: component.x, y: component.y, rotation: component.rotation }, newValue: operation.patch })
        normalizedOperations.push(operation)
      }
    }
  }
  return { operations: normalizedOperations, changes, groupMoves }
}

class GroupMovePreflightError extends Error {
  constructor(readonly details: Record<string, unknown>) {
    super(String(details.error ?? '器件组移动预检失败。'))
  }
}

const reviewNetlists = new WeakMap<Snapshot, ReturnType<typeof parseProtel2>>()
function snapshotNetlist(snapshot: Snapshot) {
  const index = reviewNetlists.get(snapshot) ?? parseProtel2(snapshot.netlist)
  reviewNetlists.set(snapshot, index)
  return index
}

function netMembership(snapshot: Snapshot) {
  const index = snapshotNetlist(snapshot)
  if (index.status !== 'ok') return undefined
  const counts = new Map<string, number>()
  for (const { name } of index.nets) counts.set(name, (counts.get(name) ?? 0) + 1)
  return Object.fromEntries(index.nets.map(({ name, members }) => {
    const tokens = [...new Set(members.map(pinKey))].sort()
    return [counts.get(name) === 1 ? name : JSON.stringify([name, tokens]), tokens]
  }))
}

function netlistDiff(before: Record<string, string[]>, after: Record<string, string[]>) {
  const beforeNames = new Set(Object.keys(before))
  const afterNames = new Set(Object.keys(after))
  const addedNets = [...afterNames].filter(name => !beforeNames.has(name))
  const removedNets = [...beforeNames].filter(name => !afterNames.has(name))
  const changedNets = [...beforeNames].filter(name => afterNames.has(name) && JSON.stringify(before[name]) !== JSON.stringify(after[name])).map(name => ({ name, before: before[name], after: after[name] }))
  return { addedNets, removedNets, changedNets }
}

function verifyConnectivity(snapshot: Snapshot, expected: ExpectedConnectivity, required: boolean, removedPins: Set<string>) {
  const index = snapshotNetlist(snapshot)
  const isAmbiguous = (pin: PinIdentity) => {
    const ref = pin.designator.toUpperCase()
    const record = index.components.get(ref)
    const local = snapshot.components.filter(component => component.designator.toUpperCase() === ref
      && component.pins.some(item => item.number.toUpperCase() === pin.pinNumber.toUpperCase()))
    return index.duplicateRefs.has(ref) || local.length > 1 || !!(record?.properties['Unique ID'] && local[0] && local[0].uniqueId !== record.properties['Unique ID'])
  }
  const networks = (pin: PinIdentity) => index.status === 'ok' && !isAmbiguous(pin) ? index.byPin.get(pinKey(pin)) ?? [] : []
  const verify = (pairs: ExpectedConnection[] = [], same: boolean) => pairs.map(pair => {
    const from = networks(pair.from)
    const to = networks(pair.to)
    const fromNets = from.map(net => net.name)
    const toNets = to.map(net => net.name)
    const hasEvidence = from.length === 1 && to.length === 1
    const matched = from.some(net => to.includes(net))
    return { from: pair.from, to: pair.to, verified: hasEvidence && (same ? matched : !matched), status: !hasEvidence ? 'unavailable' : (same ? matched : !matched) ? 'passed' : 'failed', fromNets, toNets }
  })
  const sameNet = verify(expected.sameNet, true)
  const separateNet = verify(expected.separateNet, false)
  const disconnected = (expected.disconnected ?? []).map(pin => {
    const nets = networks(pin).map(net => net.name)
    const exists = snapshot.components.some(component => component.pins.some(item => pinKey({ designator: component.designator, pinNumber: item.number }) === pinKey(pin)))
    const status = index.status !== 'ok' || isAmbiguous(pin) || (!exists && !removedPins.has(pinKey(pin)) && !nets.length) ? 'unavailable' : nets.length ? 'failed' : 'passed'
    return { pin, verified: status === 'passed', status, nets }
  })
  const namedNets = (expected.netNames ?? []).map(name => {
    const status = index.status !== 'ok' ? 'unavailable' : index.nets.some(net => net.name === name) ? 'passed' : 'failed'
    return { netName: name, verified: status === 'passed', status }
  })
  const exactNetworks = expected.exactNetworks && verifyExactSchematicNetworks(index, expected.exactNetworks.networks,
    expected.exactNetworks.scope === 'schematic', isAmbiguous)
  const checks = [...sameNet, ...separateNet, ...disconnected, ...namedNets, ...(exactNetworks ? [exactNetworks] : [])]
  const status = checks.some(check => check.status === 'failed') ? 'failed' : checks.some(check => check.status === 'unavailable') ? 'unavailable' : checks.length ? 'passed' : required ? 'unavailable' : 'notRequired'
  return { status, netlistStatus: index.status, sameNet, separateNet, disconnected, namedNets, ...(exactNetworks ? { exactNetworks } : {}) }
}

function requiresConnectivityCheck(operations: Operation[], groupMoves: GroupMovePlan[] = []) {
  return operations.some((operation, operationIndex) => {
    if (operation.type === 'connect' || operation.type === 'placeNetSymbol' || operation.type === 'removeObject') return true
    if (operation.type === 'moveComponentGroup') {
      const plan = groupMoves.find(item => item.operationIndex === operationIndex)
      return Boolean(plan?.internalWires.length || plan?.disconnected.length)
    }
    return operation.type === 'modifyObject' && operation.objectType === 'wire' && ('line' in operation.patch || 'net' in operation.patch)
  })
}

function getExpectedConnectivity(snapshot: Snapshot, operations: Operation[], requested: ExpectedConnectivity = {}, groupMoves: GroupMovePlan[] = []): ExpectedConnectivity {
  const sameNet = [...(requested.sameNet ?? [])]
  const disconnected = [...(requested.disconnected ?? [])]
  const netNames = [...(requested.netNames ?? [])]
  for (const [operationIndex, operation] of operations.entries()) {
    if (operation.type === 'moveComponentGroup') {
      const plan = groupMoves.find(item => item.operationIndex === operationIndex)
      for (const wire of plan?.internalWires ?? []) {
        const [from, to] = wire.pins
        if (from && to) sameNet.push({ from: groupMovePinIdentity(from), to: groupMovePinIdentity(to) })
      }
      for (const wire of plan?.disconnected ?? []) {
        for (const pin of wire.pins) disconnected.push(groupMovePinIdentity(pin))
      }
      continue
    }
    if (operation.type === 'placeNetSymbol' && !netNames.includes(operation.netName)) netNames.push(operation.netName)
    if (operation.type === 'removeObject' && operation.objectType === 'component') {
      const component = snapshot.components.find(item => item.id === operation.objectId)
      for (const pin of component?.pins ?? []) {
        if (component?.designator) disconnected.push({ designator: component.designator, pinNumber: pin.number })
      }
    }
    let endpoints: Endpoint[]
    if (operation.type === 'connect') endpoints = [operation.from, operation.to].map(endpoint => {
      if (endpoint.pinNumber) return endpoint
      const anchor = anchorWire(snapshot, resolveEndpoint(snapshot, endpoint).point)
      return anchor ? wirePins(snapshot, anchor)[0] ?? endpoint : endpoint
    })
    else if (operation.type === 'modifyObject' && operation.objectType === 'wire' && ('net' in operation.patch || 'line' in operation.patch)) {
      const wire = findObject(snapshot, operation) as Wire
      endpoints = Array.isArray(operation.patch.line) ? wireEndpoints(snapshot, operation.patch.line)
        : wire.paths.flatMap(path => wireEndpoints(snapshot, path)).filter(endpoint => endpoint.pinNumber)
      if (typeof operation.patch.net === 'string' && operation.patch.net && !netNames.includes(operation.patch.net)) netNames.push(operation.patch.net)
    } else continue
    const [a, b] = endpoints
    if (!a?.pinNumber || !b?.pinNumber) continue
    const from = findComponent(snapshot, a)
    const to = findComponent(snapshot, b)
    if (!from || !to) continue
    const duplicate = sameNet.some(pair => pair.from.designator === from.designator && pair.from.pinNumber === a.pinNumber && pair.to.designator === to.designator && pair.to.pinNumber === b.pinNumber)
    if (!duplicate) sameNet.push({ from: { designator: from.designator, pinNumber: a.pinNumber }, to: { designator: to.designator, pinNumber: b.pinNumber } })
  }
  return { ...requested, sameNet, disconnected, netNames }
}

function getPinNetForEndpoint(snapshot: Snapshot, endpoint: Endpoint) {
  const component = findComponent(snapshot, endpoint)
  const pin = component?.pins.find(item => item.number === endpoint.pinNumber)
  if (!component || !pin) return undefined
  const index = snapshotNetlist(snapshot)
  const ref = component.designator.toUpperCase()
  const uniqueId = index.components.get(ref)?.properties['Unique ID']
  const nets = index.status === 'ok' && !index.duplicateRefs.has(ref) && (!uniqueId || uniqueId === component.uniqueId)
    ? index.byPin.get(pinKey({ designator: component.designator, pinNumber: pin.number })) : undefined
  return nets?.length === 1 && index.nets.filter(net => net.name === nets[0].name).length === 1 ? nets[0].name : undefined
}

function wirePins(snapshot: Snapshot, wire: Wire) {
  return snapshot.components.flatMap(c => c.componentType !== 'part' ? [] : c.pins
    .filter(pin => wireContainsPoint(wire, pin)).map(pin => ({ componentId: c.id, designator: c.designator, pinNumber: pin.number })))
}

function wireNetwork(snapshot: Snapshot, wire: Wire) {
  const nets = wirePins(snapshot, wire).map(pin => getPinNetForEndpoint(snapshot, pin))
  return nets[0] && nets.every(net => net === nets[0]) && (!wire.net || wire.net === nets[0]) ? nets[0] : undefined
}

function anchorWire(snapshot: Snapshot, point: Point) {
  const wires = snapshot.wires.filter(wire => wireContainsPoint(wire, point))
  if (wires.length > 1) throw new Error('坐标命中多条导线，请选择无交叉的锚点。')
  return wires[0]
}

function endpointNet(snapshot: Snapshot, endpoint: Endpoint) {
  if (endpoint.pinNumber) return getPinNetForEndpoint(snapshot, endpoint)
  const wire = anchorWire(snapshot, resolveEndpoint(snapshot, endpoint).point)
  return wire && wireNetwork(snapshot, wire)
}

async function getConnectivity(target: Target, pins: PinIdentity[], preserveActiveSheet?: boolean) {
  const source = await queueEasyeda(() => invokeEasyedaCli<QuerySource>(querySourceScript({
    projectUuid: target.projectUuid, sheetIds: [target.sheetId], netlist: true, components: true, pins: true, preserveActiveSheet,
    designators: [...new Set(pins.map(pin => pin.designator.toUpperCase()))],
  }), target, { verifiesProject: true }))
  const sheet = source.sheets?.[0]
  if (!sheet) throw new Error('目标原理图页不存在。')
  const index = parseProtel2(sheet.netlist ?? '')
  const results = pins.map(pin => {
    const components = sheet.components?.filter(component => component.designator.toUpperCase() === pin.designator.toUpperCase()) ?? []
    const owners = components.filter(component => component.pins?.some(item => item.number.toUpperCase() === pin.pinNumber.toUpperCase()))
    const pinExists = owners.length > 0
    const ref = pin.designator.toUpperCase()
    const refId = index.components.get(ref)?.properties['Unique ID']
    const ambiguous = pinExists && (index.duplicateRefs.has(ref) || owners.length > 1 || !!(refId && owners[0].uniqueId !== refId)
      || components.some(component => !component.pins && (!refId || component.uniqueId === refId)))
    const nets = index.status === 'ok' && pinExists && !ambiguous ? index.byPin.get(pinKey(pin)) ?? [] : []
    const status = ambiguous || nets.length > 1 ? 'ambiguous'
      : !pinExists ? source.coverageIssues.includes(`components:${sheet.uuid}`) || components.some(component => !component.pins) ? 'unavailable' : 'not_found'
        : index.status !== 'ok' ? index.status : nets.length ? 'connected' : 'disconnected'
    return { ...pin, nets: nets.map(net => net.name), pinExists, status, evidence: nets.flatMap(net => net.members.filter(member => pinKey(member) === pinKey(pin)).map(member => ({ netId: net.id, line: member.line }))) }
  })
  return { sheetId: sheet.uuid, sheetName: sheet.name, netlistAvailable: Boolean(sheet.netlist?.trim()), netlistStatus: index.status, pins: results }
}

const applyOperationBody = `
if(op.type==='placeComponent'){
  const device=await eda.lib_Device.get(op.deviceUuid,op.libraryUuid);
  if(!device)throw Error('器件库中找不到选定器件。');
  await checkTarget();
   const component=await eda.sch_PrimitiveComponent.create(device,op.x,op.y,undefined,op.rotation||0,op.mirror===true,op.addIntoBom!==false,op.addIntoPcb!==false);
  if(!component)throw Error('嘉立创EDA未能放置器件。');
  return {id:component.getState_PrimitiveId(),designator:component.getState_Designator(),tempId:op.tempId,deviceName:device.name};
}
if(op.type==='connect'){
  const wire=await eda.sch_PrimitiveWire.create(input.line,op.netName||undefined,null,op.lineWidth??null,null);
  if(!wire)throw Error('嘉立创EDA未能创建导线。');
  return {id:wire.getState_PrimitiveId(),net:wire.getState_Net(),line:wire.getState_Line(),lineWidth:wire.getState_LineWidth()};
}
if(op.type==='placeNetSymbol'){
  const symbol=op.kind==='Port' ? await eda.sch_PrimitiveComponent.createNetPort(op.direction||'BI',op.netName,op.x,op.y,op.rotation||0,false)
    : await eda.sch_PrimitiveComponent.createNetFlag(op.kind,op.netName,op.x,op.y,op.rotation||0,false);
  if(!symbol)throw Error('嘉立创EDA未能创建网络符号。');
  return {id:symbol.getState_PrimitiveId(),net:op.netName};
}
if(op.type==='moveComponentGroup') throw Error('器件组移动未展开为可写入的原子计划。');
const api=op.objectType==='wire'?eda.sch_PrimitiveWire:eda.sch_PrimitiveComponent;
if(op.type==='removeObject'){
  if(!await api.delete(op.objectId))throw Error('嘉立创EDA未能删除图元。');
  return {id:op.objectId,removed:true};
}
if(op.type==='modifyObject'){
  if(op.objectType==='component' && 'value' in op.patch){
    const existing=(await api.getAll()).find(c=>c.getState_PrimitiveId()===op.objectId);
    op.patch.otherProperty={...existing.getState_OtherProperty(),Value:op.patch.value};delete op.patch.value;
    await checkTarget();
  }
   if(op.objectType==='component'&&('nameX' in op.patch||'nameY' in op.patch||'designatorX' in op.patch||'designatorY' in op.patch)){
     const attrs=await eda.sch_PrimitiveAttribute.getAll();
     const moves=[];
     for(const [key,x,y] of [['Name',op.patch.nameX,op.patch.nameY],['Designator',op.patch.designatorX,op.patch.designatorY]]){
       if(x===undefined&&y===undefined)continue;
       const matches=attrs.filter(a=>a.getState_ParentPrimitiveId()===op.objectId&&a.getState_Key()===key&&a.getState_ValueVisible());
       if(matches.length!==1)throw Error('可见属性缺失或不唯一：'+key);
       const attr=matches[0];
       moves.push({id:attr.getState_PrimitiveId(),x:x??attr.getState_X(),y:y??attr.getState_Y()});
     }
     for(const {id,x,y} of moves){
       await checkTarget();
       if(await eda.sch_PrimitiveAttribute.modify(id,{x,y})===false)throw Error('未能移动属性。');
     }
     delete op.patch.nameX;delete op.patch.nameY;delete op.patch.designatorX;delete op.patch.designatorY;
   }
   await checkTarget();
   if(Object.keys(op.patch).length&&!await api.modify(op.objectId,op.patch))throw Error('嘉立创EDA未能修改图元。');
  return {id:op.objectId,modified:true};
}
throw Error('不支持的操作类型。');`

export function makeApplyScript(operation: AtomicOperation, target: Target, line?: number[], _resolvedNet?: string, baseline?: string) {
  const input = { operation, target, line, baseline }
  const encoded = asJsonLiteral(input)
  return `const input=JSON.parse(${encoded});
const {target,operation:op}=input;
const checkTarget=async()=>{
  if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==target.projectUuid ||
     (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==target.sheetId) throw Error('活动工程或图页与写入目标不一致。');
};
if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==target.projectUuid ||
   (await eda.dmt_Schematic.getSchematicPageInfo(target.sheetId))?.uuid!==target.sheetId) throw Error('找不到写入目标图页。');
if((await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==target.sheetId){
  const tab=await eda.dmt_EditorControl.openDocument(target.sheetId);
  if(!tab || (eda.dmt_EditorControl.waitForDocumentReady && !await eda.dmt_EditorControl.waitForDocumentReady(tab,5000)) ||
     !await eda.dmt_EditorControl.activateDocument(tab)) throw Error('无法激活写入目标图页。');
}
await checkTarget();
if(input.baseline){
  const s=await eda.sys_FileManager.getDocumentSource();
  const stable=${stableBody.toString()};
  if(!s || stable(s.slice(s.indexOf('|\\n')+2))!==stable(input.baseline))throw Error('快照后图页发生变化，未开始写入。');
  await checkTarget();
}
${applyOperationBody}`
}

export const MAX_APPLY_BATCH_OPERATIONS = 5

type BatchResponse = {
  completed: Array<{ index: number; result: Record<string, unknown> }>
  source?: string
  failedAt?: number
  phase?: 'target' | 'preflight' | 'apply' | 'readback'
  error?: string
}

export function validateBatchResponse(reply: BatchResponse, count: number) {
  const items = reply?.completed
  const lostReadback = reply?.error !== undefined && reply.phase === 'readback' && reply.failedAt === (items?.length ?? 0) - 1
  const fullyCompleted = Array.isArray(items) && items.length === count && !reply?.error
  const validFailure = Array.isArray(items) && !!reply?.error && (reply.phase === 'readback' ? reply.failedAt === items.length - 1 : reply.failedAt === items.length)
  if (!Array.isArray(items) || items.length > count || items.some((item, i) => item?.index !== i || typeof item.result?.id !== 'string' || !item.result.id)
    || (items.length && !reply.source && !lostReadback)
    || (!fullyCompleted && (!validFailure || !['target', 'preflight', 'apply', 'readback'].includes(reply.phase ?? '')))
    || (fullyCompleted && (reply.failedAt !== undefined || reply.phase !== undefined))) {
    throw new Error('CLI 批次回执不完整或顺序错误，须回读确认。')
  }
}

export function makeApplyBatchScript(steps: ResolvedOperation[], target: Target, baseline: string) {
  if (!steps.length) throw new Error('原理图写入批次不能为空。')
  if (steps.length > MAX_APPLY_BATCH_OPERATIONS) throw new Error(`原理图写入批次最多 ${MAX_APPLY_BATCH_OPERATIONS} 项。`)
  if (!baseline) throw new Error('原理图写入批次缺少基线快照。')
  if (steps.some(step => step.operation.type === 'placeComponent')) throw new Error('放置器件必须单独执行并等待位号与唯一 ID 稳定。')
  const encoded = asJsonLiteral({ steps: steps.map((step, index) => ({ index, operation: step.operation, line: step.line })), target, baseline })
  return `const batch=JSON.parse(${encoded}),{target}=batch;
const stable=${stableBody.toString()};
const parseBody=${documentBody.toString()};
const deadline=Date.now()+35000;
const checkTarget=async()=>{
  if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==target.projectUuid ||
     (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==target.sheetId) throw Error('活动工程或图页与写入目标不一致。');
};
const completed=[];let latestSource;
let phase='target';
try{
  if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==target.projectUuid ||
     (await eda.dmt_Schematic.getSchematicPageInfo(target.sheetId))?.uuid!==target.sheetId) throw Error('找不到写入目标图页。');
  if((await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==target.sheetId){
    const tab=await eda.dmt_EditorControl.openDocument(target.sheetId);
    if(!tab || (eda.dmt_EditorControl.waitForDocumentReady && !await eda.dmt_EditorControl.waitForDocumentReady(tab,5000)) ||
       !await eda.dmt_EditorControl.activateDocument(tab)) throw Error('无法激活写入目标图页。');
  }
  let baseline=batch.baseline;
  for(const step of batch.steps){
    try{
      phase='preflight';
      await checkTarget();
      const current=await eda.sys_FileManager.getDocumentSource();
      latestSource=current;
      if(stable(parseBody(current,target))!==stable(baseline)) throw Error('快照后图页发生变化，未开始写入。');
      await checkTarget();
      if(Date.now()>deadline)throw Error('批次时间不足，已停止后续写入。');
      phase='apply';
      const result=await (async()=>{
        const input={target,operation:step.operation,line:step.line};
        const {operation:op}=input;
        ${applyOperationBody}
      })();
      if(!result.id)throw Error('未获得图元 ID。');
      completed.push({index:step.index,result});
      phase='readback';
      await checkTarget();
      const next=await eda.sys_FileManager.getDocumentSource();
      await checkTarget();
      baseline=parseBody(next,target);
      latestSource=next;
    }catch(cause){return {completed,failedAt:step.index,phase,error:String(cause?.message||cause||'写入异常'),source:phase==='readback'?undefined:latestSource};}
  }
}catch(cause){return {completed,failedAt:batch.steps[completed.length]?.index??batch.steps[batch.steps.length-1]?.index,phase,error:String(cause?.message||cause||'写入异常'),source:latestSource};}
return {completed,source:latestSource};`
}

export type ResolvedOperation = { operation: AtomicOperation; line?: number[]; resolvedNet?: string; groupMoveKey?: string; groupMoveRole?: 'boundaryWire' | 'internalWire' | 'component' }

function resolveOperations(snapshot: Snapshot, operations: Operation[], grid?: GridRule, groupMoves: GroupMovePlan[] = []): ResolvedOperation[] {
  const resolved: ResolvedOperation[] = []
  for (const [operationIndex, operation] of operations.entries()) {
    if (operation.type === 'moveComponentGroup') {
      const plan = groupMoves.find(item => item.operationIndex === operationIndex)
      if (!plan) throw new Error('缺少器件组移动预检计划。')
      const groupMoveKey = plan.operationKey
      for (const wire of plan.disconnected) resolved.push({ operation: { type: 'removeObject', objectType: 'wire', objectId: wire.id }, groupMoveKey, groupMoveRole: 'boundaryWire' })
      for (const wire of plan.internalWires) resolved.push({ operation: { type: 'modifyObject', objectType: 'wire', objectId: wire.id, patch: { line: wire.afterRoute } }, groupMoveKey, groupMoveRole: 'internalWire' })
      for (const component of plan.components) resolved.push({ operation: { type: 'modifyObject', objectType: 'component', objectId: component.id,
        patch: { x: component.after.x, y: component.after.y } }, groupMoveKey, groupMoveRole: 'component' })
      continue
    }
    if (operation.type !== 'connect') {
      if (operation.type === 'modifyObject' && operation.objectType === 'wire' && !('net' in operation.patch)) {
        const wire = findObject(snapshot, operation) as Wire
        if (wire.net) {
          resolved.push({ operation: { ...operation, patch: { ...operation.patch, net: wire.net } } })
          continue
        }
      }
      resolved.push({ operation })
      continue
    }
    const line = buildRoute(snapshot, operation, grid)
    const resolvedNet = operation.netName || endpointNet(snapshot, operation.from) || endpointNet(snapshot, operation.to)
    resolved.push({ operation, line, resolvedNet })
  }
  return resolved
}

function requiresIsolatedCli(step: ResolvedOperation) {
  const operation = step.operation
  return operation.type === 'placeComponent' || operation.type === 'removeObject' || !!step.groupMoveRole
    || (operation.type === 'modifyObject' && (operation.objectType === 'wire' || ['x','y','rotation','mirror','designator','uniqueId'].some(key => key in operation.patch)))
}

export function applyBatchEnd(resolved: ResolvedOperation[], start: number) {
  if (!Number.isInteger(start) || start < 0 || start >= resolved.length) throw new Error('批次起始索引无效。')
  if (requiresIsolatedCli(resolved[start])) return start + 1
  const modifiedComponents = new Set<string>()
  for (let end = start; end < resolved.length && end - start < MAX_APPLY_BATCH_OPERATIONS; end += 1) {
    const step = resolved[end]
    if (requiresIsolatedCli(step) || step.operation.type !== resolved[start].operation.type) return end
    const operation = step.operation
    if (operation.type === 'modifyObject' && operation.objectType === 'component') {
      if (modifiedComponents.has(operation.objectId)) return end
      modifiedComponents.add(operation.objectId)
    }
  }
  return Math.min(resolved.length, start + MAX_APPLY_BATCH_OPERATIONS)
}

// A connection may extend an existing wire or be split at a junction. Compare
// coverage along each axis, without bridging gaps or inventing branch edges.
export function wireCoversPath(paths: number[][], line: number[]) {
  for (let i = 2; i < line.length; i += 2) {
    const horizontal = line[i - 1] === line[i + 1]
    if (!horizontal && line[i - 2] !== line[i]) return false
    const axis = horizontal ? 0 : 1
    const fixed = line[i + 1 - axis]
    let cursor = Math.min(line[i - 2 + axis], line[i + axis])
    const end = Math.max(line[i - 2 + axis], line[i + axis])
    const intervals: [number, number][] = []
    for (const path of paths) {
      for (let j = 2; j < path.length; j += 2) {
        if (path[j - 1 - axis] !== fixed || path[j + 1 - axis] !== fixed) continue
        const a = path[j - 2 + axis], b = path[j + axis]
        intervals.push([Math.min(a, b), Math.max(a, b)])
      }
    }
    for (const [start, stop] of intervals.sort(([a], [b]) => a - b)) {
      if (start > cursor) break
      cursor = Math.max(cursor, stop)
    }
    if (cursor < end) return false
  }
  return line.length >= 4
}

function pinsFollowRotation(before: Component, after: Component) {
  const angle = (before.rotation - after.rotation) * Math.PI / 180
  return before.pins.length > 0 && before.pins.length === after.pins.length && before.pins.every(pin => {
    const x = pin.x - before.x, y = pin.y - before.y
    const actual = after.pins.find(item => item.number === pin.number)
    return actual && Math.abs(actual.x - after.x - x * Math.cos(angle) + y * Math.sin(angle)) < 1e-6
      && Math.abs(actual.y - after.y - x * Math.sin(angle) - y * Math.cos(angle)) < 1e-6
  })
}

export function verifyAppliedOperations(resolved: ReturnType<typeof resolveOperations>, applied: Array<Record<string, unknown>>, snapshot: Snapshot, before?: Snapshot): Array<Record<string, unknown> & { index: number; verified: boolean; status: string }> {
  return resolved.map(({ operation, line, resolvedNet }, index) => {
    const result = applied.find(item => item.index === index)
    const id = typeof result?.id === 'string' ? result.id : ''
    let verified = false
    let details: Record<string, unknown> = { operation: operation.type, id }
    if (operation.type === 'placeComponent') {
      const component = snapshot.components.find(item => item.id === id)
      // Pro's create angle and component state use opposite rotation directions.
      verified = Boolean(component && component.x === operation.x && component.y === operation.y && (component.rotation + (operation.rotation ?? 0)) % 360 === 0
        && (component.mirror ?? false) === (operation.mirror ?? false)
        && (!result?.deviceName || component.device?.name === result.deviceName))
      details = { ...details, found: Boolean(component), designator: component?.designator, x: component?.x, y: component?.y, rotation: component?.rotation, mirror: component?.mirror }
    } else if (operation.type === 'connect') {
      const wire = snapshot.wires.find(item => item.id === id)
      const pins = [operation.from, operation.to].filter(p => p.pinNumber)
      const net = wire && wireNetwork(snapshot, wire)
      const correctNet = net && (!resolvedNet || resolvedNet === net) && (!operation.netName || wire?.net === operation.netName)
        && pins.every(pin => getPinNetForEndpoint(snapshot, pin) === net && wireContainsPoint(wire!, resolveEndpoint(snapshot, pin).point))
      verified = Boolean(wire && correctNet && line && wireCoversPath(wire.paths, line) && (operation.lineWidth === undefined || wire.width === operation.lineWidth))
      details = { ...details, found: Boolean(wire), lineWidth: wire?.width, expectedLineWidth: operation.lineWidth ?? null, explicitNet: operation.netName ?? null, net, line: wire?.line }
    } else if (operation.type === 'placeNetSymbol') {
      const symbol = snapshot.components.find(item => item.id === id)
      const anchor = anchorWire(snapshot, operation)
      const anchorNet = anchor && wireNetwork(snapshot, anchor)
      verified = Boolean(symbol && symbol.name === operation.netName && symbol.x === operation.x && symbol.y === operation.y && symbol.rotation === (operation.rotation ?? 0) && anchor)
      verified = verified && anchorNet === operation.netName
      details = { ...details, found: Boolean(symbol), anchorFound: Boolean(anchor), anchorNet }
    } else if (operation.type === 'removeObject') {
      const objects = operation.objectType === 'wire' ? snapshot.wires : snapshot.components
      verified = !objects.some(item => item.id === operation.objectId)
      details = { ...details, removed: verified }
    } else if (operation.objectType === 'wire') {
      const wire = snapshot.wires.find(item => item.id === operation.objectId)
      const matches = wire ? Object.entries(operation.patch).every(([key, value]) => {
        if (key === 'lineWidth') return wire.width === value
        if (key === 'line') return Array.isArray(value) && wireCoversPath(wire.paths, value) && wire.paths.every(path => wireCoversPath([value], path))
        if (key === 'net') return wire.net === value
        if (key === 'color') return wire.color === value
        if (key === 'lineType') return String(wire.lineType) === String(value)
        return false
      }) : false
      const endpoints = wire && ('line' in operation.patch || 'net' in operation.patch) ? wire.paths.flatMap(path => wireEndpoints(snapshot, path)) : []
      const pinNets = endpoints.filter(p => p.pinNumber).map(p => getPinNetForEndpoint(snapshot, p))
      const endpointNetsMatch = wire?.net
        ? endpoints.every(p => !p.pinNumber || getPinNetForEndpoint(snapshot, p) === wire.net)
        : pinNets.every(net => Boolean(net) && net === pinNets[0])
      verified = matches && endpointNetsMatch
      details = { ...details, found: Boolean(wire), actual: wire ? { lineWidth: wire.width, line: wire.line, net: wire.net, color: wire.color, lineType: wire.lineType } : undefined, requested: operation.patch }
    } else {
      const component = snapshot.components.find(item => item.id === operation.objectId)
      const original = before?.components.find(item => item.id === operation.objectId)
      const matches = component ? Object.entries(operation.patch).every(([key, value]) => {
        if (key === 'x') return component.x === value
        if (key === 'y') return component.y === value
        if (key === 'rotation') return component.rotation === value
        if (key === 'mirror') return (component.mirror ?? false) === value
        if (key === 'designator') return component.designator === value
        if (key === 'name') return component.name === value
        if (key === 'value') return component.value === value
        if (key === 'uniqueId') return component.uniqueId === value
        if (key === 'designatorX' || key === 'designatorY' || key === 'nameX' || key === 'nameY') {
          const labels = component.labels?.filter(item => item.key === (key.startsWith('name') ? 'Name' : 'Designator'))
          return labels?.length === 1 && labels[0][key.endsWith('X') ? 'x' : 'y'] === value && (!original || original.labels?.some(label => label.id === labels[0].id && label.key === labels[0].key))
        }
        return false
      }) : false
      verified = matches && (!original || !component || !('rotation' in operation.patch) || pinsFollowRotation(original, component))
      details = { ...details, found: Boolean(component), actual: component ? { x: component.x, y: component.y, rotation: component.rotation, designator: component.designator, name: component.name, uniqueId: component.uniqueId, labels: component.labels } : undefined, requested: operation.patch }
    }
    return { index, verified, status: verified ? 'passed' : 'failed', ...details }
  })
}

function groupMoveResults(plans: GroupMovePlan[], resolved: ResolvedOperation[], applied: Array<Record<string, unknown>>,
  failures: Array<{ index: number; error: string }>, operationVerification: ReturnType<typeof verifyAppliedOperations>,
  connectivity: ReturnType<typeof verifyConnectivity> | undefined, after: Snapshot | undefined, saved: boolean) {
  return plans.map(plan => {
    const checks = resolved.flatMap((item, index) => item.groupMoveKey === plan.operationKey
      ? [{ item, index, verification: operationVerification.find(result => result.index === index), write: applied.find(result => result.index === index) }]
      : [])
    const movedComponents = plan.components.map(component => {
      const actual = after?.components.find(item => item.id === component.id)
      return { componentId: component.id, designator: component.designator, from: component.before, to: component.after,
        actual: actual ? { x: actual.x, y: actual.y } : undefined, verified: Boolean(actual && actual.x === component.after.x && actual.y === component.after.y) }
    })
    const adjustedInternalWires = plan.internalWires.map(wire => {
      const actual = after?.wires.find(item => item.id === wire.id)
      const verified = Boolean(actual && wireCoversPath(actual.paths, wire.afterRoute) && actual.paths.every(path => wireCoversPath([wire.afterRoute], path)))
      return { wireId: wire.id, net: wire.net, beforeRoute: wire.beforeRoute, afterRoute: wire.afterRoute,
        actualRoute: actual?.line, verified: verified && checks.filter(check => check.item.groupMoveRole === 'internalWire')
          .some(check => check.item.operation.type === 'modifyObject' && check.item.operation.objectId === wire.id && check.verification?.verified) }
    })
    const disconnectedConnections = plan.disconnected.map(wire => {
      const pinChecks = connectivity?.disconnected.filter(check => wire.pins.some(pin => pinKey(pin) === pinKey(check.pin))) ?? []
      const removed = !after?.wires.some(item => item.id === wire.id)
      return { wireId: wire.id, net: wire.net, pins: wire.pins.map(groupMovePinIdentity), beforeRoute: wire.beforeRoute,
        reason: wire.reason, removed, connectivity: pinChecks, verified: removed && pinChecks.length === wire.pins.length && pinChecks.every(check => check.verified) }
    })
    const writtenCount = checks.filter(check => check.write || check.verification?.verified).length
    const readbackVerified = checks.length > 0 && checks.every(check => check.verification?.verified)
    const completedWriteCalls = checks.filter(check => check.write).length
    const writeStatus = completedWriteCalls === 0 ? 'none' : completedWriteCalls === checks.length ? 'all' : 'partial'
    const status = saved ? 'applied' : writtenCount ? 'partial' : after ? 'notApplied' : 'unknown'
    return {
      operationKey: plan.operationKey,
      status,
      writeStatus,
      readbackVerified,
      saved,
      displacement: { dx: plan.dx, dy: plan.dy },
      movedComponents,
      adjustedInternalWires,
      disconnectedConnections,
      unprocessed: plan.unprocessed,
      writeOperations: checks.map(({ item, verification, write }) => ({ role: item.groupMoveRole, operation: item.operation,
        written: Boolean(write), verified: verification?.verified ?? false })),
      failures: checks.flatMap(({ index }) => {
        const failure = failures.find(item => item.index === index)
        return failure ? [{ index, error: failure.error }] : []
      }),
    }
  })
}

type CapturedSheet = Snapshot & { source: string }

async function captureSheet(target: Target, activeOnly = false): Promise<CapturedSheet> {
  const snapshot = await readSnapshot(target, undefined, true, activeOnly)
  if (!snapshot.source || snapshot.sheetId !== target.sheetId || snapshot.projectUuid !== target.projectUuid) throw new Error('未取得目标图页的原生恢复点。')
  documentBody(snapshot.source, target)
  return { ...snapshot, source: snapshot.source }
}

// In Pro 4.1 a new part still has R? and an empty unique ID in the create call.
// A subsequent editor invocation allocates those two attributes and their z-order.
async function settlePlacement(target: Target, id: string, source: string) {
  const script = placementSettlingScript(target, id, source)
  return documentBody(await queueEasyeda(() => invokeEasyedaCli<string>(script, target, { verifiesProject: true })), target)
}

function validateGeneratedRefresh(baseline: string, current: string, target: Target, generatedIds: Set<string>) {
  const oldLines = new Map(stableBody(baseline).split('|\n').filter(Boolean).map(line => {
    const separator = line.indexOf('||')
    return [JSON.parse(line.slice(0, separator)).id as string, line]
  }))
  for (const line of stableBody(documentBody(current, target)).split('|\n').filter(Boolean)) {
    const separator = line.indexOf('||')
    const header = JSON.parse(line.slice(0, separator)) as { type: string; id: string }
    const data = JSON.parse(line.slice(separator + 2)) as { parentId?: string; lineGroup?: string }
    const previous = oldLines.get(header.id)
    oldLines.delete(header.id)
    if (previous === line) continue
    if (generatedIds.has(header.id) || generatedIds.has(data.parentId ?? '') || generatedIds.has(data.lineGroup ?? '')) continue
    throw new Error('读取期间原理图内容发生变化。')
  }
  if (oldLines.size) throw new Error('读取期间原理图图元被删除。')
}

async function settleGeneratedRefresh(target: Target, baseline: string, generatedIds: Set<string>) {
  let previous = ''
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const current = await queueEasyeda(() => invokeEasyedaCli<string>(sheetScript(target, 'return await source()'), target, { verifiesProject: true }))
    validateGeneratedRefresh(baseline, current, target, generatedIds)
    const body = stableBody(documentBody(current, target))
    if (body === previous) return documentBody(current, target)
    previous = body
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('EDA 新增图元的属性尚未稳定，已停止保存。')
}

// Reimport may reorder attributes, regenerate tickets and renumber z-indices.
// Verify the actual editable instances, their pins and network membership separately.
export function recoveryHash(snapshot: Snapshot) {
  const parts = snapshot.components.filter(c => c.componentType !== 'sheet').map(c => ({ id: c.id, uniqueId: c.uniqueId,
    type: c.componentType, designator: c.designator, name: c.name, value: c.value, properties: c.properties, device: c.device, x: c.x, y: c.y, rotation: c.rotation, mirror: c.mirror, labels: c.labels, pins: c.pins }))
    .sort((a, b) => a.id.localeCompare(b.id))
  const wires = snapshot.wires.map(w => ({ id: w.id, net: w.net, line: w.line, width: w.width, color: w.color, lineType: w.lineType })).sort((a, b) => a.id.localeCompare(b.id))
  const parsed = parseProtel2(snapshot.netlist)
  if (parsed.status !== 'ok') throw new Error('无法核对原理图网表。')
  const nets = parsed.nets.map(n => [n.name, [...new Set(n.members.map(pinKey))].sort()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  const data = { parts, wires, nets }
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

function sheetVersion(snapshot: CapturedSheet): SheetVersion {
  // Device defaults may be absent from native source and disappear on reimport.
  const properties = Object.fromEntries(snapshot.components.filter(c => c.properties).map(c => [c.id, c.properties!]))
  return { source: snapshot.source, hash: recoveryHash(snapshot), properties }
}

export function actualSheetMarks(before: Pick<Snapshot, 'components' | 'wires'>, after: Pick<Snapshot, 'components' | 'wires'>): SheetMark[] {
  const marks: SheetMark[] = []
  const objects = (s: typeof before) => new Map([...s.components.filter(c => c.componentType !== 'sheet'), ...s.wires].map(item => [item.id, item]))
  const old = objects(before), current = objects(after)
  const label = (item: Component | Wire) => 'line' in item ? `导线 ${item.net || item.id}` : item.designator || item.name || item.id
  const bounds = (item: Component | Wire) => 'line' in item ? item.bounds : item.bounds ?? makeBounds(item.x, item.y)
  for (const [id, previous] of old) {
    const next = current.get(id)
    if (next && JSON.stringify(previous) === JSON.stringify(next)) continue
    if (next && 'x' in previous && 'x' in next && next.componentType === 'part' && previous.componentType === 'part' && next.x === previous.x && next.y === previous.y) {
      const a = previous.value ?? previous.name, b = next.value ?? next.name
      const change = a !== b ? `：${a} → ${b}` : previous.designator !== next.designator ? `（原 ${previous.designator}）` : ''
      marks.push({ kind: 'changed', label: label(next) + change, bounds: bounds(next) })
    } else {
      marks.push({ kind: 'removed', label: label(previous), bounds: bounds(previous) })
      if (next) marks.push({ kind: 'added', label: label(next), bounds: bounds(next) })
    }
  }
  for (const [id, next] of current) if (!old.has(id)) marks.push({ kind: 'added', label: label(next), bounds: bounds(next) })
  return marks
}

const sdkCleanTab = `const tabState = await edaDocumentTabState({projectUuid:t.projectUuid,documentId:t.sheetId});
  if (!tabState.active || !['clean','unmarked'].includes(tabState.state)) throw Error('目标图页状态已变化，请先核对人工修改。');
  await check();`

async function saveSheet(target: Target, source: string, requireCleanTab = false) {
  const script = `${requireCleanTab ? edaDocumentTabStateScript : ''}\n${sheetScript(target, `
    await unchanged(${asciiJson(documentBody(source, target))});
    ${requireCleanTab ? sdkCleanTab : ''}
    return await eda.sch_Document.save();`)}`
  if (await queueEasyeda(() => invokeEasyedaCli(script, target, { verifiesProject: true })) !== true) throw new Error('嘉立创 EDA 未确认保存成功。')
}

function warn(receipt: SheetReceipt, message: string) {
  receipt.warning = [receipt.warning, message].filter(Boolean).join(' ')
}

async function assertSdkCanvasWritable(target: Target, baseline?: string) {
  const checkBaseline = baseline === undefined ? 'return true;' : sheetScript(target, `
    await unchanged(${asciiJson(documentBody(baseline, target))});
    ${sdkCleanTab}
    return true;`)
  await queueEasyeda(() => invokeEasyedaCli(`${edaDocumentTabStateScript}
    const tab = await edaDocumentTabState(${JSON.stringify({ projectUuid: target.projectUuid, documentId: target.sheetId })});
    if (!tab.active) throw Error('目标图页不在当前画布。为保留其他图页的人工编辑，未切换或写入；请先在 EDA 中选中目标页。');
    if (!['clean','unmarked'].includes(tab.state)) throw Error('目标页有未保存修改或保存状态无法确认。请先在 EDA 中核对并保存目标页；Boardx 不会代为保存。');
    ${checkBaseline}`, target, { verifiesProject: true }))
}

async function assertLegacyCanvasWritable(target: Target) {
  await queueEasyeda(() => invokeEasyedaCli(`${edaDocumentTabStateScript}
const target=${JSON.stringify({ projectUuid: target.projectUuid, documentId: target.sheetId })};
const tab=await edaDocumentTabState(target);
if(!['clean','closed','unmarked'].includes(tab.state))throw Error('目标图页有未保存修改或状态不明，未写入。');
if(!tab.active){
  if(await edaHasDraftsOrUnknownTabs())throw Error('打开目标页会打断未保存的编辑，或无法确认标签状态；未切页或写入。');
}
return true;`, target, { verifiesProject: true }))
}

async function finishBatch(history: SheetHistory, entry: Awaited<ReturnType<SheetHistory['begin']>>, before: Snapshot, after?: CapturedSheet, conflict = false) {
  const { receipt } = entry
  if (after) receipt.marks = actualSheetMarks(before, after)
  if (traceActive()) {
    traceObservation('sheet.state', { target: receipt.target, sourceKind: 'live_canvas', role: 'before_geometry', receiptId: receipt.id,
      revision: 'source' in before && typeof before.source === 'string' ? createHash('sha256').update(before.source).digest('hex') : undefined },
      { components: before.components, wires: before.wires, netlist: before.netlist })
    traceObservation('sheet.state', { target: receipt.target, sourceKind: 'live_canvas', role: 'after', receiptId: receipt.id,
      observation: after ? conflict ? 'conflicted' : 'observed' : 'missing',
      revision: after ? createHash('sha256').update(after.source).digest('hex') : undefined,
      written: receipt.written, verified: receipt.verified, saved: receipt.saved },
      after ? { components: after.components, wires: after.wires, netlist: after.netlist, source: after.source } : undefined)
  }
  if (!entry.image) warn(receipt, '未取得修改前预览图。')
  try { await history.finish(entry, conflict ? undefined : after?.source, after && !conflict ? recoveryHash(after) : undefined) } catch { warn(receipt, '历史结果未能写入，保留了修改前快照。') }
}

type SchematicScriptExecution = { ok: boolean; value?: unknown; error?: string; stdout?: string; stderr?: string; sourceWriteDispatched?: boolean }

async function synchronizeSdkCanvas(target: Target) {
  await queueEasyeda(() => invokeEasyedaCli(`${edaDocumentTabStateScript}\n${sheetScript(target, `
    if(await edaHasDraftsOrUnknownTabs())throw Error('EDA 仍有未保存草稿或标签状态不明，暂缓全工程网表同步与核验。');
    const result=await eda.sch_Document.waitForAllDocsConsistent({timeoutMs:10000});
    await check();
    if(result?.ok!==true)throw Error('目标画布尚未完成同步，不能核验网表。');
    return true;`)}`, target, { verifiesProject: true }))
}

export function applySchematicSdkScript(input: {
  workspace: string; target: Target; mode: DrawingMode; savedSheet: SavedSheetLocation; expectedConnectivity?: ExpectedConnectivity; signal?: AbortSignal
}, execute: () => Promise<SchematicScriptExecution>) {
  const { workspace, target, mode, savedSheet, expectedConnectivity = {}, signal } = input
  return duringReviewWrite(async () => {
    if (!schematicWritesEnabled) throw new Error('原理图写入已关闭。')
    await assertNoBackgroundWritePending(workspace, target)
    if (pendingReadback.has(targetKey(target))) throw new Error('上次写入尚未核对。请先用 schematic_operations get_context 完整回读目标图页。')
    signal?.throwIfAborted()
    await assertSdkCanvasWritable(target)
    const before = await captureSheet(target, true)
    const version = sheetVersion(before)
    const history = new SheetHistory(workspace, target.projectUuid)
    const entry = await history.begin(target, before.sheetName, mode, version, undefined, true)
    const { receipt } = entry
    try {
      signal?.throwIfAborted()
      await assertSdkCanvasWritable(target, before.source)
      signal?.throwIfAborted()
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : String(failure)
      receipt.written = 'none'
      warn(receipt, error)
      await finishBatch(history, entry, before)
      return { status: 'blocked' as const, receipt, error }
    }
    let execution: SchematicScriptExecution
    try {
      execution = await execute()
    } catch (error) {
      execution = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }

    let after: CapturedSheet | undefined
    let error = execution.ok ? undefined : execution.error || 'SDK 脚本未完成。已执行的操作可能已落盘，请先回读核对。'
    let connectivity: ReturnType<typeof verifyConnectivity> | undefined
    let netChanges: ReturnType<typeof netlistDiff> | undefined
    const differsFromBefore = (current: CapturedSheet) => recoveryHash(current) !== version.hash ||
      stableBody(documentBody(current.source, target)) !== stableBody(documentBody(before.source, target))
    let readbackConflict = false
    try {
      after = await captureSheet(target, true)
      if (execution.ok && execution.sourceWriteDispatched && !differsFromBefore(after)) {
        // A source transaction can persist without immediately updating the active canvas.
        // Prove the unchanged result against disk before accepting it.
        readbackConflict = true
        const saved = await readBoundSavedSheet(target, savedSheet, { compare: true, signal })
        if (compareSavedSheetToCanvas(saved.bytes, after.source, target.sheetId).length) {
          await synchronizeSdkCanvas(target)
          after = await captureSheet(target, true)
          const confirmed = await readBoundSavedSheet(target, savedSheet, { compare: true, signal })
          if (confirmed.revision !== saved.revision || compareSavedSheetToCanvas(confirmed.bytes, after.source, target.sheetId).length) {
            throw new Error('保存版与画布回读不一致；SDK 操作可能已落盘，禁止重发，请先核对。')
          }
        }
        readbackConflict = false
      }
      const beforeNets = netMembership(before)!
      const afterNets = netMembership(after)
      if (!afterNets) throw new Error('未取得执行后的原理图网表。')
      netChanges = netlistDiff(beforeNets, afterNets)
      const netChanged = Boolean(netChanges.addedNets.length || netChanges.removedNets.length || netChanges.changedNets.length)
      const changed = differsFromBefore(after)
      receipt.written = changed ? execution.ok ? 'all' : 'partial' : execution.ok ? 'none' : 'unknown'
      connectivity = verifyConnectivity(after, expectedConnectivity, netChanged, new Set())
      const pinChecks = connectivity.sameNet.length + connectivity.separateNet.length + connectivity.disconnected.length
        + (connectivity.exactNetworks?.checks.length ?? 0)
      receipt.verified = execution.ok && !signal?.aborted && (!netChanged || pinChecks > 0 || expectedConnectivity.exactNetworks?.scope === 'schematic')
        && (connectivity.status === 'passed' || connectivity.status === 'notRequired')
      if (!receipt.verified) error ??= '脚本未完成或实际引脚网络未通过核验。SDK 已执行的操作可能已落盘，请先核对。'
      if (receipt.verified && changed) {
        signal?.throwIfAborted()
        await saveSheet(target, after.source, true)
        receipt.saved = true
      }
    } catch (failure) {
      error ??= failure instanceof Error ? failure.message : String(failure)
    }
    if (error) {
      pendingReadback.add(targetKey(target))
      warn(receipt, error)
    }
    await finishBatch(history, entry, before, after, !execution.ok || !after || readbackConflict)
    return { status: error ? 'needsReconcile' as const : receipt.saved ? 'applied' as const : 'unchanged' as const,
      receipt, error, execution, connectivity, netChanges }
  }, target)
}

export async function verifyBackgroundCanvas(target: Target, expected: unknown, requiresNetlist: boolean, saved: Buffer) {
  await assertSdkCanvasWritable(target)
  await synchronizeSdkCanvas(target)
  const before = await captureSheet(target, true)
  let independentNetlist: ReturnType<typeof compareJlcSchematicMembership> | undefined
  if (requiresNetlist || expected) {
    const raw = await queueEasyeda(() => invokeEasyedaCli(sheetScript(target, `
      const netlist=await eda.sch_Netlist.getNetlist('JLCEDA');
      await check();
      return netlist;`), target, { verifiesProject: true }))
    independentNetlist = compareJlcSchematicMembership(snapshotNetlist(before), raw, target.projectUuid)
  }
  const drc = await queueEasyeda(() => invokeEasyedaCli<NonNullable<SheetReceipt['drc']>>(`${edaDocumentTabStateScript}\n${sheetScript(target, `
    if(await edaHasDraftsOrUnknownTabs())return {status:'unavailable'};
    const issues=await eda.sch_Drc.check(true,false,true);
    await check();
    if(!Array.isArray(issues)||issues.some(issue=>!['warn','error','fatalError'].includes(issue?.type)))return {status:'unavailable'};
    const warnings=issues.filter(issue=>issue.type==='warn').length;
    return {status:issues.length?'issues':'passed',warnings,errors:issues.length-warnings};`)}`, target, { verifiesProject: true }))
    .catch(() => ({ status: 'unavailable' as const }))
  await assertSdkCanvasWritable(target, before.source)
  const canvasDifferences = compareSavedSheetToCanvas(saved, before.source, target.sheetId)
  const connectivity = verifyConnectivity(before, (expected ?? {}) as ExpectedConnectivity, requiresNetlist, new Set())
  const exact = (expected as ExpectedConnectivity | undefined)?.exactNetworks
  const hasPinChecks = connectivity.sameNet.length + connectivity.separateNet.length + connectivity.disconnected.length > 0
    || Boolean(exact?.networks.length || exact?.scope === 'schematic')
  return { verified: !canvasDifferences.length && (!requiresNetlist || hasPinChecks) &&
      (connectivity.status === 'passed' || connectivity.status === 'notRequired') && independentNetlist?.matched !== false,
    drc, evidence: { canvasDifferences: canvasDifferences.slice(0, 20), connectivity, ...(independentNetlist ? { independentNetlist } : {}) } }
}

async function restoreVersion(history: SheetHistory, selected: SheetReceipt, current: CapturedSheet, version: SheetVersion) {
  const { target } = selected
  const entry = await history.begin(target, current.sheetName, selected.mode, sheetVersion(current), selected.id)
  const { receipt } = entry
  let after: CapturedSheet | undefined
  try {
    const script = sheetScript(target, `await unchanged(${asciiJson(documentBody(current.source, target))});return await manager.setDocumentSource(${asciiJson(version.source)});`, true)
    if (await queueEasyeda(() => invokeEasyedaCli(script, target, { verifiesProject: true })) !== true) throw new Error('EDA 未确认写回图页源码。')
    receipt.written = 'all'
    after = await captureSheet(target)
    const missing = after.components.filter(c => c.properties && version.properties?.[c.id] && JSON.stringify(c.properties) !== JSON.stringify(version.properties[c.id]))
    if (missing.length) {
      const patches = missing.map(c => [c.id, version.properties[c.id]])
      const repair = sheetScript(target, `await unchanged(${asciiJson(documentBody(after.source, target))});
        for(const [id,otherProperty] of ${JSON.stringify(patches)}){
          await check();if(!await eda.sch_PrimitiveComponent.modify(id,{otherProperty}))throw Error('未能恢复器件属性。');
        }return true;`)
      await queueEasyeda(() => invokeEasyedaCli(repair, target, { verifiesProject: true }))
      after = await captureSheet(target)
    }
    const actualHash = recoveryHash(after)
    if (actualHash !== version.hash) throw new Error('恢复后的器件、属性、导线或网络与快照不符。')
    receipt.verified = true
    await saveSheet(target, after.source)
    receipt.saved = true
  } catch (error) {
    warn(receipt, error instanceof Error ? error.message : '恢复失败。')
  }
  await finishBatch(history, entry, current, after)
  return receipt
}

export async function sheetHistoryAction(workspace: string, projectUuid: string, action: SheetAction, id?: string, index?: number) {
  const history = new SheetHistory(workspace, projectUuid)
  const entries = await history.entries()
  if (action === 'list') return { items: entries.map(e => e.receipt) }
  const selected = entries.find(e => e.receipt.id === id)
  if (!selected) throw new Error('找不到当前工程的指定快照。')
  if (action === 'before') return { image: await history.image(selected) }
  const { receipt } = selected
  return duringReviewWrite(async () => {
    if (action === 'verify' && selected.background) {
      return withEasyedaSdkProject(receipt.target, binding => verifyBackgroundSchematic(receipt.target, binding, workspace, receipt.id,
        (expected, requiresNetlist, saved) => verifyBackgroundCanvas(receipt.target, expected, requiresNetlist, saved)))
    }
    if (action === 'locate' || action === 'keep') {
      const mark = index !== undefined && Number.isInteger(index) ? receipt.marks[index] : undefined
      if (action === 'locate' && !mark) throw new Error('该标记不存在。')
      if (action === 'keep') {
        await showSheetMarks(receipt.target, [], true)
        return { ok: true }
      }
      await showSheetMarks(receipt.target, [mark!], true)
      return { ok: true }
    }
    if (!schematicWritesEnabled || (action !== 'restore' && action !== 'undo')) throw new Error('无效的恢复操作。')
    if (selected.background) {
      if (action !== 'undo') throw new Error('后台图页历史支持单批撤回，请选择撤回此批。')
      return withEasyedaSdkProject(receipt.target, binding => undoBackgroundSchematic(receipt.target, binding, workspace, receipt.id))
    }
    await assertNoBackgroundWritePending(workspace, receipt.target)
    await assertLegacyCanvasWritable(receipt.target)
    const current = await captureSheet(receipt.target)
    const version = await history.checkChain(entries, selected, sheetVersion(current), action === 'undo')
    return { receipt: await restoreVersion(history, receipt, current, version) }
  }, receipt.target)
}

function pruneReviews() {
  if (reviews.size < MAX_REVIEWS) return
  for (const [id, review] of reviews) {
    if (review.status === 'applied' || review.status === 'rejected' || review.status === 'stale' || review.status === 'failed') reviews.delete(id)
    if (reviews.size < MAX_REVIEWS) return
  }
}

function asToolResult(result: unknown, isError = false) {
  const text = JSON.stringify(result, null, 2)
  return { content: [{ type: 'text' as const, text }], details: result, isError }
}

const managementIdField: Record<ManagedObjectType, string> = {
  board: 'name',
  schematic: 'uuid',
  page: 'uuid',
  pcb: 'uuid',
  device: 'id',
  symbol: 'id',
  footprint: 'id',
}

const managementNameField: Record<ManagedObjectType, string> = {
  board: 'name',
  schematic: 'name',
  page: 'name',
  pcb: 'name',
  device: 'name',
  symbol: 'name',
  footprint: 'name',
}

function getManagedCollection(context: Record<string, any>, objectType: ManagedObjectType): Array<Record<string, any>> {
  if (objectType === 'board') return context.boards as Array<Record<string, any>> ?? []
  if (objectType === 'schematic') return context.schematics as Array<Record<string, any>> ?? []
  if (objectType === 'page') return context.pages as Array<Record<string, any>> ?? []
  if (objectType === 'pcb') return context.pcbs as Array<Record<string, any>> ?? []
  const results = context.libraryResults as Array<Record<string, any>> ?? []
  return results.flatMap(library => {
    const entries = library[`${objectType}s`] as Array<Record<string, any>> ?? []
    return entries.map(entry => ({ ...entry, libraryUuid: entry.libraryUuid ?? library.libraryUuid }))
  })
}

function findManagedObject(context: Record<string, any>, operation: ManagedOperation) {
  const field = managementIdField[operation.objectType]
  const identifier = operation.objectId ?? operation.name
  const collection = getManagedCollection(context, operation.objectType)
  return collection.find(item => (!operation.libraryUuid || item.libraryUuid === operation.libraryUuid)
    && (String(item[field] ?? '') === identifier || String(item[managementNameField[operation.objectType]] ?? '') === identifier))
}

function managementDependencies(context: Record<string, any>, operation: ManagedOperation, object?: Record<string, any>) {
  if (!object) return []
  if (operation.objectType === 'board') {
    return [object.schematic?.uuid && `原理图 ${object.schematic.name} (${object.schematic.uuid})`, object.pcb?.uuid && `PCB ${object.pcb.name} (${object.pcb.uuid})`].filter(Boolean)
  }
  if (operation.objectType === 'schematic') return (object.page ?? []).map((page: Record<string, any>) => `图页 ${page.name} (${page.uuid})`)
  if (operation.objectType === 'page') return object.parentSchematicUuid ? [`所属原理图 ${object.parentSchematicUuid}`] : []
  if (operation.objectType === 'pcb') {
    return (context.boards as Array<Record<string, any>> ?? []).filter(board => board.pcb?.uuid === object.uuid).map(board => `Board ${board.name}`)
  }
  if (operation.objectType === 'device') {
    const references = [object.association?.symbol?.name && `符号 ${object.association.symbol.name} (${object.association.symbol.uuid})`, object.association?.footprint?.name && `封装 ${object.association.footprint.name} (${object.association.footprint.uuid})`].filter(Boolean)
    return references
  }
  if (operation.objectType === 'symbol' || operation.objectType === 'footprint') {
    const devices = getManagedCollection(context, 'device')
    return devices.filter(device => operation.objectType === 'symbol'
      ? device.symbolUuid === object.id || device.association?.symbol?.uuid === object.id
      : device.footprintUuid === object.id || device.association?.footprint?.uuid === object.id)
      .map(device => `器件 ${device.name} (${device.id})`)
  }
  return []
}

function validateManagementOperation(operation: ManagedOperation) {
  if (!['board', 'schematic', 'page', 'pcb', 'device', 'symbol', 'footprint'].includes(operation.objectType)) throw new Error('不支持的工程对象类型。')
  if (operation.action === 'create') {
    if (['device', 'symbol', 'footprint'].includes(operation.objectType) && !operation.name?.trim()) throw new Error(`新增 ${operation.objectType} 必须提供名称。`)
    if (operation.objectType === 'page' && !operation.schematicUuid) throw new Error('新增图页需要指定所属原理图。')
    if (operation.objectType === 'board' && !operation.schematicUuid && !operation.pcbUuid) throw new Error('新建 Board 时至少关联一个原理图或 PCB。')
    if (['device', 'symbol', 'footprint'].includes(operation.objectType) && !operation.libraryUuid) throw new Error('新增库对象必须指定目标库 ID。')
  } else {
    if (!operation.objectId) throw new Error(`${operation.action === 'rename' ? '重命名' : '删除'} ${operation.objectType} 必须提供对象 ID。`)
    if (['device', 'symbol', 'footprint'].includes(operation.objectType) && !operation.libraryUuid) throw new Error(`管理 ${operation.objectType} 时必须同时提供所属库 ID。`)
  }
  if (operation.action === 'rename' && !operation.newName?.trim()) throw new Error('重命名操作必须提供新名称。')
}

async function createManagementReview(operations: ManagedOperation[], target?: Target) {
  const context = await readManagedObjects('', 50, target) as Record<string, any>
  const changes = operations.map(operation => {
    validateManagementOperation(operation)
    const current = operation.action === 'create' ? undefined : findManagedObject(context, operation)
    if (operation.action !== 'create' && !current) throw new Error(`找不到 ${operation.objectType} 对象 ${operation.objectId}。`)
    const dependencies = operation.action === 'delete' ? managementDependencies(context, operation, current) : []
    const oldValue = current ? { ...current, dependencies } : undefined
    const newValue = operation.action === 'delete' ? undefined : operation.action === 'rename' ? { ...current, name: operation.newName } : operation
    const actionLabel = operation.action === 'create' ? '新增' : operation.action === 'rename' ? '重命名' : '删除'
    const name = String(current?.[managementNameField[operation.objectType]] ?? operation.name ?? operation.objectId ?? '')
    const warnings = operation.action === 'delete' && dependencies.length ? [`检测到依赖对象：${dependencies.join('、')}`] : []
    if (operation.action === 'delete' && ['symbol', 'footprint'].includes(operation.objectType)) warnings.push('依赖扫描仅覆盖当前可检索库结果，审批前请复核其他库中的引用。')
    return {
      operation: { ...operation, type: 'management' as const },
      label: `${actionLabel}${operation.objectType} ${name}`,
      bounds: { minX: 0, minY: 0, maxX: 100, maxY: 60, estimated: true },
      oldValue,
      newValue,
      warnings,
    }
  })
  const project = context.project as Record<string, unknown>
  if (typeof project?.uuid !== 'string') throw new Error('当前嘉立创 EDA 工程信息不可用。')
  const baseHash = createHash('sha256').update(JSON.stringify(context)).digest('hex')
  const review: Review = {
    reviewId: randomUUID(),
    requestId: randomUUID(),
    kind: 'management',
    managementProjectUuid: String(project.uuid),
    scopeLabel: `${String(project.friendlyName ?? project.name ?? '嘉立创 EDA 工程')} 工程与库管理`,
    projectName: String(project.friendlyName ?? project.name ?? ''),
    sheetName: '',
    coordinateUnit: 'ID',
    baseHash,
    managementBaseHash: baseHash,
    status: 'pendingReview',
    operations: [],
    managementOperations: operations,
    expectedConnectivity: {},
    baseNetMembership: {},
    changes,
    createdAt: new Date().toISOString(),
  }
  pruneReviews()
  reviews.set(review.reviewId, review)
  return review
}

export function listSchematicReviews() {
  return [...reviews.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export async function resolveSchematicReview(reviewId: string, decision: 'approve' | 'reject') {
  if (!schematicReviewEnabled) throw new Error(schematicReviewDisabledMessage)
  const review = reviews.get(reviewId)
  if (!review) throw new Error('找不到这条原理图 Review。')
  if (review.kind === 'management') throw new Error('工程和库对象管理仍暂时关闭。')
  if (review.status !== 'pendingReview') throw new Error(`此 Review 当前状态为 ${review.status}，无法继续处理。`)
  if (decision === 'reject') {
    review.status = 'rejected'
    return review
  }
  return duringReviewWrite(() => applyReview(review), review.target)
}

async function applyReview(review: Review, signal?: AbortSignal, workspace = process.cwd(), mode: DrawingMode = 'normal') {
  if (review.kind === 'management') {
    review.status = 'approved'
    let current: Record<string, unknown>
    try {
      current = await readManagedObjects('', 50, review.managementProjectUuid ? { projectUuid: review.managementProjectUuid } : undefined)
    } catch (error) {
      review.status = 'pendingReview'
      throw error
    }
    const currentHash = createHash('sha256').update(JSON.stringify(current)).digest('hex')
    if (currentHash !== review.managementBaseHash) {
      review.status = 'stale'
      throw new Error('工程或库对象在 Review 后发生变化。请刷新对象清单并重新预览。')
    }
    review.status = 'applying'
    const applied: Array<Record<string, unknown>> = []
    const failures: Array<{ index: number; error: string }> = []
    for (const [index, operation] of (review.managementOperations ?? []).entries()) {
      try {
        const managementTarget = review.managementProjectUuid ? { projectUuid: review.managementProjectUuid } : undefined
        const result = await executeOnEasyeda<Record<string, unknown>>(getOperationScript('management', { operation, projectUuid: review.managementProjectUuid }), { method: 'applyManagement', params: { operation, target: managementTarget } })
        applied.push({ index, ...result })
      } catch (error) {
        failures.push({ index, error: error instanceof Error ? error.message : '工程对象管理操作失败。' })
        break
      }
    }
    let resultingHash: string | undefined
    try {
      const after = await readManagedObjects('', 50, review.managementProjectUuid ? { projectUuid: review.managementProjectUuid } : undefined)
      resultingHash = createHash('sha256').update(JSON.stringify(after)).digest('hex')
      review.result = { applied, failures, resultingHash }
      review.status = failures.length === 0 && applied.length === (review.managementOperations?.length ?? 0) ? 'applied' : 'needsReconcile'
    } catch (error) {
      failures.push({ index: applied.length, error: error instanceof Error ? error.message : '无法回读工程对象清单。' })
      review.result = { applied, failures }
      review.status = 'needsReconcile'
    }
    return review
  }
  const approvalRequired = review.status === 'pendingReview'
  if (approvalRequired) review.status = 'approved'
  const target = review.target
  if (!target) {
    if (approvalRequired) review.status = 'pendingReview'
    throw new Error('原理图改动缺少目标图页。请重新读取上下文。')
  }
  let snapshot: CapturedSheet
  try {
    await assertNoBackgroundWritePending(workspace, target)
    await assertLegacyCanvasWritable(target)
    snapshot = await captureSheet(target)
  } catch (error) {
    if (approvalRequired) review.status = 'pendingReview'
    throw error
  }
  if (snapshot.hash !== review.baseHash) {
    review.status = 'stale'
    throw new Error('原理图在预检后发生变化。请刷新上下文后重新提交改动。')
  }
  const resolved = resolveOperations(snapshot, review.operations, review.grid, review.groupMoves)
  const applied: Array<Record<string, unknown>> = []
  const failures: Array<{ index: number; error: string }> = []
  const temporaryIds: Record<string, string> = {}
  const cliBatches: Array<{ startIndex: number; operationCount: number; completed: number; durationMs: number; status: 'applied' | 'partial' | 'failed' | 'uncertain' }> = []
  signal?.throwIfAborted()
  const history = new SheetHistory(workspace, target.projectUuid)
  const version = sheetVersion(snapshot)
  const entry = await history.begin(target, snapshot.sheetName, mode, version)
  const receipt = review.receipt = entry.receipt
  let baseline = documentBody(snapshot.source, target)
  const generatedIds = new Set<string>()
  let conflict = false
  let uncertainCliOutcome = false
  review.status = 'applying'
  for (let start = 0; start < resolved.length;) {
    const end = applyBatchEnd(resolved, start)
    const batch = resolved.slice(start, end)
    const startedAt = Date.now()
    let batchCompleted = 0
    try {
      signal?.throwIfAborted()
      if (batch.length === 1 && batch[0].operation.type === 'placeComponent') {
        const item = batch[0]
        const script = makeApplyScript(item.operation, target, item.line, item.resolvedNet, baseline)
        const { result, source } = await executeOnEasyeda<{ result: Record<string, unknown>; source: string }>(
          `const result=await (async()=>{${script}})();return {result,source:await eda.sys_FileManager.getDocumentSource()};`,
          { method: 'applyOperation', params: { target, operation: item.operation, line: item.line, resolvedNet: item.resolvedNet } },
        )
        if (typeof result.id !== 'string' || !result.id) throw new Error('未获得新器件 ID。')
        if (typeof result.tempId === 'string') temporaryIds[result.tempId] = result.id
        applied.push({ ...result, index: start, operation: item.operation.type })
        batchCompleted = 1
        if (typeof result.id === 'string') generatedIds.add(result.id)
        baseline = await settlePlacement(target, result.id, source)
      } else {
        const script = makeApplyBatchScript(batch, target, baseline)
        const result = await queueEasyeda(() => invokeEasyedaCli<BatchResponse>(script, target, { verifiesProject: true }))
        validateBatchResponse(result, batch.length)
        for (const completed of result.completed) {
          const item = batch[completed.index]
          const operation = item.operation
          const operationResult = completed.result
          applied.push({ ...operationResult, index: start + completed.index, operation: operation.type })
          batchCompleted += 1
          if (typeof operationResult.tempId === 'string' && typeof operationResult.id === 'string') temporaryIds[operationResult.tempId] = operationResult.id
          if (typeof operationResult.id === 'string' && ['connect', 'placeNetSymbol'].includes(operation.type)) generatedIds.add(operationResult.id)
          if (typeof operationResult.anchorId === 'string') generatedIds.add(operationResult.anchorId)
        }
        // A failed batch's source is diagnostic only: it may contain external
        // edits or an operation whose post-write readback failed. Keep the last
        // baseline that was verified before this batch.
        if (!result.error && result.source) baseline = documentBody(result.source, target)
        if (result.error) {
          uncertainCliOutcome = result.phase === 'apply' || result.phase === 'readback'
          conflict = !uncertainCliOutcome
          failures.push({ index: start + (result.failedAt ?? batchCompleted), error: `${result.phase}: ${result.error}` })
          cliBatches.push({ startIndex: start, operationCount: batch.length, completed: batchCompleted, durationMs: Date.now() - startedAt, status: uncertainCliOutcome ? 'uncertain' : batchCompleted ? 'partial' : 'failed' })
          break
        }
      }
      cliBatches.push({ startIndex: start, operationCount: batch.length, completed: batchCompleted, durationMs: Date.now() - startedAt, status: 'applied' })
    } catch (error) {
      uncertainCliOutcome = true
      failures.push({ index: Math.min(end - 1, start + batchCompleted), error: error instanceof Error ? error.message : 'CLI 批次结果不确定，请回读目标图页后再处理。' })
      cliBatches.push({ startIndex: start, operationCount: batch.length, completed: batchCompleted, durationMs: Date.now() - startedAt, status: 'uncertain' })
      break
    }
    start = end
  }
  let after: CapturedSheet | undefined
  let connectivity: ReturnType<typeof verifyConnectivity> | undefined
  let operationVerification: ReturnType<typeof verifyAppliedOperations> = []
  if (!uncertainCliOutcome && generatedIds.size) {
    try { baseline = await settleGeneratedRefresh(target, baseline, generatedIds) }
    catch (error) {
      conflict = true
      failures.push({ index: applied.length, error: String(error) })
    }
  }
  try {
    after = await captureSheet(target)
    if (stableBody(documentBody(after.source, target)) !== stableBody(baseline)) {
      conflict = true
      throw new Error('出现未确认的图页变动，已停止保存及自动恢复。')
    }
    recoveryHash(after)
    signal?.throwIfAborted()
    const removedIds = new Set(review.operations.flatMap(op => op.type === 'removeObject' && op.objectType === 'component' ? [op.objectId] : []))
    const removedPins = new Set(snapshot.components.filter(item => removedIds.has(item.id))
      .flatMap(item => item.pins.map(pin => pinKey({ designator: item.designator, pinNumber: pin.number }))))
    connectivity = verifyConnectivity(after, review.expectedConnectivity, requiresConnectivityCheck(review.operations, review.groupMoves), removedPins)
    operationVerification = verifyAppliedOperations(resolved, applied, after, snapshot)
  } catch (error) {
    failures.push({ index: applied.length, error: error instanceof Error ? error.message : '无法回读原理图。' })
  }
  const membershipAfter = after ? netMembership(after) : undefined
  const netChanges = membershipAfter && review.baseNetMembership ? netlistDiff(review.baseNetMembership, membershipAfter) : undefined
  const electricalChange = Boolean(netChanges && (netChanges.addedNets.length || netChanges.removedNets.length || netChanges.changedNets.length))
  if (!requiresConnectivityCheck(review.operations, review.groupMoves) && electricalChange) connectivity = { ...connectivity!, status: 'failed' }
  const checkUnavailable = connectivity?.status === 'unavailable'
  const operationVerificationFailed = operationVerification.some(item => !item.verified)
  const complete = failures.length === 0 && applied.length === resolved.length && !operationVerificationFailed && !!connectivity && connectivity.status !== 'failed' && !checkUnavailable
  let saved = false
  if (complete && after) {
    try {
      signal?.throwIfAborted()
      await saveSheet(target, after.source)
      saved = true
    } catch (error) {
      failures.push({ index: applied.length, error: error instanceof Error ? error.message : '无法确认保存结果。' })
    }
  }
  if (uncertainCliOutcome || conflict || !after) pendingReadback.add(targetKey(target))
  receipt.written = uncertainCliOutcome || conflict || !after ? 'unknown' : !applied.length ? 'none' : applied.length === resolved.length ? 'all' : 'partial'
  receipt.verified = complete
  receipt.saved = saved
  if (!saved) warn(receipt, failures[0]?.error ?? (operationVerificationFailed ? '图元位置、属性或网络不符合要求。' : '电气连接未通过核验。'))
  await finishBatch(history, entry, snapshot, after, conflict || uncertainCliOutcome)
  let rollback: SheetReceipt | undefined
  if (mode === 'sleep' && !saved && after && !conflict && applied.length && !uncertainCliOutcome) {
    try { rollback = await restoreVersion(history, receipt, after, version) } catch (e) { warn(receipt, String(e)) }
    warn(receipt, rollback?.saved ? '本批已自动撤回，已恢复到上一个阶段。' : '自动恢复未通过，请检查当前图页。')
  }
  review.status = saved ? 'applied' : 'needsReconcile'
  review.result = {
    saved,
    rollback,
    applied,
    cliBatches,
    retryBlocked: pendingReadback.has(targetKey(target)),
    failures,
    temporaryIds,
    connectivity,
    operationVerification,
    groupMoves: groupMoveResults(review.groupMoves ?? [], resolved, applied, failures, operationVerification, connectivity, after, saved),
    netChanges,
    resultingHash: after?.hash,
    resultNeedsManualCheck: !saved,
  }
  if (review.requestId) requestResults.set(review.requestId, review.result)
  return review
}

export function getSchematicEditResult(requestId: string) {
  return requestResults.get(requestId)
}

export function createSchematicWriteTool(workspace?: string, mode: DrawingMode = 'normal'): ToolDefinition<typeof writeSchema> {
  let halted = false
  return {
    name: 'schematic_write',
    label: '原理图写入',
    description: 'Snapshot then directly apply schematic changes, verify objects and connectivity and save when verified. Use modifyObject component patch.value for the electrical value, not the display name. No prior approval. Partial writes return needsReconcile.',
    executionMode: 'sequential',
     promptSnippet: '用于 SDK 未覆盖的写入或不支持 SDK 的工程。先用 get_context 确认工程和图页，search_devices 查设备和库 UUID。放置后回读实际引脚再连线。组移动单独提交 moveComponentGroup，使用真实 componentIds 和统一 dx/dy，并检查 result.groupMoves。仅 applied 且 saved=true 表示已保存；部分写入先回读，不重放。可用 list_reviews 按 reviewId 回查。',
    parameters: writeSchema,
    execute: async (_id, input, signal, _update, context) => {
      if (!schematicWritesEnabled) return asToolResult({ error: '原理图写入已关闭。' }, true)
      if (halted) return asToolResult({ error: 'Sleep 已停止写入，请报告已完成、未完成事项及原因。' }, true)
      const { target, operations, grid, expectedConnectivity } = input
      if (!target?.projectUuid || !target.sheetId) return asToolResult({ error: '请指定工程和图页 ID。' }, true)
      if (pendingReadback.has(targetKey(target))) return asToolResult({ error: '上次写入结果不确定。用 get_context 完整回读该页后核对差异，禁止直接重放。', retryBlocked: true, written: 'unknown' }, true)
      try {
        const result = await duringReviewWrite(async () => {
          await assertNoBackgroundWritePending(workspace ?? context?.cwd, target)
          await assertLegacyCanvasWritable(target)
          signal?.throwIfAborted()
          return previewEdits({ target, operations, grid, expectedConnectivity }, signal, true, workspace ?? context?.cwd, mode)
        }, target)
        if (mode === 'sleep' && result.isError && (result.details as Review)?.status === 'needsReconcile') halted = true
        return result
      } catch (error) {
        return asToolResult({ error: error instanceof Error ? error.message : '原理图写入失败。' }, true)
      }
    },
  }
}

export function createSchematicTool(): ToolDefinition<typeof toolSchema> {
  return {
    name: 'schematic_operations',
    label: 'Schematic operations',
    description: 'Read schematic data. For project/sheet IDs only use {"action":"get_target"}; pass its target directly to SDK tools. Use get_context for a full live snapshot, including recovery reads. For search_devices, batch multiple terms in queries; limit is per term. For a background baseline use get_saved_revision with a real target. For saved component/pin/wire geometry use query_graph with graph.source saved_file and explicit fields. Do not pass placeholder IDs.'
      + ' Read schematic write results with list_reviews.',
    promptSnippet: 'Use query_graph with {"action":"query_graph","graph":{"version":1,"steps":[...]}} for focused reads, batches and chains; version belongs inside graph. It defaults to the active page. Set graph.target.sheetIds or sheetNames for specific pages and crossSheet:true to cover the containing schematic. Select by kind and where filters (e.g. designator eq C11). Each step selects with start; select/emit/where/groupBy/placement reference that initial selection as alias "start" (the step id is also accepted, but walk aliases come only from walk.as). Walk has_pin component→pin and on_net pin→net; use direction=in to reverse an edge. other_pin indicates common ownership. For datasheet-supported internal relations, add documentedRelations with exact sheet/component/model/pin identifiers and a cited URL/locator, then walk documented_function; this is distinct from electrical connectivity and only references caller-supplied material. Use select to project fields; emit names an alias referenced by later steps start:{from:<step id>,output:<emit name>,kind}, with type=paths on both ends to extend a path. Use snapshotId with evidenceRefs for source proof; omit snapshotId to read current EDA data. For drawing, query nearby objects from a pin or component, use region for rectangle filtering and placement for clearance candidates. For library pin definitions, pass graph.libraryObjects:[{type:"device",id,libraryUuid,pins:true}] and either omit steps/evidenceRefs to return the loaded libraryObjects directly or add a step starting at {"kind":"library_object","where":[{"field":"id","op":"eq","value":id}]} and select fields such as id,name,type,pins. Use read_image for a PNG, get_context for full edit context, and get_connectivity for exact pins. Resolve ambiguous targets with the user.'
      + (schematicWritesEnabled ? ' Use schematic_write to directly apply, verify and save edits without approval.' : ' Schematic writing is disabled. Report proposed changes without applying them.'),
    parameters: toolSchema,
    prepareArguments: args => {
      // Drop unrelated branches of the shared schema before Pi validates them.
      const input = args as Parameters<ToolDefinition<typeof toolSchema>['execute']>[1]
      if (input?.action === 'query_graph') return normalizeQueryGraphToolInput(input) as typeof input
      if (input?.action !== 'get_context') return input
      const { action, contextFields, preserveActiveSheet } = input
      const target = normalizeReadTarget(input)
      return { action, ...(contextFields !== undefined && { contextFields }), ...(preserveActiveSheet !== undefined && { preserveActiveSheet }), ...(target && { target }) }
    },
    execute: async (_toolCallId, input: SchematicRequest, signal, _onUpdate, context) => {
      if (reviewActions.some(action => action.const === input.action)) {
        if (input.action !== 'list_reviews' && !schematicReviewEnabled) return asToolResult({ error: schematicReviewDisabledMessage }, true)
      } else if (!readActions.some(action => action.const === input.action)) {
        return asToolResult({ error: '未知的原理图操作。' }, true)
      }
      if (input.action === 'query_graph') {
        try {
          const normalized = normalizeQueryGraphToolInput(input) as SchematicRequest
          if (!normalized.graph) throw new Error('请提供 graph 查询参数。')
          if (normalized.target) throw new Error('query_graph 的目标请放在 graph.target 中。')
            const graph = normalized.preserveActiveSheet ? { ...normalized.graph, preserveActiveSheet: true } : normalized.graph
            return await graphToolResult(await graphQuery.execute(graph, signal), graph)
        } catch (error) {
          const message = error instanceof Error ? error.message : '原理图查询失败。'
          return asToolResult({ schema: 'boardx.schematic.query/1', status: 'query_error', message }, true)
        }
      }
      try {
        // Direct HTTP calls bypass prepareArguments.
        if (input.target != null) input = { ...input, target: normalizeReadTarget(input) }
        if (input.action === 'list_reviews') {
          const filter = input.reviewFilter
          const results = filter?.reviewId ? writeResults.get(filter.reviewId) : undefined
          const reviews = (results ? [results] : listSchematicReviews()).filter(review => (!filter?.reviewId || filter.reviewId === review.reviewId)
            && (!filter?.projectUuid || filter.projectUuid === (review.target?.projectUuid ?? review.managementProjectUuid))
            && (!filter?.sheetId || filter.sheetId === review.target?.sheetId) && (!filter?.status || filter.status === review.status))
          return asToolResult(filter?.summary ? reviews.map(({ reviewId, status, projectName, sheetName, createdAt, changes }) => ({ reviewId, status, projectName, sheetName, createdAt, changes: changes.length })) : reviews)
        }
        if (input.action === 'search_devices') {
          const { query, queries, target, limit = 10 } = input
          if (queries !== undefined && (query !== undefined || !Array.isArray(queries) || !queries.length || queries.length > maxDeviceQueries)) {
            throw new Error(`请提供 query 或 1 到 ${maxDeviceQueries} 个 queries 搜索词，不能同时提供。`)
          }
          const terms = (queries ?? [query]).map(term => typeof term === 'string' ? term.trim() : '')
          if (terms.some(term => !term || term.length > 120)) throw new Error('器件搜索词长度需在 1 到 120 个字符之间。')
          if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('每个搜索词的结果数量需在 1 到 20 之间。')
          const search = queries === undefined ? { query: terms[0] } : { queries: terms }
          const source = getOperationScript('search', { ...search, limit, projectUuid: target?.projectUuid })
          const results = await queueEasyeda(() => {
            signal?.throwIfAborted()
            return invokeEasyedaCli<unknown[]>(source, target, { verifiesProject: true })
          })
          signal?.throwIfAborted()
          return asToolResult(results)
        }
        if (input.action === 'list_objects') return asToolResult(input.directoryOnly
          ? await queueEasyeda(() => invokeEasyedaCli(getOperationScript('directory', input.target ?? null), input.target, { verifiesProject: true }))
          : await readManagedObjects(input.query ?? '', input.limit ?? 20, input.target))
        if (input.action === 'preview_management') return asToolResult({ error: '工程和库对象管理 Review 仍暂时关闭。' }, true)
        if (input.action === 'read_image' && context?.model && !context.model.input.includes('image')) {
          throw new Error('当前模型不支持图片输入。请在「设置 → 模型服务」为支持图片的模型启用「文本与图片」，或选择其他图片模型。')
        }
        signal?.throwIfAborted()
        if (input.action === 'get_target') {
          const context = await readSchematicTarget(input.target, signal)
          if (!context.target && !context.selectionRequired) throw new Error('当前嘉立创 EDA 没有可用的原理图页目标。')
          return asToolResult(context)
        }
        if (input.action === 'get_saved_revision') {
          if (!input.target) throw new Error('请明确指定保存版版本对应的工程 ID 和图页 ID。')
          const target = input.target
          return await queueEasyeda(async () => {
            if (activeReviewWrites) throw new Error('原理图正在写入，请在回读完成后重试。')
            const result = await withEasyedaSdkProject(target, async binding => {
              // This is a disk baseline for a guarded write, not a declaration
              // that the current canvas is identical to the saved file.
              const { bytes, revision } = await readBoundSavedSheet(target, binding, { write: true, signal })
              savedPageBodyRevision(bytes, target.sheetId)
              return { target, schematicUuid: binding.sheet.parentSchematicUuid, sheetName: binding.sheet.name, source: 'saved_file',
                sourceRevision: revision, scope: 'write_baseline' }
            })
            if (activeReviewWrites) throw new Error('读取期间有原理图写入，请重新获取保存版版本。')
            return asToolResult(result)
          })
        }
        if (input.action === 'get_context') {
          const snapshot = await readSnapshot(input.target, input.contextFields, false, input.preserveActiveSheet, true, signal)
          if ('selectionRequired' in snapshot) {
            if (snapshot.selectionRequired) return asToolResult(snapshot)
            throw new Error('当前嘉立创 EDA 没有可用的原理图页目标。')
          }
          if (!input.contextFields) {
            if (!activeReviewWrites && snapshotNetlist(snapshot).status === 'ok') pendingReadback.delete(targetKey(snapshot))
            return asToolResult(snapshot)
          }
          const { components, wires, obstacles, netlist, ...metadata } = snapshot
          const fields = { components, wires, obstacles, netlist }
          return asToolResult({ ...metadata, capturedFields: input.contextFields, ...Object.fromEntries(input.contextFields.map(field => [field, fields[field]])) })
        }
        const resolved = await resolveTargetOrSelection(input.target)
        if (resolved.selectionRequired) return asToolResult({ selectionRequired: true, context: resolved.context })
        const target = resolved.target
        if (!target) throw new Error('当前嘉立创 EDA 没有可用的原理图页目标。')
        if (input.action === 'read_image') {
          const sheet = await queueEasyeda(() => {
            signal?.throwIfAborted()
            return invokeEasyedaCli<ExportedSheet>(schematicImageScript(target, input.preserveActiveSheet), target, { verifiesProject: true, timeoutMs: 90_000, phase: 'render' })
          })
          signal?.throwIfAborted()
          return createSchematicImageResult(sheet, target, input.hotspot)
        }
        if (input.action === 'get_simulation_netlist') {
          const exported = await getSchematicSimulationNetlist(target, input.preserveActiveSheet)
          if (!input.netlistSummary) return asToolResult(exported)
          const { netlist, ...metadata } = exported
          return asToolResult({ ...metadata, bytes: Buffer.byteLength(netlist), lines: netlist.split(/\r?\n/).length, format: 'Ngspice' })
        }
        if (input.action === 'get_connectivity') return asToolResult(await getConnectivity(target, input.pins ?? [], input.preserveActiveSheet))
        if (input.action === 'compare_saved') {
          if (activeReviewWrites) throw new Error('原理图写入期间不能比较草稿，请稍后重试。')
          return await withEasyedaSdkProject(target, async binding => {
            const baseline = await readBoundSavedSheet(target, binding, { compare: true, signal })
            const source = await queueEasyeda(() => invokeEasyedaCli<string>(sheetScript(target, 'return await source();'), target, { verifiesProject: true }))
            const after = await readBoundSavedSheet(target, binding, { compare: true, signal })
            if (after.revision !== baseline.revision) throw new Error('比较期间已保存版本变化，请重新读取。')
            const changes = compareSavedSheetToCanvas(baseline.bytes, source, target.sheetId)
            return asToolResult({ target, savedRevision: baseline.revision, currentSource: 'canvas', changedRecords: changes.length,
              changes: changes.slice(0, 100), truncated: changes.length > 100,
              note: '结构化图元差异。画布导出可能省略内部 Device 库 ID，故不比较此字段；连通关系需独立网表。' })
          })
        }
        if (input.action === 'preview_edits') return previewEdits({ ...input, target }, signal)
        return asToolResult({ error: '未知的原理图操作。' }, true)
      } catch (error) {
        return asToolResult({ error: error instanceof Error ? error.message : '原理图操作失败。' }, true)
      }
    },
  }
}

async function previewEdits(input: Omit<SchematicRequest, 'action'> & { target: Target }, signal?: AbortSignal, apply = false, workspace?: string, mode?: DrawingMode) {
  try {
    const { target, operations } = input
    if (!operations?.length || operations.length > 50) throw new Error('请提供 1 到 50 个原理图操作。')
    signal?.throwIfAborted()
    const snapshot = await readSnapshot(target)
    signal?.throwIfAborted()
    if (snapshot.projectUuid !== target.projectUuid || snapshot.sheetId !== target.sheetId) throw new Error('读取到的原理图与目标不一致。')
    const { operations: normalized, changes, groupMoves } = createChanges(snapshot, operations as Operation[], input.grid)
    const review: Review = {
      reviewId: randomUUID(), requestId: randomUUID(), target,
      projectName: snapshot.projectName, sheetName: snapshot.sheetName, coordinateUnit: snapshot.coordinateUnit,
      baseHash: snapshot.hash, status: apply ? 'draft' : 'pendingReview', operations: normalized,
      expectedConnectivity: getExpectedConnectivity(snapshot, normalized, input.expectedConnectivity, groupMoves),
      grid: input.grid, baseNetMembership: netMembership(snapshot), changes, groupMoves, createdAt: new Date().toISOString(),
    }
    if (apply) {
      try {
        await applyReview(review, signal, workspace, mode)
      } catch (error) {
        if (review.status !== 'stale') review.status = review.status === 'applying' ? 'needsReconcile' : 'failed'
        review.result = { saved: false, error: error instanceof Error ? error.message : '原理图写入失败。', resultNeedsManualCheck: review.status === 'needsReconcile' }
        requestResults.set(review.requestId, review.result)
      }
      if (writeResults.size >= MAX_REVIEWS) writeResults.delete(writeResults.keys().next().value!)
      writeResults.set(review.reviewId, review)
      return asToolResult(review, review.status !== 'applied')
    }
    pruneReviews()
    reviews.set(review.reviewId, review)
    return asToolResult(review)
  } catch (error) {
    if (error instanceof GroupMovePreflightError) return asToolResult(error.details, true)
    return asToolResult({ error: error instanceof Error ? error.message : '原理图预检或写入失败。' }, true)
  }
}


