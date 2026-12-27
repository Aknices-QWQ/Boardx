// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

export type PdfBox = [left: number, top: number, right: number, bottom: number]
export type PdfInfo = { pages: number; outline: { title?: string; depth: number; page?: number }[] }
export type PdfPage = { page: number; pages: number; label?: string; text: string; truncated: boolean }
export type PdfLayout = { page: number; pages: number; label?: string; pieces: { text: string; box: PdfBox }[]; truncated: boolean }
export type PdfSearch = {
  pages: number; from: number; to: number; nextPage?: number; scannedWithoutText: number[]
  results: { query: string; count: number; nextOffset?: number; matches: { page: number; text: string; context: string; region?: PdfBox }[] }[]
}
type Request =
  | { action: 'info' }
  | { action: 'read'; page: number; layout?: boolean }
  | { action: 'search'; queries: string[]; from?: number; to?: number; offset: number; limit: number; caseSensitive: boolean }
  | { action: 'view'; page: number; region?: PdfBox; fitRegion?: boolean }
type Result = PdfInfo | PdfPage | PdfLayout | PdfSearch | Uint8Array
type Reply = { id: number; error?: string; missing?: boolean; result?: Result }

let worker: Worker | undefined
let nextId = 0
const pending = new Map<number, { resolve: (reply: Reply) => void; reject: (error: Error) => void }>()

function engine() {
  if (worker) return worker
  if (!process.env.BOARDX_PDFIUM_PATH && (process.platform !== 'win32' || process.arch !== 'x64')) throw new Error('此平台未配置 PDFium 原生库。')
  const instance = new Worker(new URL('./pdfium-worker.mjs', import.meta.url), {
    execArgv: [],
    workerData: { libraryPath: process.env.BOARDX_PDFIUM_PATH ?? fileURLToPath(new URL('../../../src-tauri/resources/pdfium/pdfium.dll', import.meta.url)) },
  })
  const failed = (error: Error) => {
    if (worker !== instance) return
    worker = undefined
    for (const item of pending.values()) item.reject(error)
    pending.clear()
  }
  instance.on('message', (reply: Reply) => {
    const item = pending.get(reply.id)
    pending.delete(reply.id)
    if (pending.size === 0) instance.unref()
    if (reply.error) item?.reject(new Error(reply.error))
    else item?.resolve(reply)
  })
  instance.on('error', error => failed(new Error(`PDFium 无法运行：${error instanceof Error ? error.message : String(error)}`)))
  instance.on('exit', code => failed(new Error(`PDFium 工作线程已退出（${code}）。`)))
  worker = instance
  return instance
}

async function exchange(key: string, request: Request, signal?: AbortSignal, bytes?: Buffer): Promise<Reply> {
  signal?.throwIfAborted()
  const instance = engine()
  const id = ++nextId
  const data = bytes && new Uint8Array(bytes)
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal?.reason)
    const cleanup = () => signal?.removeEventListener('abort', abort)
    signal?.addEventListener('abort', abort, { once: true })
    instance.ref()
    pending.set(id, { resolve: reply => { cleanup(); resolve(reply) }, reject: error => { cleanup(); reject(error) } })
    try { instance.postMessage({ id, key, request, bytes: data }, data ? [data.buffer] : []) }
    catch (error) {
      pending.delete(id)
      if (pending.size === 0) instance.unref()
      cleanup()
      reject(error)
    }
  })
}

export function pdfDocument(key: string, load: () => Promise<Buffer>, signal?: AbortSignal) {
  async function run<T extends Result>(request: Request): Promise<T> {
    let reply = await exchange(key, request, signal)
    if (reply.missing) reply = await exchange(key, request, signal, await load())
    if (!reply.result) throw new Error('PDFium 未返回结果。')
    return reply.result as T
  }
  return {
    info: () => run<PdfInfo>({ action: 'info' }),
    read: (page: number) => run<PdfPage>({ action: 'read', page }),
    layout: (page: number) => run<PdfLayout>({ action: 'read', page, layout: true }),
    search: (options: Omit<Extract<Request, { action: 'search' }>, 'action'>) => run<PdfSearch>({ action: 'search', ...options }),
    view: (page: number, region?: PdfBox, fitRegion = true) => run<Uint8Array>({ action: 'view', page, region, fitRegion }).then(result => Buffer.from(result)),
  }
}
