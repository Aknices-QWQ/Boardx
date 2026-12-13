import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { invokeEasyedaCli } from './easyeda-cli.js'

const id = Type.String({ pattern: '\\S' })
const side = Type.Union([Type.Literal(1), Type.Literal(2)])
const point = Type.Object({ x: Type.Number(), y: Type.Number() })
const operationSchema = Type.Union([
  Type.Object({ type: Type.Literal('placeComponent'), deviceUuid: id, libraryUuid: id, layer: side, ...point.properties, rotation: Type.Optional(Type.Number()) }),
  Type.Object({ type: Type.Literal('moveComponent'), primitiveId: id, layer: Type.Optional(side), x: Type.Optional(Type.Number()), y: Type.Optional(Type.Number()), rotation: Type.Optional(Type.Number()) }),
  Type.Object({ type: Type.Literal('route'), net: Type.String(), layer: Type.Union([side, Type.Integer({ minimum: 15, maximum: 44 })]), points: Type.Array(point, { minItems: 2, maxItems: 100 }), width: Type.Number({ exclusiveMinimum: 0 }) }),
])

const requestSchema = Type.Object({
  action: Type.Union([Type.Literal('get_context'), Type.Literal('read_objects'), Type.Literal('write'), Type.Literal('create_pcb'), Type.Literal('rename_pcb'), Type.Literal('delete_pcb')]),
  target: Type.Optional(Type.Object({ projectUuid: id, pcbUuid: Type.Optional(id) })),
  pcbUuid: Type.Optional(id),
  boardName: Type.Optional(id),
  newName: Type.Optional(id),
  objectTypes: Type.Optional(Type.Array(Type.Union([Type.Literal('components'), Type.Literal('pads'), Type.Literal('lines'), Type.Literal('polylines'), Type.Literal('vias')]), { minItems: 1, maxItems: 5 })),
  operation: Type.Optional(operationSchema),
})
type PcbRequest = Static<typeof requestSchema>

// The CLI executes these fixed snippets in one EDA session. All caller data enters
// through a single JSON value, including IDs and names used by directory calls.
const contextCode = `
  const [boards, pcbs, currentDocument, currentBoard, currentPcb] = await Promise.all([
    eda.dmt_Board.getAllBoardsInfo(), manager.getAllPcbsInfo(), currentDoc(),
    eda.dmt_Board.getCurrentBoardInfo(), manager.getCurrentPcbInfo()
  ]);
  const board = item => ({name:item.name, schematicUuid:item.schematic?.uuid, pcbUuid:item.pcb?.uuid});
  const context = {
    project:{uuid:project.uuid, name:projectName}, currentDocument:currentDocument ?? null,
    currentBoard:currentBoard ? board(currentBoard) : null, currentPcb:currentPcb ?? null,
    boards:boards.map(board), pcbs, selectionRequired:!currentPcb && pcbs.length>1
  };
  if (target.pcbUuid && !pcbs.some(p=>p.uuid===target.pcbUuid)) throw Error('找不到目标 PCB。');
  if (input.action === 'get_context') return context;
  const selected = target.pcbUuid || currentPcb?.uuid;
  if (!selected) throw Error('没有活动 PCB，请先从 get_context 目录指定目标 PCB。');
  const pcb = await lookup(selected);
  return await withDocument(pcb, async checkActive => {
    const types = input.objectTypes ?? ['components','pads','lines','polylines','vias'];
    const objects = {};
    const readers = {
      components:[eda.pcb_PrimitiveComponent, componentData],
      pads:[eda.pcb_PrimitivePad, p=>({id:p.getState_PrimitiveId(), number:p.getState_PadNumber(), net:p.getState_Net(), ...position(p)})],
      lines:[eda.pcb_PrimitiveLine, p=>{
        const {start,end,...line} = lineData(p);
        return {...line, startX:start.x, startY:start.y, endX:end.x, endY:end.y};
      }],
      polylines:[eda.pcb_PrimitivePolyline, p=>({id:p.getState_PrimitiveId(), net:p.getState_Net(), layer:p.getState_Layer(), width:p.getState_LineWidth()})],
      vias:[eda.pcb_PrimitiveVia, p=>({id:p.getState_PrimitiveId(), net:p.getState_Net(), x:p.getState_X(), y:p.getState_Y(), diameter:p.getState_Diameter(), holeDiameter:p.getState_HoleDiameter()})]
    };
    for (const type of types) {
      await checkActive();
      const [api, read] = readers[type];
      objects[type] = (await api.getAll()).map(read);
    }
    if (pinIds.size && objects.components) for (const component of objects.components) {
      if (!pinIds.has(component.id)) continue;
      await checkActive();
      try {
        const pins = await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(component.id);
        component.pads = pins?.filter(p => p.getState_ParentComponentPrimitiveId() === component.id)
          .map(p => ({ number: String(p.getState_PadNumber()), x: p.getState_X(), y: p.getState_Y() }));
      } catch { /* Unknown or unavailable pads stay unverifiable. */ }
    }
    await checkActive();
    return {...context, target:{projectUuid:project.uuid, pcbUuid:pcb.uuid}, objects};
  });`

const documentCode = `
  const currentDoc = () => eda.dmt_SelectControl.getCurrentDocumentInfo();
  const position = p => ({layer:p.getState_Layer(), x:p.getState_X(), y:p.getState_Y(), rotation:p.getState_Rotation()});
  const componentData = p => ({id:p.getState_PrimitiveId(), designator:p.getState_Designator(), name:p.getState_Name(), footprint:p.getState_Footprint(), ...position(p)});
  const lineData = p => ({id:p.getState_PrimitiveId(), net:p.getState_Net(), layer:p.getState_Layer(), width:p.getState_LineWidth(),
    start:{x:p.getState_StartX(),y:p.getState_StartY()}, end:{x:p.getState_EndX(),y:p.getState_EndY()}});
  async function withDocument(pcb, run) {
    const editor = eda.dmt_EditorControl;
    const original = await currentDoc();
    const switched = original?.uuid !== pcb.uuid;
    let tab = original?.tabId;
    async function checkActive() {
      const doc = await currentDoc();
      if (doc?.uuid !== pcb.uuid || doc.parentProjectUuid !== project.uuid) throw Error('活动文档不是目标工程的 PCB，已停止。');
    }
    try {
      if (switched) {
        tab = await editor.openDocument(pcb.uuid);
        if (!tab || !await editor.waitForDocumentReady(tab,10000) || !await editor.activateDocument(tab)) throw Error('无法打开并激活目标 PCB。');
      }
      await checkActive();
      return await run(checkActive);
    } finally {
      if (switched && original?.tabId && (await currentDoc().catch(()=>null))?.tabId === tab) {
        await editor.activateDocument(original.tabId).catch(()=>false);
      }
    }
  }`

const managementCode = `
  const create = input.action === 'create_pcb';
  const remove = input.action === 'delete_pcb';
  if (typeof eda.dmt_Project.waitForReady !== 'function' || typeof manager.getPcbInfo !== 'function' || typeof manager.getAllPcbsInfo !== 'function') {
    throw Error('EDA 无法核验工程目录，已停止。');
  }
  const before = create ? null : await lookup(target.pcbUuid);
  report.before = before;
  if (create && input.boardName) {
    const boards = (await eda.dmt_Board.getAllBoardsInfo()).filter(b=>b.name===input.boardName && b.parentProjectUuid===project.uuid);
    if (boards.length!==1 || boards[0].pcb?.uuid) throw Error('指定 Board 不唯一、不存在或已有 PCB，已停止创建。');
  }
  if (before) {
    describe(before);
    // Board membership is not a CBB link. Renaming a CBB can also rename its schematic.
    if (before.itemType !== 'PCB') throw Error('目标为复用模块 PCB 或类型未知，无法排除连带修改。');
    const names = [before.name, input.newName].filter(Boolean).map(n=>n.trim().toLowerCase());
    const matches = n => n && names.includes(n.trim().toLowerCase());
    const sheets = await eda.dmt_Schematic.getAllSchematicsInfo();
    if (sheets.some(s => (s.cbbSymbol || s.itemType === 'CBB Schematic') && (matches(s.name) || matches(s.cbbSymbol?.name)))) {
      throw Error('检测到同名复用模块原理图或符号，已停止以避免连带修改。');
    }
    const lib = await eda.lib_LibrariesList.getProjectLibraryUuid();
    if (!lib) throw Error('无法核对工程库中的复用模块。');
    for (let page=1; ; page++) {
      if (page>50) throw Error('工程库核查未完成，已停止。');
      // The generic symbol search can omit project CBB entries in the desktop SDK.
      const modules = await eda.lib_Cbb.search('',lib,undefined,100,page);
      if (!Array.isArray(modules) || modules.some(m=>m.libraryUuid!==project.uuid && m.libraryUuid!==lib)) throw Error('无法核对工程库复用模块目录。');
      if (modules.some(m=>matches(m.name))) throw Error('同名复用模块可能导致连带修改，已停止。');
      if (!modules.length) break;
    }
  }
  async function change(checkActive) {
    await checkProject();
    if (before) {
      const fresh = await lookup(before.uuid);
      if (fresh.name!==before.name || fresh.itemType!=='PCB' || fresh.parentBoardName!==before.parentBoardName) throw Error('PCB 状态已变化，请重新读取目录。');
    }
    if (checkActive) await checkActive();
    report.attempted = true;
    let accepted = true;
    if (create) {
      target.pcbUuid = await manager.createPcb(input.boardName);
      if (!target.pcbUuid) throw Error('EDA 未返回新 PCB 的 UUID。');
    } else if (remove) {
      accepted = await manager.deletePcb(before.uuid) === true;
    } else accepted = await manager.modifyPcbName(before.uuid,input.newName) === true;
    if (!await eda.dmt_Project.waitForReady(project.uuid,10000)) throw Error('工程目录未就绪，变更未确认。');
    await checkProject();
    let after, listed, matchesDirectory;
    // waitForReady may return before a directory rename reaches both read APIs.
    // Observe again without repeating the mutation.
    for (let attempt=0; attempt<6; attempt++) {
      if (attempt) await new Promise(resolve=>setTimeout(resolve,300));
      await checkProject();
      after = await manager.getPcbInfo(target.pcbUuid);
      listed = (await manager.getAllPcbsInfo()).filter(p=>p.uuid===target.pcbUuid);
      await checkProject();
      report.after = after ?? null;
      matchesDirectory = after?.uuid===target.pcbUuid && after.parentProjectUuid===project.uuid && listed.length===1 && listed[0].name===after.name;
      const expected = remove ? after === undefined && listed.length===0 : matchesDirectory &&
        (create ? !input.boardName || after.parentBoardName===input.boardName : after.name===input.newName);
      if (expected) break;
    }
    if (remove) {
      if (after !== undefined || listed.length) throw Error('删除后目录仍包含目标 PCB 或详情查询异常。');
      report.changes.push('删除 '+before.name+' ('+before.uuid+')');
    } else {
      if (!matchesDirectory) throw Error('PCB 详情与工程目录回读不一致。');
      describe(after);
      if (create || after.name!==before.name) report.changes.push((create?'新建 ':'重命名 '+before.name+' → ')+after.name+' ('+after.uuid+')');
      if (create && input.boardName && after.parentBoardName!==input.boardName) throw Error('新 PCB 所属 Board 与指定目标不符。');
      if (!create && after.name!==input.newName) throw Error('回读名称与指定名称不符。');
    }
    report.verified = true;
    if (!accepted) throw Error('目录回读符合要求，但 EDA 未确认操作成功。');
  }
  if (create || remove) await change();
  else await withDocument(before,async checkActive=>{
    // The desktop SDK requires time for the newly opened PCB's tree entry to bind.
    await new Promise(resolve=>setTimeout(resolve,1000));
    await change(checkActive);
  });`

const primitiveCode = `
  const pcb = await lookup(target.pcbUuid);
  describe(pcb);
  const op = input.operation;
  const equal = (a,b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b)<1e-6;
  const samePoint = (a,b) => equal(a.x,b.x) && equal(a.y,b.y);
  const xy = p => '('+p.x+', '+p.y+')';
  const pose = p => xy(p)+' L'+p.layer+' '+p.rotation+'°';
  await withDocument(pcb,async checkActive => {
    if (typeof eda.pcb_Document?.save!=='function') throw Error('EDA 不支持 PCB 保存，已停止。');
    if (op.type==='route') {
      const api = eda.pcb_PrimitiveLine;
      if (typeof api?.get!=='function') throw Error('无法回读走线，已停止。');
      const segments = [];
      report.applied.push({type:op.type, net:op.net, layer:op.layer, width:op.width, segments});
      const total = op.points.length-1;
      async function readSegment(entry) {
        entry.verified = false;
        entry.actual = null;
        await checkActive();
        const item = await api.get(entry.id);
        if (!item) throw Error('无法回读走线 '+entry.id+'，可能已被 EDA 分段。');
        const actual = entry.actual = lineData(item);
        const a=entry.start, b=entry.end;
        const endpoints = (samePoint(a,actual.start) && samePoint(b,actual.end)) || (samePoint(b,actual.start) && samePoint(a,actual.end));
        if (actual.id!==entry.id || !endpoints || actual.net!==op.net || actual.layer!==op.layer || !equal(actual.width,op.width)) throw Error('回读 ID、端点、网络、层或线宽不符。');
        entry.verified = true;
      }
      let failure;
      for (let i=1; i<=total; i++) {
        const a=op.points[i-1], b=op.points[i];
        try {
          await checkActive();
          report.attempted = true;
          const line = await api.create(op.net,op.layer,a.x,a.y,b.x,b.y,op.width,false);
          const id = line?.getState_PrimitiveId();
          if (!id) throw Error('EDA 未返回走线 ID。');
          const entry = {index:i, id, start:a, end:b, verified:false};
          segments.push(entry);
          await readSegment(entry);
        } catch (error) {
          failure = '第 '+i+' 段失败或未确认：'+(error?.message || String(error))+(i<total?' 后续 '+(total-i)+' 段未执行。':'');
          break;
        }
      }
      // A later segment may split an earlier one. Check the final state even on partial failure.
      for (const entry of segments) {
        if (total>1) {
          try { await readSegment(entry); }
          catch (error) { failure ??= '第 '+entry.index+' 段最终回读失败：'+(error?.message || String(error)); }
        }
        const actual = entry.actual;
        report.changes.push('第 '+entry.index+' 段 '+(actual ? actual.id+' · '+(actual.net||'无网络')+' L'+actual.layer+' 宽 '+actual.width+' · '+xy(actual.start)+' → '+xy(actual.end) : entry.id)+' · '+(entry.verified?'已核验':'未通过核验'));
      }
      if (failure) {
        const confirmed = segments.filter(entry=>entry.verified).length;
        report.partialWrite = confirmed>0 && confirmed<total;
        throw Error('最终已核验 '+confirmed+'/'+total+' 段。'+failure);
      }
    } else {
      const api = eda.pcb_PrimitiveComponent;
      if (typeof api?.get!=='function') throw Error('无法回读器件，已停止。');
      const move = op.type==='moveComponent';
      const before = move ? await api.get(op.primitiveId) : null;
      if (move && before?.getState_PrimitiveId()!==op.primitiveId) throw Error('找不到指定的 PCB 器件。');
      const from = move ? position(before) : undefined;
      const to = {x:op.x??from?.x, y:op.y??from?.y, layer:op.layer??from?.layer, rotation:op.rotation??from?.rotation??0};
      if (![to.x,to.y,to.rotation].every(Number.isFinite) || ![1,2].includes(to.layer)) throw Error('器件位置或图层不可核验。');
      await checkActive();
      report.attempted = true;
      const item = move ? await api.modify(op.primitiveId,to) : await api.create({libraryUuid:op.libraryUuid,uuid:op.deviceUuid},to.layer,to.x,to.y,to.rotation,false);
      const id = item?.getState_PrimitiveId();
      if (!id || (move && id!==op.primitiveId)) throw Error('EDA 未返回预期器件 ID。');
      const entry = {type:op.type,id,from,to};
      report.applied.push(entry);
      await checkActive();
      const fresh = await api.get(id);
      if (!fresh) throw Error('无法回读器件 '+id+'。');
      const actual = componentData(fresh);
      entry.actual = actual;
      report.changes.push((move?'移动 ':'放置 ')+(actual.designator||actual.name||'器件')+' ('+actual.id+') · '+(move?pose(from)+' → ':'')+pose(actual));
      if (actual.id!==id || !samePoint(actual,to) || actual.layer!==to.layer || !equal((actual.rotation-to.rotation)%360,0)) throw Error('回读器件 ID、位置、层或角度不符。');
    }
    await checkActive();
    report.verified = true;
    report.saved = await eda.pcb_Document.save() === true;
    if (!report.saved) throw Error('EDA 未确认保存 PCB。');
  });`

function pcbScript(input: PcbRequest, read: boolean, pinIds: string[] = []) {
  return `
    const input = JSON.parse(${JSON.stringify(JSON.stringify(input))});
    const pinIds = new Set(${JSON.stringify(pinIds)});
    const target = {projectUuid:input.target?.projectUuid, pcbUuid:input.action==='create_pcb' ? undefined : input.target?.pcbUuid ?? input.pcbUuid};
    const manager = eda.dmt_Pcb;
    const project = await eda.dmt_Project.getCurrentProjectInfo();
    if (!project?.uuid || (target.projectUuid && target.projectUuid!==project.uuid)) throw Error('没有打开目标工程或工程 UUID 不一致。');
    const projectName = project.friendlyName || project.name || project.uuid;
    async function checkProject() {
      if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==project.uuid) throw Error('当前工程已切换，已停止。');
    }
    async function lookup(uuid) {
      const pcb = await manager.getPcbInfo(uuid);
      if (!pcb || pcb.uuid!==uuid || pcb.parentProjectUuid!==project.uuid) throw Error('找不到目标工程中的指定 PCB。');
      return pcb;
    }
    ${documentCode}
    ${read ? contextCode : `
      const report = {action:input.action,target,attempted:false,verified:false,saved:null,partialWrite:false,changes:[],applied:[]};
      target.projectName = projectName;
      function describe(pcb) {
        target.pcbName = pcb.name;
        target.boardName = pcb.parentBoardName || null;
      }
      try {
        ${input.action === 'write' ? primitiveCode : managementCode}
      } catch (error) {
        report.error = error.message || String(error);
      }
      return report;
    `}`
}

export async function readDesignBoard(projectUuid: string, pcbUuid?: string, pinIds?: string[]) {
  const target = { projectUuid, pcbUuid }
  const script = pcbScript({ action: 'read_objects', target, objectTypes: ['components'] }, true, pinIds)
  const data = await invokeEasyedaCli<{
    target: { projectUuid: string; pcbUuid: string }
    objects: { components: { id: string; designator: string; x: number; y: number; rotation: number; layer: number; footprint?: { name?: string }; pads?: { number: string; x: number; y: number }[] }[] }
  }>(script, { projectUuid, documentId: pcbUuid }, { verifiesProject: true, timeoutMs: 20000 })
  if (data.target?.projectUuid !== projectUuid || !data.target.pcbUuid || (pcbUuid && pcbUuid !== data.target.pcbUuid)) throw new Error('未读到指定工程的目标 PCB。')
  return { documentId: data.target.pcbUuid, components: data.objects.components }
}

type WriteReport = {
  target: { projectUuid?: string; projectName?: string; boardName?: string | null; pcbName?: string; pcbUuid?: string }
  changes: string[]; error?: string; attempted?: boolean; verified: boolean; saved: boolean | null; partialWrite?: boolean
}

function writeResult(input: PcbRequest, report: WriteReport) {
  const { target, changes, verified, saved, partialWrite, error } = report
  const directory = input.action !== 'write'
  const failed = !!error || !!partialWrite || !verified || (!directory && saved !== true)
  const summary = partialWrite ? '部分写入' : failed ? '失败或待核对' : directory ? '目录变更已核验' : '已核验并保存'
  const savedStatus = directory ? '目录无独立保存回执' : saved === true ? '已保存' : saved === false ? '保存失败' : '未确认保存'
  const operation = input.action === 'rename_pcb' ? `重命名为 ${input.newName}` : input.action === 'create_pcb' ? '新建 PCB' : input.action === 'delete_pcb' ? '删除 PCB' :
    input.operation?.type === 'route' ? `走线 ${input.operation.net || '无网络'} L${input.operation.layer} · ${Math.max(0, (input.operation.points?.length ?? 0) - 1)} 段` :
    input.operation?.type === 'moveComponent' ? `移动 ${input.operation.primitiveId}` : `放置 ${input.operation?.deviceUuid ?? '器件'}`
  const notice = [
    `${summary} · ${operation}`,
    `工程 ${target.projectName || target.projectUuid || '未知'} · Board ${target.boardName ?? input.boardName ?? '未关联或未知'} · PCB ${target.pcbName ?? ''} ${target.pcbUuid ?? 'ID 未确认'}`,
    ...changes, !changes.length && (report.attempted === false ? '未执行写入' : '实际写入未确认，请先回读'),
    `回读${verified ? '通过' : '未通过'} · ${savedStatus}`, error,
  ].filter(Boolean).join('\n')
  return toolResult({ ...report, summary, savedStatus, pcbNotice: notice }, failed)
}

function toolResult(result: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], details: result, isError }
}

export function createPcbTool(invoke = invokeEasyedaCli): ToolDefinition<typeof requestSchema> {
  return {
    name: 'pcb_operations', label: 'PCB 操作', executionMode: 'sequential',
    description: 'Read JLCEDA PCB context/objects, create, rename or delete a PCB, place/move components or route copper. Use target.projectUuid alone for create_pcb; other writes require target.pcbUuid. Coordinates and widths in mil; layers 1/2 top/bottom, 15–44 inner copper.',
    promptSnippet: '先用 get_context/read_objects 核对目标和对象 ID，目标不唯一时先问。PCB 写入直接执行、不经 Review。每次醒目报告实际改动、回读和保存状态；目录回读不代表已保存。失败或部分写入先回读，不盲目重试。',
    parameters: requestSchema,
    execute: async (_id, input) => {
      const read = input.action === 'get_context' || input.action === 'read_objects'
      const pcbUuid = input.target?.pcbUuid ?? input.pcbUuid
      const target = { projectUuid: input.target?.projectUuid, pcbUuid: input.action === 'create_pcb' ? undefined : pcbUuid }
      let attempted = false
      try {
        if (!Value.Check(requestSchema, input)) throw Error('PCB 参数无效，请检查目标、操作类型、坐标、铜层和线宽。')
        if (input.target?.pcbUuid && input.pcbUuid && input.target.pcbUuid !== input.pcbUuid) throw Error('PCB UUID 冲突。')
        if (!read && !target.projectUuid) throw Error('PCB 写入需要明确的目标工程 projectUuid。')
        if (!read && input.action !== 'create_pcb' && !target.pcbUuid) throw Error('请提供目标 PCB UUID。')
        if (input.action === 'rename_pcb' && !input.newName?.trim()) throw Error('重命名需要 newName。')
        if (input.action === 'write') {
          const op = input.operation
          if (!op) throw Error('PCB 写入缺少 operation。')
          if (op.type === 'moveComponent' && [op.x, op.y, op.layer, op.rotation].every(v => v === undefined)) throw Error('移动至少指定一个坐标、角度或层。')
          if (op.type === 'route' && op.points.some((p, i, points) => i && p.x === points[i-1].x && p.y === points[i-1].y)) throw Error('走线不能包含零长度线段。')
        }
        const code = pcbScript(input, read)
        attempted = true
        const result = await invoke<Record<string, unknown>>(code, { projectUuid: target.projectUuid, documentId: target.pcbUuid }, { verifiesProject: true })
        if (read) return toolResult(result)
        if (!result?.target || !Array.isArray(result.changes)) throw Error('EDA 未返回可核对的写入结果。')
        return writeResult(input, result as WriteReport)
      } catch (e) {
        const error = e instanceof Error ? e.message : 'PCB 操作失败。'
        return read ? toolResult({ error }, true) : writeResult(input, { target, attempted, changes: [], verified: false, saved: null, error })
      }
    },
  }
}
