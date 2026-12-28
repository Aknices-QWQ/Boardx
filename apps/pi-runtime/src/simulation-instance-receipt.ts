// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { edaDocumentTabStateScript } from './easyeda-document-state.js'
import type { mapArchivedSchematicInstances } from './simulation-hierarchy-mapping.js'

type CanvasIdentity = { projectUuid: string; uuid: string; tabId: string; parentProjectUuid: string }
type CanvasPart = { id: string; ref: string; uniqueId: string; pins: { number: string; name: string }[] }
export type InstanceCanvasReceipt = { before: CanvasIdentity; after: CanvasIdentity; parts: CanvasPart[] }
type HierarchyMapping = ReturnType<typeof mapArchivedSchematicInstances>

// The caller must already have activated the instance page. Do not substitute
// an expected ID for any field returned by the editor, or switch tabs here.
export function instanceCanvasReadScript(projectUuid: string, expectedPath: string) {
  return `${edaDocumentTabStateScript}
const expected = ${JSON.stringify({ projectUuid, documentId: expectedPath })};
async function observeInstance() {
  const project = await eda.dmt_Project.getCurrentProjectInfo();
  const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  if (project?.uuid !== expected.projectUuid || doc?.parentProjectUuid !== expected.projectUuid || doc?.uuid !== expected.documentId ||
      doc.tabId !== expected.documentId + '@' + expected.projectUuid) throw Error('活动实例路径或工程不符。');
  return { projectUuid: project.uuid, uuid: doc.uuid, tabId: doc.tabId, parentProjectUuid: doc.parentProjectUuid };
}
async function checkInstance() {
  const state = await edaDocumentTabState(expected);
  if (!state.active) throw Error('活动实例路径或工程不符。');
  if (!['clean', 'unmarked'].includes(state.state)) throw Error('活动实例页有草稿或标签状态不明。');
  const persist = await eda.sch_SourceDocument.getPersistState({ projectId: expected.projectUuid });
  if (persist?.ok !== true || persist.value?.isFolder !== true || persist.value.pendingManifest !== false ||
      !Array.isArray(persist.value.pendingDocs) || persist.value.pendingDocs.length || persist.value.lastError) throw Error('实例工程尚未保存或持久化状态不明。');
  return observeInstance();
}
await observeInstance();
if ((await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 6000 }))?.ok !== true) throw Error('实例画布尚未同步。');
const before = await checkInstance();
const items = await eda.sch_PrimitiveComponent.getAll();
if (!Array.isArray(items)) throw Error('未取得实例画布器件。');
const parts = [];
for (const item of items.filter(item => item.getState_ComponentType() === 'part')) {
  const id = item.getState_PrimitiveId();
  const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id);
  if (!id || !Array.isArray(pins) || !pins.length || pins.length > 200 || parts.length >= 200) throw Error('实例画布引脚不完整或超出范围。');
  parts.push({ id, ref: item.getState_Designator(), uniqueId: item.getState_UniqueId(),
    pins: pins.map(pin => ({ number: String(pin.getState_PinNumber() ?? ''), name: pin.getState_PinName() ?? '' })) });
}
return { before, after: await checkInstance(), parts };`
}

// This compares editor observations to a separately verified two-format
// mapping. A template receipt, even with the correct pin count, is inadequate.
export function verifyInstanceCanvasReceipts(mapping: HierarchyMapping, receipts: InstanceCanvasReceipt[]) {
  const { projectUuid, instances } = mapping
  const byPath = new Map(receipts.map(receipt => [receipt.before.uuid, receipt]))
  if (receipts.length !== instances.length || byPath.size !== instances.length) throw new Error('实例画布回执缺失或重复。')
  return instances.map(({ expectedPath, blockRef, parts }) => {
    const receipt = byPath.get(expectedPath)
    if (!receipt || [receipt.before, receipt.after].some(doc => doc.projectUuid !== projectUuid || doc.parentProjectUuid !== projectUuid ||
      doc.uuid !== expectedPath || doc.tabId !== `${expectedPath}@${projectUuid}`)) throw new Error(`${blockRef} 的活动实例路径或工程不符。`)
    const byRef = new Map(receipt.parts.map(part => [part.ref, part]))
    if (receipt.parts.length !== parts.length || byRef.size !== parts.length || new Set(receipt.parts.map(part => part.id)).size !== parts.length) {
      throw new Error(`${blockRef} 的实例画布器件不完整或重复。`)
    }
    const verifiedParts = parts.map(expected => {
      const actual = byRef.get(expected.nativeRef)
      if (!actual?.id || actual.uniqueId !== expected.nativeUniqueId) throw new Error(`${expected.nativeRef} 的实例画布器件身份与双网表不符。`)
      const pins = new Map(actual.pins.map(pin => [pin.number, pin.name]))
      if (actual.pins.length !== expected.pins.length || pins.size !== expected.pins.length ||
          expected.pins.some(pin => pins.get(pin.number) !== pin.name)) throw new Error(`${expected.nativeRef} 的实例画布引脚与模板不符。`)
      return { canvasPartId: actual.id, templatePartId: expected.templatePartId, ref: actual.ref, uniqueId: actual.uniqueId, pins: expected.pins }
    })
    return { blockRef, path: receipt.before.uuid, parts: verifiedParts }
  })
}
