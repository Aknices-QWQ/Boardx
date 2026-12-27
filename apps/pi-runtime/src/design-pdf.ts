// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import type { DesignStore } from './design-store.js'
import { pdfDocument, type PdfBox } from './pdfium.js'

const format = 2
const maxPages = 500
const maxRows = 220
const maxIndexedText = 3_000_000
type Box = PdfBox
type Row = { text: string; box: Box; columns: number; location?: string }
type Page = { page: number; label?: string; sections: string[]; rows: Row[]; clipped: boolean }
type Index = { hash: string; pages: Page[]; total: number }

function bounds(boxes: Box[]): Box {
  return [Math.min(...boxes.map(b => b[0])), Math.min(...boxes.map(b => b[1])),
    Math.max(...boxes.map(b => b[2])), Math.max(...boxes.map(b => b[3]))]
}

function expand(box: Box, edges: Box): Box {
  return [Math.max(0, box[0] - edges[0]), Math.max(0, box[1] - edges[1]), Math.min(1, box[2] + edges[2]), Math.min(1, box[3] + edges[3])]
}

function location(value: string) {
  return value.match(/^(?:table|figure|fig\.?|图|表)\s*[A-Z]?\d+(?:[.\-–]\d+)*/iu)?.[0]
}

function heading(row: Row) {
  return row.columns === 1 && row.text.length <= 110 && (location(row.text) || /^\d+(?:\.\d+)*[.)]?\s+\p{L}/u.test(row.text) || /^[A-Z][A-Z &/()-]{6,}$/.test(row.text))
}

function layout(pieces: { text: string; box: Box }[]) {
  pieces.sort((a, b) => a.box[3] - b.box[3])
  const lines: (typeof pieces)[] = []
  for (const piece of pieces) {
    const last = lines.at(-1)
    if (last && Math.abs(last[0].box[3] - piece.box[3]) <= Math.max(0.0025, (piece.box[3] - piece.box[1]) * 0.32)) last.push(piece)
    else lines.push([piece])
  }
  const rows = lines.slice(0, maxRows).map(line => {
    line.sort((a, b) => a.box[0] - b.box[0])
    const cells: string[] = []
    line.forEach(({ text, box }, i) => {
      if (!i || box[0] - line[i - 1].box[2] > 0.014) cells.push(text)
      else cells[cells.length - 1] += ` ${text}`
    })
    const text = cells.join(' | ').slice(0, 1000)
    return { text, columns: cells.length, box: bounds(line.map(part => part.box)), location: location(text) }
  })
  return { rows, clipped: lines.length > maxRows }
}

function cachedResource(store: DesignStore, hash: string, signal?: AbortSignal) {
  return pdfDocument(JSON.stringify([store.workspace, store.project, hash]), () => store.resource(hash), signal)
}

export function readPdf(store: DesignStore, hash: string, page: number) {
  return cachedResource(store, hash).read(page)
}

async function build(store: DesignStore, hash: string): Promise<Index> {
  const pdf = cachedResource(store, hash)
  const { outline, pages: total } = await pdf.info()
  const sections = new Map<number, string[]>()
  for (const { page, title } of outline) {
    if (!page || !title) continue
    const titles = sections.get(page) ?? []
    if (titles.length < 12) sections.set(page, [...titles, title.slice(0, 160)])
  }
  const pages: Page[] = []
  let indexedText = 0
  for (let num = 1; num <= Math.min(total, maxPages) && indexedText < maxIndexedText; num++) {
    const { pieces, truncated, label } = await pdf.layout(num)
    const { rows, clipped } = layout(pieces)
    indexedText += rows.reduce((sum, row) => sum + row.text.length, 0)
    pages.push({ page: num, label, sections: [...new Set([...(sections.get(num) ?? []), ...rows.filter(heading).map(row => row.text)])].slice(0, 20), rows, clipped: truncated || clipped })
  }
  const index = { hash, total, pages }
  await store.cachePdfIndex(hash, format, index)
  return index
}

const building = new Map<string, Promise<Index>>()
async function pdfIndex(store: DesignStore, hash: string) {
  const key = JSON.stringify([store.workspace, store.project, hash])
  const existing = building.get(key)
  if (existing) return existing
  const task = (async () => {
    const current = await store.readPdfIndex(hash, format).catch(() => undefined) as Index | undefined
    if (current?.hash === hash && Array.isArray(current.pages)) return current
    return build(store, hash)
  })().finally(() => building.delete(key))
  building.set(key, task)
  return task
}

const stopWords = new Set(['and', 'the', 'for', 'what', 'how', 'with', 'this', 'to', 'is', '的', '请', '需要', '什么', '如何'])
export function pdfMatcher(query: string) {
  const q = query.normalize('NFKC').toLowerCase().trim()
  const tokens = new Set(q.match(/[a-z0-9][a-z0-9._+/-]*|\p{Script=Han}+/gu)?.flatMap(token => {
    if (!/^\p{Script=Han}{3,}$/u.test(token)) return [token]
    return Array.from({ length: token.length - 1 }, (_, i) => token.slice(i, i + 2))
  }).filter(token => !stopWords.has(token)) ?? [])
  return (value: string) => {
    if (!q) return 0
    const haystack = value.normalize('NFKC').toLowerCase()
    let score = Number(haystack.includes(q)) * 6
    for (const word of tokens) if (haystack.includes(word)) score += word.length > 2 ? 2 : 1
    return score
  }
}

export async function searchPdf(store: DesignStore, hash: string, query: string, signal?: AbortSignal) {
  const index = await pdfIndex(store, hash)
  signal?.throwIfAborted()
  const rank = pdfMatcher(query)
  const hits = index.pages.flatMap((page, i) => {
    let best = { j: 0, score: 0 }
    page.rows.forEach((row, j) => {
      const score = rank(row.text)
      if (score > best.score) best = { j, score }
    })
    const score = best.score * 2 + rank(page.sections.join(' '))
    if (!score) return []
    const at = best?.score ? best.j : Math.max(0, page.rows.findIndex(heading))
    const start = Math.max(0, at - 2)
    const end = at + 4
    const rows = page.rows.slice(start, end)
    const table = (page.rows[at]?.columns ?? 0) > 1
    const captionRow = page.rows[at]?.location ? page.rows[at] : table
      ? page.rows.slice(Math.max(0, at - 28), at).findLast(row => /^(?:table|表)/i.test(row.location ?? ''))
      : rows.find(row => row.location)
    const caption = captionRow?.location
    const previous = index.pages[i - 1]
    const next = index.pages[i + 1]
    const header = table ? page.rows.slice(Math.max(0, at - 24), at).findLast(row => row.columns > 1 && /\b(?:symbol|parameter|condition|min|max|typ|units?|description|pin)\b|符号|参数|条件|单位/i.test(row.text)) : undefined
    const previousHeader = table && !header && at < 8 ? previous?.rows.slice(-24).findLast(row => row.columns > 1 && /\b(?:symbol|parameter|condition|min|max|typ|units?|description|pin)\b|符号|参数|条件|单位/i.test(row.text)) : undefined
    const footnote = page.rows.slice(end, end + 20).find(row => /^(?:note\b|notes\b|注\s*[:：]|\(?\d+\)\s|\*)/i.test(row.text))
    const following = end >= page.rows.length - 2 ? next?.rows.slice(0, 4).find(row => /^(?:note\b|notes\b|注\s*[:：]|\(?\d+\)\s|\*)/i.test(row.text)) : undefined
    return [{ page: page.page, pageLabel: page.label, sections: page.sections.slice(0, 8), score, location: caption,
      lines: [header && { page: page.page, text: header.text }, previousHeader && { page: previous.page, text: previousHeader.text },
        ...rows.map(row => ({ page: page.page, text: row.text })), footnote && { page: page.page, text: footnote.text }, following && { page: next.page, text: following.text }]
        .filter((line): line is { page: number; text: string } => !!line).filter((line, i, all) => all.findIndex(x => x.page === line.page && x.text === line.text) === i)
        .map(line => ({ ...line, text: line.text.slice(0, 360) })),
      region: rows.length ? expand(bounds([...rows, ...(header ? [header] : [])].map(row => row.box)), [0.035, table ? 0.13 : 0.24, 0.035, table ? 0.10 : 0.20]) : undefined }]
  }).sort((a, b) => b.score - a.score || a.page - b.page).slice(0, 4)
  return { hits, pages: index.total, indexedPages: index.pages.length,
    pagesWithoutText: index.pages.filter(p => !p.rows.length).slice(0, 30).map(p => p.page), truncated: index.pages.length < index.total || index.pages.some(p => p.clipped) }
}

export function pdfRegion(value: unknown): Box | undefined {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length !== 4 || value.some(n => typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1) || value[0] >= value[2] || value[1] >= value[3]) {
    throw new Error('截图区域应为 [左, 上, 右, 下]，坐标为从页面左上角起算的 0–1 比例。')
  }
  return value as Box
}

export async function imagePdf(store: DesignStore, hash: string, page: number, region: Box | undefined, signal?: AbortSignal) {
  return cachedResource(store, hash, signal).view(page, region, false)
}
