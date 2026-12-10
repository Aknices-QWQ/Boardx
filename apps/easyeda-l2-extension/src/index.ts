import extensionConfig from '../extension.json' with { type: 'json' }

const serviceName = 'boardx-easyeda-l2'
const protocolVersion = 1
const socketId = 'boardx-schematic-l2'
const serviceUri = 'ws://127.0.0.1:4180/api/easyeda/l2'
const discoveryUri = 'http://127.0.0.1:4180/api/easyeda/l2/discovery'
const reconnectIntervalMs = 5000
let socketConnected = false
let connecting = false
let connectionWarningShown = false
let discoveryTimer: ReturnType<typeof setInterval> | undefined
let lastHeartbeatAt = 0
let connectionTimer: ReturnType<typeof setTimeout> | undefined

type Target = { projectUuid: string; sheetId: string }
type ManagedObjectType = 'board' | 'schematic' | 'page' | 'pcb' | 'device' | 'symbol' | 'footprint'
type ManagedAction = 'create' | 'rename' | 'delete'
type ManagedOperation = {
	action: ManagedAction
	objectType: ManagedObjectType
	objectId?: string
	name?: string
	newName?: string
	boardName?: string
	schematicUuid?: string
	pcbUuid?: string
	libraryUuid?: string
	symbolUuid?: string
	footprintUuid?: string
	symbolLibraryUuid?: string
	footprintLibraryUuid?: string
	description?: string
}
type Point = { x: number; y: number }
type Operation =
	| { type: 'placeComponent'; deviceUuid: string; libraryUuid: string; x: number; y: number; rotation?: number; tempId: string; addIntoBom?: boolean; addIntoPcb?: boolean }
	| { type: 'connect'; netName?: string; lineWidth?: number; color?: string | null; line?: number[] | number[][] }
	| { type: 'placeNetSymbol'; kind: 'Power' | 'Ground' | 'AnalogGround' | 'ProtectGround' | 'Port'; netName: string; x: number; y: number; rotation?: number; direction?: 'IN' | 'OUT' | 'BI' }
	| { type: 'modifyObject'; objectType: 'component' | 'wire'; objectId: string; patch: Record<string, unknown> }
	| { type: 'removeObject'; objectType: 'component' | 'wire'; objectId: string }

function showMessage(message: string, success = true) {
	eda.sys_Message.showToastMessage(message, success ? 3000 : 6000)
}

function sendMessage(message: Record<string, unknown>) {
	if (!socketConnected) throw new Error('Boardx L2 WebSocket 尚未连接。')
	eda.sys_WebSocket.send(socketId, JSON.stringify(message))
}

export function connectBoardxL2(): void {
	if (connecting || socketConnected) return
	connecting = true
	try {
		eda.sys_WebSocket.close(socketId, 1000, 'Rediscover Boardx Runtime')
	} catch {
		// No existing connection is expected on first activation.
	}
	try {
		eda.sys_WebSocket.register(socketId, serviceUri, event => {
			void handleMessage(event)
		}, () => {
			connecting = false
			if (connectionTimer) clearTimeout(connectionTimer)
			connectionTimer = undefined
			socketConnected = true
			connectionWarningShown = false
			lastHeartbeatAt = Date.now()
			sendMessage({ type: 'hello', service: serviceName, version: protocolVersion, extensionVersion: extensionConfig.version })
			showMessage('已发现并连接 Boardx L2。')
		})
		connectionTimer = setTimeout(() => {
			if (socketConnected) return
			connecting = false
			connectionTimer = undefined
			try {
				eda.sys_WebSocket.close(socketId, 1001, 'Boardx Runtime discovery retry')
			} catch {
				// Retry discovery even when the SDK already closed the connection.
			}
		}, 4000)
	} catch (error) {
		connecting = false
		if (connectionTimer) clearTimeout(connectionTimer)
		connectionTimer = undefined
		socketConnected = false
		if (!connectionWarningShown) {
			connectionWarningShown = true
			showMessage(error instanceof Error ? error.message : 'Boardx L2 自动发现失败。请允许扩展外部交互。', false)
		}
	}
}

function startDiscovery(): void {
	if (discoveryTimer) return
	const discover = async () => {
		if (connecting) return
		if (socketConnected && Date.now() - lastHeartbeatAt < 15_000) return
		if (socketConnected) {
			socketConnected = false
			try {
				eda.sys_WebSocket.close(socketId, 1001, 'Boardx Runtime connection lost')
			} catch {
				// The SDK may already have closed the socket.
			}
		}
		try {
			const response = await fetch(discoveryUri, { cache: 'no-store' })
			if (!response.ok) return
			const discovery = await response.json() as { service?: string; protocol?: string; version?: number }
			if (discovery.service !== serviceName || discovery.protocol !== 'websocket' || discovery.version !== protocolVersion) return
			connectBoardxL2()
		} catch {
			// Some EDA hosts restrict HTTP discovery. The WebSocket handshake verifies the service identity.
			connectBoardxL2()
		}
	}
	void discover()
	discoveryTimer = setInterval(() => void discover(), reconnectIntervalMs)
}

export function disconnectBoardxL2(): void {
	if (discoveryTimer) clearInterval(discoveryTimer)
	discoveryTimer = undefined
	try {
		eda.sys_WebSocket.close(socketId, 1000, 'User disconnected')
	} finally {
		socketConnected = false
		showMessage('Boardx L2 已断开。')
	}
}

startDiscovery()

async function handleMessage(event: MessageEvent<unknown>) {
	let message: unknown
	try {
		message = JSON.parse(String(event.data))
	} catch {
		return
	}
	if (!message || typeof message !== 'object') return
	const request = message as Record<string, unknown>
	if (request.type === 'handshake') {
		if (request.service !== serviceName || request.version !== protocolVersion) {
			socketConnected = false
			showMessage('Boardx 与嘉立创 EDA L2 插件协议版本不匹配。', false)
			return
		}
		socketConnected = true
		lastHeartbeatAt = Date.now()
		sendMessage({ type: 'hello', service: serviceName, version: protocolVersion, extensionVersion: extensionConfig.version })
		return
	}
	if (request.type === 'ping') {
		lastHeartbeatAt = Date.now()
		sendMessage({ type: 'pong', service: serviceName, version: protocolVersion })
		return
	}
	if (request.type === 'pong') {
		lastHeartbeatAt = Date.now()
		return
	}
	if (request.type !== 'request' || typeof request.id !== 'string' || typeof request.method !== 'string') return
	try {
		const result = await dispatch(request.method, request.params)
		sendMessage({ type: 'response', id: request.id, success: true, result })
	} catch (error) {
		sendMessage({ type: 'response', id: request.id, success: false, error: error instanceof Error ? error.message : '原理图操作失败。' })
	}
}

async function dispatch(method: string, params: unknown): Promise<unknown> {
	if (!params || typeof params !== 'object') throw new Error('L2 请求参数无效。')
	const input = params as Record<string, unknown>
	if (method === 'getCurrentContext') return resolveCurrentContext()
	if (method === 'listObjects') return listObjects(input.query, input.limit)
	if (method === 'applyManagement') return applyManagement(input.operation as ManagedOperation)
	if (method === 'getContext' || method === 'getSimulationNetlist' || method === 'applyOperation') {
		const target = input.projectUuid && input.sheetId
			? input as unknown as Target
			: (await resolveCurrentContext()).target ?? undefined
		if (!target?.projectUuid || !target.sheetId) throw new Error('当前工程没有唯一的活动原理图页。请从返回的图页候选中选择一个目标。')
		await openTarget(target)
		if (method === 'getContext') return readContext(target)
		if (method === 'getSimulationNetlist') return readSimulationNetlist(target)
		return applyOperation(target, input.operation as Operation, input.line as number[] | number[][] | undefined, input.resolvedNet as string | undefined)
	}
	if (method === 'searchDevices') return searchDevices(input.query, input.limit)
	throw new Error(`未知的 Boardx L2 方法：${method}`)
}

async function resolveCurrentContext() {
	const project = await eda.dmt_Project.getCurrentProjectInfo()
	if (!project?.uuid) throw new Error('嘉立创 EDA 当前没有打开工程。')
	const currentDocument = await eda.dmt_SelectControl.getCurrentDocumentInfo()
	const [boards, schematics, pages, pcbs, libraries] = await Promise.all([
		eda.dmt_Board.getAllBoardsInfo(),
		eda.dmt_Schematic.getAllSchematicsInfo(),
		eda.dmt_Schematic.getAllSchematicPagesInfo(),
		eda.dmt_Pcb.getAllPcbsInfo(),
		eda.lib_LibrariesList.getAllLibrariesList(),
	])
	const currentSchematic = await eda.dmt_Schematic.getCurrentSchematicInfo()
	const currentPage = await eda.dmt_Schematic.getCurrentSchematicPageInfo()
	const currentPcb = await eda.dmt_Pcb.getCurrentPcbInfo()
	const pageCandidates = (pages ?? []).map(page => ({ projectUuid: project.uuid, schematicUuid: page.parentSchematicUuid, sheetId: page.uuid, sheetName: page.name }))
	let target: Target | undefined
	let targetSource: string | undefined
	const documentType = String(currentDocument?.documentType ?? '').toLowerCase()
	if (currentDocument && (documentType.includes('schematic') || documentType === 'sch') && currentSchematic && currentPage && (!currentDocument.parentProjectUuid || currentDocument.parentProjectUuid === project.uuid)) {
		target = { projectUuid: project.uuid, sheetId: currentPage.uuid }
		targetSource = 'active-schematic-page'
	} else if (pageCandidates.length === 1) {
		target = { projectUuid: project.uuid, sheetId: pageCandidates[0].sheetId }
		targetSource = 'single-page-fallback'
	}
	return {
		project: { uuid: project.uuid, friendlyName: project.friendlyName, name: project.name },
		currentDocument: currentDocument ? { uuid: currentDocument.uuid, documentType: currentDocument.documentType, parentProjectUuid: currentDocument.parentProjectUuid, tabId: currentDocument.tabId } : null,
		currentBoard: await eda.dmt_Board.getCurrentBoardInfo(),
		currentSchematic: currentSchematic ? { uuid: currentSchematic.uuid, name: currentSchematic.name } : null,
		currentPage: currentPage ? { uuid: currentPage.uuid, name: currentPage.name, parentSchematicUuid: currentPage.parentSchematicUuid } : null,
		currentPcb: currentPcb ? { uuid: currentPcb.uuid, name: currentPcb.name } : null,
		boards: boards ?? [],
		schematics: schematics ?? [],
		pages: pageCandidates,
		pcbs: pcbs ?? [],
		libraries: (libraries ?? []).map(library => ({ uuid: library.uuid, name: library.name, libraryType: library.libraryType, libraryUuid: library.libraryUuid })),
		projectLibraryUuid: await eda.lib_LibrariesList.getProjectLibraryUuid(),
		personalLibraryUuid: await eda.lib_LibrariesList.getPersonalLibraryUuid(),
		systemLibraryUuid: await eda.lib_LibrariesList.getSystemLibraryUuid(),
		favoriteLibraryUuid: await eda.lib_LibrariesList.getFavoriteLibraryUuid(),
		target: target ?? null,
		targetSource: targetSource ?? null,
		selectionRequired: !target && pageCandidates.length > 0,
	}
}

async function listObjects(queryValue: unknown, limitValue: unknown) {
	const query = typeof queryValue === 'string' ? queryValue.trim() : ''
	const limit = typeof limitValue === 'number' ? Math.min(50, Math.max(1, Math.floor(limitValue))) : 20
	const context = await resolveCurrentContext()
	const libraries = context.libraries as Array<{ uuid: string; name: string }>
	const projectLibraryUuid = await eda.lib_LibrariesList.getProjectLibraryUuid()
	const libraryResults = []
	for (const libraryUuid of [...new Set([projectLibraryUuid, ...libraries.map(library => library.uuid)].filter((value): value is string => Boolean(value)))]) {
		const [devices, symbols, footprints] = await Promise.all([
			eda.lib_Device.search(query, libraryUuid, undefined, undefined, limit, 1).catch(() => []),
			eda.lib_Symbol.search(query, libraryUuid, undefined, undefined, limit, 1).catch(() => []),
			eda.lib_Footprint.search(query, libraryUuid, undefined, limit, 1).catch(() => []),
		])
		libraryResults.push({
			libraryUuid,
			devices: (devices ?? []).map(item => ({ id: item.uuid, libraryUuid: item.libraryUuid, name: item.name, symbolUuid: item.symbolUuid, footprintUuid: item.footprintUuid })),
			symbols: (symbols ?? []).map(item => ({ id: item.uuid, libraryUuid: item.libraryUuid, name: item.name })),
			footprints: (footprints ?? []).map(item => ({ id: item.uuid, libraryUuid: item.libraryUuid, name: item.name })),
		})
	}
	return { ...context, libraryResults }
}

async function applyManagement(operation: ManagedOperation) {
	if (!operation || !['create', 'rename', 'delete'].includes(operation.action)) throw new Error('工程管理操作无效。')
	const project = await eda.dmt_Project.getCurrentProjectInfo()
	if (!project?.uuid) throw new Error('当前没有打开的嘉立创 EDA 工程。')
	const { action, objectType } = operation
	let id: string | undefined
	let objectName = operation.name ?? operation.objectId ?? ''
	if (objectType === 'board') {
		if (action === 'create') id = await eda.dmt_Board.createBoard(operation.schematicUuid, operation.pcbUuid)
		else if (action === 'rename') {
			const oldName = await resolveBoardName(operation.objectId)
			if (!operation.newName) throw new Error('重命名 Board 时必须提供新名称。')
			if (await eda.dmt_Board.modifyBoardName(oldName, operation.newName)) id = operation.newName
		} else {
			const name = await resolveBoardName(operation.objectId)
			if (await eda.dmt_Board.deleteBoard(name)) id = operation.objectId ?? name
		}
	} else if (objectType === 'schematic') {
		if (action === 'create') id = await eda.dmt_Schematic.createSchematic(operation.boardName)
		else if (action === 'rename') {
			if (!operation.objectId || !operation.newName) throw new Error('重命名原理图需要原 ID 和新名称。')
			if (await eda.dmt_Schematic.modifySchematicName(operation.objectId, operation.newName)) id = operation.objectId
		} else if (operation.objectId && await eda.dmt_Schematic.deleteSchematic(operation.objectId)) id = operation.objectId
	} else if (objectType === 'page') {
		if (action === 'create') {
			if (!operation.schematicUuid) throw new Error('新增图页必须指定所属原理图 ID。')
			id = await eda.dmt_Schematic.createSchematicPage(operation.schematicUuid)
		} else if (action === 'rename') {
			if (!operation.objectId || !operation.newName) throw new Error('重命名图页需要原 ID 和新名称。')
			if (await eda.dmt_Schematic.modifySchematicPageName(operation.objectId, operation.newName)) id = operation.objectId
		} else if (operation.objectId && await eda.dmt_Schematic.deleteSchematicPage(operation.objectId)) id = operation.objectId
	} else if (objectType === 'pcb') {
		if (action === 'create') id = await eda.dmt_Pcb.createPcb(operation.boardName)
		else if (action === 'rename') {
			if (!operation.objectId || !operation.newName) throw new Error('重命名 PCB 需要原 ID 和新名称。')
			if (await eda.dmt_Pcb.modifyPcbName(operation.objectId, operation.newName)) id = operation.objectId
		} else if (operation.objectId && await eda.dmt_Pcb.deletePcb(operation.objectId)) id = operation.objectId
	} else {
		const libraryUuid = operation.libraryUuid || await eda.lib_LibrariesList.getProjectLibraryUuid()
		if (!libraryUuid) throw new Error('无法确定目标器件库 ID。')
		if (action === 'create') {
			if (!operation.name) throw new Error(`新增 ${objectType} 必须提供名称。`)
			if (objectType === 'device') id = await eda.lib_Device.create(libraryUuid, operation.name, undefined, { symbol: operation.symbolUuid && operation.symbolLibraryUuid ? { uuid: operation.symbolUuid, libraryUuid: operation.symbolLibraryUuid } : undefined, footprint: operation.footprintUuid && operation.footprintLibraryUuid ? { uuid: operation.footprintUuid, libraryUuid: operation.footprintLibraryUuid } : undefined }, operation.description)
			if (objectType === 'symbol') id = await eda.lib_Symbol.create(libraryUuid, operation.name, undefined, undefined, operation.description)
			if (objectType === 'footprint') id = await eda.lib_Footprint.create(libraryUuid, operation.name, undefined, operation.description)
			objectName = operation.name
		} else if (objectType === 'device') {
			if (!operation.objectId) throw new Error('器件库操作需要对象 ID。')
			const device = await eda.lib_Device.get(operation.objectId, libraryUuid)
			if (!device) throw new Error('找不到目标器件。')
			if (action === 'rename') {
				if (!operation.newName) throw new Error('重命名器件必须提供新名称。')
				if (await eda.lib_Device.modify(operation.objectId, libraryUuid, operation.newName)) id = operation.objectId
			} else if (await eda.lib_Device.delete(operation.objectId, libraryUuid)) id = operation.objectId
			objectName = device.name
		} else if (objectType === 'symbol') {
			if (!operation.objectId) throw new Error('符号库操作需要对象 ID。')
			const symbol = await eda.lib_Symbol.get(operation.objectId, libraryUuid)
			if (!symbol) throw new Error('找不到目标符号。')
			if (action === 'rename') {
				if (!operation.newName) throw new Error('重命名符号必须提供新名称。')
				if (await eda.lib_Symbol.modify(operation.objectId, libraryUuid, operation.newName)) id = operation.objectId
			} else if (await eda.lib_Symbol.delete(operation.objectId, libraryUuid)) id = operation.objectId
			objectName = symbol.name
		} else {
			if (!operation.objectId) throw new Error('封装库操作需要对象 ID。')
			const footprint = await eda.lib_Footprint.get(operation.objectId, libraryUuid)
			if (!footprint) throw new Error('找不到目标封装。')
			if (action === 'rename') {
				if (!operation.newName) throw new Error('重命名封装必须提供新名称。')
				if (await eda.lib_Footprint.modify(operation.objectId, libraryUuid, operation.newName)) id = operation.objectId
			} else if (await eda.lib_Footprint.delete(operation.objectId, libraryUuid)) id = operation.objectId
			objectName = footprint.name
		}
	}
	if (!id) throw new Error(`嘉立创 EDA 未能${action === 'create' ? '创建' : action === 'rename' ? '重命名' : '删除'}${objectType} ${objectName}。`)
	await eda.dmt_Project.waitForReady(project.uuid)
	return { action, objectType, id, name: action === 'rename' ? operation.newName : objectName, projectUuid: project.uuid }
}

async function resolveBoardName(boardId?: string) {
	const boards = await eda.dmt_Board.getAllBoardsInfo()
	const board = boards?.find(item => item.name === boardId || item.uuid === boardId)
	if (!board) throw new Error('找不到目标 Board。')
	return board.name
}

async function openTarget(target: Target) {
	const project = await eda.dmt_Project.getCurrentProjectInfo()
	if (project?.uuid !== target.projectUuid) throw new Error('当前嘉立创 EDA 工程与 Boardx 目标工程不一致。')
	const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo()
	const page = pages.find(item => item.uuid === target.sheetId)
	if (!page) throw new Error('目标原理图页不存在。')
	const tabId = await eda.dmt_EditorControl.openDocument(target.sheetId)
	if (!tabId || !(await eda.dmt_EditorControl.waitForDocumentReady(tabId))) throw new Error('目标原理图页尚未就绪。')
	if (!(await eda.dmt_EditorControl.activateDocument(tabId))) throw new Error('无法激活目标原理图页。')
	if ((await eda.dmt_Schematic.getCurrentSchematicPageInfo())?.uuid !== target.sheetId) throw new Error('嘉立创 EDA 未切换到请求的原理图页。')
	return { project, page }
}

async function readContext(target: Target) {
	const { project, page } = await openTarget(target)
	const rawComponents = await eda.sch_PrimitiveComponent.getAll()
	const components = []
	for (const component of rawComponents ?? []) {
		const id = component.getState_PrimitiveId()
		const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id)
		let bounds
		try {
			bounds = await eda.sch_Primitive.getPrimitivesBBox([id])
		} catch {
			bounds = undefined
		}
		components.push({
			id,
			componentType: component.getState_ComponentType(),
			uniqueId: component.getState_UniqueId() || '',
			designator: component.getState_Designator() || '',
			name: component.getState_Name() || '',
			x: component.getState_X(),
			y: component.getState_Y(),
			rotation: component.getState_Rotation(),
			bounds,
			pins: (pins ?? []).map(pin => ({
				number: pin.getState_PinNumber(),
				name: pin.getState_PinName(),
				x: pin.getState_X(),
				y: pin.getState_Y(),
				rotation: pin.getState_Rotation(),
			})),
		})
	}
	const rawWires = await eda.sch_PrimitiveWire.getAll()
	const wires = (rawWires ?? []).map(wire => ({
		id: wire.getState_PrimitiveId(),
		net: wire.getState_Net() || '',
		width: wire.getState_LineWidth(),
		color: wire.getState_Color(),
		lineType: wire.getState_LineType(),
		line: wire.getState_Line(),
	}))
	const obstacles: Array<{ id: string; type: string; bounds: unknown }> = []
	for (const [type, api] of [
		['rectangle', eda.sch_PrimitiveRectangle],
		['circle', eda.sch_PrimitiveCircle],
		['polygon', eda.sch_PrimitivePolygon],
		['arc', eda.sch_PrimitiveArc],
		['text', eda.sch_PrimitiveText],
	] as const) {
		try {
			const ids = await api.getAllPrimitiveId()
			for (const id of ids ?? []) {
				const bounds = await eda.sch_Primitive.getPrimitivesBBox([id])
				if (bounds) obstacles.push({ id, type, bounds })
			}
		} catch {
			// Some EDA releases may not expose bounds for every drawing primitive.
		}
	}
	const netlistFile = await eda.sch_ManufactureData.getNetlistFile('Boardx-review', 'Protel2')
	return {
		projectUuid: project.uuid,
		projectName: project.friendlyName || project.name || '',
		sheetId: page.uuid,
		sheetName: page.name,
		coordinateUnit: '10mil',
		gridSpacing: null,
		components,
		wires,
		obstacles,
		netlist: netlistFile ? await netlistFile.text() : '',
	}
}

async function readSimulationNetlist(target: Target) {
	const { project, page } = await openTarget(target)
	const file = await eda.sch_ManufactureData.getSimulationNetlistFile('Boardx-simulation.cir', 'Ngspice')
	if (!file) throw new Error('嘉立创 EDA 未能导出 ngspice 仿真网表。')
	return { projectUuid: project.uuid, projectName: project.friendlyName || project.name || '', sheetId: page.uuid, sheetName: page.name, netlist: await file.text() }
}

async function searchDevices(queryValue: unknown, limitValue: unknown) {
	const query = typeof queryValue === 'string' ? queryValue.trim() : ''
	const limit = typeof limitValue === 'number' ? Math.min(20, Math.max(1, Math.floor(limitValue))) : 10
	if (!query || query.length > 120) throw new Error('器件搜索词长度需在 1 到 120 个字符之间。')
	const items = await eda.lib_Device.search(query, undefined, undefined, undefined, limit, 1)
	return (items ?? []).map(item => ({
		uuid: item.uuid,
		libraryUuid: item.libraryUuid,
		name: item.name,
		symbolName: item.symbolName,
		symbolUuid: item.symbolUuid,
		footprintName: item.footprintName,
		footprintUuid: item.footprintUuid,
		manufacturer: item.manufacturer,
		manufacturerId: item.manufacturerId,
		supplier: item.supplier,
		supplierId: item.supplierId,
		description: item.description,
	}))
}

async function applyOperation(target: Target, operation: Operation, line?: number[] | number[][], resolvedNet?: string) {
	if (!operation || typeof operation !== 'object') throw new Error('缺少有效的原理图操作。')
	if (operation.type === 'placeComponent') {
		if (!operation.deviceUuid || !operation.libraryUuid || !operation.tempId || !Number.isFinite(operation.x) || !Number.isFinite(operation.y)) throw new Error('器件放置参数无效。')
		const device = await eda.lib_Device.get(operation.deviceUuid, operation.libraryUuid)
		if (!device) throw new Error('器件库中找不到选定器件。')
		const component = await eda.sch_PrimitiveComponent.create(device, operation.x, operation.y, undefined, operation.rotation || 0, false, operation.addIntoBom !== false, operation.addIntoPcb !== false)
		if (!component) throw new Error('嘉立创 EDA 未能放置器件。')
		return { id: component.getState_PrimitiveId(), designator: component.getState_Designator(), tempId: operation.tempId }
	}
	if (operation.type === 'connect') {
		if (!Array.isArray(line)) throw new Error('缺少已预检的走线路径。')
		if (operation.lineWidth !== undefined && (!Number.isFinite(operation.lineWidth) || operation.lineWidth < 1 || operation.lineWidth > 10)) throw new Error('导线线宽范围为 1 到 10。')
		const wire = await eda.sch_PrimitiveWire.create(line, resolvedNet || operation.netName || undefined, operation.color ?? null, operation.lineWidth ?? null, null)
		if (!wire) throw new Error('嘉立创 EDA 未能创建导线。')
		return { id: wire.getState_PrimitiveId(), net: wire.getState_Net(), line: wire.getState_Line(), lineWidth: wire.getState_LineWidth() }
	}
	if (operation.type === 'placeNetSymbol') {
		const symbol = operation.kind === 'Port'
			? await eda.sch_PrimitiveComponent.createNetPort(operation.direction || 'BI', operation.netName, operation.x, operation.y, operation.rotation || 0, false)
			: await eda.sch_PrimitiveComponent.createNetFlag(operation.kind, operation.netName, operation.x, operation.y, operation.rotation || 0, false)
		if (!symbol) throw new Error('嘉立创 EDA 未能创建网络符号。')
		const anchor = await eda.sch_PrimitiveWire.create([operation.x, operation.y, operation.x, operation.y], operation.netName)
		if (!anchor) throw new Error('网络符号已创建，但锚点导线创建失败。')
		return { id: symbol.getState_PrimitiveId(), anchorId: anchor.getState_PrimitiveId(), net: operation.netName }
	}
	if (operation.type === 'removeObject') {
		const removed = operation.objectType === 'wire'
			? await eda.sch_PrimitiveWire.delete(operation.objectId)
			: await eda.sch_PrimitiveComponent.delete(operation.objectId)
		if (!removed) throw new Error('嘉立创 EDA 未能删除图元。')
		return { id: operation.objectId, removed: true }
	}
	if (operation.type === 'modifyObject') {
		const modified = operation.objectType === 'wire'
			? await eda.sch_PrimitiveWire.modify(operation.objectId, operation.patch)
			: await eda.sch_PrimitiveComponent.modify(operation.objectId, operation.patch)
		if (!modified) throw new Error('嘉立创 EDA 未能修改图元。')
		return { id: operation.objectId, modified: true }
	}
	throw new Error('不支持的操作类型。')
}
