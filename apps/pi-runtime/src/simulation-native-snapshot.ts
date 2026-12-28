// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { digest } from './design-store.js'
import { invokeEasyedaCli, withEasyedaSdkProject } from './easyeda-cli.js'
import { edaDocumentTabStateScript } from './easyeda-document-state.js'
import { compareJlcSchematicMembership, parseProtel2 } from './schematic-netlist.js'
import { compareSavedSheetToCanvas } from './schematic-source-diff.js'
import { compileSimulationSnapshot } from './simulation-schematic-snapshot.js'
import type { Target } from './spice-circuit.js'

type Sheet = { id: string; name: string }
type Part = { id: string; ref: string; uniqueId?: string; manufacturerPart?: string; value: string; pins: { number: string; name: string }[] }
type Capture = Sheet & { protel2: string; jlcText: string; source: string; parts: Part[] }

export function nativeSimulationCaptureScript(target: Target, schematicUuid: string, pages: Sheet[]) {
  return `${edaDocumentTabStateScript}
const target = ${JSON.stringify(target)}, schematicUuid = ${JSON.stringify(schematicUuid)}, pages = ${JSON.stringify(pages)};
const current = () => eda.dmt_SelectControl.getCurrentDocumentInfo();
const project = async () => {
  if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid !== target.projectUuid) throw Error('当前原理图工程已切换。');
};
const check = async sheetId => {
  await project();
  if ((await current())?.uuid !== sheetId) throw Error('活动图页已切换。');
  await assertEdaMaySwitchTabs();
  const state = await eda.sch_SourceDocument.getPersistState({ projectId: target.projectUuid });
  if (state?.ok !== true || state.value?.isFolder !== true || state.value.pendingManifest !== false ||
      !Array.isArray(state.value.pendingDocs) || state.value.pendingDocs.length || state.value.lastError) throw Error('工程尚未保存或持久化状态不明。');
};
await check(target.sheetId);
const original = await current();
if (!original?.tabId) throw Error('无法还原当前标签页。');
const reported = (await eda.dmt_Schematic.getAllSchematicPagesInfo()).filter(page => page.parentSchematicUuid === schematicUuid);
if (reported.length !== pages.length || pages.some(page => !reported.some(item => item.uuid === page.id && item.name === page.name))) throw Error('原生图页目录与保存版不符。');
const result = [];
let active = original.uuid, requested;
let bytes = 0;
try {
  for (const page of pages) {
    await check(active);
    if (active !== page.id) {
      requested = page.id;
      const tab = await eda.dmt_EditorControl.openDocument(page.id);
      if (!tab || !await eda.dmt_EditorControl.activateDocument(tab)) throw Error('无法激活 ' + page.name);
      active = page.id;
      requested = undefined;
    }
    if (await eda.dmt_EditorControl.getDocumentReadyState(page.id) !== 'ready' &&
        !await eda.dmt_EditorControl.waitForDocumentReady(page.id, 6000)) throw Error('图页未就绪：' + page.name);
    const synced = await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 6000 });
    if (synced?.ok !== true) throw Error('无法确认画布已同步。');
    await check(page.id);
    const protel2 = await (await eda.sch_ManufactureData.getNetlistFile('Boardx-snapshot', 'Protel2'))?.text();
    const jlcText = await (await eda.sch_ManufactureData.getNetlistFile('Boardx-snapshot', 'JLCEDA'))?.text();
    const source = await eda.sys_FileManager.getDocumentSource();
    if (!protel2 || !jlcText || !source) throw Error('未得到完整原生网表或画布源码。');
    bytes += protel2.length + jlcText.length + source.length;
    if (bytes > 4_000_000) throw Error('原生采集过大。');
    const parts = [];
    const items = await eda.sch_PrimitiveComponent.getAll();
    if (!Array.isArray(items)) throw Error('未得到画布器件。');
    for (const item of items.filter(item => item.getState_ComponentType() === 'part')) {
      const id = item.getState_PrimitiveId();
      const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id);
      if (!pins?.length || pins.length > 200 || parts.length >= 200) throw Error('画布引脚不完整或器件过多：' + id);
      parts.push({ id, ref: item.getState_Designator(), uniqueId: item.getState_UniqueId() || undefined,
        manufacturerPart: item.getState_ManufacturerId() || undefined, value: String(item.getState_OtherProperty()?.Value ?? ''),
        pins: pins.map(pin => ({ number: String(pin.getState_PinNumber()), name: pin.getState_PinName() || '' })) });
    }
    await check(page.id);
    result.push({ ...page, protel2, jlcText, source, parts });
  }
} finally {
  const focused = (await current())?.uuid;
  if (focused && focused !== original.uuid && (focused === active || focused === requested)) {
    await check(focused);
    if (!await eda.dmt_EditorControl.activateDocument(original.tabId) || (await current())?.uuid !== original.uuid) throw Error('无法还原原活动图页。');
  }
}
await check(original.uuid);
return result;`
}

async function savedBytes(path: string, limit: number) {
  if (await realpath(path) !== path || !(await lstat(path)).isFile()) throw new Error('原理图保存文件路径不可核验。')
  const file = await open(path, 'r')
  try {
    const initial = await file.stat()
    if (!initial.isFile() || initial.size > limit) throw new Error('原理图保存文件过大。')
    const bytes = Buffer.alloc(initial.size + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    const after = await file.stat()
    if (length !== initial.size || after.size !== initial.size || after.mtimeMs !== initial.mtimeMs) throw new Error('原理图保存文件在读取期间变化。')
    return bytes.subarray(0, length)
  } finally { await file.close() }
}

export async function captureNativeSimulationSnapshot(target: Target, signal?: AbortSignal) {
  return withEasyedaSdkProject(target, async ({ projectPath, sheet, schematicName, projectName }) => {
    signal?.throwIfAborted()
    const root = dirname(projectPath)
    const limit = 2_000_000
    const manifestBytes = await savedBytes(projectPath, limit)
    const manifest = JSON.parse(manifestBytes.toString('utf8')) as { profile?: { sheets?: Record<string, { uuid: string; title: string; schematic_uuid: string }> } }
    const pages = Object.values(manifest.profile?.sheets ?? {}).filter(page => page.schematic_uuid === sheet.parentSchematicUuid)
      .map(page => ({ id: page.uuid, name: page.title }))
    const ids = new Set(pages.map(page => page.id))
    if (!pages.length || pages.length > 16 || ids.size !== pages.length || !pages.some(page => page.id === target.sheetId && page.name === sheet.name) ||
        [schematicName, ...pages.map(page => page.name)].some(name => !name || name === '.' || name === '..' || basename(name) !== name || /[\\/:]/.test(name))) {
      throw new Error('原理图图页身份、路径或数量不适用。')
    }
    pages.sort((a, b) => Number(b.id === target.sheetId) - Number(a.id === target.sheetId) || a.id.localeCompare(b.id))
    const paths = pages.map(page => join(root, 'sch', schematicName, `${page.name}.esch2`))
    if (new Set(paths.map(path => path.toLowerCase())).size !== paths.length) throw new Error('存在重名图页文件。')
    const sources = await Promise.all(paths.map(path => savedBytes(path, limit)))
    signal?.throwIfAborted()
    const captured = await invokeEasyedaCli<Capture[]>(nativeSimulationCaptureScript(target, sheet.parentSchematicUuid, pages), target,
      { verifiesProject: true, timeoutMs: 90_000 })
    signal?.throwIfAborted()
    if (captured.length !== pages.length || !manifestBytes.equals(await savedBytes(projectPath, limit))) throw new Error('采集期间工程清单变化。')
    for (const [i, page] of captured.entries()) {
      if (!sources[i].equals(await savedBytes(paths[i], limit))) throw new Error(`采集期间图页 ${page.name} 的保存文件变化。`)
    }
    signal?.throwIfAborted()
    return assembleNativeSimulationSnapshot(target, projectName, sheet.parentSchematicUuid, manifestBytes,
      pages.map((page, i) => ({ ...page, bytes: sources[i] })), captured)
  })
}

export function assembleNativeSimulationSnapshot(target: Target, projectName: string, schematicUuid: string, manifest: Buffer,
  saved: Array<Sheet & { bytes: Buffer }>, captured: Capture[]) {
  if (!captured.length || captured.length !== saved.length || captured[0].id !== target.sheetId) throw new Error('原生仿真采集不完整。')
  const extracts = captured.map(page => {
    const jlceda = JSON.parse(page.jlcText)
    if (jlceda.projectId !== target.projectUuid) throw new Error('JLCEDA 网表工程与目标不一致。')
    return { index: parseProtel2(page.protel2), jlceda }
  })
  const { index, jlceda } = extracts[0]
  const evidence = captured.map((page, i) => {
    const own = extracts[i]
    if (page.id !== saved[i].id || page.name !== saved[i].name || compareSavedSheetToCanvas(saved[i].bytes, page.source, page.id).length) {
      throw new Error(`图页 ${page.name} 的保存版与采集画布不一致。`)
    }
    if (!compareJlcSchematicMembership(own.index, own.jlceda, target.projectUuid).matched ||
        !compareJlcSchematicMembership(own.index, jlceda, target.projectUuid).matched ||
        !compareJlcSchematicMembership(index, own.jlceda, target.projectUuid).matched) throw new Error(`图页 ${page.name} 的双网表逐脚分组不一致。`)
    return { sheetId: page.id, savedHash: digest(saved[i].bytes), protelHash: digest(page.protel2), jlcHash: digest(page.jlcText) }
  })
  const bytes = Buffer.from(JSON.stringify({ schema: 1, projectUuid: target.projectUuid, projectName, rootSheetId: target.sheetId,
    schematicUuid, sheets: captured.map(({ id, name, parts }) => ({ id, name, parts })), protel2: captured[0].protel2, jlceda,
    hiddenPower: [], native: { manifestHash: digest(manifest), pages: evidence } }))
  compileSimulationSnapshot(bytes)
  return bytes
}
