// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath, rename, rm, statfs, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { DesignStore, digest } from './design-store.js'
import { MAX_EXPERIMENT_WAVEFORM_BYTES, simulateOperatingPointGroup, simulateWaveform, validateGroupedOperatingPointDeck, validateWaveformDeck } from './ngspice-engine.js'
import { benchSchema, buildDeck, hashSchema, readCircuit, type Target } from './spice-circuit.js'
import { captureNativeSimulationSnapshot } from './simulation-native-snapshot.js'
import { MAX_SIMULATION_SNAPSHOT_BYTES, compileSimulationSnapshot, readSimulationSnapshot } from './simulation-schematic-snapshot.js'
import { describeWaveform, queryWaveform, waveformDigest, type Waveform } from './simulation-waveform.js'

export const simulationExperimentToolName = 'simulation_experiment'
const short = Type.String({ minLength: 1, maxLength: 120 })
const caseLimit = 12
const rawBudget = MAX_EXPERIMENT_WAVEFORM_BYTES
const projectBudget = 512 * 1024 * 1024
const jobLimit = 8
const timeBudgetMs = 180_000
const id = Type.String({ pattern: '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$' })
const wait = Type.Optional(Type.Integer({ minimum: 0, maximum: 8000 }))
const sampleQuery = {
  signal: short, start: Type.Optional(Type.Number()), end: Type.Optional(Type.Number()),
  view: Type.Optional(Type.Union([Type.Literal('real'), Type.Literal('imag'), Type.Literal('magnitude'), Type.Literal('phase')])),
  crossing: Type.Optional(Type.Object({ level: Type.Number(), direction: Type.Union([Type.Literal('rising'), Type.Literal('falling'), Type.Literal('either')]) }, { additionalProperties: false })),
}
const expectation = Type.Object({ ...sampleQuery,
  metric: Type.Union([Type.Literal('minimum'), Type.Literal('maximum'), Type.Literal('peakToPeak'), Type.Literal('sampleMean'),
    Type.Literal('sampleRms'), Type.Literal('timeMean'), Type.Literal('timeRms'), Type.Literal('at'), Type.Literal('firstCrossing')]),
  at: Type.Optional(Type.Number()),
  min: Type.Optional(Type.Number()), max: Type.Optional(Type.Number()),
}, { additionalProperties: false })
const spiceSource = Type.Object({ kind: Type.Literal('spice'),
  deck: Type.String({ minLength: 8, maxLength: 128_000, description: 'Standalone deck, one analysis. {{NAME}} accepts SI numeric values from each case.' }),
  cases: Type.Optional(Type.Array(Type.Object({ label: short,
    values: Type.Record(Type.String({ pattern: '^[A-Za-z][A-Za-z0-9_]{0,31}$' }), Type.Number(), { maxProperties: 32 }),
  }, { additionalProperties: false }), { minItems: 1, maxItems: caseLimit })),
}, { additionalProperties: false })
const snapshotPath = Type.String({ minLength: 1, maxLength: 512 })
const targetSchema = Type.Object({ projectUuid: short, sheetId: short }, { additionalProperties: false })
const schematicBench = {
  baseNetlistHash: hashSchema,
  bench: benchSchema,
  cases: Type.Optional(Type.Array(Type.Object({ label: short,
    changes: Type.Record(Type.String({ pattern: '^[RCL][A-Z0-9_]+$' }), short, { maxProperties: 32 }),
  }, { additionalProperties: false }), { minItems: 1, maxItems: caseLimit })),
}
const schematicSource = Type.Object({ kind: Type.Literal('schematic'),
  target: targetSchema, ...schematicBench }, { additionalProperties: false })
const offlineSource = Type.Object({ kind: Type.Literal('schematic_snapshot'), snapshotPath, ...schematicBench }, { additionalProperties: false })
const experimentSources = Type.Union([spiceSource, schematicSource, offlineSource])
const checksSchema = Type.Record(Type.String({ pattern: '^[A-Za-z][A-Za-z0-9_]{0,31}$' }), expectation, { minProperties: 1, maxProperties: 6 })
const executionSchema = Type.Union([Type.Literal('isolated'), Type.Literal('grouped_op')])
const schema = Type.Union([
  Type.Object({ action: Type.Literal('submit'), source: experimentSources,
    expect: Type.Optional(expectation),
    checks: Type.Optional(checksSchema),
    stopOnPass: Type.Optional(Type.Boolean()), execution: Type.Optional(executionSchema),
    waitMs: wait }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal('status'), runId: id, waitMs: wait }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal('cancel'), runId: id }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal('history'), offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal('resume'), runId: id, waitMs: wait }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal('inspect_snapshot'), snapshotPath, offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 200 })) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal('capture_snapshot'), target: targetSchema }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal('waveform'), runId: id, caseIndex: Type.Integer({ minimum: 0, maximum: caseLimit - 1 }),
    ...sampleQuery, signal: Type.Optional(short), buckets: Type.Optional(Type.Integer({ minimum: 0, maximum: 128 })),
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 255 })), at: Type.Optional(Type.Number()), plot: Type.Optional(Type.Boolean()),
  }, { additionalProperties: false }),
])
// Providers vary in whether a union is accepted as the root of a tool schema.
// Advertise one object, then enforce the exact contract for the selected action.
const toolParameters = Type.Object({
  action: Type.Union([Type.Literal('submit'), Type.Literal('status'), Type.Literal('cancel'), Type.Literal('history'), Type.Literal('resume'), Type.Literal('waveform'), Type.Literal('inspect_snapshot'), Type.Literal('capture_snapshot')]),
  target: Type.Optional(targetSchema), source: Type.Optional(experimentSources), snapshotPath: Type.Optional(snapshotPath), expect: Type.Optional(expectation), checks: Type.Optional(checksSchema),
  stopOnPass: Type.Optional(Type.Boolean()), execution: Type.Optional(executionSchema), waitMs: wait, runId: Type.Optional(id),
  caseIndex: Type.Optional(Type.Integer({ minimum: 0, maximum: caseLimit - 1 })), ...sampleQuery, signal: Type.Optional(short),
  buckets: Type.Optional(Type.Integer({ minimum: 0, maximum: 128 })), offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
  at: Type.Optional(Type.Number()), plot: Type.Optional(Type.Boolean()),
}, { additionalProperties: false })

export type SimulationRequest = Static<typeof schema>
type Request = SimulationRequest
type Submission = Extract<Request, { action: 'submit' }>
type Expectations = { expect?: Submission['expect']; checks?: Submission['checks']; stopOnPass?: boolean }
type Manifest = { schema: 1; id: string; createdAt: string; source: Submission['source']['kind']; baseNetlistHash?: string; parentRunId?: string;
  target?: Target; snapshotHash?: string;
  execution?: Submission['execution']; criteria?: Expectations; cases: { label: string; deckHash: string }[] }
type Verdict = { status: 'passed' | 'not_met'; value: number; unit: string; expected: Static<typeof expectation> } | { status: 'unavailable'; error: string }
type SuccessfulCase = { status: 'completed'; durationMs?: number; exitCode: number | null; waveform: Waveform;
  rawHash: string; check?: Verdict; checks?: Record<string, Verdict>; reusedCase?: number; peakCommitBytes?: number }
type CaseResult = SuccessfulCase | { status: 'failed' | 'cancelled'; durationMs?: number; exitCode?: number | null; error: string; diagnostic?: string }
type RunStatus = 'queued' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled' | 'interrupted'
type TerminalRun = { status: 'completed' | 'partial' | 'failed' | 'cancelled'; finishedAt: string; simulations: number;
  engineInvocations: number; elapsedMs: number; peakCommitBytes?: number; error?: string; stoppedEarly?: boolean }
type Job = { directory: string; state: 'queued' | 'running'; controller: AbortController; done: Promise<void>; finish: () => void; execute: () => Promise<void> }
type PreparedRun = { plans: Array<{ label: string; deck: string; provenance: unknown }>; snapshotBytes?: Buffer }
const snapshotArtifact = 'snapshot.json'

const jobs = new Map<string, Job>()
let running = 0
let preparing = 0
const workspaceBudgets = new Map<string, { bytes: number; held: number; gate: Promise<void> }>()

const failureMessage = (error: unknown) => error instanceof Error ? error.message : String(error)

async function publish(directory: string, filename: string, value: unknown) {
  const temporary = join(directory, `${filename}.tmp`)
  try {
    const file = await open(temporary, 'wx')
    try { await file.writeFile(JSON.stringify(value, null, 2), 'utf8'); await file.sync() } finally { await file.close() }
    await rename(temporary, join(directory, filename))
  } finally { await rm(temporary, { force: true }) }
}

async function jsonFile<T>(path: string): Promise<T | undefined> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.size > 2_000_000) throw new Error('仿真记录不可用。')
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function reserveArtifactBudget(store: DesignStore) {
  const key = `${store.workspace}\u0000${store.project}`
  let state = workspaceBudgets.get(key)
  if (!state) {
    state = { bytes: 0, held: 0, gate: Promise.resolve() }
    workspaceBudgets.set(key, state)
  }
  const ledger = state
  // Reserve the committed raw cap plus bounded input, plan and diagnostic files.
  // Native outputs are also monitored while the child is alive.
  const allocation = rawBudget + 64 * 1024 * 1024
  const reserve = ledger.gate.then(async () => {
    const disk = await statfs(store.workspace)
    if (disk.bavail * disk.bsize < allocation) throw new Error('项目所在磁盘没有足够空间启动仿真。')
    if (!ledger.held) ledger.bytes = await store.experimentStorageBytes(projectBudget)
    if (ledger.bytes + ledger.held + allocation > projectBudget) throw new Error('项目仿真产物已接近 512 MiB 上限。请先导出或整理不再需要的历史。')
    ledger.held += allocation
  })
  const gate = reserve.catch(() => undefined)
  ledger.gate = gate
  try { await reserve }
  catch (error) {
    if (!ledger.held && ledger.gate === gate) workspaceBudgets.delete(key)
    throw error
  }
  return async (dir?: string) => {
    try { if (dir) ledger.bytes += await store.experimentStorageBytes(projectBudget, dir) }
    finally {
      ledger.held -= allocation
      const currentGate = ledger.gate
      void currentGate.then(() => {
        if (!ledger.held && ledger.gate === currentGate) workspaceBudgets.delete(key)
      })
    }
  }
}

function nextJob() {
  if (running >= 2) return
  const next = Array.from(jobs.entries()).find(([, job]) => job.state === 'queued')
  if (!next) return
  const [runId, job] = next
  running++
  job.state = 'running'
  void job.execute().catch(error => console.error('Simulation experiment persistence failed:', failureMessage(error))).finally(() => {
    running--
    jobs.delete(runId)
    job.finish()
    nextJob()
  })
}

async function prepare(input: Submission, store: DesignStore, project: string | undefined, read: typeof readCircuit, signal?: AbortSignal): Promise<PreparedRun> {
  const { source } = input
  if (source.kind === 'spice') {
    const names = new Set(Array.from(source.deck.matchAll(/\{\{([A-Za-z][A-Za-z0-9_]{0,31})\}\}/g), match => match[1]))
    const plans = (source.cases ?? [{ label: 'baseline', values: {} }]).map(({ label, values }) => {
      if (Object.keys(values).length !== names.size || [...names].some(name => !Object.hasOwn(values, name) || !Number.isFinite(values[name]))) {
        throw new Error('每个候选必须为网表中的所有 {{NAME}} 提供有限的 SI 数值，不得含额外参数。')
      }
      const deck = source.deck.replace(/\{\{([A-Za-z][A-Za-z0-9_]{0,31})\}\}/g, (_, name: string) => String(values[name]))
      if (/\{\{|\}\}/.test(deck)) throw new Error('网表参数占位符无效。')
      return { label, deck, provenance: { values } }
    })
    return { plans }
  }
  if (source.kind === 'schematic' && (!project || source.target.projectUuid !== project)) throw new Error('仿真原理图必须属于当前绑定的 EDA 工程。')
  const offline = source.kind === 'schematic_snapshot' ? await readSimulationSnapshot(store.workspace, source.snapshotPath, signal) : undefined
  if (offline && project && offline.projectUuid !== project) throw new Error('仿真快照与当前绑定的 EDA 工程不符。')
  const circuit = source.kind === 'schematic' ? await read(source.target) : offline!
  if (circuit.netlistHash !== source.baseNetlistHash) throw new Error('原理图输入已变化，请重新 inspect 获取基准。')
  const modelStore = new DesignStore(store.workspace, circuit.projectUuid)
  const plans = []
  for (const { label, changes } of source.cases ?? [{ label: 'baseline', changes: {} }]) {
    signal?.throwIfAborted()
    const compiled = await buildDeck(modelStore, circuit, source.bench, changes)
    plans.push({ label, deck: compiled.netlist, provenance: { changes, mappings: compiled.mappings, edits: compiled.edits,
      target: { projectUuid: circuit.projectUuid, sheetId: circuit.sheetId }, bench: source.bench,
      ...(offline && { snapshot: { path: offline.snapshotPath, hash: offline.snapshotHash, schematicUuid: offline.schematicUuid, sheetIds: offline.sheetIds,
        parity: offline.parity, ...('native' in offline && { native: offline.native }), ...('hierarchy' in offline && { hierarchy: offline.hierarchy }),
        ports: offline.ports.map(port => ({ ...port, spiceNode: port.node === source.bench.ground ? '0' : port.node })) } }) } })
  }
  return { plans, snapshotBytes: offline?.snapshotBytes }
}

function casePath(directory: string, index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= caseLimit) throw new Error('仿真候选编号无效。')
  return join(directory, `case-${index}`)
}

async function checkedCasePath(directory: string, index: number) {
  const path = casePath(directory, index)
  if (!(await lstat(path)).isDirectory()) throw new Error('仿真候选目录不可用。')
  return path
}

async function originalDeck(folder: string, deckHash: string) {
  const path = join(folder, 'planned.cir')
  const info = await lstat(path)
  if (!info.isFile() || info.size > 4_000_000) throw new Error('原实验输入文件不可用。')
  const deck = await readFile(path, 'utf8')
  if (digest(deck) !== deckHash) throw new Error('原实验输入已变化。')
  return deck
}

async function measure(path: string, expect: Static<typeof expectation>, signal: AbortSignal): Promise<Verdict> {
  try {
    const summary = await queryWaveform(path, { ...expect, at: expect.metric === 'at' ? expect.at : undefined,
      crossing: expect.metric === 'firstCrossing' ? expect.crossing : undefined }, signal)
    const values = { minimum: summary.min?.[1], maximum: summary.max?.[1], peakToPeak: summary.peakToPeak, sampleMean: summary.sampleMean,
      sampleRms: summary.sampleRms, timeMean: summary.timeWeighted?.mean, timeRms: summary.timeWeighted?.rms, at: summary.interpolated?.point[1],
      firstCrossing: summary.crossings?.events[0]?.position }
    const value = values[expect.metric]
    if (value === undefined) throw new Error('该分析或区间不能给出所选指标。')
    const met = value >= (expect.min ?? -Infinity) && value <= (expect.max ?? Infinity)
    return { status: met ? 'passed' : 'not_met', value, unit: expect.metric === 'firstCrossing' ? summary.axis.unit : summary.unit, expected: expect }
  } catch (error) {
    signal.throwIfAborted()
    return { status: 'unavailable', error: failureMessage(error) }
  }
}

async function execute(directory: string, manifest: Manifest, controller: AbortController) {
  const timeout = setTimeout(() => controller.abort(new Error('仿真实验超过 180 秒总预算。')), timeBudgetMs)
  timeout.unref()
  const signal = controller.signal
  const started = performance.now()
  let simulations = 0
  let engineInvocations = 0
  let peakCommitBytes: number | undefined
  let retainedBytes = 0
  const completed = new Map<string, { index: number; result: SuccessfulCase }>()
  const { expect, checks, stopOnPass } = manifest.criteria ?? {}
  let stoppedEarly = false
  let good = 0
  let runError: string | undefined
  const groupedIndices = new Map<string, number>()
  let group: Awaited<ReturnType<typeof simulateOperatingPointGroup>> | undefined
  try {
    if (manifest.execution === 'grouped_op' && !signal.aborted) {
      try {
        const plans = []
        for (const [index, { deckHash }] of manifest.cases.entries()) {
          if (groupedIndices.has(deckHash)) continue
          const folder = await checkedCasePath(directory, index)
          plans.push({ index, deck: await originalDeck(folder, deckHash) })
          groupedIndices.set(deckHash, index)
        }
        signal.throwIfAborted()
        engineInvocations++
        group = await simulateOperatingPointGroup(directory, plans, signal)
        simulations = group.cases.size
        peakCommitBytes = group.peakCommitBytes
        runError = group.error
      } catch (error) { runError = failureMessage(error) }
    }
    for (const [index, entry] of manifest.cases.entries()) {
      if (signal.aborted) break
      const folder = await checkedCasePath(directory, index)
      const rawPath = join(folder, 'waveform.raw')
      const prior = completed.get(entry.deckHash)
      let result: CaseResult
      if (prior) result = { ...prior.result, reusedCase: prior.index, durationMs: 0 }
      else {
        try {
          signal.throwIfAborted()
          let engine: { error?: string; durationMs?: number; exitCode: number | null; diagnostic?: string; peakCommitBytes?: number }
          if (manifest.execution === 'grouped_op') {
            const segment = group?.cases.get(groupedIndices.get(entry.deckHash) ?? -1)
            if (!segment) throw new Error(runError ?? '共享引擎未执行该候选。')
            await writeFile(join(folder, 'engine.log'), segment.log, { encoding: 'utf8', flag: 'wx' })
            engine = { error: segment.error, exitCode: group!.exitCode, diagnostic: segment.log.slice(-1500) }
          } else {
            const deck = await originalDeck(folder, entry.deckHash)
            engineInvocations++
            simulations++
            engine = await simulateWaveform(deck, folder, signal)
            if (engine.peakCommitBytes) peakCommitBytes = Math.max(peakCommitBytes ?? 0, engine.peakCommitBytes)
          }
          if (engine.error) result = { status: signal.aborted ? 'cancelled' : 'failed', durationMs: engine.durationMs, exitCode: engine.exitCode, error: engine.error, diagnostic: engine.diagnostic }
          else {
            const waveform = await describeWaveform(rawPath)
            if (retainedBytes + waveform.bytes > rawBudget) throw new Error('实验原始波形超过 64 MiB 预算。')
            const rawHash = await waveformDigest(rawPath, signal)
            const check = expect && await measure(rawPath, expect, signal)
            const namedChecks: Record<string, Verdict> = Object.create(null)
            for (const [name, criterion] of Object.entries(checks ?? {})) namedChecks[name] = await measure(rawPath, criterion, signal)
            signal.throwIfAborted()
            retainedBytes += waveform.bytes
            result = { status: 'completed', durationMs: engine.durationMs, exitCode: engine.exitCode, waveform, rawHash,
              peakCommitBytes: engine.peakCommitBytes,
              ...(check && { check }), ...(checks && { checks: namedChecks }) }
            completed.set(entry.deckHash, { index, result })
          }
        } catch (error) { result = { status: signal.aborted ? 'cancelled' : 'failed', error: failureMessage(error) } }
        if (result.status !== 'completed') await rm(rawPath, { force: true }).catch(() => undefined)
      }
      if (result.status === 'completed') good++
      await publish(folder, 'result.json', result)
      if (stopOnPass && result.status === 'completed' && index < manifest.cases.length - 1 &&
        [result.check, ...Object.values(result.checks ?? {})].filter(Boolean).every(criterion => criterion?.status === 'passed')) {
        stoppedEarly = true
        break
      }
    }
    const timedOut = signal.aborted && signal.reason?.message === '仿真实验超过 180 秒总预算。'
    const status = signal.aborted && !timedOut ? 'cancelled' : !runError && (stoppedEarly || good === manifest.cases.length) ? 'completed' : good ? 'partial' : 'failed'
    if (group && signal.aborted) {
      for (const [deckHash, index] of groupedIndices) {
        if (!completed.has(deckHash)) await rm(join(casePath(directory, index), 'waveform.raw'), { force: true }).catch(() => undefined)
      }
    }
    await publish(directory, 'finished.json', { status, finishedAt: new Date().toISOString(), simulations, engineInvocations, peakCommitBytes,
      elapsedMs: Math.round(performance.now() - started), ...(stoppedEarly && { stoppedEarly }), error: signal.aborted ? failureMessage(signal.reason) : runError } satisfies TerminalRun)
  } finally { clearTimeout(timeout) }
}

async function caseResults(directory: string, manifest: Manifest) {
  return await Promise.all(manifest.cases.map(async (_, index) => jsonFile<CaseResult>(join(await checkedCasePath(directory, index), 'result.json'))))
}

async function status(directory: string, workspace: string, runId: string, waitMs = 0, signal?: AbortSignal) {
  const active = jobs.get(runId)
  if (waitMs && active?.directory === directory) {
    const controller = new AbortController()
    const waitSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    try { await Promise.race([active.done, delay(waitMs, undefined, { signal: waitSignal })]) }
    finally { controller.abort() }
  }
  const manifest = await jsonFile<Manifest>(join(directory, 'run.json'))
  if (!manifest || manifest.id !== runId || manifest.schema !== 1) throw new Error('仿真实验记录不可用。')
  const finished = await jsonFile<TerminalRun>(join(directory, 'finished.json'))
  const receipts = await caseResults(directory, manifest)
  const groupedEvidence = manifest.execution === 'grouped_op' && finished?.engineInvocations &&
    (await lstat(join(directory, 'batch.log')).catch(() => undefined))?.isFile()
  const owner = jobs.get(runId)
  const current: RunStatus = finished?.status ?? (owner?.directory === directory ? owner.state : 'interrupted')
  return { runId, status: current, source: manifest.source, target: manifest.target, baseNetlistHash: manifest.baseNetlistHash, createdAt: manifest.createdAt, parentRunId: manifest.parentRunId,
    ...(manifest.snapshotHash && { snapshot: { hash: manifest.snapshotHash, path: relative(workspace, join(directory, snapshotArtifact)) } }),
    execution: manifest.execution ?? 'isolated', criteria: manifest.criteria, ...(finished && { finishedAt: finished.finishedAt, simulations: finished.simulations, error: finished.error,
      engineInvocations: finished.engineInvocations, elapsedMs: finished.elapsedMs, enginePeakCommitBytes: finished.peakCommitBytes, stoppedEarly: finished.stoppedEarly }),
    progress: { finished: receipts.filter(Boolean).length, total: receipts.length },
    ...(groupedEvidence ? { batchArtifacts: {
      driver: relative(workspace, join(directory, 'batch.cir')), log: relative(workspace, join(directory, 'batch.log')),
    } } : {}),
    cases: manifest.cases.map(({ label, deckHash }, index) => {
      const receipt = receipts[index]
      if (!receipt) return { index, label, deckHash, status: finished?.stoppedEarly ? 'skipped_after_pass' : 'not_executed' }
      if (receipt.status !== 'completed') return { index, label, deckHash, status: receipt.status, error: receipt.error, durationMs: receipt.durationMs, exitCode: receipt.exitCode }
      const { signals, ...waveform } = receipt.waveform
      const { check, checks, waveform: _waveform, ...caseSummary } = receipt
      return { index, label, deckHash, ...caseSummary,
        ...(check && { check: publicVerdict(check) }), ...(checks && { checks: Object.fromEntries(Object.entries(checks).map(([name, value]) => [name, publicVerdict(value)])) }),
        waveform: { ...waveform, signalCount: signals.length, signals: signals.slice(0, manifest.cases.length > 4 ? 4 : 12) },
        artifacts: { deck: relative(workspace, join(casePath(directory, receipt.reusedCase ?? index), 'input.cir')),
          input: relative(workspace, join(casePath(directory, index), 'input.json')),
          raw: relative(workspace, join(casePath(directory, receipt.reusedCase ?? index), 'waveform.raw')),
          log: relative(workspace, join(casePath(directory, receipt.reusedCase ?? index), 'engine.log')) } }
    }),
  }
}

function publicVerdict(verdict: Verdict) {
  if (verdict.status === 'unavailable') return verdict
  const { expected: _expected, ...summary } = verdict
  return summary
}

async function enqueue(store: DesignStore, source: Pick<Manifest, 'source' | 'target' | 'baseNetlistHash' | 'parentRunId' | 'criteria' | 'execution'>,
  prepareRun: () => Promise<PreparedRun>, signal?: AbortSignal) {
  if (jobs.size + preparing >= jobLimit) throw new Error('仿真实验队列已满，请等待现有实验结束。')
  preparing++
  let release: Awaited<ReturnType<typeof reserveArtifactBudget>> | undefined
  let queued = false
  try {
    const { plans, snapshotBytes } = await prepareRun()
    if (!plans.length || plans.length > caseLimit) throw new Error('实验需要 1–12 个有效候选。')
    for (const plan of plans) (source.execution === 'grouped_op' ? validateGroupedOperatingPointDeck : validateWaveformDeck)(plan.deck)
    signal?.throwIfAborted()
    release = await reserveArtifactBudget(store)
    signal?.throwIfAborted()
    const manifest: Manifest = { schema: 1, id: randomUUID(), createdAt: new Date().toISOString(), ...source,
      ...(snapshotBytes && { snapshotHash: digest(snapshotBytes) }),
      cases: plans.map(plan => ({ label: plan.label, deckHash: digest(plan.deck) })) }
    const directory = await store.experimentDirectory(manifest.id, true)
    try {
      if (snapshotBytes) await writeFile(join(directory, snapshotArtifact), snapshotBytes, { flag: 'wx', flush: true })
      for (const [index, { deck, provenance }] of plans.entries()) {
        signal?.throwIfAborted()
        const folder = casePath(directory, index)
        await mkdir(folder)
        const file = await open(join(folder, 'planned.cir'), 'wx')
        try { await file.writeFile(deck, 'utf8'); await file.sync() } finally { await file.close() }
        await publish(folder, 'input.json', { provenance, criteria: manifest.criteria })
      }
      signal?.throwIfAborted()
      await publish(directory, 'run.json', manifest)
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
    const controller = new AbortController()
    let finish!: () => void
    const done = new Promise<void>(resolve => { finish = resolve })
    jobs.set(manifest.id, { directory, state: 'queued', controller, done, finish,
      execute: async () => {
        try { await execute(directory, manifest, controller) }
        finally { await release?.(directory) }
      } })
    queued = true
    nextJob()
    // Once published the job belongs to the workspace, not to the chat request.
    return { directory, runId: manifest.id, target: manifest.target }
  } finally {
    preparing--
    if (!queued) await release?.()
  }
}

async function submit(input: Submission, store: DesignStore, project: string | undefined, read: typeof readCircuit, signal?: AbortSignal) {
  const { expect, checks, stopOnPass, execution } = input
  const criteria = [expect, ...Object.values(checks ?? {})].filter(criterion => criterion !== undefined)
  if (stopOnPass && !criteria.length) throw new Error('提前结束需要至少一个指标。')
  if (stopOnPass && execution === 'grouped_op') throw new Error('需要按结果提前结束时，请使用默认的逐候选隔离执行。')
  if (execution === 'grouped_op' && input.source.kind !== 'spice') throw new Error('带原理图模型绑定的候选使用逐候选隔离执行。')
  for (const criterion of criteria) {
    if (criterion.min === undefined && criterion.max === undefined || (criterion.min ?? -Infinity) > (criterion.max ?? Infinity)) {
      throw new Error('指标必须提供有效的上下限。')
    }
    if ([criterion.min, criterion.max, criterion.start, criterion.end, criterion.at].some(value => value !== undefined && !Number.isFinite(value)) ||
      (criterion.start ?? -Infinity) > (criterion.end ?? Infinity)) throw new Error('指标范围或轴位置无效。')
    if (criterion.metric === 'at' && criterion.at === undefined) throw new Error('按轴位置测量时请提供 at。')
    if (criterion.metric === 'firstCrossing' && !criterion.crossing) throw new Error('阈值跨越测量需要 crossing。')
  }
  return await enqueue(store, { source: input.source.kind, execution, criteria: { expect, checks, stopOnPass },
    ...(input.source.kind !== 'spice' && { baseNetlistHash: input.source.baseNetlistHash }),
    ...(input.source.kind === 'schematic' && { target: input.source.target }) }, () => prepare(input, store, project, read, signal), signal)
}

async function resume(store: DesignStore, runId: string, directory: string, signal?: AbortSignal) {
  const manifest = await jsonFile<Manifest>(join(directory, 'run.json'))
  if (manifest?.schema !== 1 || manifest.id !== runId || jobs.has(runId)) throw new Error('只能恢复已停止或中断的实验。')
  const results = await caseResults(directory, manifest)
  const unfinished = manifest.cases.map((entry, index) => ({ ...entry, index })).filter(({ index }) => results[index]?.status !== 'completed')
  if (!unfinished.length) throw new Error('所有候选均已完成，无需恢复。')
  return await enqueue(store, { source: manifest.source, baseNetlistHash: manifest.baseNetlistHash, parentRunId: runId, criteria: manifest.criteria,
    target: manifest.target, execution: manifest.execution }, async () => {
    let snapshotBytes: Buffer | undefined
    if (manifest.snapshotHash) {
      const path = join(directory, snapshotArtifact)
      const info = await lstat(path)
      if (!info.isFile() || info.size > MAX_SIMULATION_SNAPSHOT_BYTES) throw new Error('原实验快照证据不可用。')
      snapshotBytes = await readFile(path, { signal })
      if (digest(snapshotBytes) !== manifest.snapshotHash) throw new Error('原实验快照摘要不匹配。')
    }
    const plans = []
    for (const { label, deckHash, index } of unfinished) {
      signal?.throwIfAborted()
      const folder = await checkedCasePath(directory, index)
      const deck = await originalDeck(folder, deckHash)
      const saved = await jsonFile<{ provenance: unknown }>(join(folder, 'input.json'))
      if (!saved) throw new Error('原实验缺少输入证据。')
      plans.push({ deck, label, provenance: { from: { runId, index }, input: saved.provenance } })
    }
    return { plans, snapshotBytes }
  }, signal)
}

async function history(store: DesignStore, offset: number, signal?: AbortSignal) {
  const ids = await store.experimentIds()
  const entries: Array<{ id: string; createdAt: string; cases: number; source: Manifest['source'] }> = []
  for (const id of ids) {
    signal?.throwIfAborted()
    const directory = await store.experimentDirectory(id)
    const manifest = await jsonFile<Manifest>(join(directory, 'run.json'))
    if (manifest?.schema === 1 && manifest.id === id) entries.push({ id, createdAt: manifest.createdAt, cases: manifest.cases.length, source: manifest.source })
  }
  entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  return { entries: entries.slice(offset, offset + 12), offset, total: entries.length }
}

export function createSimulationExperimentTool(workspace: string, project?: string,
  { read = readCircuit, capture = captureNativeSimulationSnapshot, boardxProjectId, onSchematicExperiment }: {
    read?: typeof readCircuit; capture?: typeof captureNativeSimulationSnapshot; boardxProjectId?: string; onSchematicExperiment?: (target: NonNullable<Manifest['target']>) => void
  } = {}): ToolDefinition<typeof toolParameters> {
  const reply = (details: unknown, isError = false) => ({ content: [{ type: 'text' as const, text: JSON.stringify(details) }], details, isError })
  return {
    name: simulationExperimentToolName, label: '仿真实验', parameters: toolParameters, executionMode: 'sequential',
    description: 'Submit a standalone ngspice deck, bound schematic bench, or offline schematic_snapshot. capture_snapshot(target) reads the bound saved EasyEDA schematic containing the active target page; inspect_snapshot checks a project-relative JSON snapshot and returns its baseline. One OP/DC/AC/TRAN per case. Use status, history, cancel, resume, or waveform with the runId. No design writes.',
    promptSnippet: 'Use simulation_experiment for standalone decks, sweeps, waveform inspection, or work that should outlive the current chat request. Load the simulation guide for formats and examples.',
    async execute(_id, input, signal) {
      try {
        if (!Value.Check(schema, input)) throw new Error('仿真实验参数无效。')
        signal?.throwIfAborted()
        const root = await realpath(workspace)
        const store = new DesignStore(root, boardxProjectId ? `boardx:simulation:${boardxProjectId}` : project ?? 'boardx:offline-simulation')
        if (input.action === 'submit') {
          const { directory, runId, target } = await submit(input, store, project, read, signal)
          if (target) onSchematicExperiment?.(target)
          try { return reply(await status(directory, root, runId, input.waitMs, signal)) }
          catch (error) { return reply({ runId, target, status: 'submitted', error: failureMessage(error) }) }
        }
        if (input.action === 'history') return reply(await history(store, input.offset ?? 0, signal))
        if (input.action === 'capture_snapshot') {
          if (!project || input.target.projectUuid !== project) throw new Error('只能采集当前绑定的 EDA 工程。')
          const bytes = await capture(input.target, signal)
          signal?.throwIfAborted()
          const captured = compileSimulationSnapshot(bytes)
          if (captured.projectUuid !== project || captured.sheetId !== input.target.sheetId) throw new Error('采集快照的工程或根图页与目标不符。')
          const snapshotPath = await store.saveSimulationSnapshot(bytes)
          const { parts, snapshotBytes, ...snapshot } = await readSimulationSnapshot(root, snapshotPath, signal)
          if (!snapshotBytes.equals(bytes)) throw new Error('缓存的原生快照内容与本次采集不符。')
          return reply({ status: 'captured', ...snapshot, offset: 0, partCount: parts.length, parts: parts.slice(0, 12) })
        }
        if (input.action === 'inspect_snapshot') {
          const { parts, snapshotBytes: _snapshotBytes, ...snapshot } = await readSimulationSnapshot(root, input.snapshotPath, signal)
          if (project && snapshot.projectUuid !== project) throw new Error('仿真快照与当前绑定的 EDA 工程不符。')
          const offset = input.offset ?? 0
          return reply({ status: 'inspected', ...snapshot, offset, partCount: parts.length, parts: parts.slice(offset, offset + 12) })
        }
        const directory = await store.experimentDirectory(input.runId)
        if (input.action === 'resume') {
          const job = await resume(store, input.runId, directory, signal)
          if (job.target) onSchematicExperiment?.(job.target)
          try { return reply(await status(job.directory, root, job.runId, input.waitMs, signal)) }
          catch (error) { return reply({ runId: job.runId, target: job.target, status: 'submitted', error: failureMessage(error) }) }
        }
        if (input.action === 'status') return reply(await status(directory, root, input.runId, input.waitMs, signal))
        if (input.action === 'cancel') {
          const active = jobs.get(input.runId)
          const cancellationRequested = active?.directory === directory && !active.controller.signal.aborted
          if (cancellationRequested) {
            active.controller.abort(new Error('用户取消仿真实验。'))
            if (active.state === 'queued') {
              jobs.delete(input.runId)
              try { await active.execute() } finally { active.finish() }
            }
          }
          return reply({ ...await status(directory, root, input.runId), cancellationRequested: !!cancellationRequested })
        }
        const receipt = await jsonFile<CaseResult>(join(await checkedCasePath(directory, input.caseIndex), 'result.json'))
        if (receipt?.status !== 'completed') throw new Error('该候选没有已发布的波形。')
        const rawPath = join(await checkedCasePath(directory, receipt.reusedCase ?? input.caseIndex), 'waveform.raw')
        if (!input.signal) {
          const { signals, ...summary } = await describeWaveform(rawPath)
          const offset = input.offset ?? 0
          return reply({ runId: input.runId, caseIndex: input.caseIndex, ...summary, signalCount: signals.length, offset, signals: signals.slice(offset, offset + 24) })
        }
        const summary = await queryWaveform(rawPath, { ...input, signal: input.signal, buckets: input.plot ? input.buckets || 96 : input.buckets }, signal, receipt.rawHash)
        const result = reply({ runId: input.runId, caseIndex: input.caseIndex, ...summary })
        if (!input.plot) return result
        const { plotSimulationWaveform } = await import('./simulation-plot.js')
        return { ...result, content: [...result.content, { type: 'image' as const, data: plotSimulationWaveform(summary), mimeType: 'image/png' }] }
      } catch (error) {
        const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
        const message = code === 'ENOENT' ? '当前工程中未找到仿真实验或所需产物。' : failureMessage(error)
        return reply({ status: signal?.aborted ? 'cancelled' : 'failed', error: message }, true)
      }
    },
  }
}
