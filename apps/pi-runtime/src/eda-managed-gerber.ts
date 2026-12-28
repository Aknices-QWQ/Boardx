// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { withSavedPcbExport } from './pcb-saved-source.js'

type GerberTarget = { projectUuid: string; pcbUuid: string; designator: string }
type Lease = {
  instance: { project: string; manifest: string }
  invoke<T>(source: string, timeout?: number): Promise<T>
}
type Pool = {
  project(session: string): { projectUuid: string; manifest: string } | undefined
  use<T>(session: string, run: (lease: Lease) => Promise<T>, signal?: AbortSignal): Promise<T>
}
type Readback = {
  projectUuid: string; pcbUuid: string; instanceId: string; designator: string; x: number; y: number; rotation: number
}

const maxArchiveBytes = 2_000_000
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export function parseManagedGerberTarget(input: unknown): GerberTarget | undefined {
  if (typeof input !== 'object' || !input || Array.isArray(input) || Object.keys(input).length !== 3) return
  const { projectUuid, pcbUuid, designator } = input as Partial<GerberTarget>
  if (typeof projectUuid === 'string' && /^[a-f0-9]{64}$/.test(projectUuid) &&
      typeof pcbUuid === 'string' && /^[a-f0-9]{16,64}$/.test(pcbUuid) &&
      typeof designator === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(designator)) return { projectUuid, pcbUuid, designator }
}

function rendererGuards(target: GerberTarget) {
  return `
const target = ${JSON.stringify(target)};
const project = await eda.dmt_Project.getCurrentProjectInfo();
if (project?.uuid !== target.projectUuid) throw Error('不是指定的受管工程。');
const active = () => eda.dmt_SelectControl.getCurrentDocumentInfo();
async function observePlacement() {
  const doc = await active();
  if (doc?.uuid !== target.pcbUuid || doc.parentProjectUuid !== target.projectUuid) throw Error('目标 PCB 不是活动文档。');
  const parts = (await eda.pcb_PrimitiveComponent.getAll()).filter(part => part.getState_Designator() === target.designator);
  if (parts.length !== 1) throw Error('不能唯一读取指定器件。');
  const [part] = parts;
  return { projectUuid: project.uuid, pcbUuid: doc.uuid, instanceId: part.getState_PrimitiveId(),
    designator: part.getState_Designator(), x: part.getState_X(), y: part.getState_Y(), rotation: part.getState_Rotation() };
}`
}

function matchPlacement(seen: Readback | undefined, target: GerberTarget, saved: { instanceId: string; xNm: number; yNm: number }) {
  if (!seen || seen.projectUuid !== target.projectUuid || seen.pcbUuid !== target.pcbUuid ||
      seen.designator !== target.designator || seen.instanceId !== saved.instanceId || seen.rotation !== 0 ||
      !Number.isFinite(seen.x) || !Number.isFinite(seen.y) ||
      Math.abs(Math.round(seen.x * 25400) - saved.xNm) > 20 || Math.abs(Math.round(seen.y * 25400) - saved.yNm) > 20) {
    throw new Error('原生 PCB 器件回读与保存版不符。')
  }
}

export async function captureManagedGerber(pool: Pool, session: string, target: GerberTarget, artifactRoot: string, signal?: AbortSignal) {
  const registered = pool.project(session)
  if (registered?.projectUuid !== target.projectUuid) throw new Error('目标与本会话登记的独立工程不一致。')
  const guard = rendererGuards(target)
  const capture = await pool.use(session, async lease => {
    if (lease.instance.project !== target.projectUuid || lease.instance.manifest !== registered.manifest) {
      throw new Error('受管租约与登记工程不一致。')
    }
    const saved = await lease.invoke<{ saved: boolean; placement: Readback }>(`${guard}
if ((await eda.dmt_Pcb.getAllPcbsInfo()).filter(pcb => pcb.uuid === target.pcbUuid).length !== 1) throw Error('目标 PCB 不在工程目录。');
if ((await active())?.uuid !== target.pcbUuid) {
  const editor = eda.dmt_EditorControl;
  const tab = await editor.openDocument(target.pcbUuid);
  if (!tab || !await editor.waitForDocumentReady(tab, 10000) || !await editor.activateDocument(tab)) throw Error('无法激活目标 PCB。');
}
const placement = await observePlacement();
if (placement.rotation !== 0) throw Error('非零旋转的器件不能用作本制造夹具。');
if (await eda.pcb_Document.save() !== true) throw Error('嘉立创未确认保存 PCB。');
return { saved: true, placement: await observePlacement() };`, 65_000)
    if (saved?.saved !== true) throw new Error('嘉立创未确认保存 PCB。')
    return withSavedPcbExport(registered.manifest, target, target.designator, async placement => {
      matchPlacement(saved.placement, target, placement)
      const exported = await lease.invoke<{ before: Readback; after: Readback; base64: string }>(`${guard}
const before = await observePlacement();
if (before.instanceId !== ${JSON.stringify(placement.instanceId)} || before.rotation !== 0) throw Error('保存后器件身份或姿态变化。');
const zip = await eda.pcb_ManufactureData.getGerberFile('Boardx-NPTH');
if (!zip?.size || zip.size > ${maxArchiveBytes}) throw Error('原生制造包不存在或超出大小上限。');
const data = new Uint8Array(await zip.arrayBuffer());
const after = await observePlacement();
let text = '';
for (let i = 0; i < data.length; i += 8192) text += String.fromCharCode(...data.subarray(i, i + 8192));
return { before, after, base64: btoa(text) };`, 65_000)
      matchPlacement(exported?.before, target, placement)
      matchPlacement(exported?.after, target, placement)
      const base64 = exported?.base64
      if (typeof base64 !== 'string' || base64.length > Math.ceil(maxArchiveBytes / 3) * 4) throw new Error('原生制造包编码无效。')
      const archive = Buffer.from(base64, 'base64')
      if (archive.length < 4 || archive.length > maxArchiveBytes || archive.readUInt32LE(0) !== 0x04034b50 || archive.toString('base64') !== base64) {
        throw new Error('原生导出未返回完整的 ZIP 字节。')
      }
      return { archive, instanceId: placement.instanceId }
    }, signal)
  }, signal)

  signal?.throwIfAborted()
  const captureId = randomUUID().replaceAll('-', '')
  const ids = { sessionId: session, captureId }
  const snapshot = { projectUuid: target.projectUuid, pcbUuid: target.pcbUuid,
    manifestSha256: capture.manifestRevision, pcbSha256: capture.boardRevision }
  const save = Buffer.from(JSON.stringify({ kind: 'boardx-managed-pcb-save-v1', ...ids, saved: true, snapshot }, null, 2) + '\n')
  const archive = { sha256: digest(capture.observation.archive), bytes: capture.observation.archive.length }
  const exported = { kind: 'boardx-managed-gerber-v1', method: 'pcb_ManufactureData.getGerberFile/default', ...ids,
    before: snapshot, after: snapshot, saveReceiptSha256: digest(save), archive,
    placement: { instanceId: capture.observation.instanceId, designator: target.designator, rotation: 0 } }

  await mkdir(artifactRoot, { recursive: true })
  const directory = await mkdtemp(join(artifactRoot, 'gerber-'))
  try {
    const pcbDirectory = join(directory, 'pcb')
    await mkdir(pcbDirectory)
    const files = { manifest: join(directory, basename(registered.manifest)), pcb: join(pcbDirectory, capture.pcbFileName),
      saveReceipt: join(directory, 'save.json'), exportReceipt: join(directory, 'export.json'), archive: join(directory, 'native-gerber.zip') }
    await writeFile(files.manifest, capture.manifestBytes, { flag: 'wx' })
    await writeFile(files.pcb, capture.pcbBytes, { flag: 'wx' })
    await writeFile(files.saveReceipt, save, { flag: 'wx' })
    await writeFile(files.archive, capture.observation.archive, { flag: 'wx' })
    await writeFile(files.exportReceipt, JSON.stringify(exported, null, 2) + '\n', { flag: 'wx' })
    signal?.throwIfAborted()
    return { status: 'managed_gerber_captured', ...ids, target, files, archive }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
