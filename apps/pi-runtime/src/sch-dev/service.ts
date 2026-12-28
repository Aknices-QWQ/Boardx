// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { Express } from 'express'
import { safeText, TraceRun } from './capture.js'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const isId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value)
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
type Binding = { project: string; conversation: string; reply: string; workspace: string; target?: string; mode: string }
type Task = Omit<Binding, 'project'>
type Command = { type: 'begin' | 'event' | 'end' | 'feedback' | 'resolve' | 'project_enabled'; [key: string]: unknown }
type Query = Record<string, unknown>
type Job = { command: Command; bytes: number; done?: (value: unknown) => void }
const maxQueue = 64 * 1024 * 1024
const maxRunQueue = 8 * 1024 * 1024
const priorityReserve = 256 * 1024
const experimentId = process.env.BOARDX_SCH_EXPERIMENT_ID
const modelCallLimit = Number(process.env.BOARDX_SCH_EXPERIMENT_MAX_CALLS)
const modelTokenLimit = Number(process.env.BOARDX_SCH_EXPERIMENT_MAX_TOKENS)

function dataPath() {
  return resolve(process.env.BOARDX_SCH_DEV_ROOT ?? join(
    process.env.LOCALAPPDATA ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'Boardx', 'sch-dev'))
}

export class SchDevService {
  readonly enabled = ['1', 'detail'].includes(process.env.BOARDX_SCH_DEV ?? '')
  private readonly token = randomBytes(32).toString('hex')
  private readonly tickets = new Map<string, { binding: Binding; expiration: number }>()
  private readonly runBytes = new Map<string, number>()
  private readonly worker?: Worker
  private readonly queue: Job[] = []
  private queuedBytes = 0
  private pending?: { id: string; finish: (result: unknown, error?: boolean) => void }
  private timer?: ReturnType<typeof setTimeout>
  private ready = false
  private failed = false
  private modelCalls = 0
  private measuredTokens = 0

  constructor(private readonly port: number) {
    if (!this.enabled) return
    const root = dataPath()
    this.worker = new Worker(new URL('./worker.mjs', import.meta.url), { workerData: { root } })
    this.worker.unref()
    this.worker.on('message', ({ id, result, error, ready }) => {
      if (ready) {
        this.ready = true
        void this.publishToken(root).catch(() => this.shutdown())
      } else if (this.pending?.id === id) this.pending?.finish(result, Boolean(error))
    })
    this.worker.on('error', () => this.shutdown())
    this.worker.on('exit', () => this.shutdown())
  }

  private async publishToken(root: string) {
    await mkdir(root, { recursive: true, mode: 0o700 })
    const temp = join(root, `bridge-${randomUUID()}.tmp`)
    try {
      await writeFile(temp, this.token, { flag: 'wx', mode: 0o600 })
      await rename(temp, join(root, `bridge-${this.port}.token`))
    } finally { await rm(temp, { force: true }).catch(() => undefined) }
  }

  private shutdown() {
    this.failed = true
    if (this.timer) clearTimeout(this.timer)
    this.pending?.finish(undefined, true)
    for (const job of this.queue.splice(0)) job.done?.({ error: 'diagnostics_unavailable' })
    this.runBytes.clear()
    this.queuedBytes = 0
  }

  private send(commands: Command[]) {
    return new Promise<unknown>((done, reject) => {
      if (!this.worker || this.failed || this.pending) { reject(new Error('diagnostics_unavailable')); return }
      const id = randomUUID()
      const timer = setTimeout(() => {
        void this.worker?.terminate()
        this.shutdown()
      }, 10000)
      this.pending = { id, finish: (result, error) => {
        clearTimeout(timer)
        this.pending = undefined
        if (error) reject(new Error('diagnostics_unavailable'))
        else done(result)
        this.schedule()
      } }
      try { this.worker.postMessage({ id, commands }) } catch { this.pending?.finish(undefined, true) }
    })
  }

  private schedule() {
    if (this.failed || this.timer || this.pending || !this.queue.length) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.flush()
    }, this.queue.length >= 32 ? 0 : 30)
    this.timer.unref()
  }

  private async flush() {
    if (!this.queue.length || this.pending || this.failed) return
    const jobs = this.queue.splice(0, 32)
    try {
      const result = await this.send(jobs.map(job => job.command)) as unknown[]
      jobs.forEach((job, index) => job.done?.(result[index]))
    } catch { jobs.forEach(job => job.done?.({ error: 'diagnostics_unavailable' })) }
    finally {
      if (!this.failed) {
        for (const job of jobs) {
          this.queuedBytes -= job.bytes
          const run = job.command.run as string | undefined
          if (!run) continue
          const left = (this.runBytes.get(run) ?? 0) - job.bytes
          if (left > 0) this.runBytes.set(run, left)
          else this.runBytes.delete(run)
        }
      }
    }
  }

  private enqueue(command: Command, important = false, done?: Job['done']) {
    if (!this.ready || this.failed) return false
    // The projector bounds text/collections; count actual bytes before queue admission.
    const bytes = Buffer.byteLength(JSON.stringify(command))
    const run = typeof command.run === 'string' ? command.run : undefined
    const previous = run ? this.runBytes.get(run) ?? 0 : 0
    const reserve = important && bytes <= 64 * 1024 ? priorityReserve : 0
    if (this.queuedBytes + bytes > maxQueue + reserve || previous + bytes > maxRunQueue + reserve) return false
    this.queuedBytes += bytes
    if (run) this.runBytes.set(run, previous + bytes)
    this.queue.push({ command, bytes, done })
    this.schedule()
    return true
  }

  private commit(command: Command) {
    return new Promise<unknown>(done => {
      if (!this.enqueue(command, true, done)) done({ error: 'diagnostics_unavailable' })
    })
  }

  private async query(query: Query) {
    if (!this.ready || this.failed) throw new Error('diagnostics_unavailable')
    // Read through an independent SQLite read transaction; it cannot delay queued writes.
    const { TraceStore } = await import('./store.mjs')
    const store = new TraceStore(dataPath(), true)
    try {
      const { type, project, id, run, after, limit, invocation } = query
      if (type === 'event') return store.event(project, id, true)
      if (type === 'events') return store.events(project, run, after, limit, invocation)
      if (type === 'feedback') return store.feedback(project, id)
      if (type === 'project_status') return store.projectStatus(project)
      return store.listFeedback(project, undefined, limit)
    } finally { store.close() }
  }

  begin(ticket: unknown, task: Task, meta: Record<string, unknown>) {
    if (typeof ticket !== 'string') return undefined
    const saved = this.tickets.get(ticket)
    if (!saved) return undefined
    const { binding, expiration } = saved
    this.tickets.delete(ticket)
    if (expiration < Date.now() || Object.entries(task).some(([key, value]) => binding[key as keyof Binding] !== value)) return undefined
    const run = randomUUID()
    const experimental = isId(experimentId) && modelCallLimit > 0 && modelTokenLimit > 0
    if (!this.enqueue({ type: 'begin', data: { ...binding, run, meta: { ...meta, experimentId: experimental ? experimentId : undefined }, coverage: 'observed' } }, true)) return undefined
    return new TraceRun(run, process.env.BOARDX_SCH_DEV === 'detail', (event, important) => this.enqueue({ type: 'event', run, event }, important),
      experimental ? {
        start: () => this.measuredTokens < modelTokenLimit && ++this.modelCalls <= modelCallLimit,
        use: tokens => { if (Number.isFinite(tokens) && tokens > 0) this.measuredTokens += tokens },
      } : undefined)
  }

  end(run: TraceRun | undefined, outcome: string) {
    if (!run) return
    run.finish()
    this.enqueue({ type: 'end', run: run.id, outcome }, true)
  }

  mount(app: Express, legacyLookup: (project: string, conversation: string, reply: string) => Record<string, unknown> | undefined) {
    app.post('/api/dev/sch/:action', async (request, response) => {
      const provided = request.get('x-boardx-sch-token') ?? ''
      if (!this.enabled) { response.sendStatus(404); return }
      if (request.socket.remoteAddress !== '127.0.0.1' || request.headers.origin || !/^[a-f0-9]{64}$/.test(provided) ||
          !timingSafeEqual(Buffer.from(provided), Buffer.from(this.token))) { response.sendStatus(403); return }
      if (this.failed || !this.ready) { response.status(503).json({ error: 'diagnostics_unavailable' }); return }
      const input = object(request.body)
      const { project, conversation, reply, run, id, event } = input
      const action = request.params.action
      if (!isId(project)) { response.status(422).json({ error: 'invalid_project' }); return }
      try {
        if (action === 'ticket') {
          if (!isId(conversation) || !isId(reply) || typeof input.workspace !== 'string' || input.workspace.length > 4096 ||
              (input.target !== undefined && (typeof input.target !== 'string' || input.target.length > 128))) {
            response.status(422).json({ error: 'invalid_binding' }); return
          }
          const status = object(await this.query({ type: 'project_status', project }))
          if (!status.enabled) { response.json({ enabled: false }); return }
          const now = Date.now()
          for (const [key, value] of this.tickets) if (value.expiration <= now) this.tickets.delete(key)
          if (this.tickets.size >= 256) { response.status(503).json({ error: 'diagnostics_busy' }); return }
          const ticket = randomBytes(24).toString('hex')
          this.tickets.set(ticket, { binding: { project, conversation, reply, workspace: resolve(input.workspace),
            target: input.target, mode: input.mode === 'sleep' || input.mode === 'yolo' ? input.mode : 'normal' }, expiration: now + 30_000 })
          response.json({ ticket }); return
        }
        if (action === 'project_status') {
          response.json(await this.query({ type: 'project_status', project })); return
        }
        if (action === 'project_enabled' && typeof input.enabled === 'boolean') {
          const result = object(await this.commit({ type: 'project_enabled', data: { project, enabled: input.enabled } }))
          if (!result.error && !input.enabled) {
            for (const [key, value] of this.tickets) if (value.binding.project === project) this.tickets.delete(key)
          }
          response.status(result.error ? 503 : 200).json(result); return
        }
        if (action === 'feedback') {
          const text = typeof input.text === 'string' ? input.text.trim() : ''
          if (!isId(id) || !isId(conversation) || !isId(reply) || !text || text.length > 4000 ||
              (run !== undefined && !isId(run)) || (event !== undefined && !isId(event))) {
            response.status(422).json({ error: 'invalid_feedback' }); return
          }
          let annotation: unknown
          const attachment = input.attachment === undefined ? undefined : validatePng(input.attachment)
          if (input.attachment !== undefined && !attachment) { response.status(422).json({ error: 'invalid_attachment' }); return }
          if (input.annotation) {
            const { imageEvent, sheetEvent, rectangle, worldRegion, objects } = object(input.annotation)
            const eventId = isId(imageEvent) ? imageEvent : isId(sheetEvent) ? sheetEvent : undefined
            if (!eventId) { response.status(422).json({ error: 'invalid_selection' }); return }
            const view = object(await this.query({ type: 'event', project, id: eventId }))
            const boxes = object(imageEvent ? rectangle : worldRegion)
            const { x, y, width, height } = boxes
            const validBox = typeof x === 'number' && typeof y === 'number' && typeof width === 'number' && typeof height === 'number' &&
              [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0 &&
              (!imageEvent || (x >= 0 && y >= 0 && x + width <= 1 && y + height <= 1))
            if (view.run !== run || (imageEvent ? view.kind !== 'sheet.image' : view.kind !== 'sheet.state')) {
              response.status(404).json({ error: 'scope_not_found' }); return
            }
            const selected = imageEvent ? [] : validatedObjects(view.body, objects)
            if ((imageEvent || worldRegion !== undefined) && !validBox || !selected || (!validBox && selected.length === 0)) {
              response.status(422).json({ error: 'invalid_selection' }); return
            }
            annotation = imageEvent ? { imageEvent, rectangle: { x, y, width, height } }
              : { sheetEvent, objects: selected, worldRegion: validBox ? { x, y, width, height } : undefined, revision: object(view.meta).revision }
          }
          const legacy = run === undefined ? legacyLookup(project, conversation, reply) : undefined
          const result = object(await this.commit({ type: 'feedback', data: { project, conversation, reply, run, id, event, text: safeText(text), legacy, annotation, attachment } }))
          const status = result.error === 'id_conflict' ? 409 : result.error === 'scope_not_found' ? 404 : result.error ? 503 : result.duplicate ? 200 : 201
          response.status(status).json(result); return
        }
        if (action === 'resolve' && isId(id) && typeof input.state === 'string' && ['open', 'investigating', 'needs_evidence', 'resolved', 'closed'].includes(input.state) &&
            typeof input.reason === 'string' && input.reason.trim() && input.reason.length <= 4000) {
          response.json(await this.commit({ type: 'resolve', data: { project, id, state: input.state, reason: safeText(input.reason) } })); return
        }
        if ((action === 'event' || action === 'get') && isId(id)) {
          const value = await this.query({ type: action === 'event' ? 'event' : 'feedback', project, id })
          response.status(value ? 200 : 404).json(value ?? { error: 'scope_not_found' }); return
        }
        if (action === 'list' || (action === 'events' && isId(run))) {
          const after = Number.isSafeInteger(input.after) && Number(input.after) > 0 ? Number(input.after) : 0
          response.json(await this.query({ type: action, project, run, after, limit: 20, invocation: isId(input.invocation) ? input.invocation : undefined })); return
        }
        response.status(422).json({ error: 'invalid_request' })
      } catch { response.status(503).json({ error: 'diagnostics_unavailable' }) }
    })
  }
}

function validatePng(value: unknown) {
  if (typeof value !== 'string' || value.length > 1400000 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined
  const buffer = Buffer.from(value.slice(22), 'base64')
  if (buffer.length < 33 || buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || buffer.toString('ascii', 12, 16) !== 'IHDR') return undefined
  const width = buffer.readUInt32BE(16), height = buffer.readUInt32BE(20)
  if (!width || !height || width * height > 10_000_000) return undefined
  return { image: value, width, height, source: 'user_image' }
}

function validatedObjects(value: unknown, raw: unknown) {
  if (!Array.isArray(raw) || raw.length > 64 || raw.some(id => typeof id !== 'string' || id.length > 240)) return undefined
  const body = object(value)
  const valid = new Set<string>()
  for (const row of Array.isArray(body.components) ? body.components : []) {
    const component = object(row)
    if (typeof component.id !== 'string' || component.componentType === 'sheet') continue
    valid.add(`component:${component.id}`)
    for (const item of Array.isArray(component.pins) ? component.pins : []) {
      const pin = object(item)
      const number = pin.number ?? pin.pinNumber
      if (typeof number === 'string') valid.add(`pin:${component.id}:${number}`)
    }
  }
  for (const row of Array.isArray(body.wires) ? body.wires : []) {
    const item = object(row)
    if (typeof item.id !== 'string' || !Array.isArray(item.line)) continue
    const paths = Array.isArray(item.line[0]) ? item.line : [item.line]
    for (const [path, points] of paths.entries()) {
      if (!Array.isArray(points)) continue
      for (let segment = 0; segment < points.length / 2 - 1; segment++) valid.add(`wire:${item.id}:${path}:${segment}`)
    }
  }
  return raw.every(id => valid.has(id)) ? [...new Set(raw)] : undefined
}
