// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { inflateRawSync } from 'node:zlib'
import { readMarkersScript } from './schematic-markers.js'
import { edaDocumentTabStateScript } from './easyeda-document-state.js'
import { crop, PhotonImage, resize, SamplingFilter } from '@silvia-odwyer/photon-node'
import { fingerprint, traceActive, traceObservation } from './sch-dev/capture.js'

type Bounds = { minX: number; minY: number; maxX: number; maxY: number }
type NamedBounds = { name: string; bounds: Bounds }
type Target = { projectUuid: string; sheetId: string }
type ExportedSheet = {
  sheetName: string
  bounds: Bounds
  components: NamedBounds[]
  labels: NamedBounds[]
  frames: Bounds[]
  renderSource?: 'native_region' | 'native_export' | 'native_archive'
  png: { data: string; method: 0 | 8 }
}
export type SchematicHotspot =
  | { regionId: string }
  | { designators: string[] }
  | { label: string }
  | { rectangle: { x: number; y: number; width: number; height: number } }

// This function runs in the editor command space, where Node and browser globals may be absent.
export function schematicImageScript(target: Target, activeOnly = false) {
  return `${edaDocumentTabStateScript}
const target = JSON.parse(${JSON.stringify(JSON.stringify(target))});
const project = await eda.dmt_Project.getCurrentProjectInfo();
if (project?.uuid !== target.projectUuid) throw new Error('嘉立创 EDA 当前工程与目标不一致。');
const page = await eda.dmt_Schematic.getSchematicPageInfo(target.sheetId);
if (page?.uuid !== target.sheetId) throw new Error('目标原理图页不存在。');
const current = () => eda.dmt_SelectControl.getCurrentDocumentInfo();
const activePageId = async () => (await current())?.uuid;
const original = await current();
const switched = original?.uuid !== page.uuid;
if (switched && ${activeOnly}) throw new Error('活动图页已切换，未打开其他图页。');
if (switched && !original?.tabId) throw new Error('无法恢复当前文档，不能切换图页读取。');
if (switched) await assertEdaMaySwitchTabs();
try {
  if (switched) {
    const tabId = await eda.dmt_EditorControl.openDocument(page.uuid);
    if (!tabId) throw new Error('无法打开目标原理图页。');
    if (eda.dmt_EditorControl.waitForDocumentReady && !await eda.dmt_EditorControl.waitForDocumentReady(tabId, 5000)) {
      throw new Error('目标原理图页未就绪。');
    }
    if (!await eda.dmt_EditorControl.activateDocument(tabId)) throw new Error('无法激活目标原理图页。');
  }
  if (await activePageId() !== page.uuid) throw new Error('无法确认目标原理图页已激活。');
  const markers = await (${readMarkersScript})();
  if (!markers.length) return await exportPage();
  const tabId = (await current())?.tabId;
  const editor = eda.dmt_EditorControl;
  if (!tabId || await activePageId() !== page.uuid || !await editor.removeIndicatorMarkers(tabId)) throw Error('无法隔离临时彩框。');
  try {
    return await exportPage();
  } finally {
    for (const {shape,color} of markers) {
      if (!await editor.generateIndicatorMarkers([shape],{...color,alpha:1},2,false,tabId)) throw Error('导出后未能恢复临时彩框。');
    }
  }
} finally {
  if (switched && await activePageId() === page.uuid && (!await eda.dmt_EditorControl.activateDocument(original.tabId) || await activePageId() !== original.uuid)) {
    throw new Error('无法恢复读取前的活动文档。');
  }
}

async function exportPage() {
const primitives = await Promise.all([
  eda.sch_PrimitiveComponent.getAll(), eda.sch_PrimitiveWire.getAll(),
  eda.sch_PrimitiveRectangle.getAll(), eda.sch_PrimitiveText.getAll(),
  eda.sch_PrimitiveCircle.getAllPrimitiveId(), eda.sch_PrimitiveArc.getAllPrimitiveId(),
  eda.sch_PrimitivePolygon.getAllPrimitiveId(), eda.sch_PrimitiveBus.getAllPrimitiveId(),
  eda.sch_PrimitiveObject.getAllPrimitiveId(),
]);
const [componentItems, wires, rectangleItems, textItems, ...otherIds] = primitives;
const id = item => item.getState_PrimitiveId();
const getBounds = item => eda.sch_Primitive.getPrimitivesBBox([id(item)]);
const bounds = await eda.sch_Primitive.getPrimitivesBBox([
  ...[...componentItems, ...wires, ...rectangleItems, ...textItems].map(id), ...otherIds.flat(),
]);
if (!bounds || bounds.maxX <= bounds.minX || bounds.maxY <= bounds.minY) throw new Error('目标图页没有可定位的原理图图元。');
async function namedBounds(items, getName) {
  const result = [];
  for (const item of items) {
    const name = getName(item)?.trim();
    if (!name) continue;
    const bounds = await getBounds(item);
    if (bounds) result.push({ name, bounds });
  }
  return result;
}
const components = await namedBounds(componentItems, item => item.getState_Designator());
const labels = await namedBounds(textItems, item => item.getState_Content());
const frames = (await Promise.all(rectangleItems.map(getBounds))).filter(Boolean);
if (await activePageId() !== page.uuid) throw new Error('读取期间活动图页已切换，请重试。');

function selectEntry(bytes, pages, schematicName) {
  if (bytes[0] === 137 && bytes[1] === 80) return { bytes, method: 0 };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = offset => view.getUint16(offset, true);
  const dword = offset => view.getUint32(offset, true);
  const floor = Math.max(0, bytes.length - 65557);
  let end = bytes.length - 22;
  while (end >= floor && dword(end) !== 0x06054b50) end--;
  if (end < floor) throw new Error('无法读取嘉立创 EDA 的 PNG 导出包。');
  let offset = dword(end + 16);
  const matches = [];
  for (let index = 0; index < word(end + 10); index++) {
    if (dword(offset) !== 0x02014b50) throw new Error('PNG 导出包目录损坏。');
    const length = word(offset + 28);
    const encoded = Array.from(bytes.subarray(offset + 46, offset + 46 + length), byte => '%' + byte.toString(16).padStart(2, '0')).join('');
    const name = decodeURIComponent(encoded);
    if (name.toLowerCase().endsWith('.png') && name.includes('-' + page.name + '_')) {
      matches.push({ name, method: word(offset + 10), length: dword(offset + 20), entry: dword(offset + 42) });
    }
    offset += 46 + length + word(offset + 30) + word(offset + 32);
  }
  const pageNames = pages.filter(item => item.name === page.name);
  const candidates = matches.length > 1 || pageNames.length > 1
    ? matches.filter(item => schematicName && item.name.startsWith('SCH_' + schematicName + '_'))
    : matches;
  if (candidates.length !== 1) throw new Error('无法在 PNG 导出包中唯一定位图页「' + page.name + '」。');
  const { entry, method, length } = candidates[0];
  if (dword(entry) !== 0x04034b50 || (method !== 0 && method !== 8)) throw new Error('无法解码目标图页的 PNG 文件。');
  const start = entry + 30 + word(entry + 26) + word(entry + 28);
  if (start + length > bytes.length) throw new Error('PNG 导出包内容不完整。');
  return { bytes: bytes.subarray(start, start + length), method };
}
function base64(bytes) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let output = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const value = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
    output += alphabet[value >>> 18] + alphabet[(value >>> 12) & 63]
      + (i + 1 < bytes.length ? alphabet[(value >>> 6) & 63] : '=')
      + (i + 2 < bytes.length ? alphabet[value & 63] : '=');
  }
  return output;
}
const metadata = { sheetName: page.name, bounds, components, labels, frames };
// Reserve room for UTF-8 metadata, base64 expansion and the CLI JSON envelope.
const byteLimit = Math.floor((3950000 - JSON.stringify(metadata).length * 3) / 4) * 3;
async function readPng(file) {
  if (!file?.size || file.size > byteLimit) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length < 24 || bytes.length > byteLimit || bytes[0] !== 137 || bytes[1] !== 80) return;
  const header = new DataView(bytes.buffer);
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  if (width && height && width * height <= 40_000_000) return { data: base64(bytes), method: 0 };
}
const schematicName = (await eda.dmt_Schematic.getSchematicInfo?.(page.parentSchematicUuid))?.name;
const region = { minX: bounds.minX - 10, minY: bounds.minY - 10, maxX: bounds.maxX + 10, maxY: bounds.maxY + 10 };
// The region renderer doesn't start the document export workflow or synchronize other pages.
let png;
if (schematicName && eda.sch_Document?.renderRegion) {
  const aspect = (region.maxY - region.minY) / (region.maxX - region.minX);
  const width = Math.max(1, Math.min(3072, Math.floor(3072 / aspect)));
  try {
    const result = await eda.sch_Document.renderRegion({ projectId: target.projectUuid, schematicName,
      pageName: page.name, region, format: 'png', width });
    if (result?.ok) png = await readPng(result.value);
  } catch {
    // Older editors may not support the same region-rendering options.
  }
  if (await activePageId() !== page.uuid) throw new Error('导出期间活动图页已切换，请重试。');
  if (png) return { ...metadata, bounds: region, png, renderSource: 'native_region' };
}
try {
  png = await readPng(await eda.sch_ManufactureData.getExportDocumentFile?.('Boardx-schematic', 'PNG', undefined, 'Current Schematic Page'));
} catch {
  // Older editors or unsupported export settings use the legacy export below.
}
if (await activePageId() !== page.uuid) throw new Error('导出期间活动图页已切换，请重试。');
if (png) return { ...metadata, png, renderSource: 'native_export' };

const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
for (const width of [4096, 3072, 2048]) {
  const file = await eda.sch_ManufactureData.getPngFile('Boardx-schematic', { width });
  if (!file?.size) throw new Error('嘉立创 EDA 未返回原理图 PNG。');
  if (await activePageId() !== page.uuid) throw new Error('导出期间活动图页已切换，请重试。');
  const entry = selectEntry(new Uint8Array(await file.arrayBuffer()), pages, schematicName);
  if (entry.bytes.length <= byteLimit) {
    return { ...metadata, png: { data: base64(entry.bytes), method: entry.method }, renderSource: 'native_archive' };
  }
}
throw new Error('目标图页 PNG 超出 CLI 返回大小限制。');
}`
}

type PixelRect = { left: number; top: number; right: number; bottom: number }
type Region = { id: string; rect: PixelRect; label?: string; designators: string[] }
const overviewSize = 1400
const pngSignature = '89504e470d0a1a0a'

function contains(outer: Bounds, inner: Bounds) {
  return outer.minX <= inner.minX && outer.maxX >= inner.maxX && outer.minY <= inner.minY && outer.maxY >= inner.maxY
}

function area(bounds: Bounds) {
  return (bounds.maxX - bounds.minX) * (bounds.maxY - bounds.minY)
}

function isInside(rect: PixelRect, x: number, y: number) {
  return rect.left <= x && x < rect.right && rect.top <= y && y < rect.bottom
}

function combine(items: NamedBounds[]): Bounds {
  return {
    minX: Math.min(...items.map(item => item.bounds.minX)),
    minY: Math.min(...items.map(item => item.bounds.minY)),
    maxX: Math.max(...items.map(item => item.bounds.maxX)),
    maxY: Math.max(...items.map(item => item.bounds.maxY)),
  }
}

function createImageRegions(sheet: ExportedSheet, width: number, height: number) {
  const page = sheet.bounds
  const scaleX = width / (page.maxX - page.minX)
  const scaleY = height / (page.maxY - page.minY)
  const pixels = (bounds: Bounds, padX = 0, padY = padX): PixelRect => ({
    left: Math.max(0, Math.floor((bounds.minX - page.minX - padX) * scaleX)),
    top: Math.max(0, Math.floor((page.maxY - bounds.maxY - padY) * scaleY)),
    right: Math.min(width, Math.ceil((bounds.maxX - page.minX + padX) * scaleX)),
    bottom: Math.min(height, Math.ceil((page.maxY - bounds.minY + padY) * scaleY)),
  })
  const frames = sheet.frames.filter(frame => area(frame) > 0).sort((a, b) => area(a) - area(b))
  const designatorsIn = (rect: PixelRect) => Array.from(new Set(sheet.components.filter(({ bounds }) => {
    const centerX = ((bounds.minX + bounds.maxX) / 2 - page.minX) * scaleX
    const centerY = (page.maxY - (bounds.minY + bounds.maxY) / 2) * scaleY
    return isInside(rect, centerX, centerY)
  }).map(item => item.name))).slice(0, 12)
  const labels = sheet.labels.filter(item => item.name.length <= 48)
  const named: Region[] = []
  const usedFrames = new Set<Bounds>()
  for (const item of [...labels].sort((a, b) => (b.bounds.maxY - b.bounds.minY) - (a.bounds.maxY - a.bounds.minY))) {
    const frame = frames.find(frame => contains(frame, item.bounds))
    if (!frame || usedFrames.has(frame)) continue
    const rect = pixels(frame, 8)
    const designators = designatorsIn(rect)
    if (!designators.length) continue
    usedFrames.add(frame)
    named.push({ id: `section-${named.length + 1}`, label: item.name, rect, designators })
    if (named.length === 20) break
  }

  const rows = Math.ceil(height / 1200)
  const columns = Math.ceil(width / 1200)
  const grid: Region[] = []
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const rect = {
        left: Math.max(0, Math.floor(column * width / columns) - 48),
        top: Math.max(0, Math.floor(row * height / rows) - 48),
        right: Math.min(width, Math.ceil((column + 1) * width / columns) + 48),
        bottom: Math.min(height, Math.ceil((row + 1) * height / rows) + 48),
      }
      grid.push({ id: `r${row + 1}c${column + 1}`, rect, designators: designatorsIn(rect) })
    }
  }
  return { pixels, frames, labels, named, grid }
}

type ImageRegions = ReturnType<typeof createImageRegions>

function resolveHotspot(hotspot: SchematicHotspot, sheet: ExportedSheet, regions: ImageRegions, width: number, height: number) {
  if ('regionId' in hotspot) {
    const region = [...regions.named, ...regions.grid].find(item => item.id === hotspot.regionId)
    if (!region) throw new Error('找不到热点区域编号，请先读取图页概览。')
    return region
  }
  if ('rectangle' in hotspot) {
    const { x, y, width: fractionWidth, height: fractionHeight } = hotspot.rectangle
    if (![x, y, fractionWidth, fractionHeight].every(Number.isFinite)
      || x < 0 || y < 0 || fractionWidth <= 0 || fractionHeight <= 0
      || x + fractionWidth > 1 + Number.EPSILON || y + fractionHeight > 1 + Number.EPSILON) {
      throw new Error('热点矩形必须位于图面内。坐标以左上角为原点，范围为 0–1。')
    }
    return { rect: {
      left: Math.floor(x * width), top: Math.floor(y * height),
      right: Math.min(width, Math.ceil((x + fractionWidth) * width)),
      bottom: Math.min(height, Math.ceil((y + fractionHeight) * height)),
    } }
  }
  if ('label' in hotspot) {
    const label = hotspot.label.trim().toLowerCase()
    const matches = regions.labels.filter(item => item.name.toLowerCase() === label)
    if (matches.length !== 1) throw new Error('无法唯一定位图面标签，请根据概览指定区域编号或矩形。')
    const bounds = matches[0].bounds
    const frame = regions.frames.find(candidate => contains(candidate, bounds))
    return { label: matches[0].name, rect: regions.pixels(frame ?? bounds, frame ? 8 : 90) }
  }

  const names = [...new Set(hotspot.designators.map(name => name.trim().toUpperCase()))]
  const components = sheet.components.filter(item => names.includes(item.name.toUpperCase()))
  const found = new Set(components.map(item => item.name.toUpperCase()))
  const missing = names.filter(name => !found.has(name))
  if (missing.length) throw new Error(`当前图页未找到器件 ${missing.join('、')}。`)
  if (!components.length) throw new Error('请提供至少一个器件位号。')
  const bounds = combine(components)
  const frame = regions.frames.find(candidate => contains(candidate, bounds)
    && candidate.maxX - candidate.minX < (sheet.bounds.maxX - sheet.bounds.minX) * 0.65
    && candidate.maxY - candidate.minY < (sheet.bounds.maxY - sheet.bounds.minY) * 0.65)
  return { designators: names, rect: regions.pixels(frame ?? bounds, frame ? 8 : 90) }
}

export function createSchematicImageResult(sheet: ExportedSheet, target: Target, hotspot?: SchematicHotspot) {
  const bytes = Buffer.from(sheet.png.data, 'base64')
  const png = sheet.png.method === 8 ? inflateRawSync(bytes, { maxOutputLength: 24 * 1024 * 1024 }) : bytes
  if (png.subarray(0, 8).toString('hex') !== pngSignature) throw new Error('嘉立创 EDA 返回的图页文件不是 PNG。')
  const source = PhotonImage.new_from_byteslice(png)
  try {
    const width = source.get_width()
    const height = source.get_height()
    const regions = createImageRegions(sheet, width, height)
    const region = hotspot ? resolveHotspot(hotspot, sheet, regions, width, height) : undefined
    const rect = region?.rect
    if (rect && (rect.right <= rect.left || rect.bottom <= rect.top)) throw new Error('热点在图页图像之外。')
    const scale = Math.min(1, overviewSize / Math.max(width, height))
    const image = rect ? crop(source, rect.left, rect.top, rect.right, rect.bottom)
      : scale < 1 ? resize(source, Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)), SamplingFilter.Lanczos3)
        : source
    try {
      const describeRect = ({ left, top, right, bottom }: PixelRect) => ({
        x: left / width, y: top / height, width: (right - left) / width, height: (bottom - top) / height,
      })
      const details = {
        ...target,
        sheetName: sheet.sheetName,
        view: rect ? 'hotspot' : 'overview',
        width: image.get_width(),
        height: image.get_height(),
        sourceWidth: width,
        sourceHeight: height,
        ...(region && { hotspot: { ...region, rectangle: describeRect(region.rect) } }),
        ...(!region && { regions: [...regions.named, ...regions.grid].map(({ rect, ...index }) => ({ ...index, rectangle: describeRect(rect) })) }),
      }
      const data = Buffer.from(image.get_bytes()).toString('base64')
      if (traceActive()) traceObservation('sheet.image', { ...details, bounds: sheet.bounds, imageDigest: fingerprint(data), renderSource: sheet.renderSource ?? 'unknown', mapping: 'unbound' },
        { image: `data:image/png;base64,${data}` })
      return {
        content: [
          { type: 'text' as const, text: JSON.stringify(details) },
          { type: 'image' as const, mimeType: 'image/png', data },
        ],
        details,
      }
    } finally {
      if (image !== source) image.free()
    }
  } finally {
    source.free()
  }
}

export type { ExportedSheet }
