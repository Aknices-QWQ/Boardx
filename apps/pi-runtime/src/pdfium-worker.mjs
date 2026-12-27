// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { parentPort, workerData } from 'node:worker_threads'
import { createCanvas, ImageData } from '@napi-rs/canvas'
import koffi from 'koffi'

const library = koffi.load(workerData.libraryPath)
const bind = (name, result, ...args) => library.func(name, result, args)
const initialize = bind('FPDF_InitLibrary', 'void')
const openDocument = bind('FPDF_LoadMemDocument64', 'void *', 'void *', 'size_t', 'str')
const closeDocument = bind('FPDF_CloseDocument', 'void', 'void *')
const lastError = bind('FPDF_GetLastError', 'ulong')
const pageCount = bind('FPDF_GetPageCount', 'int', 'void *')
const loadPage = bind('FPDF_LoadPage', 'void *', 'void *', 'int')
const closePage = bind('FPDF_ClosePage', 'void', 'void *')
const pageWidth = bind('FPDF_GetPageWidth', 'double', 'void *')
const pageHeight = bind('FPDF_GetPageHeight', 'double', 'void *')
const pageLabel = bind('FPDF_GetPageLabel', 'ulong', 'void *', 'int', 'void *', 'ulong')
const pageToDevice = bind('FPDF_PageToDevice', 'int', 'void *', 'int', 'int', 'int', 'int', 'int', 'double', 'double', 'void *', 'void *')
const firstBookmark = bind('FPDFBookmark_GetFirstChild', 'void *', 'void *', 'void *')
const nextBookmark = bind('FPDFBookmark_GetNextSibling', 'void *', 'void *', 'void *')
const bookmarkTitle = bind('FPDFBookmark_GetTitle', 'ulong', 'void *', 'void *', 'ulong')
const bookmarkDestination = bind('FPDFBookmark_GetDest', 'void *', 'void *', 'void *')
const destinationPage = bind('FPDFDest_GetDestPageIndex', 'int', 'void *', 'void *')
const loadText = bind('FPDFText_LoadPage', 'void *', 'void *')
const closeText = bind('FPDFText_ClosePage', 'void', 'void *')
const countCharacters = bind('FPDFText_CountChars', 'int', 'void *')
const getText = bind('FPDFText_GetText', 'int', 'void *', 'int', 'int', 'void *')
const getUnicode = bind('FPDFText_GetUnicode', 'uint', 'void *', 'int')
const getLooseCharBox = bind('FPDFText_GetLooseCharBox', 'int', 'void *', 'int', 'void *')
const findStart = bind('FPDFText_FindStart', 'void *', 'void *', 'void *', 'ulong', 'int')
const findNext = bind('FPDFText_FindNext', 'int', 'void *')
const findIndex = bind('FPDFText_GetSchResultIndex', 'int', 'void *')
const findCount = bind('FPDFText_GetSchCount', 'int', 'void *')
const findClose = bind('FPDFText_FindClose', 'void', 'void *')
const countRects = bind('FPDFText_CountRects', 'int', 'void *', 'int', 'int')
const getRect = bind('FPDFText_GetRect', 'int', 'void *', 'int', 'void *', 'void *', 'void *', 'void *')
const createBitmap = bind('FPDFBitmap_CreateEx', 'void *', 'int', 'int', 'int', 'void *', 'int')
const fillBitmap = bind('FPDFBitmap_FillRect', 'int', 'void *', 'int', 'int', 'int', 'int', 'ulong')
const destroyBitmap = bind('FPDFBitmap_Destroy', 'void', 'void *')
const renderBitmap = bind('FPDF_RenderPageBitmap', 'void', 'void *', 'void *', 'int', 'int', 'int', 'int', 'int', 'int')

initialize()
// All PDFium calls stay on this worker. Retain the document's input buffer for the lifetime of its native handle.
const documents = new Map()
const maxDocuments = 3
const coordinateScale = 1_000_000
const coordinate = Buffer.alloc(8)
const position = Buffer.alloc(32)
const doubles = [0, 8, 16, 24].map(offset => position.subarray(offset, offset + 8))

function document(key, input) {
  let doc = documents.get(key)
  if (!doc) {
    if (!input) return
    const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
    const handle = openDocument(bytes, bytes.length, null)
    if (!handle) {
      const code = lastError()
      throw new Error(code === 4 ? 'PDF 需要密码。' : `PDFium 无法打开 PDF（错误 ${code}）。`)
    }
    doc = { handle, bytes, pages: pageCount(handle), searches: new Map() }
  }
  documents.delete(key)
  documents.set(key, doc)
  if (documents.size > maxDocuments) {
    const oldest = documents.keys().next().value
    closeDocument(documents.get(oldest).handle)
    documents.delete(oldest)
  }
  return doc
}

function withPage(doc, number, run) {
  if (!Number.isInteger(number) || number < 1 || number > doc.pages) throw new Error('PDF 页码超出范围。')
  const page = loadPage(doc.handle, number - 1)
  if (!page) throw new Error(`PDFium 无法读取第 ${number} 页。`)
  try { return run(page) } finally { closePage(page) }
}

function withText(page, run) {
  const text = loadText(page)
  if (!text) throw new Error('PDFium 无法提取该页的文字。')
  try { return run(text, countCharacters(text)) } finally { closeText(text) }
}

function wideString(read) {
  const length = read(null, 0)
  if (length < 2 || length > 16_384) return undefined
  const bytes = Buffer.alloc(length)
  const actual = read(bytes, bytes.length)
  return actual >= 2 && actual <= bytes.length ? bytes.toString('utf16le', 0, actual - 2) || undefined : undefined
}

function info(doc) {
  if (doc.info) return doc.info
  const outline = []
  const visit = (parent, depth) => {
    if (depth > 12) return
    for (let node = firstBookmark(doc.handle, parent); node && outline.length < 500; node = nextBookmark(doc.handle, node)) {
      const title = wideString((data, length) => bookmarkTitle(node, data, length))
      const dest = bookmarkDestination(doc.handle, node)
      const index = dest ? destinationPage(doc.handle, dest) : -1
      outline.push({ title, depth, page: index >= 0 && index < doc.pages ? index + 1 : undefined })
      visit(node, depth + 1)
    }
  }
  visit(null, 0)
  return doc.info = { pages: doc.pages, outline }
}

function textRange(text, start, count) {
  if (count < 1) return ''
  const bytes = Buffer.alloc((count + 1) * 2)
  const written = getText(text, start, count, bytes)
  return bytes.toString('utf16le', 0, Math.min(bytes.length, Math.max(0, written - 1) * 2))
}

function devicePoint(page, x, y) {
  if (!pageToDevice(page, 0, 0, coordinateScale, coordinateScale, 0, x, y, coordinate, coordinate.subarray(4))) return []
  return [coordinate.readInt32LE(0) / coordinateScale, coordinate.readInt32LE(4) / coordinateScale]
}

function rectangle(page, left, top, right, bottom) {
  const [x0, y0] = devicePoint(page, left, top)
  const [x1, y1] = devicePoint(page, right, bottom)
  if (![x0, y0, x1, y1].every(Number.isFinite)) return undefined
  return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)]
}

function joined(a, b) {
  return a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : b
}

function readPage(doc, request) {
  const number = request.page
  return withPage(doc, number, page => withText(page, (text, count) => {
    const label = wideString((data, length) => pageLabel(doc.handle, number - 1, data, length))
    if (!request.layout) return { page: number, pages: doc.pages, label, text: textRange(text, 0, Math.min(count, 24_001)).trim(), truncated: count > 24_000 }
    const pieces = []
    const limit = Math.min(count, 24_000)
    let word = '', box
    const push = () => {
      if (box && word) pieces.push({ text: word, box })
      word = ''; box = undefined
    }
    for (let index = 0; index < limit; index++) {
      const code = getUnicode(text, index)
      const char = code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
      if (!char || /\s/u.test(char)) { push(); continue }
      if (!getLooseCharBox(text, index, position)) continue
      const [left, top, right, bottom] = [0, 4, 8, 12].map(offset => position.readFloatLE(offset))
      const part = rectangle(page, left, top, right, bottom)
      if (!part) continue
      word += char
      box = joined(box, part)
    }
    push()
    return { page: number, pages: doc.pages, label, pieces, truncated: count > limit }
  }))
}

const identifier = /^[\p{L}\p{N}_][\p{L}\p{N}_.+/-]*$/u
const tokenChar = /[\p{L}\p{N}_]/u
const ideographic = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u

function boundary(text, query, start, length, count) {
  if (!identifier.test(query) || ideographic.test(query)) return true
  const neighbor = index => index >= 0 && index < count ? String.fromCodePoint(getUnicode(text, index) || 0) : ''
  const prefix = neighbor(start - 1), suffix = neighbor(start + length)
  return !tokenChar.test(prefix) && !(prefix === '-' && tokenChar.test(neighbor(start - 2))) && !tokenChar.test(suffix) && !['+', '-', '−'].includes(suffix)
}

function hitRegion(page, text, start, length) {
  let box
  const rectangles = Math.min(64, countRects(text, start, length))
  for (let index = 0; index < rectangles; index++) {
    if (!getRect(text, index, ...doubles)) continue
    const rect = rectangle(page, ...doubles.map(value => value.readDoubleLE()))
    if (rect) box = joined(box, rect)
  }
  if (box) return box.map(n => Math.max(0, Math.min(1, n)))
}

function search(doc, request) {
  const searchKey = JSON.stringify(request)
  const cached = doc.searches.get(searchKey)
  if (cached) return cached
  const from = request.from ?? 1, requestedTo = request.to ?? doc.pages
  if (from > doc.pages || requestedTo < from || requestedTo > doc.pages) throw new Error('PDF 搜索页码超出范围。')
  const to = Math.min(requestedTo, from + 199)
  const results = request.queries.map(query => ({ query, count: 0, matches: [] }))
  const needles = results.map(({ query }) => Buffer.from(`${query}\0`, 'utf16le'))
  const scannedWithoutText = []
  const comparable = value => request.caseSensitive ? value : value.toLowerCase()
  for (let number = from; number <= to; number++) withPage(doc, number, page => withText(page, (text, count) => {
    if (count <= 0) { scannedWithoutText.push(number); return }
    results.forEach((result, i) => {
      const finder = findStart(text, needles[i], request.caseSensitive ? 1 : 0, 0)
      if (!finder) return
      try {
        while (findNext(finder)) {
          const start = findIndex(finder), length = findCount(finder)
          const original = textRange(text, start, length)
          if (comparable(original) !== comparable(result.query) || !boundary(text, result.query, start, length, count)) continue
          result.count++
          if (result.count <= request.offset || result.matches.length >= request.limit) continue
          const begin = Math.max(0, start - 100)
          result.matches.push({ page: number, text: original, context: textRange(text, begin, Math.min(count - begin, start + length + 100 - begin)).trim(), region: hitRegion(page, text, start, length) })
        }
      } finally { findClose(finder) }
    })
  }))
  const result = { pages: doc.pages, from, to, nextPage: to < requestedTo ? to + 1 : undefined, scannedWithoutText,
    results: results.map(({ query, count, matches }) => ({ query, count, matches, nextOffset: count > request.offset + matches.length ? request.offset + matches.length : undefined })) }
  if (doc.searches.size >= 16) doc.searches.delete(doc.searches.keys().next().value)
  doc.searches.set(searchKey, result)
  return result
}

function view(doc, request) {
  return withPage(doc, request.page, page => {
    const region = request.region ?? [0, 0, 1, 1]
    const width = pageWidth(page), height = pageHeight(page)
    if (!(width > 0 && height > 0)) throw new Error('PDF 页面的尺寸无效。')
    const regionWidth = (region[2] - region[0]) * width, regionHeight = (region[3] - region[1]) * height
    const scale = request.fitRegion === false
      ? Math.min(1600 / width, Math.sqrt(9_000_000 / (width * height)))
      : 1600 / Math.max(regionWidth, regionHeight)
    const fullWidth = Math.ceil(width * scale), fullHeight = Math.ceil(height * scale)
    if (!Number.isSafeInteger(fullWidth) || !Number.isSafeInteger(fullHeight) || fullWidth > 100_000 || fullHeight > 100_000) throw new Error('截图区域太小，无法按指定比例渲染。')
    const x = Math.floor(region[0] * fullWidth), y = Math.floor(region[1] * fullHeight)
    const w = Math.ceil(region[2] * fullWidth) - x, h = Math.ceil(region[3] * fullHeight) - y
    const pixels = new Uint8ClampedArray(w * h * 4)
    const bitmap = createBitmap(w, h, 4, pixels, w * 4) // BGRA
    if (!bitmap) throw new Error('PDFium 无法创建截图缓冲区。')
    try {
      fillBitmap(bitmap, 0, 0, w, h, 0xffffffff)
      renderBitmap(bitmap, page, -x, -y, fullWidth, fullHeight, 0, 0x02 | 0x10) // annotations, reverse byte order (RGBA)
      const canvas = createCanvas(w, h)
      canvas.getContext('2d').putImageData(new ImageData(pixels, w, h), 0, 0)
      return canvas.encodeSync('png')
    } finally { destroyBitmap(bitmap) }
  })
}

parentPort.on('message', ({ id, key, bytes, request }) => {
  try {
    const doc = document(key, bytes)
    if (!doc) { parentPort.postMessage({ id, missing: true }); return }
    const handlers = { info, read: readPage, search, view }
    const result = handlers[request.action](doc, request)
    parentPort.postMessage({ id, result })
  } catch (error) {
    parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
  }
})
