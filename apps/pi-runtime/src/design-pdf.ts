import { extractOutline, getDocumentProxy, renderPageAsImage } from 'unpdf'
import type { DesignStore } from './design-store.js'

const format = 1
const maxPages = 500
const maxRows = 220
const maxIndexedText = 3_000_000
type Box = [left: number, top: number, right: number, bottom: number]
type Row = { text: string; box: Box; columns: number; location?: string }
type Page = { page: number; label?: string; sections: string[]; rows: Row[]; clipped: boolean }
type Index = { hash: string; pages: Page[]; total: number }
type Pdf = Awaited<ReturnType<typeof getDocumentProxy>>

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

async function layout(pdf: Pdf, num: number): Promise<Pick<Page, 'rows' | 'clipped'>> {
  const page = await pdf.getPage(num)
  const view = page.getViewport({ scale: 1 })
  try {
    const { items } = await page.getTextContent()
    const pieces = items.slice(0, 6000).flatMap(item => {
      if (!('str' in item) || !item.str.trim()) return []
      const [a, b, c, d, x, y] = item.transform
      const length = Math.hypot(a, b) || 1
      const height = Math.hypot(c, d) || item.height || 1
      const end = [x + item.width * a / length, y + item.width * b / length]
      const up = [c || -b * height / length, d || a * height / length]
      const points = [[x, y], end, [x + up[0], y + up[1]], [end[0] + up[0], end[1] + up[1]]]
        .map(([px, py]) => view.convertToViewportPoint(px, py))
      const [left, top, right, bottom] = bounds(points.map(([px, py]) => [px / view.width, py / view.height, px / view.width, py / view.height]))
      return [{ text: item.str.trim().slice(0, 600), box: [left, top, right, bottom] as Box }]
    }).sort((a, b) => a.box[3] - b.box[3])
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
    return { rows, clipped: items.length > 6000 || lines.length > maxRows }
  } finally { page.cleanup() }
}

async function withPdf<T>(store: DesignStore, hash: string, run: (pdf: Pdf) => Promise<T>) {
  const pdf = await getDocumentProxy(new Uint8Array(await store.resource(hash)))
  try { return await run(pdf) } finally { await pdf.loadingTask.destroy() }
}

async function build(store: DesignStore, hash: string): Promise<Index> {
  return withPdf(store, hash, async pdf => {
    const [outline, labels] = await Promise.all([extractOutline(pdf).catch(() => []), pdf.getPageLabels().catch(() => null)])
    const sections = new Map<number, string[]>()
    const queue = outline.slice(0, 1500)
    for (let i = 0; i < queue.length && i < 1500; i++) {
      const entry = queue[i]
      if (entry.targetPageNumber) {
        const titles = sections.get(entry.targetPageNumber) ?? []
        if (titles.length < 12) sections.set(entry.targetPageNumber, [...titles, entry.title.slice(0, 160)])
      }
      if (queue.length < 1500) queue.push(...entry.items.slice(0, 1500 - queue.length))
    }
    const pages: Page[] = []
    let indexedText = 0
    for (let num = 1; num <= Math.min(pdf.numPages, maxPages) && indexedText < maxIndexedText; num++) {
      const { rows, clipped } = await layout(pdf, num)
      indexedText += rows.reduce((total, row) => total + row.text.length, 0)
      pages.push({ page: num, label: labels?.[num - 1], sections: [...new Set([...(sections.get(num) ?? []), ...rows.filter(heading).map(row => row.text)])].slice(0, 20), rows, clipped })
    }
    const index = { hash, total: pdf.numPages, pages }
    await store.cachePdfIndex(hash, format, index)
    return index
  })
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
  signal?.throwIfAborted()
  const canvasImport = () => import('@napi-rs/canvas')
  const canvas = await canvasImport().catch(() => { throw new Error('此设备的 PDF 渲染组件不可用，可使用文字或打开原始 PDF。') })
  const bytes = await store.resource(hash)
  // Pass raw bytes so unpdf initializes the canvas environment before opening the document.
  const rendered = await renderPageAsImage(new Uint8Array(bytes), page, { width: 1600, maxCanvasPixels: 9_000_000, canvasImport })
  signal?.throwIfAborted()
  if (!region) return Buffer.from(rendered)
  const full = await canvas.loadImage(Buffer.from(rendered))
  const [left, top, right, bottom] = region
  const x = Math.floor(left * full.width), y = Math.floor(top * full.height)
  const width = Math.ceil(right * full.width) - x, height = Math.ceil(bottom * full.height) - y
  const crop = canvas.createCanvas(width, height)
  crop.getContext('2d').drawImage(full, x, y, width, height, 0, 0, width, height)
  return crop.encode('png')
}
