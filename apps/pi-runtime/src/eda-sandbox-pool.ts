// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, mkdirSync } from 'node:fs'
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SandboxCliError, type EdaInstance, type HostPressure, type SandboxDriver } from './eda-sandbox-windows.js'

const GiB = 1024 ** 3
const idPattern = /^[a-zA-Z0-9_:-]{1,128}$/
const hash = (input: string) => createHash('sha256').update(input).digest('hex')
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

type State = 'AVAILABLE' | 'RESERVED' | 'STARTING' | 'RUNNING' | 'SAVING' | 'RELEASING' | 'QUARANTINED' | 'ERROR'
type Sandbox = { id: string; state: State; generation: number; peakBytes: number; memoryBytes: number; lease?: Lease; error?: string }
type Workspace = { id: string; session: string; source?: string; manifest?: string; revision?: string; checkpoint?: string; checkedAt?: number; bytes?: number; staged?: string }
type Lease = { id: string; session: string; since: number; expires: number; idleSince?: number; instance?: EdaInstance; clean: boolean; revision?: string }
type Waiting = { session: string; since: number; priority: number; signal?: AbortSignal; resolve: (box: Sandbox) => void; reject: (error: unknown) => void; finish?: () => void }
type History = { at: number; box?: string; session?: string; state: string; detail?: string }

export const sandboxDefaults = {
  maxConcurrent: 2, reserveGiB: 3, instanceGiB: 2, idleSeconds: 60,
  waitSeconds: 300, leaseSeconds: 120, maxQueue: 64, autoCreate: false, maxBoxes: 2,
}
export type SandboxLimits = typeof sandboxDefaults

export type EdaLease = {
  id: string; generation: number; sandbox: string; workspace: string; instance: EdaInstance;
  invoke: <T>(source: string, timeout?: number) => Promise<T>;
}

async function treeDigest(directory: string) {
  const digest = createHash('sha256')
  let bytes = 0
  async function visit(path: string) {
    for (const item of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = join(path, item.name)
      const name = relative(directory, file).replaceAll('\\', '/')
      if (item.isDirectory()) { digest.update(JSON.stringify(['directory', name])); await visit(file); continue }
      if (!item.isFile() || (await lstat(file)).isSymbolicLink()) throw new Error('工程目录包含不能安全快照的链接或特殊文件。')
      const content = createHash('sha256')
      for await (const chunk of createReadStream(file)) { content.update(chunk); bytes += chunk.length }
      digest.update(JSON.stringify([name, content.digest('hex')]))
    }
  }
  await visit(directory)
  return { revision: digest.digest('hex'), bytes }
}

const revisionOf = async (directory: string) => (await treeDigest(directory)).revision

function within(root: string, path: string) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel)
}

export class EdaSandboxPool {
  private readonly db: DatabaseSync
  private readonly owner = randomUUID()
  private readonly boxes = new Map<string, Sandbox>()
  private readonly waiting: Waiting[] = []
  private readonly busy = new Set<string>()
  private readonly pendingSessions = new Set<string>()
  private readonly affinity = new Map<string, string>()
  private readonly timer: ReturnType<typeof setInterval>
  private pump?: Promise<void>
  private stopped = false
  private pressure?: HostPressure
  private cpuPressure = 0
  private limit = 1
  private spareSamples = 0
  private measuredPeak = 0
  private provisioning = 0
  private lastSample = 0
  private limits: SandboxLimits
  private paused: boolean
  private readonly ready: Promise<void>

  constructor(readonly root: string, private readonly driver: SandboxDriver, limits: Partial<SandboxLimits> = {},
    private readonly allowedBoxes?: readonly string[]) {
    mkdirSync(root, { recursive: true })
    this.db = new DatabaseSync(join(root, 'resources.sqlite'), { timeout: 3000 })
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sandboxes (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS resource_events (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS scheduler (slot INTEGER PRIMARY KEY CHECK (slot=1), owner TEXT NOT NULL, pid INTEGER NOT NULL);
      PRAGMA user_version=1;
    `)
    try {
      this.db.exec('BEGIN IMMEDIATE')
      const previous = this.db.prepare('SELECT owner,pid FROM scheduler WHERE slot=1').get() as { owner: string; pid: number } | undefined
      if (previous) {
        let alive = true
        try { process.kill(previous.pid, 0) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false }
        if (alive) throw new Error('已有本机调度器持有资源池。')
      }
      this.db.prepare('INSERT OR REPLACE INTO scheduler VALUES (1,?,?)').run(this.owner, process.pid)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      this.db.close()
      throw error
    }
    const stored = this.db.prepare("SELECT value FROM settings WHERE key='limits'").get()
    this.limits = this.validateLimits({ ...sandboxDefaults, ...JSON.parse(String(stored?.value ?? '{}')), ...limits })
    this.paused = this.db.prepare("SELECT value FROM settings WHERE key='paused'").get()?.value === 'true'
    for (const row of this.db.prepare('SELECT value FROM sandboxes').all()) {
      const box = JSON.parse(String(row.value)) as Sandbox
      this.boxes.set(box.id, box)
      this.measuredPeak = Math.max(this.measuredPeak, box.peakBytes)
    }
    for (const row of this.db.prepare("SELECT key,value FROM settings WHERE key LIKE 'affinity:%'").all()) {
      this.affinity.set(String(row.key).slice('affinity:'.length), String(row.value))
    }
    this.ready = this.reconcile().catch(error => { this.paused = true; this.event({ state: 'ERROR', detail: message(error) }) })
    this.timer = setInterval(() => { void this.wake() }, 2000)
    this.timer.unref()
  }

  private async reconcile() {
    const found = (await this.driver.list()).filter(box => !this.allowedBoxes || this.allowedBoxes.includes(box))
    for (const id of found) {
      if (!this.boxes.has(id)) this.boxes.set(id, { id, state: 'AVAILABLE', generation: 0, peakBytes: 0, memoryBytes: 0 })
    }
    // A clean SQLite row alone cannot establish absence of an old writer.
    for (const box of this.boxes.values()) {
      try {
        if (!found.includes(box.id)) throw new Error('未发现已登记的 Sandboxie 沙箱。')
        if (box.state === 'QUARANTINED' && box.error === '手动隔离。') continue
        if (box.lease) {
          const workspace = this.workspace(box.lease.session)
          if (!workspace?.revision || !box.lease.clean || await revisionOf(this.working(workspace)) !== workspace.revision) {
            throw new Error('上次执行未核验持久化，保留工程供恢复。')
          }
        }
        await this.drainPrevious(box)
        await this.driver.configure(box.id, null)
        box.lease = undefined
        box.memoryBytes = 0
        this.state(box, 'AVAILABLE')
      } catch (error) { this.state(box, 'QUARANTINED', message(error)) }
    }
    await this.sample(true)
  }

  private validateLimits(limits: SandboxLimits): SandboxLimits {
    const ranges = { maxConcurrent: [1, 8], reserveGiB: [1, 128], instanceGiB: [0.5, 32], idleSeconds: [1, 3600],
      waitSeconds: [1, 7200], leaseSeconds: [15, 3600], maxQueue: [1, 512], maxBoxes: [1, 16] } as const
    for (const [key, [min, max]] of Object.entries(ranges) as [keyof typeof ranges, readonly [number, number]][]) {
      const value = limits[key]
      if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(`无效的资源限制：${key}`)
    }
    if (!['maxConcurrent', 'maxBoxes', 'maxQueue'].every(key => Number.isInteger(limits[key as keyof SandboxLimits])) ||
      typeof limits.autoCreate !== 'boolean' || limits.maxConcurrent > limits.maxBoxes) throw new Error('无效的沙箱并发或扩容限制。')
    return Object.fromEntries(Object.keys(sandboxDefaults).map(key => [key, limits[key as keyof SandboxLimits]])) as SandboxLimits
  }

  private event(record: Omit<History, 'at'>) {
    this.db.prepare('INSERT INTO resource_events(value) VALUES (?)').run(JSON.stringify({ at: Date.now(), ...record }))
  }

  private save(box: Sandbox) {
    this.db.prepare('INSERT OR REPLACE INTO sandboxes VALUES (?,?)').run(box.id, JSON.stringify(box))
  }

  private state(box: Sandbox, state: State, detail?: string) {
    const session = box.lease?.session
    box.state = state
    box.error = detail
    this.save(box)
    this.event({ box: box.id, session, state, detail })
  }

  workspace(session: string): Workspace | undefined {
    if (!idPattern.test(session)) throw new Error('无效的 Agent 会话 ID。')
    const row = this.db.prepare('SELECT value FROM workspaces WHERE id=?').get(hash(session))
    return row && JSON.parse(String(row.value)) as Workspace
  }

  private setWorkspace(workspace: Workspace) {
    this.db.prepare('INSERT OR REPLACE INTO workspaces VALUES (?,?)').run(workspace.id, JSON.stringify(workspace))
  }

  private working(workspace: Workspace) { return join(this.root, 'workspaces', workspace.id, 'project') }

  private stagedDirectory(id: string) {
    // The Windows driver already closes the entire `isolated` directory to every box.
    return join(this.root, 'isolated', 'pending-workspaces', id)
  }

  private async canPublishWorkspace() {
    if (this.busy.size) return false
    for (const box of this.boxes.values()) {
      if (box.state === 'AVAILABLE') continue
      if (box.state !== 'QUARANTINED' && box.state !== 'ERROR') return false
      const processes = await this.driver.processes(box.id).catch(() => undefined)
      if (!processes || processes.length) return false
    }
    return this.busy.size === 0
  }

  private async publishWorkspace(workspace: Workspace) {
    if (!workspace.staged) return
    const staged = this.stagedDirectory(workspace.staged)
    const destination = dirname(this.working(workspace))
    await mkdir(dirname(destination), { recursive: true })
    const exists = await lstat(staged).then(() => true, error => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    if (exists) await rename(staged, destination)
    // If Runtime stopped after the rename, accept only the exact registered copy and snapshot.
    else if (!workspace.checkpoint || await revisionOf(this.working(workspace)) !== workspace.revision ||
      await revisionOf(join(destination, 'revisions', workspace.checkpoint)) !== workspace.revision) {
      throw new Error('暂存工程发布不完整，保留现场待检查。')
    }
    this.setWorkspace({ ...workspace, staged: undefined })
  }

  enroll(session: string) {
    const workspace = this.workspace(session) ?? { session, id: hash(session) }
    this.setWorkspace(workspace)
    return workspace
  }

  async provision(session: string, source: string) {
    await this.ready
    if (this.stopped) throw new Error('调度器已关闭。')
    const workspace = this.enroll(session)
    if (workspace.manifest || this.pendingSessions.has(session)) throw new Error('此会话已有独立工作区。')
    if (!isAbsolute(source)) throw new Error('请选择本地 .eprj3 工程文件。')
    this.pendingSessions.add(session)
    this.provisioning++
    try {
      const manifest = await realpath(source)
      const directory = dirname(manifest)
      if (extname(manifest).toLowerCase() !== '.eprj3' || !(await stat(manifest)).isFile() || basename(manifest).length > 160 ||
        (process.platform === 'win32' && !/^[a-z]:\\/i.test(manifest)) || within(directory, this.root) || within(this.root, directory)) {
        throw new Error('源工程必须是资源池以外的独立本地 .eprj3 工程目录。')
      }
      const description = JSON.parse((await readFile(manifest, 'utf8')).replace(/^\uFEFF/, '')) as { format?: string }
      const entries = await readdir(directory, { withFileTypes: true })
      if (description.format !== 'folder' || entries.filter(item => item.isFile() && extname(item.name).toLowerCase() === '.eprj3').length !== 1) {
        throw new Error('请选择只包含一个 .eprj3 的嘉立创文件夹工程。')
      }
      const baseline = await treeDigest(directory)
      const staged = randomUUID()
      const working = join(this.stagedDirectory(staged), 'project')
      await mkdir(working, { recursive: true })
      await cp(directory, working, { recursive: true, errorOnExist: true, force: false })
      const copied = await revisionOf(working)
      if (baseline.revision !== copied || baseline.revision !== await revisionOf(directory)) throw new Error('复制过程中源工程版本变化，保留副本。')
      const registered = { ...workspace, source: manifest, manifest: basename(manifest), revision: copied, bytes: baseline.bytes, staged }
      await this.checkpoint(registered, copied, working)
      if (await this.canPublishWorkspace()) await this.publishWorkspace(this.workspace(session)!)
      return this.workspace(session)!
    } finally { this.pendingSessions.delete(session); this.provisioning--; void this.wake() }
  }

  project(session: string): { projectUuid: string; manifest: string } | undefined {
    const workspace = this.workspace(session)
    if (!workspace?.manifest) return undefined
    return { projectUuid: hash(this.working(workspace)), manifest: join(this.working(workspace), workspace.manifest) }
  }

  private async checkpoint(workspace: Workspace, revision: string, working = this.working(workspace)) {
    const id = randomUUID()
    const dir = join(dirname(working), 'revisions', id)
    await mkdir(dirname(dir), { recursive: true })
    await cp(working, dir, { recursive: true, errorOnExist: true, force: false })
    const snapshot = await treeDigest(dir)
    if (snapshot.revision !== revision) throw new Error('快照与工作目录版本不一致。')
    this.setWorkspace({ ...workspace, revision, bytes: snapshot.bytes, checkpoint: id, checkedAt: Date.now() })
    this.event({ state: 'CHECKPOINT', session: workspace.session, detail: revision })
  }

  async settings(patch: Partial<SandboxLimits> & { paused?: boolean }) {
    await this.ready
    this.limits = this.validateLimits({ ...this.limits, ...patch })
    if (patch.paused !== undefined) {
      if (typeof patch.paused !== 'boolean') throw new Error('无效的暂停状态。')
      this.paused = patch.paused
      this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run('paused', String(this.paused))
    }
    this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run('limits', JSON.stringify(this.limits))
    void this.wake()
    return this.status()
  }

  async status() {
    await this.ready
    return { paused: this.paused, limits: this.limits, dynamicLimit: this.limit, pressure: this.pressure, estimatedInstanceBytes: this.estimate(),
      boxes: [...this.boxes.values()], queue: this.waiting.map(({ session, since, priority }) => ({ session, since, priority })),
      workspaces: this.db.prepare('SELECT value FROM workspaces ORDER BY id').all().map(row => JSON.parse(String(row.value)) as Workspace),
      history: this.db.prepare('SELECT value FROM resource_events ORDER BY id DESC LIMIT 30').all().map(row => JSON.parse(String(row.value)) as History) }
  }

  private estimate() { return Math.max(this.limits.instanceGiB * GiB, this.measuredPeak * 1.15) }

  private async sample(force = false) {
    if (!force && Date.now() - this.lastSample < 4000) return
    this.lastSample = Date.now()
    this.pressure = await this.driver.sample().catch(error => { this.event({ state: 'RESOURCE_SAMPLE_FAILED', detail: message(error) }); return undefined })
    if (!this.pressure) { this.limit = 1; this.spareSamples = 0; return }
    this.cpuPressure = this.pressure.cpu >= 92 ? this.cpuPressure + 1 : 0
    const spare = Math.min(this.pressure.free, this.pressure.commitFree) - this.limits.reserveGiB * GiB
    if (spare < this.estimate() || this.pressure.cpu >= 92) {
      this.limit = Math.max(1, Math.min(this.limit - 1, this.limits.maxConcurrent))
      this.spareSamples = 0
    } else if (this.waiting.length && this.pressure.cpu < 80 && spare > this.estimate() * 1.25 && ++this.spareSamples >= 2) {
      this.limit = Math.min(this.limit + 1, this.limits.maxConcurrent)
      this.spareSamples = 0
    } else if (this.pressure.cpu >= 80 || !this.waiting.length) this.spareSamples = 0
    this.limit = Math.min(this.limit, this.limits.maxConcurrent)
  }

  private wake() {
    if (this.stopped) return Promise.resolve()
    return this.pump ??= this.ready.then(() => this.schedule()).catch(error => {
      this.event({ state: 'ERROR', detail: message(error) })
    }).finally(() => { this.pump = undefined })
  }

  private remove(waiter: Waiting) {
    const index = this.waiting.indexOf(waiter)
    if (index < 0) return false
    this.waiting.splice(index, 1)
    waiter.finish?.()
    return true
  }

  private async schedule() {
    await this.sample()
    const now = Date.now()
    const demanded = this.waiting.filter(waiter => !this.pendingSessions.has(waiter.session))
      .sort((a, b) => (b.priority - a.priority) + (a.since - b.since) / 30000)
    const stagedDemand = demanded[0] && !!this.workspace(demanded[0].session)?.staged
    for (const box of this.boxes.values()) {
      const lease = box.lease
      if (box.state !== 'RUNNING' || !lease) continue
      if (this.busy.has(box.id)) {
        lease.expires = now + this.limits.leaseSeconds * 1000
        this.save(box)
        continue
      }
      try {
        const processes = await this.driver.processes(box.id)
        box.memoryBytes = processes.reduce((sum, item) => sum + item.privateBytes, 0)
        this.measuredPeak = Math.max(this.measuredPeak, box.peakBytes, box.memoryBytes)
        box.peakBytes = Math.max(box.peakBytes, box.memoryBytes)
        if (!processes.some(row => row.pid === lease.instance?.pid)) throw new Error('嘉立创进程退出，保留现场待恢复。')
        this.save(box)
      } catch (error) { this.state(box, 'QUARANTINED', message(error)); continue }
      const scarce = !!this.pressure && (Math.min(this.pressure.free, this.pressure.commitFree) < this.limits.reserveGiB * GiB ||
        [...this.boxes.values()].filter(item => item.lease && item.state !== 'QUARANTINED').length > this.limit)
      const turn = demanded[0] && demanded[0].session !== lease.session &&
        (stagedDemand || ![...this.boxes.values()].some(entry => entry.state === 'AVAILABLE' && this.canStart())) && now - demanded[0].since >= 1500
      if (lease.expires <= now || this.paused || scarce || turn || (lease.idleSince !== undefined && now - lease.idleSince >= this.limits.idleSeconds * 1000)) {
        await this.release(box).catch(() => undefined)
      }
    }
    if (this.paused || this.stopped) return
    if ([...this.boxes.values()].every(box => ['QUARANTINED', 'ERROR'].includes(box.state)) &&
      !(this.limits.autoCreate && !this.allowedBoxes && this.boxes.size < this.limits.maxBoxes)) {
      for (const waiter of [...this.waiting]) { this.remove(waiter); waiter.reject(new Error('所有受管沙箱均不可用，请查看故障记录。')) }
      return
    }
    for (const waiter of demanded) {
      if (!this.waiting.includes(waiter) || this.pendingSessions.has(waiter.session)) continue
      const workspace = this.workspace(waiter.session)
      if (workspace?.staged) {
        if (this.provisioning || !await this.canPublishWorkspace()) break
        try { await this.publishWorkspace(workspace) }
        catch (error) { if (this.remove(waiter)) waiter.reject(error); continue }
        if (!this.waiting.includes(waiter) || this.paused || this.stopped) continue
      }
      const existing = [...this.boxes.values()].find(box => box.lease?.session === waiter.session)
      if (existing && this.busy.has(existing.id)) continue
      if (existing && existing.state !== 'RUNNING') {
        this.remove(waiter); waiter.reject(new Error(existing.error ?? '此工作区暂不可用。')); continue
      }
      if (!existing && !this.canStart(waiter.session)) continue
      const available = [...this.boxes.values()].filter(box => box.state === 'AVAILABLE')
      let box = existing ?? available.find(item => item.id === this.affinity.get(waiter.session)) ?? available[0]
      if (!box && this.limits.autoCreate && this.boxes.size < this.limits.maxBoxes && !this.allowedBoxes) {
        const id = `BoardxEda_${randomUUID().replaceAll('-', '').slice(0, 12)}`
        box = { id, state: 'AVAILABLE', generation: 0, peakBytes: 0, memoryBytes: 0 }
        this.boxes.set(id, box)
      }
      if (!box) continue
      this.remove(waiter)
      this.busy.add(box.id)
      this.pendingSessions.add(waiter.session)
      if (existing) { waiter.resolve(existing); continue }
      const selected = box
      void this.start(selected, waiter.session).then(decoded => {
        if (!waiter.signal?.aborted && !this.paused) { waiter.resolve(decoded); return }
        this.finishUse(decoded)
        waiter.reject(waiter.signal?.reason ?? new Error('嘉立创资源调度已暂停。'))
      }, error => {
        this.pendingSessions.delete(waiter.session)
        this.busy.delete(selected.id)
        waiter.reject(error)
      })
    }
  }

  private canStart(session?: string) {
    const running = [...this.boxes.values()].filter(box => box.lease && !['QUARANTINED', 'ERROR', 'AVAILABLE'].includes(box.state)).length
    const starting = [...this.boxes.values()].filter(box => ['RESERVED', 'STARTING'].includes(box.state)).length
    const size = session ? (this.workspace(session)?.bytes ?? 0) : 0
    return !this.provisioning && !!this.pressure && running < this.limit && (running === 0 || this.cpuPressure < 2) &&
      Math.min(this.pressure.free, this.pressure.commitFree) >= this.limits.reserveGiB * GiB + starting * this.estimate() + Math.max(this.estimate(), this.limits.instanceGiB * GiB + size * 4)
  }

  private async start(box: Sandbox, session: string) {
    try {
      const workspace = this.workspace(session)
      if (!workspace?.manifest || !workspace.revision) throw new Error('会话没有已登记的工程副本。')
      box.generation++
      const since = Date.now()
      box.lease = { id: randomUUID(), session, since, expires: since + this.limits.leaseSeconds * 1000, clean: true, revision: workspace.revision }
      this.state(box, 'RESERVED')
      if (await revisionOf(this.working(workspace)) !== workspace.revision) throw new Error('本机工程版本与上次检查点不一致。')
      await this.driver.configure(box.id, this.working(workspace))
      this.state(box, 'STARTING')
      const instance = await this.driver.start(box.id, join(this.working(workspace), workspace.manifest))
      box.lease.instance = instance
      if (instance.project !== hash(this.working(workspace))) throw new Error('嘉立创项目身份与固定工作目录不匹配。')
      box.memoryBytes = (await this.driver.processes(box.id)).reduce((sum, row) => sum + row.privateBytes, 0)
      box.peakBytes = Math.max(box.peakBytes, box.memoryBytes)
      this.measuredPeak = Math.max(this.measuredPeak, box.peakBytes)
      this.affinity.set(session, box.id)
      this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(`affinity:${session}`, box.id)
      this.state(box, 'RUNNING', undefined)
      this.event({ box: box.id, session, state: 'START_DURATION_MS', detail: String(Date.now() - since) })
      return box
    } catch (error) { this.state(box, 'QUARANTINED', message(error)); throw error }
  }

  private async acquire(session: string, signal?: AbortSignal, priority = 0) {
    await this.ready
    signal?.throwIfAborted()
    if (this.stopped || this.paused) throw new Error('嘉立创资源调度已暂停。')
    if (!this.project(session)) throw new Error('请先为此会话登记独立工程。')
    if (!this.boxes.size && !this.limits.autoCreate) throw new Error('没有可用的受管沙箱，且未启用自动扩容。')
    if (this.waiting.length >= this.limits.maxQueue) throw new Error('嘉立创资源队列已满。')
    return new Promise<Sandbox>((resolveWaiter, reject) => {
      const waiter: Waiting = { session, signal, priority: Math.max(-5, Math.min(5, priority)), since: Date.now(), resolve: resolveWaiter, reject }
      const abort = () => { if (this.remove(waiter)) reject(signal?.reason) }
      const timer = setTimeout(() => { if (this.remove(waiter)) reject(new Error('等待嘉立创沙箱超时。')) }, this.limits.waitSeconds * 1000)
      waiter.finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort) }
      this.waiting.push(waiter)
      signal?.addEventListener('abort', abort, { once: true })
      void this.wake()
    })
  }

  private finishUse(box: Sandbox) {
    const lease = box.lease!
    lease.idleSince = Date.now()
    lease.expires = lease.idleSince + this.limits.leaseSeconds * 1000
    this.save(box)
    this.busy.delete(box.id)
    this.pendingSessions.delete(lease.session)
    void this.wake()
  }

  async use<T>(session: string, run: (lease: EdaLease) => Promise<T>, signal?: AbortSignal, priority = 0) {
    const box = await this.acquire(session, signal, priority)
    const lease = box.lease!, instance = lease.instance!, generation = box.generation
    const workspace = this.workspace(session)!
    let valid = true
    let tail = Promise.resolve()
    const invoke = <R>(source: string, timeout?: number): Promise<R> => {
      const result = tail.then(async () => {
        if (!valid || box.generation !== generation || box.lease?.id !== lease.id || box.state !== 'RUNNING' || !this.busy.has(box.id)) {
          throw new Error('过期的嘉立创沙箱租约。')
        }
        signal?.throwIfAborted()
        try {
          await this.driver.verify(box.id, instance)
          signal?.throwIfAborted()
          lease.clean = false
          this.save(box)
          return await this.driver.invoke<R>(box.id, instance, source, timeout)
        } catch (error) {
          if (error instanceof SandboxCliError && error.uncertain) this.state(box, 'QUARANTINED', message(error))
          throw error
        }
      })
      tail = result.then(() => undefined, () => undefined)
      return result
    }
    try {
      signal?.throwIfAborted()
      if (await revisionOf(this.working(workspace)) !== lease.revision) {
        const error = new Error('工作目录已在租约外变化，保留现场。')
        this.state(box, 'QUARANTINED', error.message)
        throw error
      }
      return await run({ id: lease.id, generation, sandbox: box.id, workspace: workspace.id, instance, invoke })
    } finally {
      valid = false
      await tail
      let checkpointError: unknown
      if (box.state === 'RUNNING' && !lease.clean) {
        try {
          await this.driver.clean(box.id, instance)
          lease.revision = await revisionOf(this.working(workspace))
          lease.clean = true
        } catch (error) { checkpointError = error; this.state(box, 'QUARANTINED', message(error)) }
      }
      this.finishUse(box)
      if (checkpointError) throw checkpointError
    }
  }

  private async release(box: Sandbox) {
    const lease = box.lease
    if (!lease?.instance || box.state !== 'RUNNING' || this.busy.has(box.id)) throw new Error('沙箱没有可安全释放的空闲租约。')
    this.busy.add(box.id)
    const started = Date.now()
    try {
      const workspace = this.workspace(lease.session)!
      this.state(box, 'SAVING')
      await this.driver.clean(box.id, lease.instance)
      const before = await revisionOf(this.working(workspace))
      if (before !== lease.revision) throw new Error('关闭前工程版本与安全检查点不符。')
      this.state(box, 'RELEASING')
      if (before !== workspace.revision) {
        const reopenStarted = Date.now()
        const reopened = this.driver.reopen ? await this.driver.reopen(box.id, lease.instance) :
          await this.driver.stop(box.id, lease.instance).then(() => this.driver.start(box.id, lease.instance!.manifest))
        lease.instance = reopened
        this.save(box)
        if (reopened.project !== hash(this.working(workspace))) throw new Error('保存后的工程重开身份不一致。')
        this.event({ box: box.id, session: lease.session, state: 'REOPEN_DURATION_MS', detail: String(Date.now() - reopenStarted) })
      }
      await this.driver.stop(box.id, lease.instance)
      if (await revisionOf(this.working(workspace)) !== before) throw new Error('重开或关闭时工程文件发生变化，未发布检查点。')
      if (before !== workspace.revision) await this.checkpoint(workspace, before)
      await this.driver.configure(box.id, null)
      box.memoryBytes = 0
      box.lease = undefined
      this.state(box, 'AVAILABLE')
      this.event({ box: box.id, session: lease.session, state: 'RELEASE_DURATION_MS', detail: String(Date.now() - started) })
    } catch (error) { this.state(box, 'QUARANTINED', message(error)); throw error }
    finally { this.busy.delete(box.id) }
  }

  async control(id: string, action: 'release' | 'quarantine' | 'recover' | 'restart') {
    await this.ready
    await this.pump
    const box = this.boxes.get(id)
    if (!box || this.busy.has(id)) throw new Error('沙箱正在执行事务或不存在。')
    if (action === 'release') await this.release(box)
    else if (action === 'quarantine') this.state(box, 'QUARANTINED', '手动隔离。')
    else {
      if (box.state === 'RUNNING' && action === 'restart') {
        const session = box.lease!.session
        await this.release(box)
        await this.use(session, async () => undefined)
      } else {
        if (!['QUARANTINED', 'ERROR'].includes(box.state)) throw new Error('仅恢复已隔离或故障的沙箱。')
        await this.recover(box)
      }
    }
    void this.wake()
    return this.status()
  }

  private async recover(box: Sandbox) {
    this.busy.add(box.id)
    try {
      const lease = box.lease
      const workspace = lease && this.workspace(lease.session)
      const revision = workspace && await revisionOf(this.working(workspace))
      const needsCheckpoint = workspace && revision !== workspace.revision
      if (needsCheckpoint && (!lease?.clean || !lease.revision || revision !== lease.revision)) {
        throw new Error('保留的工作区与检查点不同，需人工核对。')
      }
      await this.drainPrevious(box)
      if (needsCheckpoint) {
        if (!workspace.manifest || !revision || this.paused || !this.canStart(workspace.session)) throw new Error('当前资源不足，不能重开工程核验恢复。')
        this.state(box, 'STARTING', '重开已保存的恢复版本。')
        await this.driver.configure(box.id, this.working(workspace))
        const reopened = await this.driver.start(box.id, join(this.working(workspace), workspace.manifest))
        if (reopened.project !== hash(this.working(workspace))) throw new Error('恢复版本工程身份不匹配。')
        await this.driver.stop(box.id, reopened)
        if (revision !== await revisionOf(this.working(workspace))) throw new Error('恢复版本重开不稳定。')
        await this.checkpoint(workspace, revision)
      }
      await this.driver.configure(box.id, null)
      box.generation++
      box.lease = undefined
      box.memoryBytes = 0
      this.state(box, 'AVAILABLE')
    } catch (error) { this.state(box, 'QUARANTINED', message(error)); throw error }
    finally { this.busy.delete(box.id) }
  }

  private async drainPrevious(box: Sandbox) {
    const processes = await this.driver.processes(box.id)
    if (!processes.length) return
    const instance = box.lease?.instance
    const owner = instance && processes.find(row => row.pid === instance.pid && row.name.toLowerCase() === 'lceda-pro')
    if (instance && owner) {
      const byPid = new Map(processes.map(row => [row.pid, row]))
      const allowedHelper = /^(Sandboxie[A-Za-z]+|ImeWatchdog)$/i
      for (const row of processes) {
        if (allowedHelper.test(row.name)) continue
        let related = row
        const visited = new Set<number>()
        while (related.pid !== owner.pid) {
          const parent = byPid.get(related.parent)
          if (related.name.toLowerCase() !== 'lceda-pro' || !parent || visited.has(related.pid)) {
            throw new Error('旧沙箱仍有独立命令或未识别进程，保留现场。')
          }
          visited.add(related.pid)
          related = parent
        }
      }
      await this.driver.stop(box.id, instance)
      return
    }
    if (!this.driver.recycleExited) throw new Error('沙箱进程仍存在，保留现场等待核对。')
    await this.driver.recycleExited(box.id)
  }

  async close() {
    await this.ready
    await this.pump
    if (this.busy.size || this.provisioning) throw new Error('仍有嘉立创事务在执行。')
    this.stopped = true
    clearInterval(this.timer)
    for (const waiter of [...this.waiting]) { this.remove(waiter); waiter.reject(new Error('调度器已关闭。')) }
    for (const box of this.boxes.values()) if (box.state === 'RUNNING') await this.release(box).catch(() => undefined)
    this.db.prepare('DELETE FROM scheduler WHERE slot=1 AND owner=?').run(this.owner)
    this.db.close()
  }
}
