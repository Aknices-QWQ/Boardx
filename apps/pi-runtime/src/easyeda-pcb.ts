// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash, randomUUID } from 'node:crypto'
import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { assertEasyedaSessionClosed, EasyedaOriginalSessionUnavailable, invokeEasyedaCli } from './easyeda-cli.js'
import type { createUserQuestionTool } from './ask-user.js'
import { edaDocumentTabStateScript } from './easyeda-document-state.js'
import { inspectSavedPcb } from './pcb-inspect.js'
import type { PcbWriteJournal } from './pcb-write-journal.js'

const id = Type.String({ pattern: '\\S' })
const operationIdSchema = Type.String({ pattern: '^[A-Za-z0-9._:-]{1,128}$' })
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
  operationId: Type.Optional(operationIdSchema),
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
  async function withDocument(pcb, run, requireActive = false) {
    const editor = eda.dmt_EditorControl;
    const original = await currentDoc();
    const switched = original?.uuid !== pcb.uuid;
    if (switched && requireActive) throw Error('PCB 写入要求目标 PCB 已在活动画布；Boardx 不切页。');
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
    await guardDraft();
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
          if (!report.attempted) await guardDraft();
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
      await guardDraft();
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
  }, protectDraft);`

function pcbScript(input: PcbRequest, read: boolean, pinIds: string[] = [], protectDraft = false) {
  const draftGuard = protectDraft && input.action === 'write' ? `
    ${edaDocumentTabStateScript}
    async function guardDraft() {
      const state = await edaDocumentTabState({projectUuid:target.projectUuid,documentId:target.pcbUuid});
      if (!state.active) throw Error('PCB 写入要求目标 PCB 已在活动画布；Boardx 不切页。');
      if (state.state !== 'clean' && state.state !== 'unmarked') throw Error('PCB 存在未保存草稿或草稿状态未知，已停止写入。');
    }
  ` : 'async function guardDraft() {}'
  return `
    const input = JSON.parse(${JSON.stringify(JSON.stringify(input))});
    const protectDraft = ${protectDraft};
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
    ${draftGuard}
    ${read ? contextCode : `
      const report = {action:input.action,target,attempted:false,verified:false,saved:null,partialWrite:false,changes:[],applied:[]};
      target.projectName = projectName;
      function describe(pcb) {
        target.pcbName = pcb.name;
        target.boardName = pcb.parentBoardName || null;
      }
      try {
        ${protectDraft && input.action === 'write' ? 'await guardDraft();' : ''}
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
  changes: string[]; error?: string; attempted?: boolean; verified: boolean; saved: boolean | null; partialWrite?: boolean; applied?: unknown[]
}

function verifiedReport(value: unknown, projectUuid: string, pcbUuid?: string): value is WriteReport {
  if (!value || typeof value !== 'object') return false
  const report = value as Partial<WriteReport>
  return report.target?.projectUuid === projectUuid && (!pcbUuid || report.target.pcbUuid === pcbUuid) &&
    Array.isArray(report.changes) && typeof report.attempted === 'boolean' && typeof report.verified === 'boolean'
}

function writeStatus(input: PcbRequest, report: WriteReport) {
  if (report.attempted === false) return 'rejected' as const
  if (report.attempted === true && !report.error && !report.partialWrite && report.verified &&
      (input.action !== 'write' || report.saved === true)) return 'completed' as const
  return 'reconcile_required' as const
}

const nativePcbReceipts = `Symbol.for('Boardx.PcbWriteReceipts')`

function journaledScript(code: string, projectUuid: string, operationId: string, revision: string) {
  return `
const key = ${JSON.stringify(`${projectUuid}/${operationId}`)};
const receipts = globalThis[${nativePcbReceipts}] ??= new Map();
if (receipts.has(key)) throw Error('PCB native operation already started');
if (receipts.size >= 100) {
  for (const [id, entry] of receipts) {
    if (entry.report !== undefined) { receipts.delete(id); break; }
  }
}
if (receipts.size >= 100) throw Error('PCB native receipt memory is full');
const receipt = {revision:${JSON.stringify(revision)}};
receipts.set(key, receipt);
receipt.report = await (async () => {${code}})();
return receipt.report;`
}

function writeResult(input: PcbRequest, report: WriteReport, journal?: { operationId: string; status: string }) {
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
    journal?.status === 'reconcile_required' ? `操作 ${journal.operationId} 尚待核对；同一工程的 PCB 写入已暂停。` : undefined,
  ].filter(Boolean).join('\n')
  return toolResult({ ...report, ...journal, summary, savedStatus, pcbNotice: notice }, failed)
}

function toolResult(result: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], details: result, isError }
}

export function createPcbTool(invoke = invokeEasyedaCli, journal?: PcbWriteJournal, boundProjectUuid?: string): ToolDefinition<typeof requestSchema> {
  return {
    name: 'pcb_operations', label: 'PCB 操作', executionMode: 'sequential',
    description: 'Read JLCEDA PCB context/objects, create, rename or delete a PCB, place/move components or route copper. Use target.projectUuid alone for create_pcb; other writes require target.pcbUuid. Coordinates and widths in mil; layers 1/2 top/bottom, 15–44 inner copper.',
    promptSnippet: '先用 get_context/read_objects 核对目标和对象 ID，目标不唯一时先问。PCB 写入直接执行、不经 Review。每次醒目报告实际改动、回读和保存状态；目录回读不代表已保存。失败或部分写入先回读，不盲目重试。',
    parameters: requestSchema,
    execute: async (_id, input, signal) => {
      const read = input.action === 'get_context' || input.action === 'read_objects'
      const pcbUuid = input.target?.pcbUuid ?? input.pcbUuid
      const target = { projectUuid: input.target?.projectUuid, pcbUuid: input.action === 'create_pcb' ? undefined : pcbUuid }
      const operationId = input.operationId ?? randomUUID()
      let attempted = false
      let reserved = false
      let received: WriteReport | undefined
      const finish = (report: WriteReport) => {
        if (!journal || !reserved || !target.projectUuid) return writeResult(input, report)
        const status = writeStatus(input, report)
        const result = writeResult(input, report, { operationId, status })
        journal.settle(target.projectUuid, operationId, status, { details: result.details, isError: result.isError })
        return result
      }
      try {
        signal?.throwIfAborted()
        if (!Value.Check(requestSchema, input)) throw Error('PCB 参数无效，请检查目标、操作类型、坐标、铜层和线宽。')
        if (input.target?.pcbUuid && input.pcbUuid && input.target.pcbUuid !== input.pcbUuid) throw Error('PCB UUID 冲突。')
        if (!read && !target.projectUuid) throw Error('PCB 写入需要明确的目标工程 projectUuid。')
        if (!read && boundProjectUuid && target.projectUuid !== boundProjectUuid) throw Error('PCB 写入目标与 Boardx 当前绑定工程不一致。')
        if (!read && input.action !== 'create_pcb' && !target.pcbUuid) throw Error('请提供目标 PCB UUID。')
        if (input.action === 'rename_pcb' && !input.newName?.trim()) throw Error('重命名需要 newName。')
        if (input.action === 'write') {
          const op = input.operation
          if (!op) throw Error('PCB 写入缺少 operation。')
          if (op.type === 'moveComponent' && [op.x, op.y, op.layer, op.rotation].every(v => v === undefined)) throw Error('移动至少指定一个坐标、角度或层。')
          if (op.type === 'route' && op.points.some((p, i, points) => i && p.x === points[i-1].x && p.y === points[i-1].y)) throw Error('走线不能包含零长度线段。')
        }
        let code = pcbScript(input, read, [], Boolean(journal))
        if (!read && journal) {
          const entry = journal.reserve(target.projectUuid!, target.pcbUuid, operationId, input)
          if (entry.replay) return toolResult(entry.replay.details, entry.replay.isError)
          reserved = true
          code = journaledScript(code, target.projectUuid!, operationId, entry.revision)
        }
        attempted = !reserved
        const result = await invoke<Record<string, unknown>>(code, { projectUuid: target.projectUuid, documentId: target.pcbUuid }, {
          verifiesProject: true, ...(reserved ? {
            uniqueProjectSession: true,
            beforeInvoke: (sessionId: string) => {
              signal?.throwIfAborted()
              journal!.invoking(target.projectUuid!, operationId, sessionId)
              attempted = true
            },
          } : {}),
        })
        if (read) return toolResult(result)
        if (!verifiedReport(result, target.projectUuid!, target.pcbUuid)) throw Error('EDA 未返回可核对的写入结果。')
        received = result
      } catch (e) {
        const error = e instanceof Error ? e.message : 'PCB 操作失败。'
        if (read) return toolResult({ error }, true)
        received = { target, attempted, changes: [], verified: false, saved: null, error }
      }
      try {
        return finish(received)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return writeResult(input, { ...received, error: `PCB 回执未能持久保存：${message}` }, { operationId, status: 'reconcile_required' })
      }
    },
  }
}

const historySchema = Type.Object({
  action: Type.Union([Type.Literal('list'), Type.Literal('get'), Type.Literal('reconcile'), Type.Literal('inspect_recovery'), Type.Literal('resolve_recovery')]),
  pcbUuid: Type.Optional(id),
  operationId: Type.Optional(operationIdSchema),
  evidenceId: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
}, { additionalProperties: false })

type RecoveryOptions = {
  ask?: ReturnType<typeof createUserQuestionTool>['ask']
  assertSessionClosed?: typeof assertEasyedaSessionClosed
  inspectSaved?: typeof inspectSavedPcb
  withFolder?: Parameters<typeof inspectSavedPcb>[3]
  invoke?: typeof invokeEasyedaCli
}

type Route = Extract<NonNullable<PcbRequest['operation']>, { type: 'route' }>
const sameCoordinate = (left: unknown, right: unknown) =>
  typeof left === 'number' && typeof right === 'number' && Math.abs(left - right) < 1 / 25_400 / 2

function matchesRouteSegment(row: Record<string, unknown>, route: Route, index: number) {
  const a = route.points[index]!, b = route.points[index + 1]!
  const endpoints = (start: typeof a, end: typeof a) => sameCoordinate(row.StartX, start.x) && sameCoordinate(row.StartY, start.y) &&
    sameCoordinate(row.EndX, end.x) && sameCoordinate(row.EndY, end.y)
  return row.Layer === route.layer && (row.Net ?? '') === route.net && sameCoordinate(row.LineWidth, route.width) &&
    (endpoints(a, b) || endpoints(b, a))
}

type CurrentRecoveryState = { type?: 'moveComponent'; ref: string; x: number; y: number; rotation: number; layer: number } |
  NonNullable<Awaited<ReturnType<typeof inspectSavedPcb>>['placementIdentity']> |
  { type: 'route'; net: string; layer: number; width: number; matchedCount: number;
    segments: { index: number; start: Route['points'][number]; end: Route['points'][number]; matchingLineId: string | null }[] }

async function inspectLostSessionWrite(row: NonNullable<ReturnType<PcbWriteJournal['get']>>, options: RecoveryOptions, signal?: AbortSignal) {
  if ((row.status !== 'reconcile_required' && row.status !== 'invoking') || !row.sessionId || !row.pcbUuid) {
    throw new Error('此记录不是可人工核对的未决 PCB 写入。')
  }
  const request: unknown = JSON.parse(row.request)
  if (!Value.Check(requestSchema, request) || request.action !== 'write' ||
      (request.operation?.type !== 'moveComponent' && request.operation?.type !== 'route' && request.operation?.type !== 'placeComponent')) {
    throw new Error('人工解除暂仅支持可独立核对的器件移动、器件放置和直线走线。')
  }
  const operation = request.operation
  const assertClosed = options.assertSessionClosed ?? assertEasyedaSessionClosed
  await assertClosed(row.sessionId)
  let current: CurrentRecoveryState | undefined
  let canvasRevision: string | undefined
  let currentSessionId: string | undefined
  const capture: typeof invokeEasyedaCli = (code, selection, invocation) => (options.invoke ?? invokeEasyedaCli)(code, selection, {
    ...invocation, beforeInvoke: sessionId => { currentSessionId = sessionId },
  })
  const target = { projectUuid: row.projectUuid, pcbUuid: row.pcbUuid }
  const saved = await (options.inspectSaved ?? inspectSavedPcb)(target, signal, capture, options.withFolder, data => {
    if (Object.values(data.objects).some(entry => entry.status !== 'observed') ||
        [data.netlist, data.rules, data.stackup].some(entry => entry.status !== 'observed')) {
      throw new Error('PCB 当前状态的原生观测不完整，保持写入暂停。')
    }
    if (operation.type === 'route') {
      const lines = data.objects.lines
      if (lines.status !== 'observed' || !Array.isArray(lines.value)) throw new Error('无法独立核对当前走线，保持写入暂停。')
      const rows = lines.value
      const used = new Set<string>()
      const segments = operation.points.slice(1).map((end, index) => {
        const matches = rows.filter(line => matchesRouteSegment(line, operation, index))
        const matchingLineId: string | null = matches[0]?.PrimitiveId ?? null
        if (matches.length > 1 || matches.length === 1 && (typeof matchingLineId !== 'string' || !matchingLineId || used.has(matchingLineId))) {
          throw new Error('当前走线与请求线段的精确对应存在歧义，保持写入暂停。')
        }
        if (matchingLineId) used.add(matchingLineId)
        return { index: index + 1, start: operation.points[index]!, end, matchingLineId }
      })
      current = { type: 'route', net: operation.net, layer: operation.layer, width: operation.width, matchedCount: used.size, segments }
    } else if (operation.type === 'moveComponent') {
      const parts = data.objects.components
      const matches = parts.status === 'observed' && Array.isArray(parts.value)
        ? parts.value.filter(item => item.PrimitiveId === operation.primitiveId) : []
      const part = matches[0]
      if (matches.length !== 1 || !part || typeof part.Designator !== 'string' ||
          ![part.X, part.Y, part.Rotation, part.Layer].every(Number.isFinite)) {
        throw new Error('无法独立核对原操作器件的当前姿态，保持写入暂停。')
      }
      current = { ref: part.Designator, x: part.X, y: part.Y, rotation: part.Rotation, layer: part.Layer }
    }
    canvasRevision = createHash('sha256').update(JSON.stringify(data)).digest('hex')
  }, operation.type === 'placeComponent' ? operation : undefined)
  if (operation.type === 'placeComponent') current = saved.placementIdentity
  if (!current || !canvasRevision || !currentSessionId || currentSessionId === row.sessionId || saved.parity !== 'matched' ||
      (saved.draftState !== 'clean' && saved.draftState !== 'unmarked')) {
    throw new Error('保存文件与画布未匹配或存在未确认草稿，保持写入暂停。')
  }
  await assertClosed(row.sessionId)
  signal?.throwIfAborted()
  const evidence = { target, operationId: row.operationId, originalSessionId: row.sessionId, originalOperationRevision: row.revision,
    currentSessionId, requested: operation, current, canvasRevision, saved }
  return { ...evidence, evidenceId: createHash('sha256').update(JSON.stringify(evidence)).digest('hex') }
}

async function verifyRecoveredPcbWrite(target: { projectUuid: string; pcbUuid: string }, input: PcbRequest, report: WriteReport, signal?: AbortSignal) {
  const operation = input.operation
  if (input.action !== 'write' || !operation || report.applied?.length !== 1) throw new Error('暂不能独立确认该类 PCB 写入。')
  const entry = report.applied[0] as { type?: unknown; id?: unknown; to?: { x: number; y: number; rotation: number; layer: number }; segments?: { id?: unknown }[] }
  if (entry?.type !== operation.type) throw new Error('原生回执与 PCB 操作类型不一致。')
  const result = await inspectSavedPcb(target, signal, undefined, undefined, data => {
    if (operation.type === 'route') {
      const { lines } = data.objects
      if (lines.status !== 'observed' || !Array.isArray(lines.value) || !Array.isArray(entry.segments) ||
          entry.segments.length !== operation.points.length - 1 || new Set(entry.segments.map(item => item.id)).size !== entry.segments.length) {
        throw new Error('无法匹配原生回执中的实际走线段。')
      }
      for (const [index, segment] of entry.segments.entries()) {
        const row = lines.value.find(item => item.PrimitiveId === segment.id)
        if (!row || typeof segment.id !== 'string' || !matchesRouteSegment(row, operation, index)) throw new Error('实际走线与原请求不一致。')
      }
    } else {
      const { components } = data.objects
      const row = components.status === 'observed' && Array.isArray(components.value)
        ? components.value.find(item => item.PrimitiveId === entry.id) : undefined
      const to = entry.to
      const expectedId = operation.type === 'moveComponent' ? operation.primitiveId : entry.id
      if (!row || typeof expectedId !== 'string' || row.PrimitiveId !== expectedId || !to || !sameCoordinate(row.X, operation.x ?? to.x) ||
          !sameCoordinate(row.Y, operation.y ?? to.y) || row.Layer !== (operation.layer ?? to.layer) ||
          !sameCoordinate((row.Rotation - (operation.rotation ?? to.rotation)) % 360, 0)) {
        throw new Error('实际器件位置、图层或角度与原请求不一致。')
      }
    }
  })
  if (result.parity !== 'matched') throw new Error('保存文件与活动画布尚不能独立核验。')
  // Draft state is reported separately. These matching facts verify the prior effect, not permission for a later write.
  return { sourceRevision: result.sourceRevision, draftState: result.draftState }
}

export function createPcbHistoryTool(journal: PcbWriteJournal, projectUuid: string, invoke = invokeEasyedaCli,
  verifyRecovery: (...args: Parameters<typeof verifyRecoveredPcbWrite>) => Promise<{ sourceRevision: string; draftState?: unknown }> = verifyRecoveredPcbWrite,
  recovery: RecoveryOptions = {}): ToolDefinition<typeof historySchema> {
  return {
    name: 'pcb_history', label: 'PCB 写入记录', executionMode: 'sequential',
    description: '读取 PCB 写入记录。reconcile 只查原会话回执；原会话已关闭时 inspect_recovery 只读采集恢复证据，resolve_recovery 必须提供 evidenceId 并由用户确认当前状态。不会重发原命令。',
    parameters: historySchema,
    async execute(_id, input, signal) {
      try {
        signal?.throwIfAborted()
        if (!Value.Check(historySchema, input)) throw new Error('PCB 历史请求无效。')
        const summarize = (row: NonNullable<ReturnType<PcbWriteJournal['get']>>) => ({
          operationId: row.operationId, target: { projectUuid: row.projectUuid, pcbUuid: row.pcbUuid }, status: row.status,
          result: row.result ? (JSON.parse(row.result) as { details: unknown }).details : undefined,
        })
        if (input.action === 'list') return toolResult({ operations: journal.list(projectUuid, input.pcbUuid).map(summarize) })
        if (!input.operationId) throw new Error('请提供 PCB 操作 ID。')
        const row = journal.get(projectUuid, input.operationId)
        if (!row || (input.pcbUuid && input.pcbUuid !== row.pcbUuid)) throw new Error('未找到目标工程的 PCB 操作。')
        if (input.action === 'inspect_recovery' || input.action === 'resolve_recovery') {
          if (input.action === 'resolve_recovery' && (!input.evidenceId || !recovery.ask)) {
            throw new Error('解除写入暂停需要只读证据 ID 和可用的用户确认界面。')
          }
          const evidence = await inspectLostSessionWrite(row, recovery, signal)
          if (input.action === 'inspect_recovery') return toolResult({ ...summarize(row), recoveryEvidence: evidence })
          if (input.evidenceId !== evidence.evidenceId) throw new Error('恢复证据版本已变化，保持写入暂停。')
          const accept = '接受当前状态并解除暂停'
          const { current, saved } = evidence
          const display = current.type === 'route'
            ? `走线 ${current.net.slice(0, 40) || '无网络'} L${current.layer}，当前精确匹配 ${current.matchedCount}/${current.segments.length} 段；未匹配段不会补画`
            : `${current.type === 'placeComponent' ? `放置匹配 ${(current.ref || current.id).slice(0, 40)} · ` : current.ref.slice(0, 40) + ' '}` +
              `当前 (${current.x}, ${current.y}) mil，层 ${current.layer}，${current.rotation}°`
          const answer = await recovery.ask!([{ type: 'single', options: [accept, '保持写入暂停'],
            title: `${saved.pcbName.slice(0, 40)}：${display}；保存版匹配（${saved.sourceRevision.slice(0, 12)}）。接受当前状态会解除暂停；原操作不会重发，也不会标为成功。`,
          }], signal)
          signal?.throwIfAborted()
          const selected = answer?.answers[0]?.answer
          if (!selected || typeof selected === 'string' || selected.selected.length !== 1 || selected.selected[0] !== accept || selected.other) {
            return toolResult({ ...summarize(row), error: '用户未确认当前状态，写入继续暂停。' }, true)
          }
          const verified = await inspectLostSessionWrite(row, recovery, signal)
          if (verified.evidenceId !== evidence.evidenceId) throw new Error('确认期间 PCB 状态已变化，保持写入暂停。')
          const details = { operationId: row.operationId, target: evidence.target, status: 'resolved_by_user', originalOutcome: 'unknown',
            confirmedAt: new Date().toISOString(),
            previousResult: row.result ? JSON.parse(row.result).details : null, recoveryEvidence: verified, edaWriteAttempted: false }
          if (!journal.recover(row, 'resolved_by_user', { details, isError: true })) throw new Error('PCB 操作状态已变化，请重新读取历史。')
          return toolResult(details)
        }
        if (input.action !== 'reconcile' || row.status === 'completed' || row.status === 'rejected' || row.status === 'resolved_by_user') return toolResult(summarize(row))
        const request = JSON.parse(row.request) as PcbRequest
        let report: WriteReport
        if (row.status === 'reserved' && !row.sessionId) {
          report = { target: { projectUuid, pcbUuid: row.pcbUuid ?? undefined }, changes: [], attempted: false, verified: false,
            saved: null, error: '操作有受理记录，但尚未发送给嘉立创 EDA。' }
        } else {
          if (!row.sessionId) throw new Error('PCB 操作没有可核对的原生会话。')
          let value: unknown
          try {
            value = await invoke<unknown>(`
if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid !== ${JSON.stringify(projectUuid)}) throw Error('Original project not open');
const entry = globalThis[${nativePcbReceipts}]?.get(${JSON.stringify(`${projectUuid}/${row.operationId}`)});
return entry?.revision === ${JSON.stringify(row.revision)} ? entry?.report ?? null : null;`,
            { projectUuid, documentId: row.pcbUuid ?? undefined }, { verifiesProject: true, uniqueProjectSession: true, sessionId: row.sessionId })
          } catch (error) {
            signal?.throwIfAborted()
            return toolResult({ ...summarize(row),
              recoveryState: error instanceof EasyedaOriginalSessionUnavailable ? 'original_session_unavailable' : 'receipt_read_failed',
              error: `${error instanceof Error ? error.message : String(error)} PCB 写入继续暂停。`,
            }, true)
          }
          signal?.throwIfAborted()
          if (!verifiedReport(value, projectUuid, row.pcbUuid ?? undefined)) {
            return toolResult({ ...summarize(row), error: '原会话尚无可证实的终止回执，PCB 写入继续暂停。' }, true)
          }
          report = value
        }
        const status = writeStatus(request, report)
        let result = writeResult(request, report, { operationId: row.operationId, status })
        if (status === 'reconcile_required') {
          return toolResult({ ...summarize(row), nativeReceipt: result.details, error: '原生调用已结束，实际写入或保存尚未核验，PCB 写入继续暂停。' }, true)
        }
        if (status === 'completed') {
          if (!row.pcbUuid) throw new Error('无法将操作的后续核验限定到已知 PCB；写入继续暂停。')
          const evidence = await verifyRecovery({ projectUuid, pcbUuid: row.pcbUuid }, request, report, signal)
          result = toolResult({ ...result.details, recoveryEvidence: evidence })
        }
        if (!journal.recover(row, status, { details: result.details, isError: result.isError })) {
          throw new Error('PCB 操作状态已变化，请重新读取历史。')
        }
        return result
      } catch (error) {
        signal?.throwIfAborted()
        return toolResult({ error: error instanceof Error ? error.message : String(error) }, true)
      }
    },
  }
}
