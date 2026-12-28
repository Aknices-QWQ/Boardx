// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { DrawingMode, SheetReceipt, SheetTarget } from '../../../shared/schematic-history.js'
import { digest } from './design-store.js'
import { edaDocumentTabStateScript } from './easyeda-document-state.js'
import { invokeEasyedaCli, withEasyedaSdkProject } from './easyeda-cli.js'
import { SheetHistory } from './schematic-history.js'
import { readBoundSavedSheet, type SavedSheetLocation } from './schematic-saved-source.js'
import { traceActive, traceObservation } from './sch-dev/capture.js'
import { addedSchematicPrimitives, savedPageBodyRevision, type AddedSchematicPrimitive } from './schematic-source-diff.js'

type SdkExecution = { ok: boolean; error?: string; mutations?: AddedSchematicPrimitive[]; settled?: boolean }
export type SchematicDependency = { sheetId: string; sourceRevision: string }
export type BackgroundSdkBinding = { path: string; revision: string; dependencies: Array<SchematicDependency & { path: string }> }

export async function verifyDependencyVersions(workspace: string, target: SheetTarget, dependencies: SchematicDependency[] = [], signal?: AbortSignal) {
  const seen = new Set([target.sheetId])
  const checked: BackgroundSdkBinding['dependencies'] = []
  for (const dependency of dependencies) {
    if (seen.has(dependency.sheetId)) throw new Error('原理图依赖页必须唯一，且不能与目标页相同。')
    seen.add(dependency.sheetId)
    signal?.throwIfAborted()
    const page = { projectUuid: target.projectUuid, sheetId: dependency.sheetId }
    await assertNoBackgroundWritePending(workspace, page)
    await withEasyedaSdkProject(page, async location => {
      const saved = await readBoundSavedSheet(page, location, { write: true, signal })
      if (saved.revision !== dependency.sourceRevision) throw new Error(`依赖图页 ${location.sheet.name} 已变化，需核对跨页接口后重新规划。`)
      checked.push({ ...dependency, path: saved.path })
    })
  }
  return checked
}

async function otherPageVersions(projectPath: string, excludedPath: string) {
  const folder = join(dirname(projectPath), 'sch')
  const versions: Record<string, string> = {}
  for (const schematic of (await readdir(folder, { withFileTypes: true })).filter(entry => entry.isDirectory())) {
    const dir = join(folder, schematic.name)
    for (const file of (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isFile() && entry.name.endsWith('.esch2'))) {
      const path = join(dir, file.name)
      if (path !== excludedPath) versions[`${schematic.name}/${file.name}`] = digest(await readFile(path))
    }
  }
  return Object.fromEntries(Object.entries(versions).sort(([a], [b]) => a.localeCompare(b)))
}

export async function assertNoBackgroundWritePending(workspace: string | undefined, target: SheetTarget) {
  if (!workspace) return
  const history = new SheetHistory(workspace, target.projectUuid)
  const pending = (await history.entries()).find(entry => entry.receipt.target.sheetId === target.sheetId && entry.receipt.pendingVerification)
  if (pending) throw new Error(`该页已有待核验的后台写入 ${pending.receipt.id}；先核验或撤回，禁止重复写入。`)
}

export async function runBackgroundSchematic<T extends SdkExecution>(input: {
  target: SheetTarget; location: SavedSheetLocation; workspace: string; mode: DrawingMode; baseRevision: string
  expectedConnectivity?: unknown; dependencies?: SchematicDependency[]; signal?: AbortSignal
}, execute: (file: BackgroundSdkBinding) => Promise<T>) {
  const { target, location, workspace, mode, baseRevision, expectedConnectivity, dependencies, signal } = input
  await assertNoBackgroundWritePending(workspace, target)
  const checkedDependencies = await verifyDependencyVersions(workspace, target, dependencies, signal)
  const before = await readBoundSavedSheet(target, location, { write: true, signal })
  if (before.revision !== baseRevision) throw new Error('后台计划基线已过期，请重新读取目标页。')
  savedPageBodyRevision(before.bytes, target.sheetId)
  const otherPages = await otherPageVersions(location.projectPath, before.path)
  signal?.throwIfAborted()
  const history = new SheetHistory(workspace, target.projectUuid)
  const entry = await history.beginBackground(target, location.sheet.name, mode, before.bytes, { beforeRevision: before.revision, expectedConnectivity, otherPages, dependencies })
  const { receipt, background } = entry
  let execution: T | undefined
  let error: string | undefined
  try {
    execution = await execute({ path: before.path, revision: before.revision, dependencies: checkedDependencies })
    background.settled = execution.settled === true
    if (!execution.ok) error = execution.error ?? '后台脚本未完成。'
    else if (!background.settled) error = '后台原生操作结果不明，暂停该页。'
  } catch (failure) {
    error = failure instanceof Error ? failure.message : String(failure)
  }
  try {
    const after = await readBoundSavedSheet(target, location, { write: true })
    const additions = addedSchematicPrimitives(before.bytes, after.bytes, target.sheetId)
    const reported = new Set(execution?.mutations?.map(item => `${item.type}:${item.id}`))
    if (reported.size !== additions.length || additions.some(item => !reported.has(`${item.type}:${item.id}`))) {
      throw new Error('落盘变化与 SDK 实际回执不一致。')
    }
    background.afterRevision = after.revision
    background.additions = additions
    const unchanged = additions.length === 0 && after.revision === before.revision && background.settled
    receipt.saved = additions.length > 0
    receipt.written = additions.length ? execution?.ok ? 'all' : 'partial' : unchanged ? 'none' : 'unknown'
    if (traceActive()) traceObservation('sheet.state', { target, sourceKind: 'saved_file', role: 'after', receiptId: receipt.id,
      revision: after.revision, verification: 'file_only', written: receipt.written, saved: receipt.saved, verified: false },
      { source: after.bytes.toString('utf8'), additions })
    if (JSON.stringify(otherPages) !== JSON.stringify(await otherPageVersions(location.projectPath, before.path))) {
      throw new Error('写入期间其他页的已保存版本变化，需核对工程依赖。')
    }
    await verifyDependencyVersions(workspace, target, dependencies, signal)
    background.canVerify = Boolean(execution?.ok && background.settled && !signal?.aborted && (additions.length || unchanged))
    receipt.pendingVerification = !unchanged
    receipt.warning = receipt.pendingVerification ? '改动已核对落盘情况；电气和视觉仍待独立核验。' : undefined
  } catch (failure) {
    error ??= failure instanceof Error ? failure.message : String(failure)
  }
  if (error) receipt.warning = `${receipt.warning ? receipt.warning + ' ' : ''}${error}`
  await history.finishBackground(entry, 'end')
  return { status: error ? receipt.pendingVerification ? 'needsReconcile' : 'blocked' : receipt.pendingVerification ? 'awaitingVerification' : 'unchanged', receipt, execution, error }
}

export async function verifyBackgroundSchematic(target: SheetTarget, location: SavedSheetLocation, workspace: string, id: string,
  verify: (expected: unknown, requiresNetlist: boolean, saved: Buffer) => Promise<{ verified: boolean; evidence: unknown; drc: NonNullable<SheetReceipt['drc']> }>) {
  const history = new SheetHistory(workspace, target.projectUuid)
  const entry = (await history.entries()).find(item => item.receipt.id === id && item.receipt.target.sheetId === target.sheetId)
  if (!entry?.background || entry.background.reverted) throw new Error('找不到指定的后台写入。')
  if (!entry.background.canVerify || !entry.background.afterRevision) {
    const saved = await readBoundSavedSheet(target, location, { write: true })
    if (entry.background.settled && saved.revision === entry.background.beforeRevision) {
      Object.assign(entry.receipt, { written: 'none', pendingVerification: false, warning: '已回读并确认后台写入未改变目标图页。' })
      await history.finishBackground(entry, 'verified')
      return { status: 'unchanged', receipt: entry.receipt }
    }
    throw new Error('该后台记录缺少可信落盘结果，不能自动核验。')
  }
  if (entry.receipt.verified) return { status: 'applied', receipt: entry.receipt }
  const saved = await readBoundSavedSheet(target, location, { write: true })
  if (saved.revision !== entry.background.afterRevision) throw new Error('目标页已变化，不能核验旧批次。')
  await verifyDependencyVersions(workspace, target, entry.background.dependencies)
  const requiresNetlist = entry.background.additions?.some(item => item.type !== 'TEXT') ?? false
  const result = await verify(entry.background.expectedConnectivity, requiresNetlist, saved.bytes)
  if (!result.verified) return { status: 'awaitingVerification', receipt: entry.receipt, ...result, error: '实际图元或电气核验未通过；未将该批次标为完成。' }
  if ((await readBoundSavedSheet(target, location, { write: true })).revision !== saved.revision) throw new Error('核验期间目标页已变化。')
  entry.receipt.verified = true
  entry.receipt.pendingVerification = false
  entry.receipt.drc = result.drc
  entry.receipt.warning = '已核对画布和适用的网表；视觉审查需另行读取 EDA 原生图。'
  await history.finishBackground(entry, 'verified')
  return { status: 'applied', receipt: entry.receipt, ...result }
}

export async function undoBackgroundSchematic(target: SheetTarget, location: SavedSheetLocation, workspace: string, id: string) {
  const history = new SheetHistory(workspace, target.projectUuid)
  const entries = await history.entries()
  const entry = entries.find(item => item.receipt.target.sheetId === target.sheetId && !item.background?.reverted &&
    !(item.background && item.receipt.written === 'none' && !item.receipt.pendingVerification))
  if (entry?.receipt.id !== id || !entry.background?.afterRevision || entry.background.settled === false || !entry.background.additions?.length) {
    throw new Error('仅能撤回该页最近一批且实际新增图元已核对的后台写入。')
  }
  const after = await readBoundSavedSheet(target, location, { write: true })
  const baseline = await history.sourceFile(entry.before)
  if (after.revision !== entry.background.afterRevision) throw new Error('目标页自后台写入后已变化，已停止撤回。')
  if (entry.background.additions.some(item => item.type !== 'TEXT')) {
    if (JSON.stringify(await otherPageVersions(location.projectPath, after.path)) !== JSON.stringify(entry.background.otherPages)) {
      throw new Error('其他页自后台写入后已保存修改，需重新核对跨页连接；未撤回。')
    }
    await verifyDependencyVersions(workspace, target, entry.background.dependencies)
    await invokeEasyedaCli(`${edaDocumentTabStateScript}
      const expected = ${JSON.stringify(target.projectUuid)};
      if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid !== expected) throw Error('目标工程已切换。');
      if (await edaHasDraftsOrUnknownTabs()) throw Error('工程有未保存修改或标签状态不明，无法确认撤回对跨页网络的影响。');
      return true;`, target, { verifiesProject: true })
  }
  const pending = await history.beginBackground(target, location.sheet.name, entry.receipt.mode, after.bytes, { beforeRevision: after.revision })
  const additions = [...entry.background.additions].sort((a, b) => Number(b.type === 'WIRE') - Number(a.type === 'WIRE'))
  try {
    if (digest(await readFile(after.path)) !== after.revision) throw new Error('准备撤回期间图页发生变化。')
    await invokeEasyedaCli(`${edaDocumentTabStateScript}
const t=${JSON.stringify(target)}, expected=${JSON.stringify({ sheetName: location.sheet.name, schematicName: location.schematicName })}, additions=${JSON.stringify(additions)};
const api={COMPONENT:eda.sch_SourcePrimitiveComponent,WIRE:eda.sch_SourcePrimitiveWire,TEXT:eda.sch_SourcePrimitiveText};
for(const item of additions){
  const page=await eda.dmt_Schematic.getSchematicPageInfo(t.sheetId);
  const schematic=page&&await eda.dmt_Schematic.getSchematicInfo(page.parentSchematicUuid);
  const tab=await edaDocumentTabState({projectUuid:t.projectUuid,documentId:t.sheetId});
  if(page?.uuid!==t.sheetId||page.name!==expected.sheetName||schematic?.name!==expected.schematicName||!['closed','clean','unmarked'].includes(tab.state))throw Error('撤回期间目标图页发生变化。');
  const result=await api[item.type].remove({projectId:t.projectUuid,schematicName:schematic.name,pageName:page.name,primitiveId:item.id,
    ...(item.type==='COMPONENT'?{withWires:false}:{})});
  if(result?.ok!==true)throw Error('EDA 未确认删除本批新增图元。');
}
const persisted=await eda.sch_SourceDocument.waitForPersistReady({projectId:t.projectUuid,docIds:[t.sheetId],timeoutMs:10000});
if(persisted?.ok!==true||persisted.value?.notApplicable)throw Error('未确认撤回后的落盘。');
return true;`, target, { verifiesProject: true })
    // The active canvas can rebase after Source API removals. Check the saved
    // document without treating its canvas draft state as part of disk proof.
    // If the first read straddles the final file update, repeat only the read.
    const restored = await readBoundSavedSheet(target, location, { compare: true })
      .catch(() => readBoundSavedSheet(target, location, { compare: true }))
    if (savedPageBodyRevision(restored.bytes, target.sheetId) !== savedPageBodyRevision(baseline, target.sheetId)) throw new Error('撤回结果与原始图页不一致。')
    Object.assign(pending.receipt, { verified: true, written: 'all', saved: true, pendingVerification: false, restoreOf: id })
    pending.background.reverted = true
    await history.finishBackground(pending, 'end')
    entry.background.reverted = true
    entry.receipt.pendingVerification = false
    entry.receipt.reverted = true
    await history.finishBackground(entry, 'reverted')
    return { receipt: pending.receipt }
  } catch (error) {
    pending.receipt.warning = (error instanceof Error ? error.message : String(error)) + ' 撤回可能部分落盘，需回读后处理。'
    await history.finishBackground(pending, 'end')
    return { receipt: pending.receipt, error: pending.receipt.warning }
  }
}
