// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { readPcbObservation } from './pcb-inspect.js'
import { verifyRecordedPlan } from './pcb-sdk.js'
import { readSavedPcbAnalysis } from './pcb-saved-source.js'
import { executePython, resolveBundledPythonPath, resolveBundledRuntimeDir } from './python-runtime.js'
import { simulateWaveform } from './ngspice-engine.js'
import { describeWaveform, queryWaveform } from './simulation-waveform.js'

const methodSchema = Type.Union([
  Type.Literal('extract'), Type.Literal('route'), Type.Literal('reference'), Type.Literal('microstrip'),
  Type.Literal('dc_trace'), Type.Literal('dc_sheet'), Type.Literal('dc_board_sheet'), Type.Literal('dc_network'),
  Type.Literal('pdn'), Type.Literal('pdn_step'), Type.Literal('cross_section'), Type.Literal('coupled_channel'),
  Type.Literal('channel'), Type.Literal('line_step'), Type.Literal('touchstone'), Type.Literal('openems_microstrip'),
  Type.Literal('electrothermal'), Type.Literal('eye'), Type.Literal('openems_through_via'),
])
const digest = Type.String({ pattern: '^[a-f0-9]{64}$' })
const identifier = Type.String({ pattern: '\\S', maxLength: 256 })
const target = Type.Object({ projectUuid: identifier, pcbUuid: identifier }, { additionalProperties: false })
const runSchema = Type.Object({
  method: methodSchema,
  model: Type.Record(Type.String(), Type.Unknown()),
  board: Type.Optional(Type.Object({ target, snapshotId: digest }, { additionalProperties: false })),
  savedBoard: Type.Optional(Type.Object({ pcbUuid: identifier, manifestPath: Type.String({ minLength: 1, maxLength: 512 }) }, { additionalProperties: false })),
  planId: Type.Optional(digest),
  touchstonePath: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  waveformPath: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 900 })),
}, { additionalProperties: false })
const rectangle = Type.Tuple([Type.Number(), Type.Number(), Type.Number(), Type.Number()])
const querySchema = Type.Object({ resultId: digest, objectId: Type.Optional(identifier), compareTo: Type.Optional(digest),
  region: Type.Optional(Type.Object({ boundsM: rectangle, layer: Type.Optional(Type.Integer()) }, { additionalProperties: false }))
}, { additionalProperties: false })
const schema = Type.Union([runSchema, querySchema])
const revision = 'sipi-9' // Bump when any result semantics or installed solver version change.
const maxResultBytes = 32 * 1024 ** 2
let extendedViaRunning = false
type Row = Record<string, unknown>
type Envelope = {
  method: string; level: string; solver: string; status: string; validBandHz: number[] | null; convergence: unknown;
  limitations: string[]; summary: Row; preview: unknown; data: Row; software: Row; model: Row;
}
type Stored = Envelope & { resultId: string; revision: string; provenance: { board?: Static<typeof runSchema>['board']; planId?: string;
  savedBoard?: { target: Static<typeof target>; manifestPath: string; manifestRevision: string; boardRevision: string; sourceRevision: string };
  inputFile?: { path: string; digest: string } } }

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, stable(item)]))
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('SI/PI 模型含非有限数值。')
  return value
}

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const inside = (root: string, path: string) => {
  const rel = relative(root, path)
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

async function directory(root: string, create: boolean) {
  let path = root
  for (const name of ['.boardx', 'sipi']) {
    path = join(path, name)
    if (create) await mkdir(path).catch(error => { if (error?.code !== 'EEXIST') throw error })
    if (await realpath(path) !== path) throw new Error('SI/PI 产物目录不得经链接重定向。')
  }
  return path
}

async function limited(path: string, size: number) {
  if (await realpath(path) !== path) throw new Error('SI/PI 文件不得经链接重定向。')
  const file = await open(path, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > size) throw new Error('SI/PI 输入或输出文件超过允许大小。')
    const bytes = Buffer.alloc(info.size + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length !== info.size) throw new Error('SI/PI 输入或输出在读取时发生变化。')
    return bytes.subarray(0, length)
  } finally { await file.close() }
}

async function load(path: string, id: string): Promise<Stored> {
  const { contentDigest, ...value } = JSON.parse((await limited(join(path, `${id}.json`), maxResultBytes)).toString('utf8'))
  if (value.resultId !== id || !value.data || !value.summary || !value.provenance) throw new Error('SI/PI 产物标识不匹配。')
  if ((value.revision === revision || contentDigest !== undefined) && hash(JSON.stringify(value)) !== contentDigest) {
    throw new Error('SI/PI 产物完整性检查失败。')
  }
  return value as Stored
}

function receipt(value: Stored) {
  const { resultId, revision, method, level, solver, status, convergence, validBandHz, limitations, provenance, summary } = value
  return { resultId, revision, method, level, solver, status, convergence, validBandHz, limitations, provenance, summary,
    artifactPath: `.boardx/sipi/${resultId}.json` }
}

function rows(value: unknown): Row[] {
  if (Array.isArray(value)) return value.filter((row): row is Row => !!row && typeof row === 'object')
  return value && typeof value === 'object' ? Object.values(value) : []
}

function objects(result: Stored, objectId: string) {
  const { tracks, vias, pads, verifiedRegions, paths, sections, branches, nodes } = result.data
  const matches = [tracks, vias, pads, verifiedRegions, sections, branches, ...rows(paths).map(path => path.objects)]
    .flatMap(rows).filter(row => row?.id === objectId)
  matches.sort((a, b) => Number(b.currentDensityAm2 ?? 0) - Number(a.currentDensityAm2 ?? 0))
  return { objectId, matches: matches.slice(0, 8), matchCount: matches.length, node: (nodes as Row | undefined)?.[objectId] }
}

function inspectRegion(result: Stored, region: NonNullable<Static<typeof querySchema>['region']>) {
  const [xmin, ymin, xmax, ymax] = region.boundsM
  if (!(xmin < xmax && ymin < ymax) || region.boundsM.some(value => !Number.isFinite(value))) throw new Error('区域需要有序且有限的矩形米坐标。')
  const { tracks, pads, nodes, sections, branches } = result.data
  const overlaps = (a: number[], b: number[], layer: unknown) => (region.layer === undefined || layer === region.layer) &&
    Math.min(a[0], b[0]) <= xmax && Math.max(a[0], b[0]) >= xmin && Math.min(a[1], b[1]) <= ymax && Math.max(a[1], b[1]) >= ymin
  const point = (value: unknown, scale: number) => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)
    ? value.map(x => x * scale) : undefined
  const straight = rows(tracks ?? sections).filter(row => row.kind === 'lines' && row.startNm && row.endNm).filter(row =>
    overlaps(point(row.startNm, 1e-9)!, point(row.endNm, 1e-9)!, row.layer))
  const pad = rows(pads).filter(row => {
    const center = point(row.centerNm, 1e-9)
    return center && overlaps(center, center, row.layer)
  })
  const localNodes = Object.entries((nodes ?? {}) as Row).flatMap(([id, value]) => {
    const row = value as Row
    const xy = point(row.xyM, 1)
    return xy && overlaps(xy, xy, row.layer) ? [{ id, xyM: xy, layer: row.layer, voltageV: row.voltageV }] : []
  })
  const coveredNodes = new Set(localNodes.map(node => node.id))
  const links = rows(branches).filter(row => Array.isArray(row.nodes) && row.nodes.some(node => coveredNodes.has(node)))
    .sort((a, b) => Number(b.currentDensityAm2 ?? 0) - Number(a.currentDensityAm2 ?? 0))
  return { ...region, geometry: 'straight centerline bounding-box or pad/node center; excludes arcs and unprojected objects',
    tracks: straight.slice(0, 12), trackCount: straight.length, padIds: pad.slice(0, 12).map(row => row.id), padCount: pad.length,
    nodes: localNodes.slice(0, 8), nodeCount: localNodes.length, hottestBranches: links.slice(0, 5), branchCount: links.length }
}

function compressed(bytes: Buffer, format: string) {
  return { encoding: 'gzip+base64', format, bytes: bytes.length, sha256: hash(bytes), value: gzipSync(bytes).toString('base64') }
}

async function openEmsEvidence(root: string, partial = false) {
  const files: Record<string, ReturnType<typeof compressed>> = {}
  let total = 0
  for (const phase of ['coarse', 'fine', 'expanded']) {
    const folder = join(root, phase)
    const names = (await readdir(folder).catch(error => {
      if (partial && error?.code === 'ENOENT') return []
      throw error
    })).filter(name => /^(?:geometry\.xml|[eh]t|port_[iu]t_[12][ABC])$/.test(name)).sort()
    const required = ['geometry.xml', ...[1, 2].flatMap(port => [
      ...['A', 'B', 'C'].map(probe => `port_ut_${port}${probe}`),
      ...['A', 'B'].map(probe => `port_it_${port}${probe}`),
    ])]
    if (!partial && required.some(name => !names.includes(name))) {
      throw new Error('openEMS 端口原始数据或配置文件缺失。')
    }
    for (const name of names) {
      const raw = await limited(join(folder, name), 512 * 1024).catch(error => {
        if (partial) return null
        throw error
      })
      if (!raw?.length && partial) continue
      if (!raw) throw new Error('openEMS 原始数据读取失败。')
      total += raw.length
      if (total > 6 * 1024 ** 2) {
        if (partial) return files
        throw new Error('openEMS 审计数据超出当前局部求解预算。')
      }
      files[`${phase}/${name}`] = compressed(raw, name.endsWith('.xml') ? 'openems-csxcad-xml' : 'openems-probe-text')
    }
  }
  return files
}

class SipiExecutionError extends Error {
  constructor(message: string, readonly diagnosticPath: string) { super(`${message} 诊断：${diagnosticPath}`) }
}

async function calculate(request: Row, storage: string, resultId: string, timeoutSeconds?: number, signal?: AbortSignal): Promise<Envelope> {
  const base = join(tmpdir(), 'opencode')
  const exists = await stat(base).then(info => info.isDirectory(), () => false)
  const dir = await mkdtemp(join(exists ? base : tmpdir(), 'boardx-sipi-'))
  try {
    const input = join(dir, 'request.json'), output = join(dir, 'result.json')
    await writeFile(input, JSON.stringify(request), { flag: 'wx' })
    const fullWave = request.method === 'openems_microstrip' || request.method === 'openems_through_via'
    const externalPython = process.env.BOARDX_OPENEMS_PYTHON?.trim()
    if (fullWave && (!externalPython || !isAbsolute(externalPython))) throw new Error('openEMS 未配置；请设置绝对路径 BOARDX_OPENEMS_PYTHON 并安装受支持的外部运行时。')
    const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: dir, TMP: dir, TMPDIR: dir, OPENBLAS_NUM_THREADS: '1',
      ...(fullWave && { CSXCAD_INSTALL_PATH: process.env.BOARDX_OPENEMS_DLL_DIR }) }
    const args = fullWave ? ['-c', 'import runpy,sys; sys.path.append(sys.argv.pop(1)); runpy.run_module("boardx.sipi", run_name="__main__")',
      join(resolveBundledRuntimeDir(), 'Lib', 'site-packages'), input, output, '--fullwave-directory', join(dir, 'openems')]
      : ['-m', 'boardx.sipi', input, output]
    const deadline = timeoutSeconds !== undefined ? timeoutSeconds * 1000 : request.method === 'openems_through_via' ? 240_000 : fullWave ? 150_000 : 35_000
    signal?.throwIfAborted()
    const started = Date.now()
    const processResult = await executePython(fullWave ? externalPython! : resolveBundledPythonPath(), ['-I', '-B', '-X', 'utf8', ...args],
      dir, dir, env, deadline, signal)
    const logs = `${processResult.stdout}\n${processResult.stderr}`
    const completed = [...logs.matchAll(/end-criteria of [-.\d]+dB reached after/gi)].length
    const failure = processResult.timedOut ? 'timed_out' : signal?.aborted ? 'cancelled' : processResult.exitCode !== 0 ? 'solver_failed' : null
    if (fullWave && failure) {
      let rawFiles: Awaited<ReturnType<typeof openEmsEvidence>> = {}
      let evidenceError: string | undefined
      try { rawFiles = await openEmsEvidence(join(dir, 'openems'), true) }
      catch (error) { evidenceError = error instanceof Error ? error.message : String(error) }
      const file = `${resultId}.attempt-${randomUUID()}.json`
      const payload = { resultId, method: request.method, status: failure, timeoutSeconds: deadline / 1000,
        elapsedMs: Date.now() - started, exitCode: processResult.exitCode, energyDecayRuns: completed,
        model: request.model, log: logs, rawFiles, evidenceError }
      const staging = join(storage, `${file}.tmp`)
      try {
        await writeFile(staging, JSON.stringify({ ...payload, contentDigest: hash(JSON.stringify(payload)) }), { flag: 'wx' })
        await rename(staging, join(storage, file))
      } finally { await rm(staging, { force: true }).catch(() => undefined) }
      const message = failure === 'timed_out' ? `SI/PI 求解超过 ${deadline / 1000} 秒。`
        : failure === 'cancelled' ? 'SI/PI 求解已取消。' : processResult.stderr.trim().slice(-1200) || 'SI/PI 求解器异常退出。'
      throw new SipiExecutionError(message, `.boardx/sipi/${file}`)
    }
    signal?.throwIfAborted()
    if (processResult.timedOut) throw new Error(`SI/PI 求解超过 ${deadline / 1000} 秒；缩小区域或网格。`)
    if (processResult.exitCode !== 0) throw new Error(processResult.stderr.trim().slice(-1200) || 'SI/PI 求解器异常退出。')
    const result = JSON.parse((await limited(output, maxResultBytes)).toString('utf8')) as Envelope
    if (fullWave) {
      result.data.solverLog = logs
      result.data.rawFiles = await openEmsEvidence(join(dir, 'openems'))
      result.summary.energyDecayRuns = completed
      result.data.execution = { timeoutSeconds: deadline / 1000, elapsedMs: Date.now() - started }
      if (completed !== 3) result.status = 'energy_decay_unconfirmed'
    }
    if (result.method === 'pdn_step') {
      const netlist = String(result.data.netlist).replace(/^\.meas\s[^\r\n]*\r?\n/gim, '').replace(/^\.end$/im, '.save v(measured)\n.end')
      const execution = await simulateWaveform(netlist, dir, signal ?? new AbortController().signal)
      if (execution.error) throw new Error(execution.error)
      const rawPath = join(dir, 'waveform.raw')
      const raw = await limited(rawPath, 6 * 1024 ** 2)
      const waveform = await describeWaveform(rawPath)
      const measurement = { signal: 'v(measured)', buckets: 80 } as const
      const [before, window, after] = await Promise.all([
        queryWaveform(rawPath, { ...measurement, at: Number(result.model.delayS) }, signal),
        queryWaveform(rawPath, { ...measurement, start: Number(result.model.delayS) }, signal),
        queryWaveform(rawPath, { ...measurement, at: Number(result.model.stopS) }, signal),
      ])
      if (!before.interpolated || !window.min || !window.max || !after.interpolated) throw new Error('PDN 波形未覆盖所请求的阶跃和观察区间。')
      const metrics = { before_step: before.interpolated.point[1], minimum_v: window.min[1], maximum_v: window.max[1],
        final_v: after.interpolated.point[1] }
      result.status = 'computed'
      result.solver = 'ngspice 47'
      result.summary = { ...metrics, droopV: metrics.before_step - metrics.minimum_v }
      result.preview = { kind: 'curve', xUnit: 's', unit: 'V', series: [{ name: '负载端供电', points: before.preview?.points ?? [] }] }
      result.data = { netlist, execution, waveform, metrics, raw: compressed(raw, 'ngspice-binary-raw') }
    }
    return result
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function runSipi(workspace: string, input: unknown, projectUuid?: string, signal?: AbortSignal) {
  if (!Value.Check(schema, input)) throw new Error('SI/PI 请求不符合工具契约。')
  signal?.throwIfAborted()
  const root = await realpath(workspace)
  if ('resultId' in input) {
    const path = await directory(root, false)
    const read = async (id: string) => {
      const result = await load(path, id)
      if (result.provenance.board && result.provenance.board.target.projectUuid !== projectUuid) throw new Error('SI/PI 结果不是当前绑定工程。')
      if (projectUuid && result.provenance.savedBoard && result.provenance.savedBoard.target.projectUuid !== projectUuid) {
        throw new Error('SI/PI 保存版结果不属于当前绑定工程。')
      }
      return result
    }
    const value = await read(input.resultId)
    const other = input.compareTo ? await read(input.compareTo) : undefined
    const identity = (stored: Stored) => stored.provenance.board?.target ?? stored.provenance.savedBoard?.target
    if (other && (other.method !== value.method || other.revision !== value.revision ||
      JSON.stringify(stable(identity(other))) !== JSON.stringify(stable(identity(value))))) {
      throw new Error('只能对照同一 PCB（或两个独立模型）、同一方法和引擎版本；仍须核对工况。')
    }
    return { ...receipt(value), ...(input.objectId && { object: objects(value, input.objectId) }),
      ...(input.region && { region: inspectRegion(value, input.region) }),
      ...(other && { comparison: receipt(other), previousPreview: other.preview }), preview: value.preview }
  }

  const { method, model, board, savedBoard, planId, touchstonePath, waveformPath, timeoutSeconds } = input
  if (timeoutSeconds !== undefined && method !== 'openems_through_via') throw new Error('只有 openems_through_via 支持指定 timeoutSeconds。')
  if (board && board.target.projectUuid !== projectUuid) throw new Error('SI/PI 快照必须属于当前绑定工程。')
  if ((method === 'touchstone') !== Boolean(touchstonePath)) throw new Error('仅 Touchstone 分析需要提供工作区内的 touchstonePath。')
  if ((method === 'eye') !== Boolean(waveformPath)) throw new Error('只有 eye 需要提供工作区内实测或仿真的接收端 CSV 波形。')
  if (planId && (!board || !['extract', 'route', 'microstrip', 'dc_trace'].includes(method))) {
    throw new Error('PCB 候选分析需要绑定基线快照，只支持提取、路径、微带线和走线 DC 模型。')
  }
  if (savedBoard && (board || planId || !['extract', 'route', 'microstrip', 'dc_trace'].includes(method))) {
    throw new Error('保存文件只支持提取、路径、微带线和走线 DC 模型，不能与活动快照或候选同用。')
  }
  if (JSON.stringify(model).length > 96_000) throw new Error('SI/PI 模型过大，请缩小范围或用 Python 处理批量输入。')
  const provenance: Stored['provenance'] = { ...(board && { board }), ...(planId && { planId }) }
  let observation: unknown
  if (savedBoard) {
    const manifest = resolve(root, savedBoard.manifestPath)
    if (isAbsolute(savedBoard.manifestPath) || !inside(root, manifest) || !/\.eprj3$/i.test(manifest) || await realpath(manifest) !== manifest) {
      throw new Error('请提供工作区内无链接重定向的 .eprj3 相对路径。')
    }
    const saved = await readSavedPcbAnalysis(manifest, savedBoard.pcbUuid, projectUuid, signal)
    const { observation: native, ...evidence } = saved
    observation = native
    provenance.savedBoard = { ...evidence, target: native.target, manifestPath: relative(root, manifest).replaceAll('\\', '/') }
  } else if (board) {
    observation = await readPcbObservation(root, board.target, board.snapshotId, signal)
  }
  let touchstone: [string, number] | undefined
  let waveformText: string | undefined
  if (touchstonePath) {
    const file = resolve(root, touchstonePath)
    const ports = /\.s([1-8])p$/i.exec(basename(file))
    if (isAbsolute(touchstonePath) || !inside(root, file) || !ports) throw new Error('请提供工作区内 .s1p–.s8p 的相对路径。')
    const bytes = await limited(file, 6 * 1024 ** 2)
    touchstone = [new TextDecoder('utf-8', { fatal: true }).decode(bytes), Number(ports[1])]
    provenance.inputFile = { path: relative(root, file).replaceAll('\\', '/'), digest: hash(bytes) }
  }
  if (waveformPath) {
    const file = resolve(root, waveformPath)
    if (isAbsolute(waveformPath) || !inside(root, file) || !/\.csv$/i.test(file)) throw new Error('请提供工作区内 .csv 的相对路径。')
    const bytes = await limited(file, 8 * 1024 ** 2)
    waveformText = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    provenance.inputFile = { path: relative(root, file).replaceAll('\\', '/'), digest: hash(bytes) }
  }
  const normalized = stable(model)
  const resultId = hash(JSON.stringify(stable({ revision, method, model: normalized, provenance })))
  const path = await directory(root, true)
  const prior = await load(path, resultId).catch(error => { if (error?.code !== 'ENOENT') throw error })
  if (prior) return { ...receipt(prior), cacheHit: true, preview: prior.preview }

  // Preserve declared order for ports, routes and other arrays. Object maps are canonicalized for cache consistency.
  let planOperations: unknown
  let planEvidence: Row | undefined
  if (planId && board) {
    const plan = await verifyRecordedPlan(root, board.target, planId, signal)
    if (plan.snapshotId !== board.snapshotId || plan.projectionOutdated) throw new Error('只分析基于同一快照和当前几何投影的 PCB 候选。')
    const candidate = plan.candidates[0] ?? plan.rejected[0]
    const issues = candidate?.issues ?? []
    if (!Array.isArray(issues) || issues.some(item => item?.status !== 'unknown')) throw new Error('PCB 候选存在已知硬违规，不能作为 SI/PI 布线候选。')
    planOperations = candidate?.changeSet?.operations
    if (!Array.isArray(planOperations) || !planOperations.length) throw new Error('PCB 计划无有效几何操作。')
    planEvidence = { geometry: plan.candidates.length ? 'locally_verified' : 'coverage_unknown', readyForWrite: false,
      coverageIssues: issues.map((item: Row) => item.code).slice(0, 12) }
  }
  const extended = (timeoutSeconds ?? 0) > 240
  if (extended && extendedViaRunning) throw new Error('此 Runtime 已有一个长时通孔求解；请等待或取消该任务。')
  if (extended) extendedViaRunning = true
  const result = await calculate({ method, model: normalized, observation, touchstone, waveformText, planOperations }, path, resultId,
    timeoutSeconds, signal).finally(() => { if (extended) extendedViaRunning = false })
  if (planEvidence) {
    result.data = { ...result.data, planEvidence }
    result.summary = { ...result.summary, planEvidence }
  }
  const value: Stored = { ...result, resultId, revision, provenance }
  const encoded = JSON.stringify({ ...value, contentDigest: hash(JSON.stringify(value)) })
  if (Buffer.byteLength(encoded) > maxResultBytes) throw new Error('SI/PI 结果过大，降低网格或频率采样数。')
  const temporary = join(path, `${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, encoded, { flag: 'wx' })
    signal?.throwIfAborted()
    try {
      await rename(temporary, join(path, `${resultId}.json`))
    } catch (error) {
      if (!['EEXIST', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      const concurrent = await load(path, resultId)
      return { ...receipt(concurrent), cacheHit: true, preview: concurrent.preview }
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
  return { ...receipt(value), cacheHit: false, preview: value.preview }
}

type SipiTool = Pick<ToolDefinition<typeof schema>, 'name' | 'label' | 'parameters' | 'executionMode' | 'description' | 'promptSnippet' | 'execute'>

export function createSipiTool(workspace: string, projectUuid?: string): SipiTool {
  return {
    name: 'pcb_sipi', label: 'PCB 物理分析', parameters: schema, executionMode: 'sequential',
    description: '只读板级 SI/PI：提取、微带线、二维截面、通道、DC、PDN 与 openEMS。openems_through_via 可显式指定 timeoutSeconds（1–900 秒），超时或取消有单独诊断。用 load_skills 加载 pcb-sipi 查看模型；用 resultId 查缓存。',
    promptSnippet: 'SI/PI use pcb_sipi after loading pcb-sipi. Use pcb_inspect for immutable board geometry and report assumptions, missing inputs and solver limits. Results are not protocol compliance or edits.',
    async execute(_id, input, signal) {
      try {
        const result = await runSipi(workspace, input, projectUuid, signal)
        const { preview, ...rest } = result
        const { previousPreview, ...details } = rest as typeof rest & { previousPreview?: unknown }
        return { content: [{ type: 'text', text: JSON.stringify(details) }], details: { ...details, preview, previousPreview } }
      } catch (error) {
        const text = error instanceof Error ? error.message : 'SI/PI 运行失败。'
        return { content: [{ type: 'text', text }], details: { error: text,
          ...(error instanceof SipiExecutionError && { diagnosticPath: error.diagnosticPath }) }, isError: true }
      }
    },
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [workspace, requestPath, projectUuid, ...extras] = process.argv.slice(2)
  if (!workspace || !requestPath || extras.length) throw new Error('tsx src/pcb-sipi.ts <workspace> <request.json> [EDA project UUID]')
  const input = JSON.parse((await limited(await realpath(requestPath), 128_000)).toString('utf8'))
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  try {
    const { preview: _preview, ...result } = await runSipi(workspace, input, projectUuid, controller.signal)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = controller.signal.aborted ? 130 : 1
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  }
}
