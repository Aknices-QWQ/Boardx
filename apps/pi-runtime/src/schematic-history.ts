// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { DrawingMode, SheetMark, SheetReceipt, SheetTarget } from '../../../shared/schematic-history.js'
import { DesignStore, digest } from './design-store.js'
import { markerColors } from './schematic-markers.js'
import { invokeEasyedaCli } from './easyeda-cli.js'
import { createSchematicImageResult, schematicImageScript, type ExportedSheet } from './easyeda-schematic-image.js'
import type { AddedSchematicPrimitive } from './schematic-source-diff.js'
import { traceActive, traceObservation } from './sch-dev/capture.js'

export type SheetVersion = { source: string; hash: string; properties: Record<string, Record<string, unknown>> }
export type BackgroundSheetRecord = {
  beforeRevision: string
  afterRevision?: string
  additions?: AddedSchematicPrimitive[]
  expectedConnectivity?: unknown
  canVerify?: boolean
  settled?: boolean
  otherPages?: Record<string, string>
  dependencies?: Array<{ sheetId: string; sourceRevision: string }>
  reverted?: boolean
}
type Entry = { receipt: SheetReceipt; before: string; image?: string; after?: string; stableAfter?: string; background?: BackgroundSheetRecord }
const validId = /^\d{13}-[0-9a-f-]{36}$/

// The Windows CLI can split a multi-byte character while forwarding a long
// message. Keep source text ASCII on both sides of the CLI transport.
export function asciiJson(value: string) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
}

// EDA regenerates DOCHEAD.client, updateTime and version even on consecutive reads.
export function documentBody(source: string, target: SheetTarget) {
  const end = source?.indexOf('|\n')
  if (!(end > 0)) throw new Error('无法读取完整原理图源码。')
  const [key, header] = source.slice(0, end).split('||')
  const meta = JSON.parse(header)
  if (JSON.parse(key).type !== 'DOCHEAD' || meta.docType !== 'SCH_PAGE' || meta.uuid !== target.sheetId) throw new Error('快照与目标图页不符。')
  const body = source.slice(end + 2)
  if (!body.trim()) throw new Error('图页快照为空。')
  for (const line of body.split('|\n')) {
    if (!line.trim()) continue
    const separator = line.indexOf('||')
    if (separator < 1 || !JSON.parse(line.slice(0, separator))?.type || !JSON.parse(line.slice(separator + 2))) throw new Error('图页快照不完整。')
  }
  return body
}

// Runs both here and inside EDA. Pro 4.1 assigns and later renumbers the
// NET/Relevance attribute layers asynchronously, even after netlist readback.
export function stableBody(body: string) {
  const lines = body.split('|\n')
  const wires = new Set<string>()
  for (const line of lines) {
    if (!line.startsWith('{"type":"WIRE"')) continue
    wires.add(JSON.parse(line.slice(0, line.indexOf('||'))).id)
  }
  return lines.map(line => {
    if (!line.startsWith('{"type":"ATTR"') || !/"key":"(?:NET|Relevance)"/.test(line)) return line
    const data = JSON.parse(line.slice(line.indexOf('||') + 2))
    return wires.has(data.parentId) ? line.replace(/"zIndex":(?:null|-?\d+)(?=[,}])/, '"zIndex":null') : line
  }).join('|\n')
}

export function placementState(id: string, body: string) {
  const stable = stableBody(body)
  let designator = ''
  let uniqueId = ''
  const masked = stable.split('|\n').map(line => {
    if (!line.startsWith('{"type":"ATTR"') || !line.includes(id)) return line
    const separator = line.indexOf('||')
    if (separator < 0) return line
    const data = JSON.parse(line.slice(separator + 2))
    if (data.parentId !== id || !['Unique ID', 'Designator'].includes(data.key)) return line
    const value = String(data.value ?? '').trim()
    if (data.key === 'Designator') designator = value
    if (data.key === 'Unique ID') uniqueId = value
    return line.slice(0, separator) + '||' + JSON.stringify({ ...data, value: null, zIndex: null })
  }).join('|\n')
  return { stable, masked, designator, uniqueId }
}

export function placementIsSettled(previous: ReturnType<typeof placementState> | undefined, current: ReturnType<typeof placementState>, baseline: ReturnType<typeof placementState>) {
  if (current.masked !== baseline.masked) throw new Error('自动编号期间出现其他图页变动。')
  if (previous && previous.masked !== current.masked) throw new Error('自动编号期间出现其他图页变动。')
  if (previous && previous.designator && !previous.designator.includes('?') && current.designator !== previous.designator) {
    throw new Error('自动编号期间已分配的位号发生变化。')
  }
  if (previous?.uniqueId && current.uniqueId !== previous.uniqueId) throw new Error('自动编号期间已分配的唯一 ID 发生变化。')
  return Boolean(current.designator && !current.designator.includes('?') && current.uniqueId && previous?.stable === current.stable)
}

export function placementSettlingScript(target: SheetTarget, id: string, sourceBeforePlacement: string) {
  return sheetScript(target, `
    const stableBody=${stableBody.toString()},state=${placementState.toString()},ready=${placementIsSettled.toString()};
    const baseline=state(${JSON.stringify(id)},${JSON.stringify(documentBody(sourceBeforePlacement, target))});
    const netlist=await eda.sch_ManufactureData.getNetlistFile('Boardx-placement','Protel2');
    if(netlist)await netlist.text();
    await check();
    let previous;
    for(let attempt=0;attempt<30;attempt++){
      const latest=await source();await check();
      const end=latest.indexOf('|\\n');
      if(end<0)throw Error('无法读取自动编号后的图页。');
      const current=state(${JSON.stringify(id)},latest.slice(end+2));
      if(ready(previous,current,baseline))return latest;
      previous=current;
      await new Promise(resolve=>setTimeout(resolve,150));
    }
    throw Error('新器件的位号和唯一 ID 未稳定，已停止后续写入。请回读图页后再继续。');`)
}

// Store native documents and PNGs separately from the small, immutable history index.
export class SheetHistory {
  private readonly store: DesignStore
  constructor(workspace: string, projectUuid: string) {
    this.store = new DesignStore(workspace, projectUuid)
  }

  private async directory(create = false) {
    let path = this.store.workspace
    for (const segment of ['.boardx', digest(this.store.project), 'schematics']) {
      path = join(path, segment)
      if (create) await mkdir(path).catch(e => { if (e.code !== 'EEXIST') throw e })
      if (!(await lstat(path)).isDirectory()) throw new Error('无效的原理图历史目录。')
    }
    return path
  }

  private async publish(entry: Entry, stage: 'start' | 'end' | 'verified' | 'reverted') {
    const dir = await this.directory(true)
    const tmp = join(dir, `${randomUUID()}.tmp`)
    const file = await open(tmp, 'wx')
    try {
      try { await file.writeFile(JSON.stringify(entry)); await file.sync() } finally { await file.close() }
      await link(tmp, join(dir, `${entry.receipt.id}.${stage}`))
    } finally { await rm(tmp, { force: true }).catch(() => {}) }
  }

  async entries() {
    const dir = await this.directory().catch(e => { if (e.code !== 'ENOENT') throw e })
    if (!dir) return []
    const files = new Set(await readdir(dir))
    const ids = [...files].filter(name => name.endsWith('.start')).map(name => name.slice(0, -6)).filter(id => validId.test(id)).sort().reverse()
    const entries: Entry[] = []
    for (const id of ids) {
      const stage = ['reverted', 'verified', 'end', 'start'].find(candidate => files.has(`${id}.${candidate}`))
      const path = join(dir, `${id}.${stage}`)
      if (!(await lstat(path)).isFile()) throw new Error('无效的图页记录。')
      const entry: Entry = JSON.parse(await readFile(path, 'utf8'))
      if (entry.receipt.id !== id || entry.receipt.target.projectUuid !== this.store.project) throw new Error('图页记录与工程不匹配。')
      entries.push(entry)
    }
    const reverted = new Set(entries.filter(entry => entry.background && entry.receipt.saved && entry.receipt.verified && entry.receipt.restoreOf)
      .map(entry => entry.receipt.restoreOf))
    for (const entry of entries) {
      if (!entry.background || !reverted.has(entry.receipt.id)) continue
      entry.background.reverted = true
      entry.receipt.reverted = true
      entry.receipt.pendingVerification = false
    }
    return entries
  }

  async begin(target: SheetTarget, sheetName: string, mode: DrawingMode, version: SheetVersion, restoreOf?: string, activeOnly = false) {
    if (this.store.project !== target.projectUuid) throw new Error('快照工程不匹配。')
    documentBody(version.source, target)
    const before = await this.store.cache(Buffer.from(JSON.stringify(version)))
    await this.version(before, target)
    const image = await this.captureImage(target, activeOnly).catch(() => undefined)
    const receipt: SheetReceipt = { id: `${Date.now()}-${randomUUID()}`, target, sheetName, mode, createdAt: new Date().toISOString(), restoreOf, recoveryHash: version.hash,
      marks: [], written: 'unknown', verified: false, saved: false }
    const entry = { receipt, before, image }
    await this.publish(entry, 'start')
    if (traceActive()) traceObservation('sheet.state', { target, sourceKind: 'live_canvas', role: 'before', receiptId: receipt.id,
      revision: digest(version.source), recoveryHash: version.hash }, { source: version.source, properties: version.properties })
    return entry
  }

  async finish(entry: Entry, source?: string, afterHash?: string) {
    if (source) {
      const body = documentBody(source, entry.receipt.target)
      entry.after = digest(body)
      entry.stableAfter = digest(stableBody(body))
    }
    entry.receipt.afterRecoveryHash = afterHash
    await this.publish(entry, 'end')
  }

  async beginBackground(target: SheetTarget, sheetName: string, mode: DrawingMode, bytes: Buffer, background: BackgroundSheetRecord) {
    if (this.store.project !== target.projectUuid) throw new Error('快照工程不匹配。')
    const before = await this.store.cache(bytes)
    if (before !== background.beforeRevision) throw new Error('后台恢复点版本不匹配。')
    const receipt: SheetReceipt = { id: `${Date.now()}-${randomUUID()}`, target, sheetName, mode, createdAt: new Date().toISOString(),
      recoveryHash: before, marks: [], written: 'unknown', verified: false, saved: false, background: true, pendingVerification: true }
    const entry = { receipt, before, background }
    await this.publish(entry, 'start')
    if (traceActive()) traceObservation('sheet.state', { target, sourceKind: 'saved_file', role: 'before', receiptId: receipt.id, revision: before },
      { source: bytes.toString('utf8') })
    return entry
  }

  async finishBackground(entry: Entry, stage: 'end' | 'verified' | 'reverted') {
    if (!entry.background) throw new Error('该记录不是后台原理图写入。')
    await this.publish(entry, stage)
    const { receipt, background } = entry
    traceObservation('sheet.receipt', { target: receipt.target, receiptId: receipt.id, phase: stage, revision: background.afterRevision,
      written: receipt.written, saved: receipt.saved, verified: receipt.verified, pendingVerification: receipt.pendingVerification,
      restoreOf: receipt.restoreOf, reverted: receipt.reverted }, receipt)
  }

  sourceFile(hash: string) {
    return this.store.resource(hash)
  }

  async version(hash: string, target: SheetTarget): Promise<SheetVersion> {
    const version = JSON.parse((await this.store.resource(hash)).toString())
    documentBody(version.source, target)
    return version
  }

  private async captureImage(target: SheetTarget, activeOnly: boolean) {
    const sheet = await invokeEasyedaCli<ExportedSheet>(schematicImageScript(target, activeOnly), target, { verifiesProject: true, timeoutMs: 90_000 })
    const image = createSchematicImageResult(sheet, target).content.find(part => part.type === 'image')
    if (image) return this.store.cache(Buffer.from(image.data, 'base64'))
  }

  async image(entry: Entry) {
    if (!entry.image) throw new Error('该版本未能导出预览图，已保留原生图页快照。')
    const png = await this.store.resource(entry.image)
    if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('预览文件不是 PNG。')
    return png.toString('base64')
  }

  async checkChain(entries: Entry[], selected: Entry, current: SheetVersion, undo: boolean) {
    const target = selected.receipt.target
    const chain = entries.filter(e => e.receipt.target.sheetId === target.sheetId && !e.background?.reverted)
    if (undo && chain[0] !== selected) throw new Error('此后还有改动。请在历史中选择要恢复的版本。')
    let expected = current
    for (const entry of chain) {
      if (entry.background) throw new Error('该历史链包含后台写入，请先在对应后台回执上执行单批撤回。')
      const body = documentBody(expected.source, target)
      if ((entry.after !== digest(body) && entry.stableAfter !== digest(stableBody(body))) ||
        (entry.receipt.afterRecoveryHash && entry.receipt.afterRecoveryHash !== expected.hash)) {
        throw new Error('发现手工改动或未核实的写入，已停止恢复，未覆盖当前图页。')
      }
      const version = await this.version(entry.before, target)
      if (entry === selected) return version
      expected = version
    }
    throw new Error('找不到该版本。')
  }
}

export function sheetScript(target: SheetTarget, body: string, activate = false) {
  return `const t=${JSON.stringify(target)}, editor=eda.dmt_EditorControl, manager=eda.sys_FileManager;
    const doc=()=>eda.dmt_SelectControl.getCurrentDocumentInfo();
    if((await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==t.projectUuid || (await eda.dmt_Schematic.getSchematicPageInfo(t.sheetId))?.uuid!==t.sheetId)throw Error('目标图页不可用。');
    if(${activate} && (await doc())?.uuid!==t.sheetId){
      const tab=await editor.openDocument(t.sheetId);
      if(!tab || !await editor.waitForDocumentReady(tab,5000) || !await editor.activateDocument(tab))throw Error('目标图页未就绪。');
    }
    const check=async()=>{const d=await doc();if(d?.uuid!==t.sheetId || !d.tabId || (d.parentProjectUuid && d.parentProjectUuid!==t.projectUuid))throw Error('活动图页已切换。');return d.tabId};
    const tabId=await check();
    const source=async()=>{const s=await manager.getDocumentSource();await check();return s};
    const stable=${stableBody.toString()};
    const unchanged=async expected=>{const s=await source();if(!s || !s.includes('|\\n') || stable(s.slice(s.indexOf('|\\n')+2))!==stable(expected))throw Error('图页内容发生变化，请重新读取。')};
    ${body}`
}

export async function showSheetMarks(target: SheetTarget, marks: SheetMark[], focus = false) {
  const groups = (['removed', 'added', 'changed'] as const).map(kind => ({
    color: markerColors[kind],
    shapes: marks.filter(m => m.kind === kind).map(({ bounds: b }) => {
      const pad = kind === 'removed' ? 8 : 4
      return { type: 'rectangle', left: b.minX - pad, right: b.maxX + pad, top: b.minY - pad, bottom: b.maxY + pad }
    }),
  })).filter(group => group.shapes.length)
  const ok = await invokeEasyedaCli(sheetScript(target, `
    if(!await editor.removeIndicatorMarkers(tabId))return false;
    for(const group of ${JSON.stringify(groups)}){
      if(!await editor.generateIndicatorMarkers(group.shapes,{...group.color,alpha:1},2,${focus},tabId))return false;
    }
    return true;`, focus), target, { verifiesProject: true })
  if (ok !== true) throw new Error('EDA 未确认画布标记操作。')
}
