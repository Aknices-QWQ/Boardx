// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Agent, fetch } from 'undici'
import { deviceIdentity, effectiveSpec, findingNeedsReview, type Design, type Resource } from '../../../shared/design-memory.js'
import { findPart, text, type Fields } from './design-model.js'
import { pdfMatcher, readPdf, searchPdf } from './design-pdf.js'
import { DesignStore, VersionConflict } from './design-store.js'

function webUrl(value: unknown) {
  const url = new URL(text(value))
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || !/\.[a-z][a-z0-9-]*\.?$/i.test(url.hostname)) throw new Error('请使用公开的 HTTP(S) 资料链接。')
  return url.href
}

export async function findLcscResources(tool: ToolDefinition<any> | undefined, code: string, signal?: AbortSignal) {
  if (!tool) throw new Error('立创商城数据手册服务不可用。')
  const result = await tool.execute(randomUUID(), { product_code: code }, signal ?? AbortSignal.timeout(20000), undefined, {} as Parameters<typeof tool.execute>[4])
  if (result.isError) throw new Error('立创商城数据手册查询失败。')
  for (const item of result.content) {
    if (item.type !== 'text') continue
    let doc
    try { doc = JSON.parse(item.text) } catch { continue }
    if (doc?.result?.productCode !== code) continue
    const groups = doc.result.files?.fileTypeVOList
    if (!Array.isArray(groups)) break
    const files = groups.filter(group => group?.fileType === 'pdf_property').flatMap(group => Array.isArray(group.detailVOList) ? group.detailVOList : [])
    return files.flatMap(file => {
      try { return [{ url: webUrl(file.urlSign || file.linkAddress), title: text(file.fileName, '数据手册') }] } catch { return [] }
    })
  }
  return []
}

// Check the address used by the socket, including after each redirect.
const dispatcher = new Agent({ connect: { lookup(host, _opts, done) {
  lookup(host, { family: 4, all: true }, (error, results) => {
    const found = results?.find(({ address }) => !/^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|198\.1[89]|22[4-9]|23\d|24\d|25\d)\./.test(address))
    if (error || !found) return done(error ?? new Error('资料地址不可用。'), '', 4)
    if (_opts.all) done(null, [found]); else done(null, found.address, 4)
  })
} } })

export async function downloadPublicFile(url: string, signal?: AbortSignal, max = 32 * 1024 * 1024) {
  const timeout = AbortSignal.timeout(45000)
  for (let i = 0; i < 5; i++) {
    const response = await fetch(webUrl(url), { dispatcher, redirect: 'manual', signal: signal ? AbortSignal.any([timeout, signal]) : timeout })
    const next = response.headers.get('location')
    if (response.status >= 300 && response.status < 400 && next) {
      await response.body?.cancel(); url = new URL(next, url).href; continue
    }
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(`下载失败 HTTP ${response.status}`) }
    const chunks: Buffer[] = []
    let size = 0
    for await (const bytes of response.body) {
      if ((size += bytes.length) > max) throw new Error(`资料超过 ${max / 1024 / 1024} MiB。`)
      chunks.push(Buffer.from(bytes))
    }
    return { data: Buffer.concat(chunks), contentType: response.headers.get('content-type') ?? '', url }
  }
  throw new Error('重定向次数过多。')
}

export function isPdf(data: Buffer) {
  let offset = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? 3 : 0
  while (offset < data.length && [0x09, 0x0a, 0x0c, 0x0d, 0x20].includes(data[offset])) offset++
  return data.subarray(offset, offset + 5).toString('latin1') === '%PDF-'
}

async function download(url: string, signal?: AbortSignal) {
  const { data, contentType } = await downloadPublicFile(url, signal)
  if (isPdf(data)) return { data, mime: 'application/pdf' }
  if (data.length && /^text\/(?:plain|markdown)\b/i.test(contentType)) return { data, mime: 'text/plain' }
  throw new Error('请提供 PDF 或纯文本文件直链，已保留来源。')
}

export function resourceById(d: Design, id: unknown) {
  const resource = d.resources.find(r => r.id === text(id))
  if (!resource) throw new Error('资料不存在。')
  return resource
}

export async function saveResource(store: DesignStore, d: Design, input: Fields, signal?: AbortSignal) {
  let resource: Resource
  if (input.action === 'bind_resource') {
    const subject = findPart(d, input.subject).id
    const url = webUrl(input.url)
    resource = d.resources.find(r => r.subject === subject && r.url === url) ?? { id: randomUUID(), subject, title: text(input.title, '数据手册'), url }
    if (!d.resources.includes(resource)) d.resources.push(resource)
    if (input.verifiedForDevice === true) {
      const device = deviceIdentity(d, findPart(d, subject))
      if (!device.mpn || !device.package) throw new Error('请先核对器件完整型号和封装。')
      delete resource.review
    }
    if (input.prefetch === true) { resource.pending = true; return resource }
    if (!input.download) return resource
  } else resource = resourceById(d, input.resourceId)
  if (input.prefetch === true) { resource.pending = true; return resource }
  try {
    const existing = d.resources.find(r => r.url === resource.url && r.cache)?.cache
    if (existing && !input.refresh && await store.resource(existing.hash).then(() => true, () => false)) resource.cache = existing
    else {
      const { data, mime } = await download(resource.url, signal)
      resource.cache = { hash: await store.cache(data), mime, size: data.length, date: new Date().toISOString() }
    }
    delete resource.error
  } catch (error) {
    signal?.throwIfAborted()
    resource.error = error instanceof Error ? error.message : '下载失败。'
  }
  delete resource.pending
  return resource
}

const jobs = new Set<string>()
export function resumePrefetch(store: DesignStore, d: Design) {
  for (const r of d.resources.filter(resource => resource.pending)) {
    const key = JSON.stringify([store.workspace, store.project, r.id])
    if (jobs.has(key)) continue
    jobs.add(key)
    void (async () => {
      const downloaded = await saveResource(store, structuredClone(d), { action: 'download_resource', resourceId: r.id })
      for (let retry = 0; retry < 5; retry++) {
        const latest = await store.read()
        const resource = resourceById(latest, r.id)
        if (!resource.pending || resource.url !== r.url) return
        resource.cache = downloaded.cache
        resource.error = downloaded.error
        delete resource.pending
        try {
          await store.commit(latest, { actor: 'agent', at: new Date().toISOString(), actions: ['prefetch_resource'], affected: [r.subject] })
          return
        } catch (error) { if (!(error instanceof VersionConflict)) throw error }
      }
    })().catch(() => {}).finally(() => jobs.delete(key))
  }
}

export async function readResource(store: DesignStore, resource: Resource, page = 1) {
  if (!resource.cache) throw new Error('请先下载资料。')
  if (resource.cache.mime === 'text/plain') {
    const bytes = await store.resource(resource.cache.hash)
    const body = bytes.toString('utf8')
    const pages = Math.ceil(body.length / 12000)
    if (page > pages) throw new Error('资料页码超出范围。')
    return { page, pages, text: body.slice((page - 1) * 12000, page * 12000) }
  }
  const result = await readPdf(store, resource.cache.hash, page)
  return { page, pages: result.pages, text: result.text.slice(0, 24000) || '此页没有可提取文字。', truncated: result.truncated }
}

export function resourceCitation(resource: Resource) {
  return { resourceId: resource.id, title: resource.title, url: resource.url, resourceHash: resource.cache?.hash }
}

export async function searchResources(store: DesignStore, design: Design, input: Fields, signal?: AbortSignal) {
  const query = text(input.query).slice(0, 240)
  const conditions = typeof input.conditions === 'string' ? input.conditions.trim() : ''
  const selected = input.resourceId ? resourceById(design, input.resourceId) : undefined
  const part = findPart(design, input.subject ?? selected?.subject)
  if (selected && selected.subject !== part.id) throw new Error('资料未绑定到目标器件。')
  const device = deviceIdentity(design, part)
  const linked = selected ? [selected] : design.resources.filter(r => r.subject === part.id)
  const rank = pdfMatcher(query)
  const relevant = design.notes.flatMap(note => {
    if (note.subject !== part.id || !note.finding) return []
    const score = rank(`${note.finding.question} ${note.text}`)
    if (!score) return []
    const needsReview = findingNeedsReview(design, note)
    const sameConditions = !!conditions && conditions.toLowerCase() === note.finding.conditions.trim().toLowerCase()
    const status = needsReview ? '待复核' : sameConditions ? '工况相同，仍需核对所问参数' : '核对工况后使用'
    return [{ ...note, status, score }]
  }).sort((a, b) => b.score - a.score).slice(0, 5)
  // Skip extraction when an exact question already has applicable evidence.
  const reuse = relevant.find(note => note.status === '工况相同，仍需核对所问参数' && note.finding!.question.trim().toLowerCase() === query.toLowerCase() &&
    (!selected || note.evidence?.some(e => e.resourceId === selected.id)))
  const searched = linked.filter(r => r.cache?.mime === 'application/pdf' && (!r.review || selected?.id === r.id)).slice(0, 8)
  const reports = []
  if (!reuse) for (const resource of searched) {
    signal?.throwIfAborted()
    const citation = resourceCitation(resource)
    try { reports.push({ ...citation, review: resource.review, ...await searchPdf(store, resource.cache!.hash, query, signal) }) }
    catch (error) { signal?.throwIfAborted(); reports.push({ ...citation, review: resource.review, hits: [], error: error instanceof Error ? error.message : String(error) }) }
  }
  const hits = reports.flatMap(({ hits, resourceId, title, url, resourceHash, review }) => hits.map(hit => ({ resourceId, title, url, resourceHash, review, ...hit })))
    .sort((a, b) => b.score - a.score).slice(0, 4)
  return { device, lcsc: effectiveSpec(design, part).lcsc, missingIdentity: !device.mpn || !device.package, reuse, relatedFindings: relevant,
    sources: linked.slice(0, 20).map(r => ({ ...resourceCitation(r), review: r.review, mime: r.cache?.mime, pending: r.pending, error: r.error })),
    indexed: reports.map(({ hits: _hits, ...info }) => info), unsearched: reuse ? undefined : linked.length - searched.length,
    hits }
}
