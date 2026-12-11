import { createHash, randomUUID } from 'node:crypto'
import { Type, type Static } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { invokeEasyedaCli } from './easyeda-cli.js'
import { createSchematicImageResult, schematicImageScript, type ExportedSheet } from './easyeda-schematic-image.js'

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
  x: number
  y: number
  rotation: number
  bounds?: Bounds
  pins: Pin[]
}
type Wire = { id: string; net: string; width: number | null; color: string | null; lineType: string | number | null; line: number[]; bounds: Bounds }
type Snapshot = { projectUuid: string; projectName: string; sheetId: string; sheetName: string; coordinateUnit: string; gridSpacing: number | null; components: Component[]; wires: Wire[]; obstacles: PrimitiveObstacle[]; netlist: string; hash: string }
type Endpoint = { componentId?: string; designator?: string; pinNumber?: string; x?: number; y?: number }
type Operation =
  | { type: 'placeComponent'; deviceUuid: string; libraryUuid: string; x: number; y: number; rotation?: number; tempId: string; addIntoBom?: boolean; addIntoPcb?: boolean }
  | { type: 'connect'; from: Endpoint; to: Endpoint; via?: Point[]; netName?: string; lineWidth?: number }
  | { type: 'placeNetSymbol'; kind: 'Power' | 'Ground' | 'AnalogGround' | 'ProtectGround' | 'Port'; netName: string; x: number; y: number; rotation?: number; direction?: 'IN' | 'OUT' | 'BI' }
  | { type: 'modifyObject'; objectType: 'component' | 'wire'; objectId: string; patch: Record<string, unknown> }
  | { type: 'removeObject'; objectType: 'component' | 'wire'; objectId: string }
type ManagedObjectType = 'board' | 'schematic' | 'page' | 'pcb' | 'device' | 'symbol' | 'footprint'
type ManagedOperation = { type: 'management'; action: 'create' | 'rename' | 'delete'; objectType: ManagedObjectType; objectId?: string; name?: string; newName?: string; boardName?: string; schematicUuid?: string; pcbUuid?: string; libraryUuid?: string; symbolUuid?: string; footprintUuid?: string; symbolLibraryUuid?: string; footprintLibraryUuid?: string; description?: string }
type ExpectedConnection = { from: { designator: string; pinNumber: string }; to: { designator: string; pinNumber: string } }
type PinIdentity = { designator: string; pinNumber: string }
type ExpectedConnectivity = { sameNet?: ExpectedConnection[]; separateNet?: ExpectedConnection[]; disconnected?: PinIdentity[]; netNames?: string[] }
type GridRule = { spacing: number; originX?: number; originY?: number }
type ReviewStatus = 'draft' | 'pendingReview' | 'approved' | 'rejected' | 'applying' | 'applied' | 'stale' | 'needsReconcile'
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
  baseNetMembership: Record<string, string[]>
  changes: ReviewChange[]
  createdAt: string
  result?: Record<string, unknown>
}

const endpointSchema = Type.Object({
  componentId: Type.Optional(Type.String()),
  designator: Type.Optional(Type.String()),
  pinNumber: Type.Optional(Type.String()),
  x: Type.Optional(Type.Number()),
  y: Type.Optional(Type.Number()),
})

const operationSchema = Type.Union([
  Type.Object({ type: Type.Literal('placeComponent'), deviceUuid: Type.String(), libraryUuid: Type.String(), x: Type.Number(), y: Type.Number(), rotation: Type.Optional(Type.Number()), tempId: Type.String(), addIntoBom: Type.Optional(Type.Boolean()), addIntoPcb: Type.Optional(Type.Boolean()) }),
  Type.Object({ type: Type.Literal('connect'), from: endpointSchema, to: endpointSchema, via: Type.Optional(Type.Array(Type.Object({ x: Type.Number(), y: Type.Number() }))), netName: Type.Optional(Type.String()), lineWidth: Type.Optional(Type.Number({ minimum: 1, maximum: 10 })) }),
  Type.Object({ type: Type.Literal('placeNetSymbol'), kind: Type.Union([Type.Literal('Power'), Type.Literal('Ground'), Type.Literal('AnalogGround'), Type.Literal('ProtectGround'), Type.Literal('Port')]), netName: Type.String(), x: Type.Number(), y: Type.Number(), rotation: Type.Optional(Type.Number()), direction: Type.Optional(Type.Union([Type.Literal('IN'), Type.Literal('OUT'), Type.Literal('BI')])) }),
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

const requestSchema = Type.Object({
  action: Type.Union([Type.Literal('read_image'), Type.Literal('get_context'), Type.Literal('list_objects'), Type.Literal('get_simulation_netlist'), Type.Literal('get_connectivity'), Type.Literal('search_devices'), Type.Literal('preview_edits'), Type.Literal('preview_management'), Type.Literal('list_reviews')]),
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
  managementOperations: Type.Optional(Type.Array(managedOperationSchema, { minItems: 1, maxItems: 20 })),
  query: Type.Optional(Type.String()),
  pins: Type.Optional(Type.Array(Type.Object({ designator: Type.String(), pinNumber: Type.String() }), { maxItems: 100 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  operations: Type.Optional(Type.Array(operationSchema, { minItems: 1, maxItems: 50 })),
  target: Type.Optional(Type.Object({ projectUuid: Type.String(), sheetId: Type.String() })),
  grid: Type.Optional(Type.Object({ spacing: Type.Number({ exclusiveMinimum: 0 }), originX: Type.Optional(Type.Number()), originY: Type.Optional(Type.Number()) })),
  expectedConnectivity: Type.Optional(Type.Object({
    sameNet: Type.Optional(Type.Array(Type.Object({ from: Type.Object({ designator: Type.String(), pinNumber: Type.String() }), to: Type.Object({ designator: Type.String(), pinNumber: Type.String() }) }))),
    separateNet: Type.Optional(Type.Array(Type.Object({ from: Type.Object({ designator: Type.String(), pinNumber: Type.String() }), to: Type.Object({ designator: Type.String(), pinNumber: Type.String() }) }))),
    disconnected: Type.Optional(Type.Array(Type.Object({ designator: Type.String(), pinNumber: Type.String() }))),
    netNames: Type.Optional(Type.Array(Type.String())),
  })),
})

type SchematicRequest = Static<typeof requestSchema>
const reviews = new Map<string, Review>()
const requestResults = new Map<string, Record<string, unknown>>()
const MAX_REVIEWS = 40
let bridgeQueue = Promise.resolve()

function asJsonLiteral(value: unknown) {
  return JSON.stringify(JSON.stringify(value))
}

async function executeOnEasyeda<T>(code: string, extensionRequest?: { method: string; params: unknown }): Promise<T> {
  const current = bridgeQueue.then(async () => {
    return await runEasyedaCode<T>(code, extensionRequest?.params)
  })
  bridgeQueue = current.then(() => undefined, () => undefined)
  return current
}

async function runEasyedaCode<T>(code: string, params: unknown): Promise<T> {
  const values = params && typeof params === 'object' ? params as Record<string, unknown> : undefined
  const nestedTarget = values?.target && typeof values.target === 'object' ? values.target as Record<string, unknown> : undefined
  const target = nestedTarget ?? values
  return await invokeEasyedaCli<T>(code, target)
}

function getOperationScript(action: string, input: unknown) {
  const encodedInput = asJsonLiteral(input)
  if (action === 'current-context') {
    return `const project=await eda.dmt_Project.getCurrentProjectInfo();if(!project?.uuid)throw new Error("嘉立创 EDA 当前没有打开工程。");const currentDocument=await eda.dmt_SelectControl.getCurrentDocumentInfo();const [boards,schematics,pages,pcbs,libraries]=await Promise.all([eda.dmt_Board.getAllBoardsInfo(),eda.dmt_Schematic.getAllSchematicsInfo(),eda.dmt_Schematic.getAllSchematicPagesInfo(),eda.dmt_Pcb.getAllPcbsInfo(),eda.lib_LibrariesList.getAllLibrariesList()]);const currentSchematic=await eda.dmt_Schematic.getCurrentSchematicInfo();const currentPage=await eda.dmt_Schematic.getCurrentSchematicPageInfo();const pageCandidates=(pages||[]).map(page=>({projectUuid:project.uuid,schematicUuid:page.parentSchematicUuid,sheetId:page.uuid,sheetName:page.name}));let target=null;let targetSource=null;if(currentPage&&currentDocument?.uuid===currentPage.uuid&&(!currentDocument.parentProjectUuid||currentDocument.parentProjectUuid===project.uuid)){target={projectUuid:project.uuid,sheetId:currentPage.uuid};targetSource="active-schematic-page"}else if(pageCandidates.length===1){target={projectUuid:project.uuid,sheetId:pageCandidates[0].sheetId};targetSource="single-page-fallback"}return {project:{uuid:project.uuid,friendlyName:project.friendlyName,name:project.name},currentDocument:currentDocument?{uuid:currentDocument.uuid,documentType:currentDocument.documentType,parentProjectUuid:currentDocument.parentProjectUuid,tabId:currentDocument.tabId}:null,currentBoard:await eda.dmt_Board.getCurrentBoardInfo(),currentSchematic:currentSchematic?{uuid:currentSchematic.uuid,name:currentSchematic.name}:null,currentPage:currentPage?{uuid:currentPage.uuid,name:currentPage.name,parentSchematicUuid:currentPage.parentSchematicUuid}:null,currentPcb:await eda.dmt_Pcb.getCurrentPcbInfo(),boards:boards||[],schematics:schematics||[],pages:pageCandidates,pcbs:pcbs||[],libraries:(libraries||[]).map(item=>({uuid:item.uuid,name:item.name,libraryType:item.libraryType,libraryUuid:item.libraryUuid})),projectLibraryUuid:await eda.lib_LibrariesList.getProjectLibraryUuid(),personalLibraryUuid:await eda.lib_LibrariesList.getPersonalLibraryUuid(),systemLibraryUuid:await eda.lib_LibrariesList.getSystemLibraryUuid(),favoriteLibraryUuid:await eda.lib_LibrariesList.getFavoriteLibraryUuid(),target,targetSource,selectionRequired:!target&&pageCandidates.length>0}`
  }
  if (action === 'list-objects') {
    return `const input=JSON.parse(${encodedInput});const context=await (async()=>{const project=await eda.dmt_Project.getCurrentProjectInfo();if(!project?.uuid)throw new Error("嘉立创 EDA 当前没有打开工程。");if(input.target?.projectUuid&&input.target.projectUuid!==project.uuid)throw new Error("当前嘉立创 EDA 工程与目标工程不一致。");const [boards,schematics,pages,pcbs]=await Promise.all([eda.dmt_Board.getAllBoardsInfo(),eda.dmt_Schematic.getAllSchematicsInfo(),eda.dmt_Schematic.getAllSchematicPagesInfo(),eda.dmt_Pcb.getAllPcbsInfo()]);const libraries=await eda.lib_LibrariesList.getAllLibrariesList();return {project,boards,schematics,pages,pcbs,libraries}})();const libraryUuids=[...new Set([await eda.lib_LibrariesList.getProjectLibraryUuid(),await eda.lib_LibrariesList.getPersonalLibraryUuid(),await eda.lib_LibrariesList.getSystemLibraryUuid(),await eda.lib_LibrariesList.getFavoriteLibraryUuid()].filter(Boolean))];const libraryResults=[];for(const libraryUuid of libraryUuids){const [devices,symbols,footprints]=await Promise.all([eda.lib_Device.search(input.query||"",libraryUuid,undefined,undefined,input.limit,1).catch(()=>[]),eda.lib_Symbol.search(input.query||"",libraryUuid,undefined,undefined,input.limit,1).catch(()=>[]),eda.lib_Footprint.search(input.query||"",libraryUuid,undefined,input.limit,1).catch(()=>[])]);libraryResults.push({libraryUuid,devices:(devices||[]).map(item=>({id:item.uuid,libraryUuid:item.libraryUuid,name:item.name,symbolUuid:item.symbolUuid,footprintUuid:item.footprintUuid})),symbols:(symbols||[]).map(item=>({id:item.uuid,libraryUuid:item.libraryUuid,name:item.name})),footprints:(footprints||[]).map(item=>({id:item.uuid,libraryUuid:item.libraryUuid,name:item.name}))})}return {...context,libraryResults}`
  }
  if (action === 'management') {
    return `const input=JSON.parse(${encodedInput});const op=input.operation;const project=await eda.dmt_Project.getCurrentProjectInfo();if(!project?.uuid)throw new Error("当前没有打开的嘉立创 EDA 工程。");if(input.projectUuid&&input.projectUuid!==project.uuid)throw new Error("当前嘉立创 EDA 工程与管理 Review 目标不一致。");let id;let name=op.name||op.objectId||"";if(op.objectType==="board"){const boards=await eda.dmt_Board.getAllBoardsInfo();const board=boards.find(item=>item.name===op.objectId||item.uuid===op.objectId);if(op.action!=="create"&&!board)throw new Error("找不到目标 Board。");if(op.action==="create")id=await eda.dmt_Board.createBoard(op.schematicUuid,op.pcbUuid);else if(op.action==="rename"){if(!op.newName)throw new Error("重命名 Board 必须提供新名称。");if(await eda.dmt_Board.modifyBoardName(board.name,op.newName))id=op.newName}else if(await eda.dmt_Board.deleteBoard(board.name))id=board.name}else if(op.objectType==="schematic"){if(op.action==="create")id=await eda.dmt_Schematic.createSchematic(op.boardName);else if(op.action==="rename"){if(await eda.dmt_Schematic.modifySchematicName(op.objectId,op.newName))id=op.objectId}else if(await eda.dmt_Schematic.deleteSchematic(op.objectId))id=op.objectId}else if(op.objectType==="page"){if(op.action==="create")id=await eda.dmt_Schematic.createSchematicPage(op.schematicUuid);else if(op.action==="rename"){if(await eda.dmt_Schematic.modifySchematicPageName(op.objectId,op.newName))id=op.objectId}else if(await eda.dmt_Schematic.deleteSchematicPage(op.objectId))id=op.objectId}else if(op.objectType==="pcb"){if(op.action==="create")id=await eda.dmt_Pcb.createPcb(op.boardName);else if(op.action==="rename"){if(await eda.dmt_Pcb.modifyPcbName(op.objectId,op.newName))id=op.objectId}else if(await eda.dmt_Pcb.deletePcb(op.objectId))id=op.objectId}else{const libraryUuid=op.libraryUuid||await eda.lib_LibrariesList.getProjectLibraryUuid();if(!libraryUuid)throw new Error("无法确定目标器件库 ID。");const api=op.objectType==="device"?eda.lib_Device:op.objectType==="symbol"?eda.lib_Symbol:eda.lib_Footprint;if(op.action==="create"){if(op.objectType==="device")id=await eda.lib_Device.create(libraryUuid,op.name,undefined,{symbol:op.symbolUuid&&op.symbolLibraryUuid?{uuid:op.symbolUuid,libraryUuid:op.symbolLibraryUuid}:undefined,footprint:op.footprintUuid&&op.footprintLibraryUuid?{uuid:op.footprintUuid,libraryUuid:op.footprintLibraryUuid}:undefined},op.description);else if(op.objectType==="symbol")id=await eda.lib_Symbol.create(libraryUuid,op.name,undefined,undefined,op.description);else id=await eda.lib_Footprint.create(libraryUuid,op.name,undefined,op.description)}else{const current=await api.get(op.objectId,libraryUuid);if(!current)throw new Error("找不到目标库对象。");name=current.name;if(op.action==="rename"){if(await api.modify(op.objectId,libraryUuid,op.newName))id=op.objectId}else if(await api.delete(op.objectId,libraryUuid))id=op.objectId}}if(!id)throw new Error("嘉立创 EDA 未能完成工程对象管理操作。");await eda.dmt_Project.waitForReady(project.uuid);return {action:op.action,objectType:op.objectType,id,name:op.action==="rename"?op.newName:name,projectUuid:project.uuid}`
  }
  if (action === 'simulation-netlist') {
    return `const input=JSON.parse(${encodedInput});const project=await eda.dmt_Project.getCurrentProjectInfo();if(project?.uuid!==input.projectUuid)throw new Error("当前嘉立创EDA工程与目标工程不一致。");const pages=await eda.dmt_Schematic.getAllSchematicPagesInfo();const page=pages.find(item=>item.uuid===input.sheetId);if(!page)throw new Error("目标原理图页不存在。");const tabId=await eda.dmt_EditorControl.openDocument(input.sheetId);if(!tabId)throw new Error("无法打开目标原理图页。");await new Promise(resolve=>setTimeout(resolve,250));const file=await eda.sch_ManufactureData.getSimulationNetlistFile("Boardx-simulation.cir","Ngspice");if(!file)throw new Error("嘉立创 EDA 未能导出 ngspice 仿真网表。");return {projectUuid:project.uuid,projectName:project.friendlyName||project.name||"",sheetId:page.uuid,sheetName:page.name,netlist:await file.text()}`
  }
  if (action === 'context') {
    return `const input=JSON.parse(${encodedInput});const project=await eda.dmt_Project.getCurrentProjectInfo();if(project?.uuid!==input.projectUuid)throw new Error("当前嘉立创EDA工程与目标工程不一致。");const pages=await eda.dmt_Schematic.getAllSchematicPagesInfo();const page=pages.find(item=>item.uuid===input.sheetId);if(!page)throw new Error("目标原理图页不存在。");const tabId=await eda.dmt_EditorControl.openDocument(input.sheetId);if(!tabId)throw new Error("无法打开目标原理图页。");await new Promise(resolve=>setTimeout(resolve,250));const rawComponents=await eda.sch_PrimitiveComponent.getAll();const components=[];for(const component of rawComponents||[]){const id=component.getState_PrimitiveId();const pins=await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id);let bounds;try{bounds=await eda.sch_Primitive.getPrimitivesBBox([id])}catch{}components.push({id,componentType:component.getState_ComponentType(),uniqueId:component.getState_UniqueId()||"",designator:component.getState_Designator()||"",name:component.getState_Name()||"",x:component.getState_X(),y:component.getState_Y(),rotation:component.getState_Rotation(),bounds,pins:(pins||[]).map(pin=>({number:pin.getState_PinNumber(),name:pin.getState_PinName(),x:pin.getState_X(),y:pin.getState_Y(),rotation:pin.getState_Rotation()}))})}const rawWires=await eda.sch_PrimitiveWire.getAll();const wires=(rawWires||[]).map(wire=>({id:wire.getState_PrimitiveId(),net:wire.getState_Net()||"",width:wire.getState_LineWidth(),color:wire.getState_Color(),lineType:wire.getState_LineType(),line:wire.getState_Line()}));const obstacles=[];for(const [type,api] of [["rectangle",eda.sch_PrimitiveRectangle],["circle",eda.sch_PrimitiveCircle],["polygon",eda.sch_PrimitivePolygon],["arc",eda.sch_PrimitiveArc],["text",eda.sch_PrimitiveText]]){try{if(typeof api?.getAllPrimitiveId!=="function")continue;const ids=await api.getAllPrimitiveId();for(const id of ids||[]){const bounds=await eda.sch_Primitive.getPrimitivesBBox([id]);if(bounds)obstacles.push({id,type,bounds})}}catch{}}const netlistFile=await eda.sch_ManufactureData.getNetlistFile("Boardx-review","Protel2");const netlist=netlistFile?await netlistFile.text():"";return {projectUuid:project.uuid,projectName:project.friendlyName||project.name||"",sheetId:page.uuid,sheetName:page.name,coordinateUnit:"10mil",gridSpacing:null,components,wires,obstacles,netlist}`
  }
  if (action === 'search') {
    return `const input=JSON.parse(${encodedInput});const items=await eda.lib_Device.search(input.query,undefined,undefined,undefined,input.limit,1);return (items||[]).map(item=>({uuid:item.uuid,libraryUuid:item.libraryUuid,name:item.name,symbolName:item.symbolName,symbolUuid:item.symbolUuid,footprintName:item.footprintName,footprintUuid:item.footprintUuid,manufacturer:item.manufacturer,manufacturerId:item.manufacturerId,supplier:item.supplier,supplierId:item.supplierId,description:item.description}))`
  }
  throw new Error('未知的嘉立创 EDA 操作。')
}

function normalizeLine(line: number[] | number[][]): number[] {
  if (Array.isArray(line[0])) return (line as number[][]).flat()
  return line as number[]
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

async function readSnapshot(target: Target): Promise<Snapshot> {
  const raw = await executeOnEasyeda<{
    projectUuid: string
    projectName: string
    sheetId: string
    sheetName: string
    coordinateUnit: string
    gridSpacing: number | null
    components: Component[]
    wires: Array<Omit<Wire, 'line' | 'bounds'> & { line: number[] | number[][] }>
    obstacles: PrimitiveObstacle[]
    netlist: string
  }>(getOperationScript('context', target), { method: 'getContext', params: target })
  const components = raw.components.map(component => ({ ...component, pins: [...component.pins].sort((a, b) => a.number.localeCompare(b.number)) })).sort((a, b) => a.id.localeCompare(b.id))
  const wires = raw.wires.map(wire => {
    const line = normalizeLine(wire.line)
    return { ...wire, line, bounds: boundsFromLine(line) }
  }).sort((a, b) => a.id.localeCompare(b.id))
  const obstacles = raw.obstacles.sort((a, b) => a.id.localeCompare(b.id))
  const snapshotWithoutHash = { ...raw, components, wires, obstacles }
  return { ...snapshotWithoutHash, hash: getSnapshotHash(snapshotWithoutHash) }
}

async function readCurrentContext() {
  return await executeOnEasyeda<Record<string, unknown>>(getOperationScript('current-context', {}), { method: 'getCurrentContext', params: {} })
}

async function resolveSchematicTarget(inputTarget?: Target) {
  if (inputTarget) return { target: inputTarget }
  const context = await readCurrentContext()
  if (context.target && typeof context.target === 'object') return { target: context.target as Target, context }
  return { context, selectionRequired: true }
}

async function readManagedObjects(query = '', limit = 20, target?: { projectUuid: string; sheetId?: string }) {
  const safeLimit = Math.min(50, Math.max(1, Math.floor(limit)))
  return await executeOnEasyeda<Record<string, unknown>>(getOperationScript('list-objects', { query, limit: safeLimit }), { method: 'listObjects', params: { query, limit: safeLimit, target } })
}

async function resolveTargetOrSelection(target?: Target) {
  if (target) return { target }
  const context = await readCurrentContext()
  if (context.target && typeof context.target === 'object') return { target: context.target as Target, context }
  return { context, selectionRequired: context.selectionRequired === true }
}

export async function getSchematicSimulationNetlist(target: Target) {
  const exported = await executeOnEasyeda<{
    projectUuid: string
    projectName: string
    sheetId: string
    sheetName: string
    netlist: string
  }>(getOperationScript('simulation-netlist', target), { method: 'getSimulationNetlist', params: target })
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

function wireContainsPoint(line: number[], point: Point) {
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
  const component = snapshot.components.find(item => item.componentType === 'part' && (item.id === endpoint.componentId || item.designator === endpoint.designator))
  return component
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
  const intendedNet = operation.netName || getPinNetForEndpoint(snapshot, operation.from) || getPinNetForEndpoint(snapshot, operation.to)
  const crossesOtherNet = snapshot.wires.filter(wire => segmentsIntersect(line, wire.line) && (!intendedNet || !wire.net || wire.net !== intendedNet))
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

function createChanges(snapshot: Snapshot, operations: Operation[], grid?: GridRule) {
  const tempIds = new Set<string>()
  const changes: ReviewChange[] = []
  const normalizedOperations: Operation[] = []
  for (const operation of operations) {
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
      changes.push({ operation, label: `新增器件 ${operation.tempId}`, bounds, afterBounds: bounds, newValue: { x: operation.x, y: operation.y, rotation: operation.rotation ?? 0 }, warnings })
      normalizedOperations.push(operation)
    } else if (operation.type === 'connect') {
      const route = buildRoute(snapshot, operation, grid)
      const bounds = boundsFromLine(route)
      changes.push({ operation, label: '新增导线', bounds, afterBounds: bounds, route, newValue: { lineWidth: operation.lineWidth ?? null, netName: operation.netName ?? '' } })
      normalizedOperations.push(operation)
    } else if (operation.type === 'placeNetSymbol') {
      const bounds = makeBounds(operation.x, operation.y, 25)
      changes.push({ operation, label: `新增网络符号 ${operation.netName}`, bounds, afterBounds: bounds, newValue: { kind: operation.kind, netName: operation.netName } })
      normalizedOperations.push(operation)
    } else {
      const object = findObject(snapshot, operation)
      if (operation.type === 'removeObject') {
        const bounds = object.bounds ?? makeBounds((object as Component).x, (object as Component).y)
        const component = operation.objectType === 'component' ? object as Component : undefined
        const connectedWireIds = component?.pins.length ? snapshot.wires.filter(wire => component.pins.some(pin => wireContainsPoint(wire.line, pin))).map(wire => wire.id) : []
        changes.push({ operation, label: `删除${operation.objectType === 'wire' ? '导线' : '器件'} ${operation.objectId}`, bounds, beforeBounds: bounds, beforeRoute: operation.objectType === 'wire' ? (object as Wire).line : undefined, oldValue: object, warnings: connectedWireIds.length ? [`器件删除后，${connectedWireIds.length} 条现有导线不会自动删除或重连。`] : undefined })
        normalizedOperations.push(operation)
      } else if (operation.objectType === 'wire') {
        const wire = object as Wire
        const allowedFields = new Set(['line', 'net', 'color', 'lineWidth', 'lineType'])
        const unknownFields = Object.keys(operation.patch).filter(field => !allowedFields.has(field))
        if (unknownFields.length) throw new Error(`不支持修改导线字段：${unknownFields.join(', ')}。`)
        if ('lineWidth' in operation.patch && (typeof operation.patch.lineWidth !== 'number' || operation.patch.lineWidth < 1 || operation.patch.lineWidth > 10)) throw new Error('导线线宽范围为 1 到 10。')
        const nextLine = Array.isArray(operation.patch.line) ? operation.patch.line as number[] : wire.line
        validateLineShape(nextLine, grid)
        const endpointPoints = [
          { x: nextLine[0], y: nextLine[1] },
          { x: nextLine[nextLine.length - 2], y: nextLine[nextLine.length - 1] },
        ]
        const endpointComponents = new Set(snapshot.components.filter(component => component.componentType === 'part' && component.pins.some(pin => endpointPoints.some(point => point.x === pin.x && point.y === pin.y))).map(component => component.id))
        const componentConflicts = snapshot.components.filter(component => component.componentType === 'part' && component.bounds && !endpointComponents.has(component.id) && lineHitsBounds(nextLine, component.bounds))
        const obstacleConflicts = snapshot.obstacles.filter(obstacle => lineHitsBounds(nextLine, obstacle.bounds))
        const wireConflicts = snapshot.wires.filter(existing => existing.id !== wire.id && segmentsIntersect(nextLine, existing.line) && (!wire.net || !existing.net || wire.net !== existing.net))
        if (componentConflicts.length) throw new Error(`修改后的导线穿过器件：${componentConflicts.map(component => component.designator || component.id).join(', ')}。`)
        if (obstacleConflicts.length) throw new Error(`修改后的导线穿过图面障碍：${obstacleConflicts.map(item => item.type).join(', ')}。`)
        if (wireConflicts.length) throw new Error(`修改后的导线与其他网络相交：${wireConflicts.map(item => item.net || '未命名网络').join(', ')}。`)
        const nextBounds = boundsFromLine(nextLine)
        changes.push({ operation, label: `修改导线 ${operation.objectId}`, bounds: { minX: Math.min(wire.bounds.minX, nextBounds.minX), minY: Math.min(wire.bounds.minY, nextBounds.minY), maxX: Math.max(wire.bounds.maxX, nextBounds.maxX), maxY: Math.max(wire.bounds.maxY, nextBounds.maxY) }, beforeBounds: wire.bounds, afterBounds: nextBounds, beforeRoute: wire.line, route: nextLine, oldValue: { lineWidth: wire.width, line: wire.line, netName: wire.net }, newValue: operation.patch })
        normalizedOperations.push(operation)
      } else {
        const component = object as Component
        const allowedFields = new Set(['x', 'y', 'rotation', 'designator', 'name', 'uniqueId'])
        const unknownFields = Object.keys(operation.patch).filter(field => !allowedFields.has(field))
        if (unknownFields.length) throw new Error(`不支持修改器件字段：${unknownFields.join(', ')}。`)
        const movesComponent = 'x' in operation.patch || 'y' in operation.patch || 'rotation' in operation.patch
        if (movesComponent && snapshot.wires.some(wire => component.pins.some(pin => wireContainsPoint(wire.line, pin)))) throw new Error(`器件 ${component.designator || component.id} 已连接导线。嘉立创 EDA 移动器件后旧导线不会跟随，请先安排拆线和重新连接的操作。`)
        const newX = typeof operation.patch.x === 'number' ? operation.patch.x : component.x
        const newY = typeof operation.patch.y === 'number' ? operation.patch.y : component.y
        const bounds = component.bounds ?? makeBounds(component.x, component.y)
        const movedBounds = { minX: bounds.minX + newX - component.x, minY: bounds.minY + newY - component.y, maxX: bounds.maxX + newX - component.x, maxY: bounds.maxY + newY - component.y }
        changes.push({ operation, label: `修改器件 ${component.designator || component.id}`, bounds: { minX: Math.min(bounds.minX, movedBounds.minX), minY: Math.min(bounds.minY, movedBounds.minY), maxX: Math.max(bounds.maxX, movedBounds.maxX), maxY: Math.max(bounds.maxY, movedBounds.maxY) }, beforeBounds: bounds, afterBounds: movedBounds, oldValue: { x: component.x, y: component.y, rotation: component.rotation }, newValue: operation.patch })
        normalizedOperations.push(operation)
      }
    }
  }
  return { operations: normalizedOperations, changes }
}

function getEndpointToken(value: { designator: string; pinNumber: string }) {
  return `${value.designator.toLocaleUpperCase()}\u0000${value.pinNumber.toLocaleUpperCase()}`
}

function parseNetlistNets(netlist: string) {
  const nets = new Map<string, Set<string>>()
  const expressions = [...netlist.matchAll(/\(net\b[\s\S]*?(?=\n\s*\(net\b|\n\s*\)\s*$)/gi)]
  for (const [index, match] of expressions.entries()) {
    const block = match[0]
    const name = block.match(/\(name\s+["']?([^\s"')]+)/i)?.[1] ?? `net-${index}`
    const nodes = new Set<string>()
    for (const node of block.matchAll(/\(node\b[\s\S]*?\(ref\s+["']?([^\s"')]+)["']?\)[\s\S]*?\(pin\s+["']?([^\s"')]+)["']?\)[\s\S]*?\)/gi)) {
      nodes.add(getEndpointToken({ designator: node[1], pinNumber: node[2] }))
    }
    if (nodes.size) nets.set(name, nodes)
  }
  if (nets.size) return nets
  const lines = netlist.split(/\r?\n/)
  let current = ''
  for (const line of lines) {
    const header = line.match(/^[\s({]*NET\s+["']?([^\s"']+)|^\s*\*SIGNAL\*\s+([^\s]+)/i)
    if (header) {
      current = header[1] ?? header[2]
      if (!nets.has(current)) nets.set(current, new Set())
      continue
    }
    if (!current) continue
    const nodes = line.matchAll(/(?:\(([A-Za-z0-9_.$-]+)-([A-Za-z0-9_.$-]+)\)|\b([A-Za-z][A-Za-z0-9_.$-]*)[-:]([0-9A-Za-z_.$-]+)\b)/g)
    const target = nets.get(current)!
    for (const node of nodes) target.add(getEndpointToken({ designator: node[1] ?? node[3], pinNumber: node[2] ?? node[4] }))
  }
  return nets
}

function netMembership(netlist: string) {
  const nets = parseNetlistNets(netlist)
  return Object.fromEntries([...nets].map(([name, nodes]) => [name, [...nodes].sort()]))
}

function netlistDiff(before: Record<string, string[]>, after: Record<string, string[]>) {
  const beforeNames = new Set(Object.keys(before))
  const afterNames = new Set(Object.keys(after))
  const addedNets = [...afterNames].filter(name => !beforeNames.has(name))
  const removedNets = [...beforeNames].filter(name => !afterNames.has(name))
  const changedNets = [...beforeNames].filter(name => afterNames.has(name) && JSON.stringify(before[name]) !== JSON.stringify(after[name])).map(name => ({ name, before: before[name], after: after[name] }))
  return { addedNets, removedNets, changedNets }
}

function verifyConnectivity(snapshot: Snapshot, expected: ExpectedConnectivity, required: boolean) {
  const nets = parseNetlistNets(snapshot.netlist)
  const memberships = new Map<string, string[]>()
  for (const [name, nodes] of nets) for (const node of nodes) memberships.set(node, [...(memberships.get(node) ?? []), name])
  const verify = (pairs: ExpectedConnection[] = [], same: boolean) => pairs.map(pair => {
    const from = getEndpointToken(pair.from)
    const to = getEndpointToken(pair.to)
    const fromNets = memberships.get(from) ?? []
    const toNets = memberships.get(to) ?? []
    const hasEvidence = fromNets.length > 0 && toNets.length > 0
    const matched = fromNets.some(name => toNets.includes(name))
    return { from: pair.from, to: pair.to, verified: hasEvidence && (same ? matched : !matched), status: !hasEvidence ? 'unavailable' : (same ? matched : !matched) ? 'passed' : 'failed', fromNets, toNets }
  })
  const sameNet = verify(expected.sameNet, true)
  const separateNet = verify(expected.separateNet, false)
  const disconnected = (expected.disconnected ?? []).map(pin => {
    const nets = memberships.get(getEndpointToken(pin)) ?? []
    return { pin, verified: nets.length === 0, status: nets.length === 0 ? 'passed' : 'failed', nets }
  })
  const namedNets = (expected.netNames ?? []).map(name => ({ netName: name, verified: nets.has(name), status: nets.has(name) ? 'passed' : 'failed' }))
  const checks = [...sameNet, ...separateNet, ...disconnected, ...namedNets]
  const status = checks.some(check => check.status === 'failed') ? 'failed' : checks.some(check => check.status === 'unavailable') ? 'unavailable' : checks.length ? 'passed' : required ? 'unavailable' : 'notRequired'
  return { status, sameNet, separateNet, disconnected, namedNets }
}

function requiresConnectivityCheck(operations: Operation[]) {
  return operations.some(operation => operation.type === 'connect'
    || operation.type === 'placeNetSymbol'
    || operation.type === 'removeObject'
    || operation.type === 'modifyObject' && operation.objectType === 'wire' && ('line' in operation.patch || 'net' in operation.patch))
}

function getExpectedConnectivity(snapshot: Snapshot, operations: Operation[], requested: ExpectedConnectivity = {}): ExpectedConnectivity {
  const sameNet = [...(requested.sameNet ?? [])]
  const disconnected = [...(requested.disconnected ?? [])]
  const netNames = [...(requested.netNames ?? [])]
  for (const operation of operations) {
    if (operation.type === 'placeNetSymbol' && !netNames.includes(operation.netName)) netNames.push(operation.netName)
    if (operation.type === 'removeObject' && operation.objectType === 'component') {
      const component = snapshot.components.find(item => item.id === operation.objectId)
      for (const pin of component?.pins ?? []) {
        if (component?.designator) disconnected.push({ designator: component.designator, pinNumber: pin.number })
      }
    }
    if (operation.type !== 'connect' || !operation.from.pinNumber || !operation.to.pinNumber) continue
    const from = findComponent(snapshot, operation.from)
    const to = findComponent(snapshot, operation.to)
    if (!from || !to) continue
    const duplicate = sameNet.some(pair => pair.from.designator === from.designator && pair.from.pinNumber === operation.from.pinNumber && pair.to.designator === to.designator && pair.to.pinNumber === operation.to.pinNumber)
    if (!duplicate) sameNet.push({ from: { designator: from.designator, pinNumber: operation.from.pinNumber }, to: { designator: to.designator, pinNumber: operation.to.pinNumber } })
  }
  return { ...requested, sameNet, disconnected, netNames }
}

function getPinNetForEndpoint(snapshot: Snapshot, endpoint: Endpoint) {
  const component = findComponent(snapshot, endpoint)
  const pin = component?.pins.find(item => item.number === endpoint.pinNumber)
  if (!component || !pin) return undefined
  const nets = parseNetlistNets(snapshot.netlist)
  const token = getEndpointToken({ designator: component.designator, pinNumber: pin.number })
  for (const [name, members] of nets) if (members.has(token)) return name
  return undefined
}

function getConnectivity(snapshot: Snapshot, pins: Array<{ designator: string; pinNumber: string }>) {
  const nets = parseNetlistNets(snapshot.netlist)
  const membership = new Map<string, string[]>()
  for (const [name, nodes] of nets) for (const node of nodes) membership.set(node, [...(membership.get(node) ?? []), name])
  const results = pins.map(pin => ({
    ...pin,
    nets: membership.get(getEndpointToken(pin)) ?? [],
    pinExists: snapshot.components.some(component => component.designator === pin.designator && component.pins.some(item => item.number === pin.pinNumber)),
  }))
  return { sheetId: snapshot.sheetId, sheetName: snapshot.sheetName, netlistAvailable: Boolean(snapshot.netlist.trim()), pins: results }
}

function makeApplyScript(operation: Operation, target: Target, line?: number[], resolvedNet?: string) {
  const input = { operation, target, line, resolvedNet }
  const encoded = asJsonLiteral(input)
  return `const input=JSON.parse(${encoded});const current=await eda.dmt_Project.getCurrentProjectInfo();if(current?.uuid!==input.target.projectUuid)throw new Error("当前嘉立创EDA工程与目标工程不一致。");const pages=await eda.dmt_Schematic.getAllSchematicPagesInfo();if(!pages.some(item=>item.uuid===input.target.sheetId))throw new Error("目标原理图页不存在。");const tabId=await eda.dmt_EditorControl.openDocument(input.target.sheetId);if(!tabId)throw new Error("无法打开目标原理图页。");const op=input.operation;if(op.type==="placeComponent"){const device=await eda.lib_Device.get(op.deviceUuid,op.libraryUuid);if(!device)throw new Error("器件库中找不到选定器件。");const component=await eda.sch_PrimitiveComponent.create(device,op.x,op.y,undefined,op.rotation||0,false,op.addIntoBom!==false,op.addIntoPcb!==false);if(!component)throw new Error("嘉立创EDA未能放置器件。");return {id:component.getState_PrimitiveId(),designator:component.getState_Designator(),tempId:op.tempId}}if(op.type==="connect"){const wire=await eda.sch_PrimitiveWire.create(input.line,input.resolvedNet||op.netName||undefined,null,op.lineWidth??null,null);if(!wire)throw new Error("嘉立创EDA未能创建导线。");return {id:wire.getState_PrimitiveId(),net:wire.getState_Net(),line:wire.getState_Line(),lineWidth:wire.getState_LineWidth()}}if(op.type==="placeNetSymbol"){let symbol;if(op.kind==="Port")symbol=await eda.sch_PrimitiveComponent.createNetPort(op.direction||"BI",op.netName,op.x,op.y,op.rotation||0,false);else symbol=await eda.sch_PrimitiveComponent.createNetFlag(op.kind,op.netName,op.x,op.y,op.rotation||0,false);if(!symbol)throw new Error("嘉立创EDA未能创建网络符号。");const anchor=await eda.sch_PrimitiveWire.create([op.x,op.y,op.x,op.y],op.netName);if(!anchor)throw new Error("网络符号已创建，但锚点导线未创建。");return {id:symbol.getState_PrimitiveId(),anchorId:anchor.getState_PrimitiveId(),net:op.netName}}if(op.type==="removeObject"){const removed=op.objectType==="wire"?await eda.sch_PrimitiveWire.delete(op.objectId):await eda.sch_PrimitiveComponent.delete(op.objectId);if(!removed)throw new Error("嘉立创EDA未能删除图元。");return {id:op.objectId,removed:true}}if(op.type==="modifyObject"){const modified=op.objectType==="wire"?await eda.sch_PrimitiveWire.modify(op.objectId,op.patch):await eda.sch_PrimitiveComponent.modify(op.objectId,op.patch);if(!modified)throw new Error("嘉立创EDA未能修改图元。");return {id:op.objectId,modified:true}}throw new Error("不支持的操作类型。")`
}

function resolveOperations(snapshot: Snapshot, operations: Operation[], grid?: GridRule) {
  return operations.map(operation => {
    if (operation.type !== 'connect') return { operation }
    const line = buildRoute(snapshot, operation, grid)
    const resolvedNet = operation.netName || getPinNetForEndpoint(snapshot, operation.from) || getPinNetForEndpoint(snapshot, operation.to)
    return { operation, line, resolvedNet }
  })
}

function verifyAppliedOperations(operations: Operation[], applied: Array<Record<string, unknown>>, snapshot: Snapshot) {
  return operations.map((operation, index) => {
    const result = applied.find(item => item.index === index)
    const id = typeof result?.id === 'string' ? result.id : ''
    let verified = false
    let details: Record<string, unknown> = { operation: operation.type, id }
    if (operation.type === 'placeComponent') {
      const component = snapshot.components.find(item => item.id === id)
      verified = Boolean(component)
      details = { ...details, found: verified, designator: component?.designator }
    } else if (operation.type === 'connect') {
      const wire = snapshot.wires.find(item => item.id === id)
      verified = Boolean(wire && (operation.lineWidth === undefined || wire.width === operation.lineWidth))
      details = { ...details, found: Boolean(wire), lineWidth: wire?.width, expectedLineWidth: operation.lineWidth ?? null, net: wire?.net, line: wire?.line }
    } else if (operation.type === 'placeNetSymbol') {
      const symbol = snapshot.components.find(item => item.id === id)
      const anchorId = typeof result?.anchorId === 'string' ? result.anchorId : ''
      const anchor = snapshot.wires.find(item => item.id === anchorId)
      verified = Boolean(symbol && anchor && anchor.net === operation.netName)
      details = { ...details, found: Boolean(symbol), anchorFound: Boolean(anchor), anchorNet: anchor?.net }
    } else if (operation.type === 'removeObject') {
      const objects = operation.objectType === 'wire' ? snapshot.wires : snapshot.components
      verified = !objects.some(item => item.id === operation.objectId)
      details = { ...details, removed: verified }
    } else if (operation.objectType === 'wire') {
      const wire = snapshot.wires.find(item => item.id === operation.objectId)
      const matches = wire ? Object.entries(operation.patch).every(([key, value]) => {
        if (key === 'lineWidth') return wire.width === value
        if (key === 'line') return JSON.stringify(wire.line) === JSON.stringify(value)
        if (key === 'net') return wire.net === value
        if (key === 'color') return wire.color === value
        if (key === 'lineType') return String(wire.lineType) === String(value)
        return false
      }) : false
      verified = matches
      details = { ...details, found: Boolean(wire), actual: wire ? { lineWidth: wire.width, line: wire.line, net: wire.net, color: wire.color, lineType: wire.lineType } : undefined, requested: operation.patch }
    } else {
      const component = snapshot.components.find(item => item.id === operation.objectId)
      const matches = component ? Object.entries(operation.patch).every(([key, value]) => {
        if (key === 'x') return component.x === value
        if (key === 'y') return component.y === value
        if (key === 'rotation') return component.rotation === value
        if (key === 'designator') return component.designator === value
        if (key === 'name') return component.name === value
        if (key === 'uniqueId') return component.uniqueId === value
        return false
      }) : false
      verified = matches
      details = { ...details, found: Boolean(component), actual: component ? { x: component.x, y: component.y, rotation: component.rotation, designator: component.designator, name: component.name, uniqueId: component.uniqueId } : undefined, requested: operation.patch }
    }
    return { index, verified, status: verified ? 'passed' : 'failed', ...details }
  })
}

function pruneReviews() {
  if (reviews.size < MAX_REVIEWS) return
  for (const [id, review] of reviews) {
    if (review.status === 'applied' || review.status === 'rejected' || review.status === 'stale') reviews.delete(id)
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
  const review = reviews.get(reviewId)
  if (!review) throw new Error('找不到这条原理图 Review。')
  if (review.status !== 'pendingReview') throw new Error(`此 Review 当前状态为 ${review.status}，无法继续处理。`)
  if (decision === 'reject') {
    review.status = 'rejected'
    return review
  }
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
  review.status = 'approved'
  const target = review.target
  if (!target) {
    review.status = 'pendingReview'
    throw new Error('原理图 Review 缺少目标图页。请重新创建预览。')
  }
  let snapshot: Snapshot
  try {
    snapshot = await readSnapshot(target)
  } catch (error) {
    review.status = 'pendingReview'
    throw error
  }
  if (snapshot.hash !== review.baseHash) {
    review.status = 'stale'
    throw new Error('原理图在 Review 后发生变化。请刷新上下文并重新预览。')
  }
  const resolved = resolveOperations(snapshot, review.operations, review.grid)
  const applied: Array<Record<string, unknown>> = []
  const failures: Array<{ index: number; error: string }> = []
  const temporaryIds: Record<string, string> = {}
  review.status = 'applying'
  for (const [index, item] of resolved.entries()) {
    try {
      const result = await executeOnEasyeda<Record<string, unknown>>(
        makeApplyScript(item.operation, target, item.line, item.resolvedNet),
        { method: 'applyOperation', params: { target, operation: item.operation, line: item.line, resolvedNet: item.resolvedNet } },
      )
      if (typeof result.tempId === 'string' && typeof result.id === 'string') temporaryIds[result.tempId] = result.id
      applied.push({ index, operation: item.operation.type, ...result })
    } catch (error) {
      failures.push({ index, error: error instanceof Error ? error.message : '应用失败。' })
      break
    }
  }
  let after: Snapshot | undefined
  let connectivity: ReturnType<typeof verifyConnectivity> | undefined
  let operationVerification: ReturnType<typeof verifyAppliedOperations> = []
  try {
    after = await readSnapshot(target)
    connectivity = verifyConnectivity(after, review.expectedConnectivity, requiresConnectivityCheck(review.operations))
    operationVerification = verifyAppliedOperations(review.operations, applied, after)
  } catch (error) {
    failures.push({ index: applied.length, error: error instanceof Error ? error.message : '无法回读原理图。' })
  }
  const membershipAfter = after ? netMembership(after.netlist) : undefined
  const netChanges = membershipAfter ? netlistDiff(review.baseNetMembership, membershipAfter) : undefined
  const electricalChange = Boolean(netChanges && (netChanges.addedNets.length || netChanges.removedNets.length || netChanges.changedNets.length))
  if (!requiresConnectivityCheck(review.operations) && electricalChange) connectivity = { ...connectivity!, status: 'failed' }
  const checkUnavailable = requiresConnectivityCheck(review.operations) && connectivity?.status === 'unavailable'
  const operationVerificationFailed = operationVerification.some(item => !item.verified)
  const complete = failures.length === 0 && applied.length === review.operations.length && !operationVerificationFailed && (!connectivity || (connectivity.status !== 'failed' && !checkUnavailable))
  review.status = complete ? 'applied' : 'needsReconcile'
  review.result = {
    applied,
    failures,
    temporaryIds,
    connectivity,
    operationVerification,
    netChanges,
    resultingHash: after?.hash,
    resultNeedsManualCheck: checkUnavailable,
  }
  if (review.requestId) requestResults.set(review.requestId, review.result)
  return review
}

export function getSchematicEditResult(requestId: string) {
  return requestResults.get(requestId)
}

export function createSchematicTool(): ToolDefinition<typeof requestSchema> {
  return {
    name: 'schematic_operations',
    label: 'Schematic operations',
    description: 'Read the current 嘉立创 EDA schematic as a rendered PNG, inspect exact edit context or connectivity, search devices, or prepare edits for Boardx Schematic Review.',
    promptSnippet: 'For visual schematic reading, start with read_image. Without a hotspot it returns the page overview and a region index. Use read_image with a regionId, designators, visible section label, or normalized rectangle to inspect full-resolution details. For a large page, inspect the relevant regions and follow wires into adjacent regions as needed. Use get_context for exact coordinates when planning edits and get_connectivity for verified connections. All operations use the official lceda-pro CLI. If no active page can be resolved and several candidates are returned, ask the user to choose. Submit edits through preview_edits or preview_management and wait for approval and verification.',
    parameters: requestSchema,
    execute: async (_toolCallId, input, signal, _onUpdate, context) => {
      try {
        if (input.action === 'list_reviews') return asToolResult(listSchematicReviews())
        if (input.action === 'search_devices') {
          const query = input.query?.trim()
          if (!query || query.length > 120) throw new Error('器件搜索词长度需在 1 到 120 个字符之间。')
          return asToolResult(await executeOnEasyeda<unknown[]>(getOperationScript('search', { query, limit: input.limit ?? 10 }), { method: 'searchDevices', params: { query, limit: input.limit ?? 10, target: input.target } }))
        }
        if (input.action === 'list_objects') return asToolResult(await readManagedObjects(input.query ?? '', input.limit ?? 20, input.target))
        if (input.action === 'preview_management') {
          if (!input.managementOperations?.length) throw new Error('请提供至少一个工程对象管理操作。')
          return asToolResult(await createManagementReview(input.managementOperations as ManagedOperation[], input.target))
        }
        if (input.action === 'read_image' && context?.model && !context.model.input.includes('image')) {
          throw new Error('当前模型不支持图片输入。请在「设置 → 模型服务」为支持图片的模型启用「文本与图片」，或选择其他图片模型。')
        }
        signal?.throwIfAborted()
        const resolved = await resolveTargetOrSelection(input.target)
        if (resolved.selectionRequired) return asToolResult({ selectionRequired: true, context: resolved.context })
        const target = resolved.target
        if (!target) throw new Error('当前嘉立创 EDA 没有可用的原理图页目标。')
        if (input.action === 'read_image') {
          const sheet = await executeOnEasyeda<ExportedSheet>(schematicImageScript(target), { method: 'readImage', params: target })
          signal?.throwIfAborted()
          return createSchematicImageResult(sheet, target, input.hotspot)
        }
        if (input.action === 'get_simulation_netlist') {
          return asToolResult(await getSchematicSimulationNetlist(target))
        }
        const snapshot = await readSnapshot(target)
        if (input.action === 'get_context') return asToolResult(snapshot)
        if (input.action === 'get_connectivity') return asToolResult(getConnectivity(snapshot, input.pins ?? []))
        const operations = input.operations
        if (!operations?.length) throw new Error('请提供至少一个原理图操作。')
        const { operations: normalized, changes } = createChanges(snapshot, operations as Operation[], input.grid)
        const expectedConnectivity = getExpectedConnectivity(snapshot, normalized, input.expectedConnectivity)
        const review: Review = {
          reviewId: randomUUID(),
          requestId: randomUUID(),
          target,
          projectName: snapshot.projectName,
          sheetName: snapshot.sheetName,
          coordinateUnit: snapshot.coordinateUnit,
          baseHash: snapshot.hash,
          status: 'pendingReview',
          operations: normalized,
          expectedConnectivity,
          grid: input.grid,
          baseNetMembership: netMembership(snapshot.netlist),
          changes,
          createdAt: new Date().toISOString(),
        }
        pruneReviews()
        reviews.set(review.reviewId, review)
        return asToolResult(review)
      } catch (error) {
        return asToolResult({ error: error instanceof Error ? error.message : '原理图操作失败。' }, true)
      }
    },
  }
}


