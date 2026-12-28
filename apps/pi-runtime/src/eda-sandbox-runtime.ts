// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EdaSandboxPool, type EdaLease } from './eda-sandbox-pool.js'
import { WindowsSandboxDriver } from './eda-sandbox-windows.js'

let pool: EdaSandboxPool | undefined
export const sandboxRoot = resolve(process.env.BOARDX_EDA_SANDBOX_ROOT ?? join(process.env.LOCALAPPDATA ?? homedir(), 'Boardx', 'eda-sandboxes'))
const sandboxDatabase = join(sandboxRoot, 'resources.sqlite')

export function sandboxPool() {
  return pool ??= new EdaSandboxPool(sandboxRoot, new WindowsSandboxDriver(sandboxRoot))
}

export async function reconcileEnabledEdaPool() {
  if (process.platform !== 'win32' || !existsSync(sandboxDatabase)) return
  await sandboxPool().status()
}

export function sandboxClientToken() {
  const file = join(sandboxRoot, 'opencode-token')
  mkdirSync(sandboxRoot, { recursive: true })
  try { writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  return readFileSync(file, 'utf8').trim()
}

export function hasManagedEdaSession(session: string) {
  if (!existsSync(sandboxDatabase)) return false
  const db = new DatabaseSync(sandboxDatabase, { readOnly: true, timeout: 1000 })
  try { return !!db.prepare('SELECT id FROM workspaces WHERE id=?').get(createHash('sha256').update(session).digest('hex')) }
  finally { db.close() }
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function scope() {
  return { got: deferred<EdaLease>(), done: deferred<void>() }
}

type Task = { session: string; signal?: AbortSignal; borrow?: ReturnType<typeof scope>; operation?: Promise<unknown> }
const tasks = new AsyncLocalStorage<Task>()

export const managedEdaActive = () => tasks.getStore() !== undefined

/** Use the outermost tool boundary; the first live call, not the tool name, acquires the lease. */
export async function withManagedEdaTool<T>(session: string, signal: AbortSignal | undefined, run: () => Promise<T>) {
  if (tasks.getStore()) return run()
  const task: Task = { session, signal }
  try { return await tasks.run(task, run) }
  finally {
    task.borrow?.done.resolve()
    await task.operation
  }
}

export async function managedEdaLease() {
  const task = tasks.getStore()
  if (!task) return undefined
  if (!task.borrow) {
    const borrow = task.borrow = scope()
    task.operation = sandboxPool().use(task.session, async lease => {
      borrow.got.resolve(lease)
      await borrow.done.promise
    }, task.signal)
    void task.operation.catch(borrow.got.reject)
  }
  return task.borrow.got.promise
}

export async function routeManagedCli<T>(args: string[], source?: string, timeout?: number): Promise<T> {
  const lease = await managedEdaLease()
  if (!lease) throw new Error('缺少嘉立创工具租约。')
  if (args[0] === 'session' && args[1] === 'list') {
    return [{ sessionId: lease.instance.id, status: 'alive', path: lease.instance.manifest,
      headless: true, origin: 'cli', mode: 'OFFLINE' }] as T
  }
  if (args[0] !== 'invoke' || args[args.indexOf('--session') + 1] !== lease.instance.id || source === undefined) {
    throw new Error('该嘉立创命令不能在此托管工程租约下执行。')
  }
  return lease.invoke<T>(source, timeout)
}

/** Give the existing bundled Python runner a one-transaction, loopback-only IPC endpoint. */
export async function withSandboxPythonBridge<T>(run: (bridge?: { url: string; token: string }) => Promise<T>) {
  const lease = await managedEdaLease()
  if (!lease) return run()
  const token = randomBytes(32).toString('hex')
  const server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/invoke' || request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(404).end(); return
    }
    void (async () => {
      const body: Buffer[] = []
      let bytes = 0
      for await (const piece of request) {
        bytes += (piece as Buffer).byteLength
        if (bytes > 2 * 1024 * 1024) { response.writeHead(413).end(); return }
        body.push(piece as Buffer)
      }
      const input = JSON.parse(Buffer.concat(body).toString('utf8')) as { code?: unknown; timeout?: unknown }
      if (typeof input.code !== 'string' || typeof input.timeout !== 'number' || !Number.isFinite(input.timeout) || input.timeout < 100 || input.timeout > 120_000) {
        response.writeHead(400).end(); return
      }
      const value = await lease.invoke(input.code, input.timeout)
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ ok: true, value }))
    })().catch(error => response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })))
  })
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok) })
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('无法启动 SDK 本机租约通道。')
    return await run({ url: `http://127.0.0.1:${address.port}/invoke`, token })
  } finally { await closeBridge(server) }
}

function closeBridge(server: Server) {
  return new Promise<void>(ok => { server.close(() => ok()); server.closeAllConnections() })
}

