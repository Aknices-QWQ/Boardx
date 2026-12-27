// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from '@sinclair/typebox'
import { open, realpath } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pdfMatcher, pdfRegion } from './design-pdf.js'
import { pdfDocument } from './pdfium.js'

const page = Type.Integer({ minimum: 1 })
const params = Type.Object({
  file: Type.String({ minLength: 1, maxLength: 1024, description: '工作区内的相对 .pdf 路径，如 refs/datasheet.pdf' }),
  action: Type.Union([Type.Literal('info'), Type.Literal('search'), Type.Literal('read'), Type.Literal('view')]),
  queries: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 160 }), { minItems: 1, maxItems: 8 })),
  from: Type.Optional(page), to: Type.Optional(page), page: Type.Optional(page),
  offset: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
  caseSensitive: Type.Optional(Type.Boolean()),
  region: Type.Optional(Type.Array(Type.Number({ minimum: 0, maximum: 1 }), { minItems: 4, maxItems: 4 })),
}, { additionalProperties: false })

const maxBytes = 32 * 1024 * 1024
const fileIdentity = (stat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`

function within(root: string, file: string) {
  const path = relative(root, file)
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

async function workspacePdf(workspace: string, requested: string, signal?: AbortSignal) {
  const root = await realpath(workspace)
  const candidate = resolve(root, requested)
  if (isAbsolute(requested) || !within(root, candidate) || extname(candidate).toLowerCase() !== '.pdf') throw new Error('请提供工作区内的相对 PDF 路径。')
  const path = await realpath(candidate)
  if (!within(root, path) || extname(path).toLowerCase() !== '.pdf') throw new Error('PDF 文件不在工作区内。')
  const handle = await open(path, 'r')
  try {
    const stat = await handle.stat({ bigint: true })
    if (!stat.isFile() || stat.size > maxBytes || stat.size < 1n) throw new Error('PDF 文件不可读或超出 32 MiB 上限。')
    const version = fileIdentity(stat)
    const document = pdfDocument(JSON.stringify([path, version]), async () => {
      signal?.throwIfAborted()
      const buffer = Buffer.alloc(Number(stat.size))
      let total = 0
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
        if (!bytesRead) throw new Error('PDF 在读取时发生变化，请重新查找。')
        total += bytesRead
      }
      if (fileIdentity(await handle.stat({ bigint: true })) !== version) throw new Error('PDF 在读取时发生变化，请重新查找。')
      return buffer
    }, signal)
    return { document, file: relative(root, path), handle }
  } catch (error) {
    await handle.close()
    throw error
  }
}

export function createPdfTool(workspace: string): ToolDefinition<typeof params> {
  return {
    name: 'pdf', label: 'PDF 查阅', parameters: params,
    description: '查阅项目本地 PDF，无需 Python。info：页数与目录；search：queries=[精确词]，可指定 from/to 页码与 limit/offset，每次最多查 200 页，nextPage/nextOffset 表示还有内容；若有明确候选页，可在 search 传 page，全部精确无命中时自动传该页原图。read：指定 page 获取原页文字；view：指定 page 和可选 region=[左,上,右,下]（0–1）发送原图。公式、图表与特殊标记即使搜到也应看原图核对。',
    async execute(_id, input, signal, _onUpdate, context) {
      const output = (details: object) => ({ content: [{ type: 'text' as const, text: JSON.stringify(details) }], details })
      const supportsImages = context?.model?.input.includes('image') === true
      const withImage = (details: object, image: Buffer) => ({ details, content: [
        ...output(details).content, { type: 'image' as const, mimeType: 'image/png', data: image.toString('base64') },
      ] })
      try {
        if (input.action === 'view' && !supportsImages) throw new Error('当前模型不支持图像。可用 read 读取文字，或打开原始 PDF 核对。')
        const { document, file, handle } = await workspacePdf(workspace, input.file, signal)
        try {
          if (input.action === 'info') return output({ file, ...await document.info() })
          if (input.action === 'search') {
            const queries = [...new Set(input.queries?.map(q => q.trim()).filter(q => q && !q.includes('\0')))]
            if (!queries.length) throw new Error('请指定要精确查找的关键词。')
            const result = await document.search({ queries, from: input.from, to: input.to, offset: input.offset ?? 0, limit: input.limit ?? 5, caseSensitive: input.caseSensitive ?? false })
            const missing = result.results.filter(item => item.count === 0)
            if (!missing.length || result.nextPage) return output({ file, ...result })
            const { outline } = await document.info()
            const suggestions = missing.map(({ query }) => {
              const score = pdfMatcher(query)
              const candidates = outline.flatMap(entry => {
                if (!entry.title || !entry.page || entry.page < result.from || entry.page > result.to) return []
                const rank = score(entry.title)
                return rank ? [{ page: entry.page, title: entry.title, rank }] : []
              }).sort((a, b) => b.rank - a.rank).slice(0, 4).map(({ page, title }) => ({ page, title }))
              return { query, candidates }
            })
            const details = { file, ...result, suggestions }
            if (input.page && missing.length === result.results.length) {
              if (!supportsImages) return output({ ...details, hint: '当前模型不支持图像。可打开原始 PDF 核对候选页。' })
              const region = pdfRegion(input.region)
              return withImage({ ...details, imagePage: input.page, region }, await document.view(input.page, region))
            }
            return output({ ...details, hint: '精确文字查找无命中时，可用目录找到候选页，再调用 view 核对原图。' })
          }
          if (!input.page) throw new Error('请指定 PDF 页码。')
          if (input.action === 'read') return output({ file, ...await document.read(input.page) })
          const region = pdfRegion(input.region)
          return withImage({ file, page: input.page, region }, await document.view(input.page, region))
        } finally { await handle.close() }
      } catch (error) {
        signal?.throwIfAborted()
        return { ...output({ error: error instanceof Error ? error.message : String(error) }), isError: true }
      }
    },
  }
}
