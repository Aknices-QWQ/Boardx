// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Type } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { schematicWritesEnabled } from '../../../shared/schematic-review.js'
import { createSchematicWriteTool, readSchematicLayoutSource } from './easyeda-schematic.js'
import { executePython, resolveBundledPythonPath, resolveBundledRuntimeDir, withReadOnlyRuntime } from './python-runtime.js'
import { schematicLayoutHarnessScript } from './schematic-layout-python.js'
import type { QuerySource } from './schematic-query-source.js'

export type LayoutTarget = { projectUuid: string; sheetId: string }
export type LayoutPoint = { x: number; y: number }
export type LayoutRotation = 0 | 90 | 180 | 270
export type LayoutSide = 'left' | 'right' | 'top' | 'bottom'

export type LayoutPin = {
  name: string
  number: string
  side: LayoutSide
  offset: number
  length: number
  x: number
  y: number
  localX: number
  localY: number
}

export type LayoutPythonPin = { name: string; side: LayoutSide; offset: number; number: string; length: number }
export type LayoutPythonDef = { width: number; height: number; pins: LayoutPythonPin[]; name: string }
export type LayoutGeometryComponent = {
  id: string
  designator: string
  name: string
  componentType: string
  x: number
  y: number
  /** SDK clockwise rotation; EDA state rotation is the opposite direction. */
  rotation: LayoutRotation
  edaRotation: number
  width: number
  height: number
  value: string
  bounds?: { minX: number; minY: number; maxX: number; maxY: number }
  pins: LayoutPin[]
  pythonDef: LayoutPythonDef
  device?: { uuid: string; libraryUuid: string; name?: string }
}
export type LayoutGeometryWire = { id: string; net: string; line: number[]; width: number }
export type NormalizedGeometry = {
  projectUuid: string
  projectName: string
  schematicUuid: string
  sheetId: string
  sheetName: string
  coordinateUnit: string
  gridSpacing: number | null
  components: LayoutGeometryComponent[]
  wires: LayoutGeometryWire[]
  coverageIssues: string[]
  capturedAt: string
  hash: string
}

export type LayoutIssue = { code: string; severity: 'error' | 'warning'; message: string; objects?: string[] }
export type LayoutCheckReport = { ok: boolean; issues: LayoutIssue[]; counts: Record<string, number> }
export type LayoutAnchorInfo = {
  kind: string
  designator?: string
  pinNumber?: string
  pinName?: string
  dx?: number
  dy?: number
  group?: string
  x?: number
  y?: number
}
export type PlanComponent = {
  id: string
  x: number
  y: number
  rotation: number
  width: number
  height: number
  value: string
  flipH: boolean
  flipV: boolean
  pins: Array<{ name: string; number: string; side: string; offset: number; length: number; x: number; y: number }>
  meta: Record<string, unknown>
  geometryX?: number
  geometryY?: number
  geometryRotation?: number
}
export type PlanWire = {
  mode: string
  points: LayoutPoint[]
  anchors: LayoutAnchorInfo[]
  width: number
  error?: string | null
}
export type LayoutPlan = {
  title: string
  grid: number
  components: PlanComponent[]
  wires: PlanWire[]
  labels: Array<{ text: string; x: number | null; y: number | null }>
  annotations: Array<{ text: string; x: number | null; y: number | null }>
  groups: string[]
  check: LayoutCheckReport
  logs: string[]
  checkError?: string | null
}
export type LayoutRunSuccess = LayoutPlan & { ok: true; svg: string | null; svgError: string | null }
export type LayoutRunFailure = {
  ok: false
  error: { type: string; message: string }
  logs: string[]
  stderr?: string
  exitCode?: number | null
  timedOut?: boolean
  outputTruncated?: boolean
}
export type LayoutRunResult = LayoutRunSuccess | LayoutRunFailure

export type StoredRevision = {
  revisionId: string
  revisionNumber: number
  createdAt: string
  target: LayoutTarget
  title: string
  grid: number
  baseGeometryHash: string
  baseGeometry: NormalizedGeometry
  code: string
  plan: LayoutPlan
  svg: string | null
  svgError: string | null
  validation: { ok: boolean; issues: LayoutIssue[] }
}
export type StoredGeometry = NormalizedGeometry & { savedAt: string }
export type StoredCurrent = { revisionId: string | null; updatedAt: string }

export type SchematicLayoutWriteRequest = { target: LayoutTarget; operations: Array<Record<string, unknown>> }
export type SchematicLayoutWriteResult = { isError?: boolean; details?: unknown }
export type SchematicLayoutDeps = {
  workspace?: string
  readSource?: (target: LayoutTarget) => Promise<QuerySource>
  writeSchematic?: (request: SchematicLayoutWriteRequest, signal?: AbortSignal) => Promise<SchematicLayoutWriteResult>
  pythonPath?: string
  runtimeDir?: string
  timeoutMs?: number
}

const MAX_CODE_LENGTH = 100_000
const MAX_LAYOUT_WRITE_OPERATIONS = 50
const EPS = 1e-6

export function normalizeAngle(value: number) {
  if (!Number.isFinite(value)) throw new Error('旋转角度必须是有限数值。')
  const rounded = Math.round(value)
  if (Math.abs(value - rounded) > 1e-6 || ((rounded % 90) + 90) % 90 !== 0) {
    throw new Error(`旋转角度必须是 90 的整数倍: ${value}`)
  }
  return ((rounded % 360) + 360) % 360 as LayoutRotation
}

/** EDA component state rotation -> SDK rotation. */
export function sdkRotationFromEda(rotation: number): LayoutRotation {
  const state = normalizeAngle(rotation)
  return normalizeAngle(-state)
}

/** SDK rotation -> EDA component state rotation (also modifyObject component patch rotation). */
export function edaRotationFromSdk(rotation: number): LayoutRotation {
  return normalizeAngle(-normalizeAngle(rotation))
}

// SDK's clockwise rotation helper in Y-down coordinates.
function rotateClockwise(x: number, y: number, angle: number) {
  let turns = ((Math.round(angle / 90) % 4) + 4) % 4
  let rx = x
  let ry = y
  while (turns-- > 0) {
    const nextX = -ry
    ry = rx
    rx = nextX
  }
  return { x: rx, y: ry }
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function finiteBounds(value: unknown) {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  const { minX, minY, maxX, maxY } = raw
  if (!finiteNumber(minX) || !finiteNumber(minY) || !finiteNumber(maxX) || !finiteNumber(maxY)) return undefined
  if (maxX < minX || maxY < minY) return undefined
  return { minX, minY, maxX, maxY }
}

function flattenWireLine(line: unknown): number[] {
  const out: number[] = []
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry)
      return
    }
    if (finiteNumber(value)) out.push(value)
  }
  visit(line)
  return out
}

function componentValue(raw: unknown, component: Record<string, any>) {
  if (typeof component.value === 'string' && component.value) return component.value
  const properties = component.properties && typeof component.properties === 'object' ? component.properties as Record<string, unknown> : {}
  const property = properties.Value ?? properties.value ?? properties.Value_ ?? properties.Name
  if (typeof property === 'string' && property) return property
  if (raw && typeof raw === 'object') {
    const value = (raw as Record<string, unknown>).value
    if (typeof value === 'string') return value
  }
  return ''
}

function inferPins(
  component: { x: number; y: number; rotation: LayoutRotation },
  rawPins: Array<{ number: string; name: string; x: number; y: number }> | undefined,
  width: number,
  height: number,
) {
  const hw = width / 2
  const hh = height / 2
  const pins: LayoutPin[] = []
  const pythonPins: LayoutPythonPin[] = []
  for (const raw of Array.isArray(rawPins) ? rawPins : []) {
    if (!raw || !finiteNumber(raw.x) || !finiteNumber(raw.y)) continue
    const number = String(raw.number ?? raw.name ?? '')
    const name = String(raw.name ?? number)
    if (!number && !name) continue
    const dx = raw.x - component.x
    const dy = raw.y - component.y
    // Remove the component state rotation to recover the unrotated symbol pin point.
    const local = rotateClockwise(dx, dy, component.rotation)
    const lx = local.x
    const ly = local.y
    const overshootX = Math.abs(lx) - hw
    const overshootY = Math.abs(ly) - hh
    let side: LayoutSide
    let offset: number
    let length: number
    if (overshootX >= overshootY) {
      if (lx <= 0) {
        side = 'left'
        offset = ly
        length = -hw - lx
      } else {
        side = 'right'
        offset = ly
        length = lx - hw
      }
    } else if (ly <= 0) {
      side = 'top'
      offset = lx
      length = -hh - ly
    } else {
      side = 'bottom'
      offset = lx
      length = ly - hh
    }
    const def: LayoutPythonPin = { name, side, offset, number, length }
    pins.push({ ...def, x: raw.x, y: raw.y, localX: lx, localY: ly })
    pythonPins.push(def)
  }
  pins.sort((a, b) => a.number.localeCompare(b.number) || a.name.localeCompare(b.name))
  pythonPins.sort((a, b) => a.number.localeCompare(b.number) || a.name.localeCompare(b.name))
  return { pins, pythonPins }
}

function canonicalGeometry(geometry: Omit<NormalizedGeometry, 'hash' | 'capturedAt'>) {
  return {
    projectUuid: geometry.projectUuid,
    projectName: geometry.projectName,
    schematicUuid: geometry.schematicUuid,
    sheetId: geometry.sheetId,
    sheetName: geometry.sheetName,
    coordinateUnit: geometry.coordinateUnit,
    gridSpacing: geometry.gridSpacing,
    components: geometry.components,
    wires: geometry.wires,
  }
}

export function geometryHash(geometry: Omit<NormalizedGeometry, 'hash'> | NormalizedGeometry) {
  const payload: Record<string, unknown> = { ...geometry }
  delete payload.hash
  delete payload.capturedAt
  return createHash('sha256').update(JSON.stringify(canonicalGeometry(payload as Omit<NormalizedGeometry, 'hash' | 'capturedAt'>))).digest('hex')
}

/** Convert a live EDA QuerySource into deterministic layout geometry. */
export function normalizeGeometry(source: QuerySource, target: LayoutTarget): NormalizedGeometry {
  if (!source?.project?.uuid || source.project.uuid !== target.projectUuid) throw new Error('当前 EDA 工程与设计目标不一致。')
  const sheet = source.sheets?.find(item => item.uuid === target.sheetId)
  if (!sheet) throw new Error('目标原理图页不存在或无法读取。')
  if (!source.schematicUuid) throw new Error('无法确定目标原理图页所属原理图。')
  const components: LayoutGeometryComponent[] = []
  for (const raw of sheet.components ?? []) {
    if (raw.componentType !== 'part') continue
    if (!raw.id || !finiteNumber(raw.x) || !finiteNumber(raw.y)) continue
    if (!finiteNumber(raw.rotation)) throw new Error(`器件 ${raw.designator || raw.id} 的旋转角度无效。`)
    const edaRotation = normalizeAngle(raw.rotation)
    const rotation = sdkRotationFromEda(raw.rotation)
    const bounds = finiteBounds(raw.bounds)
    const width = bounds ? Math.max(2, 2 * Math.max(Math.abs(bounds.minX - raw.x), Math.abs(bounds.maxX - raw.x), 1)) : 20
    const height = bounds ? Math.max(2, 2 * Math.max(Math.abs(bounds.minY - raw.y), Math.abs(bounds.maxY - raw.y), 1)) : 10
    // Pin world coordinates are already rotated by EDA state angle; undo that angle to infer the local symbol point.
    const { pins, pythonPins } = inferPins({ x: raw.x, y: raw.y, rotation: edaRotation }, raw.pins, width, height)
    const designator = String(raw.designator || raw.id)
    const component: LayoutGeometryComponent = {
      id: String(raw.id),
      designator,
      name: String(raw.name || designator),
      componentType: raw.componentType,
      x: raw.x,
      y: raw.y,
      rotation,
      edaRotation,
      width,
      height,
      value: componentValue(raw, raw as unknown as Record<string, unknown>),
      ...(bounds ? { bounds } : {}),
      pins,
      pythonDef: { width, height, pins: pythonPins, name: String(raw.name || designator) },
      ...(raw.device?.uuid && raw.device?.libraryUuid ? { device: { uuid: raw.device.uuid, libraryUuid: raw.device.libraryUuid, name: raw.device.name } } : {}),
    }
    components.push(component)
  }
  components.sort((a, b) => a.id.localeCompare(b.id) || a.designator.localeCompare(b.designator))
  const wires: LayoutGeometryWire[] = []
  for (const raw of sheet.wires ?? []) {
    const line = flattenWireLine(raw.line)
    if (line.length < 4 || line.length % 2) continue
    wires.push({ id: String(raw.id), net: String(raw.net ?? ''), line, width: finiteNumber(raw.width) ? raw.width : 0 })
  }
  wires.sort((a, b) => a.id.localeCompare(b.id))
  const base: Omit<NormalizedGeometry, 'hash' | 'capturedAt'> = {
    projectUuid: source.project.uuid,
    projectName: source.project.name ?? '',
    schematicUuid: source.schematicUuid,
    sheetId: sheet.uuid,
    sheetName: sheet.name ?? '',
    coordinateUnit: '10mil',
    gridSpacing: finiteNumber((source as unknown as Record<string, unknown>).gridSpacing) ? (source as unknown as Record<string, unknown>).gridSpacing as number : null,
    components,
    wires,
    coverageIssues: [...(source.coverageIssues ?? [])],
  }
  const capturedAt = new Date().toISOString()
  return { ...base, capturedAt, hash: geometryHash({ ...base, capturedAt }) }
}

export function geometrySummary(geometry: NormalizedGeometry) {
  return {
    projectUuid: geometry.projectUuid,
    projectName: geometry.projectName,
    schematicUuid: geometry.schematicUuid,
    sheetId: geometry.sheetId,
    sheetName: geometry.sheetName,
    coordinateUnit: geometry.coordinateUnit,
    gridSpacing: geometry.gridSpacing,
    geometryHash: geometry.hash,
    capturedAt: geometry.capturedAt,
    components: geometry.components.map(component => ({
      id: component.id,
      designator: component.designator,
      name: component.name,
      x: component.x,
      y: component.y,
      rotation: component.rotation,
      edaRotation: component.edaRotation,
      width: component.width,
      height: component.height,
      value: component.value,
      pins: component.pins.map(pin => ({ number: pin.number, name: pin.name, side: pin.side, x: pin.x, y: pin.y })),
    })),
    wires: geometry.wires.map(wire => ({ id: wire.id, net: wire.net, line: wire.line, width: wire.width })),
    coverageIssues: geometry.coverageIssues,
  }
}

function safeSegment(value: string) {
  const raw = String(value ?? '')
  if (!raw || raw === '.' || raw === '..') throw new Error('目标 ID 无效。')
  const sanitized = raw.replace(/[^A-Za-z0-9._-]/g, '_')
  if (sanitized === raw && sanitized !== '.' && sanitized !== '..') return sanitized
  const suffix = createHash('sha256').update(raw).digest('hex').slice(0, 10)
  return `${sanitized.slice(0, 80) || 'id'}-${suffix}`
}

export function layoutSessionDir(workspace: string, target: LayoutTarget) {
  return resolve(workspace, '.boardx', 'layouts', safeSegment(target.projectUuid), safeSegment(target.sheetId))
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
    throw error
  }
}

async function writeJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(value, null, 2), 'utf8')
}

async function loadGeometry(workspace: string, target: LayoutTarget) {
  return await readJson<StoredGeometry>(join(layoutSessionDir(workspace, target), 'geometry.json'))
}

async function saveGeometry(workspace: string, target: LayoutTarget, geometry: NormalizedGeometry) {
  const stored: StoredGeometry = { ...geometry, savedAt: new Date().toISOString() }
  await writeJson(join(layoutSessionDir(workspace, target), 'geometry.json'), stored)
  return stored
}

async function listRevisionIds(workspace: string, target: LayoutTarget) {
  const dir = join(layoutSessionDir(workspace, target), 'revisions')
  try {
    const entries = await readdir(dir)
    return entries.filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
    throw error
  }
}

async function loadRevision(workspace: string, target: LayoutTarget, revisionId: string) {
  if (!/^[A-Za-z0-9._-]+$/.test(revisionId)) throw new Error('布局版本 ID 无效。')
  const revision = await readJson<StoredRevision>(join(layoutSessionDir(workspace, target), 'revisions', `${revisionId}.json`))
  if (!revision) throw new Error(`找不到布局版本 ${revisionId}。`)
  return revision
}

async function getCurrentRevisionId(workspace: string, target: LayoutTarget) {
  const current = await readJson<StoredCurrent>(join(layoutSessionDir(workspace, target), 'current.json'))
  return current?.revisionId ?? null
}

async function resolveRevision(workspace: string, target: LayoutTarget, requested?: string) {
  const revisionId = requested || await getCurrentRevisionId(workspace, target)
  if (!revisionId) throw new Error('当前图页还没有布局方案，请先调用 schematic_layout execute。')
  return await loadRevision(workspace, target, revisionId)
}

async function setCurrentRevision(workspace: string, target: LayoutTarget, revisionId: string | null) {
  const value: StoredCurrent = { revisionId, updatedAt: new Date().toISOString() }
  await writeJson(join(layoutSessionDir(workspace, target), 'current.json'), value)
  return value
}

async function saveRevision(workspace: string, target: LayoutTarget, revision: Omit<StoredRevision, 'revisionId' | 'revisionNumber' | 'createdAt'>) {
  const ids = await listRevisionIds(workspace, target)
  const nextNumber = ids.reduce((max, id) => {
    const match = /^rev-(\d+)/.exec(id)
    return match ? Math.max(max, Number(match[1])) : max
  }, 0) + 1
  const revisionId = `rev-${String(nextNumber).padStart(4, '0')}-${randomUUID().slice(0, 8)}`
  const stored: StoredRevision = { ...revision, revisionId, revisionNumber: nextNumber, createdAt: new Date().toISOString() }
  await writeJson(join(layoutSessionDir(workspace, target), 'revisions', `${revisionId}.json`), stored)
  await setCurrentRevision(workspace, target, revisionId)
  if (stored.svg) {
    await mkdir(layoutSessionDir(workspace, target), { recursive: true })
    await writeFile(join(layoutSessionDir(workspace, target), 'preview.svg'), stored.svg, 'utf8')
  }
  return stored
}

function layoutRunPayload(geometry: NormalizedGeometry, code: string, render: boolean) {
  return {
    title: `Layout ${geometry.sheetName || geometry.sheetId}`,
    code,
    render,
    geometry: { components: geometry.components },
  }
}

function parseHarnessOutput(stdout: string, stderr: string, exitCode: number | null, timedOut: boolean): LayoutRunResult {
  const text = stdout.trim()
  if (!text) {
    return {
      ok: false,
      error: {
        type: timedOut ? 'TimeoutError' : 'PythonRuntimeError',
        message: timedOut ? '布局代码执行超时。' : (stderr.trim() || `内置 Python 未返回结果（退出码 ${exitCode ?? '未知'}）。`),
      },
      logs: [],
      stderr,
      exitCode,
      timedOut,
    }
  }
  try {
    const parsed = JSON.parse(text) as LayoutRunResult
    if (parsed && typeof parsed === 'object' && 'ok' in parsed) return parsed
  } catch {
    // Fall through to a structured runtime error below.
  }
  return {
    ok: false,
    error: { type: 'PythonRuntimeError', message: '布局代码返回了无法解析的结果。' },
    logs: [],
    stderr,
    exitCode,
    timedOut,
  }
}

/** Execute layout code in the bundled, restricted Python harness. */
export async function runLayoutCode(input: {
  geometry: NormalizedGeometry
  code: string
  workspace?: string
  pythonPath?: string
  runtimeDir?: string
  timeoutMs?: number
  signal?: AbortSignal
  render?: boolean
}): Promise<LayoutRunResult> {
  if (!input.code || !input.code.trim()) return { ok: false, error: { type: 'ValueError', message: '布局代码不能为空。' }, logs: [] }
  if (input.code.length > MAX_CODE_LENGTH) return { ok: false, error: { type: 'ValueError', message: `布局代码不能超过 ${MAX_CODE_LENGTH} 字符。` }, logs: [] }
  const pythonPath = input.pythonPath ?? resolveBundledPythonPath(input.runtimeDir)
  const runtimeDir = input.runtimeDir ? resolve(input.runtimeDir) : input.pythonPath ? dirname(resolve(input.pythonPath)) : resolveBundledRuntimeDir()
  try {
    await access(pythonPath)
  } catch {
    return { ok: false, error: { type: 'RuntimeUnavailable', message: `未找到内置 Python 运行时：${pythonPath}` }, logs: [] }
  }
  const tempDir = await mkdtemp(join(tmpdir(), 'boardx-layout-'))
  const harnessPath = join(tempDir, 'harness.py')
  const payloadPath = join(tempDir, 'payload.json')
  try {
    await writeFile(harnessPath, schematicLayoutHarnessScript(), 'utf8')
    await writeFile(payloadPath, JSON.stringify(layoutRunPayload(input.geometry, input.code, input.render !== false)), 'utf8')
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const key of ['PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'PYTHONUSERBASE']) delete env[key]
    env.PYTHONNOUSERSITE = '1'
    env.PYTHONDONTWRITEBYTECODE = '1'
    env.PYTHONIOENCODING = 'utf-8'
    const timeoutMs = Math.min(120_000, Math.max(1000, input.timeoutMs ?? 30_000))
    const execution = await withReadOnlyRuntime(runtimeDir, () => executePython(
      pythonPath,
      ['-s', '-B', harnessPath, payloadPath],
      tempDir,
      tempDir,
      env,
      timeoutMs,
      input.signal,
    ))
    return parseHarnessOutput(execution.stdout, execution.stderr, execution.exitCode, execution.timedOut)
  } catch (error) {
    return {
      ok: false,
      error: { type: 'PythonRuntimeError', message: error instanceof Error ? error.message : String(error) },
      logs: [],
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export type CompiledMove = {
  planId: string
  objectId: string
  designator: string
  patch: Record<string, number>
  before: { x: number; y: number; rotation: LayoutRotation }
}
export type CompiledPlacement = {
  planId: string
  tempId: string
  deviceUuid: string
  libraryUuid: string
  x: number
  y: number
  rotation: LayoutRotation
}
export type CompiledWireEndpoint = { planId: string; pinNumber: string }
export type CompiledWire = {
  index: number
  from: CompiledWireEndpoint
  to: CompiledWireEndpoint
  mode: string
  points: LayoutPoint[]
  width: number
}
export type LayoutCompilation = {
  ok: boolean
  issues: LayoutIssue[]
  moves: CompiledMove[]
  placements: CompiledPlacement[]
  wires: CompiledWire[]
  existingByPlanId: Map<string, LayoutGeometryComponent>
}

function validatePoint(value: unknown): value is LayoutPoint {
  return Boolean(value && typeof value === 'object' && finiteNumber((value as LayoutPoint).x) && finiteNumber((value as LayoutPoint).y))
}

function validateOrthogonalPath(points: LayoutPoint[]) {
  if (!Array.isArray(points) || points.length < 2) return false
  if (points.some(point => !validatePoint(point))) return false
  let length = 0
  for (let index = 0; index < points.length - 1; index += 1) {
    const a = points[index]
    const b = points[index + 1]
    if (Math.abs(a.x - b.x) <= EPS && Math.abs(a.y - b.y) <= EPS) return false
    if (Math.abs(a.x - b.x) > EPS && Math.abs(a.y - b.y) > EPS) return false
    length += Math.abs(a.x - b.x) + Math.abs(a.y - b.y)
  }
  return length > EPS
}

/** Validate a stored SDK plan against its base geometry and derive the staged EDA operations. */
export function compileLayoutPlan(plan: LayoutPlan, geometry: NormalizedGeometry): LayoutCompilation {
  const issues: LayoutIssue[] = []
  const add = (code: string, message: string, objects: string[] = []) => {
    if (!issues.some(issue => issue.code === code && issue.message === message)) issues.push({ code, severity: 'error', message, objects })
  }
  const moves: CompiledMove[] = []
  const placements: CompiledPlacement[] = []
  const wires: CompiledWire[] = []
  const existingByPlanId = new Map<string, LayoutGeometryComponent>()
  const usedExisting = new Set<string>()
  const planComponents = new Map<string, PlanComponent>()
  const geometryById = new Map(geometry.components.map(component => [component.id, component]))
  const geometryByDesignator = new Map(geometry.components.map(component => [component.designator, component]))

  for (const component of plan.components ?? []) {
    const id = String(component.id ?? '')
    if (!id) {
      add('invalid_component_id', '布局包含缺少 ID 的器件。')
      continue
    }
    if (planComponents.has(id)) add('duplicate_component', `布局器件 ID 重复：${id}。`, [id])
    planComponents.set(id, component)
    if (!finiteNumber(component.x) || !finiteNumber(component.y)) add('invalid_coordinate', `器件 ${id} 坐标无效。`, [id])
    let rotation: LayoutRotation
    try {
      rotation = normalizeAngle(component.rotation)
    } catch {
      add('invalid_rotation', `器件 ${id} 旋转角度必须是 90 的整数倍。`, [id])
      rotation = 0
    }
    if (component.flipH || component.flipV) {
      add('flipped_component', `器件 ${id} 使用了镜像翻转；EDA 应用阶段不支持镜像器件，请用旋转或调整引脚布局替代。`, [id])
    }
    const meta = component.meta && typeof component.meta === 'object' ? component.meta : {}
    if (meta.kind === 'existing') {
      const existingId = typeof meta.existingId === 'string' ? meta.existingId : ''
      const original = (existingId && geometryById.get(existingId))
        || (geometryByDesignator.get(id) ?? geometryById.get(id))
      if (!original) {
        add('unknown_existing_component', `现有器件 ${id} 不在当前几何快照中。`, [id])
        continue
      }
      if (usedExisting.has(original.id)) {
        add('duplicate_existing_component', `现有器件 ${original.designator || original.id} 在布局中被重复添加。`, [id])
        continue
      }
      usedExisting.add(original.id)
      existingByPlanId.set(id, original)
      const x = finiteNumber(component.x) ? component.x : original.x
      const y = finiteNumber(component.y) ? component.y : original.y
      const patch: Record<string, number> = {}
      if (Math.abs(x - original.x) > EPS) patch.x = x
      if (Math.abs(y - original.y) > EPS) patch.y = y
      if (rotation !== original.rotation) patch.rotation = edaRotationFromSdk(rotation)
      if (Object.keys(patch).length) {
        moves.push({
          planId: id,
          objectId: original.id,
          designator: original.designator || original.id,
          patch,
          before: { x: original.x, y: original.y, rotation: original.rotation },
        })
      }
    } else if (meta.kind === 'new') {
      const deviceUuid = typeof meta.deviceUuid === 'string' ? meta.deviceUuid.trim() : ''
      const libraryUuid = typeof meta.libraryUuid === 'string' ? meta.libraryUuid.trim() : ''
      if (!deviceUuid) add('missing_device_uuid', `新增器件 ${id} 缺少 deviceUuid。`, [id])
      if (!libraryUuid) add('missing_library_uuid', `新增器件 ${id} 缺少 libraryUuid。`, [id])
      if (deviceUuid && libraryUuid && finiteNumber(component.x) && finiteNumber(component.y)) {
        placements.push({
          planId: id,
          tempId: id,
          deviceUuid,
          libraryUuid,
          x: component.x,
          y: component.y,
          rotation,
        })
      }
    } else {
      add('invalid_component_meta', `器件 ${id} 缺少来源信息；现有器件请用 add_existing(layout, "${id}") 或 layout.add_existing("${id}")，新增器件请用 add_part(layout, "${id}", <器件类型>) 或 layout.add_part("${id}", <器件类型>)。`, [id])
    }
  }

  for (const [index, wire] of (plan.wires ?? []).entries()) {
    const label = `导线 #${index + 1}`
    if (wire.error) {
      add('wire_error', `${label} 计算失败：${wire.error}`, [])
      continue
    }
    if (!validateOrthogonalPath(wire.points)) {
      add('wire_path_invalid', `${label} 不是有效的正交路径。`, [])
      continue
    }
    if (!Array.isArray(wire.anchors) || wire.anchors.length !== 2) {
      add('wire_endpoint_not_pin', `${label} 必须连接两个引脚锚点。`, [])
      continue
    }
    const endpoints: CompiledWireEndpoint[] = []
    let endpointError = false
    for (const anchor of wire.anchors) {
      if (anchor?.kind !== 'pin' || !anchor.designator || !anchor.pinNumber) {
        add('wire_endpoint_not_pin', `${label} 的端点必须是器件引脚锚点（不支持自由点或器件中心/模块组锚点）。`, [])
        endpointError = true
        break
      }
      if (Math.abs(anchor.dx ?? 0) > EPS || Math.abs(anchor.dy ?? 0) > EPS) {
        add('wire_anchor_offset', `${label} 的引脚端点带有附加偏移（如 .left()/.offset()）；EDA 应用只支持零偏移引脚锚点。`, [anchor.designator])
        endpointError = true
        break
      }
      const owner = planComponents.get(anchor.designator)
      if (!owner) {
        add('wire_component_missing', `${label} 引用了布局中不存在的器件 ${anchor.designator}。`, [anchor.designator])
        endpointError = true
        break
      }
      if (!owner.pins.some(pin => String(pin.number) === String(anchor.pinNumber))) {
        add('wire_pin_missing', `${label} 引用的引脚 ${anchor.designator}:${anchor.pinNumber} 不存在。`, [anchor.designator])
        endpointError = true
        break
      }
      endpoints.push({ planId: anchor.designator, pinNumber: String(anchor.pinNumber) })
    }
    if (endpointError) continue
    if (!finiteNumber(wire.width) || wire.width < 1 || wire.width > 10) {
      add('invalid_line_width', `${label} 线宽必须在 1 到 10 之间。`, [])
      continue
    }
    if (endpoints[0].planId === endpoints[1].planId && endpoints[0].pinNumber === endpoints[1].pinNumber) {
      add('wire_zero_length', `${label} 的两端连接到了同一个引脚。`, [endpoints[0].planId])
      continue
    }
    wires.push({
      index,
      from: endpoints[0],
      to: endpoints[1],
      mode: String(wire.mode || 'HV'),
      points: wire.points.map(point => ({ x: point.x, y: point.y })),
      width: wire.width,
    })
  }
  return { ok: issues.length === 0, issues, moves, placements, wires, existingByPlanId }
}

function simplifyRoute(points: LayoutPoint[]) {
  const out: LayoutPoint[] = []
  for (const point of points) {
    const previous = out[out.length - 1]
    if (previous && Math.abs(previous.x - point.x) <= 1e-9 && Math.abs(previous.y - point.y) <= 1e-9) continue
    out.push({ x: point.x, y: point.y })
  }
  let changed = true
  while (changed && out.length >= 3) {
    changed = false
    const next: LayoutPoint[] = [out[0]]
    for (let index = 1; index < out.length - 1; index += 1) {
      const a = next[next.length - 1]
      const b = out[index]
      const c = out[index + 1]
      const collinearH = Math.abs(a.y - b.y) <= 1e-9 && Math.abs(b.y - c.y) <= 1e-9
      const collinearV = Math.abs(a.x - b.x) <= 1e-9 && Math.abs(b.x - c.x) <= 1e-9
      if (collinearH || collinearV) {
        changed = true
        continue
      }
      next.push(b)
    }
    next.push(out[out.length - 1])
    out.splice(0, out.length, ...next)
  }
  return out
}

/** Rebuild an orthogonal route from actual EDA pin coordinates, preserving the SDK wire mode/via. */
export function recomputeOrthogonalVia(wire: Pick<PlanWire, 'mode' | 'points'>, start: LayoutPoint, end: LayoutPoint): LayoutPoint[] {
  if (!validatePoint(start) || !validatePoint(end)) throw new Error('走线端点坐标无效。')
  const mode = wire.mode
  let raw: LayoutPoint[]
  if (mode === 'HV') {
    raw = [start, { x: end.x, y: start.y }, end]
  } else if (mode === 'VH') {
    raw = [start, { x: start.x, y: end.y }, end]
  } else if (mode === 'HVH') {
    const track = wire.points.slice(1, -1).find(point => validatePoint(point) && Math.abs(point.x - start.x) > EPS && Math.abs(point.x - end.x) > EPS)
      ?? wire.points[1]
    const vx = validatePoint(track) ? track.x : (start.x + end.x) / 2
    raw = [start, { x: vx, y: start.y }, { x: vx, y: end.y }, end]
  } else if (mode === 'VHV') {
    const track = wire.points.slice(1, -1).find(point => validatePoint(point) && Math.abs(point.y - start.y) > EPS && Math.abs(point.y - end.y) > EPS)
      ?? wire.points[1]
    const hy = validatePoint(track) ? track.y : (start.y + end.y) / 2
    raw = [start, { x: start.x, y: hy }, { x: end.x, y: hy }, end]
  } else {
    throw new Error(`不支持的走线模式: ${mode}`)
  }
  const route = simplifyRoute(raw)
  if (!validateOrthogonalPath(route)) throw new Error('无法根据实际引脚坐标生成有效正交路径。')
  return route.slice(1, -1)
}

export function planValidationIssues(plan: LayoutPlan, compilation: LayoutCompilation) {
  const issues: LayoutIssue[] = []
  const add = (issue: LayoutIssue) => {
    if (!issues.some(existing => existing.code === issue.code && existing.message === issue.message && existing.severity === issue.severity)) issues.push(issue)
  }
  if (plan.checkError) add({ code: 'layout_check_error', severity: 'error', message: plan.checkError })
  for (const issue of plan.check?.issues ?? []) {
    add({
      code: String(issue.code ?? 'layout_check'),
      severity: issue.severity === 'warning' ? 'warning' : 'error',
      message: String(issue.message ?? '布局检查发现问题。'),
      objects: Array.isArray(issue.objects) ? issue.objects.map(String) : undefined,
    })
  }
  if (plan.check && plan.check.ok === false && !(plan.check.issues ?? []).some(issue => issue.severity !== 'warning')) {
    add({ code: 'layout_check_failed', severity: 'error', message: '布局检查未通过。' })
  }
  for (const issue of compilation.issues) add(issue)
  return issues
}

function validationOf(plan: LayoutPlan, compilation: LayoutCompilation) {
  const issues = planValidationIssues(plan, compilation)
  return { ok: compilation.ok && plan.check?.ok !== false && !issues.some(issue => issue.severity === 'error'), issues }
}

type StageLog = {
  stage: 'moves' | 'placements' | 'connects'
  operationCount: number
  reviewId?: string
  status?: string
  saved: boolean
  verified: boolean
  temporaryIds: Record<string, string>
  failures: unknown[]
}

type WriteOutcome = { ok: true; logs: StageLog[]; temporaryIds: Record<string, string> } | { ok: false; logs: StageLog[]; temporaryIds: Record<string, string>; message: string; failedStage: StageLog['stage'] }

function asObject(value: unknown): Record<string, any> {
  return value && typeof value === 'object' ? value as Record<string, any> : {}
}

function collectTemporaryIds(details: Record<string, any>, target: Record<string, string>) {
  const result = asObject(details.result)
  const fromResult = asObject(result.temporaryIds)
  for (const [key, value] of Object.entries(fromResult)) if (typeof value === 'string' && value) target[key] = value
  const fromTop = asObject(details.temporaryIds)
  for (const [key, value] of Object.entries(fromTop)) if (typeof value === 'string' && value) target[key] = value
  for (const source of [result.applied, details.applied]) {
    if (!Array.isArray(source)) continue
    for (const item of source) {
      const entry = asObject(item)
      if (typeof entry.tempId === 'string' && entry.tempId && typeof entry.id === 'string' && entry.id) target[entry.tempId] = entry.id
    }
  }
}

async function writeStage(
  deps: SchematicLayoutDeps,
  workspace: string,
  target: LayoutTarget,
  stage: StageLog['stage'],
  operations: Array<Record<string, unknown>>,
  signal: AbortSignal | undefined,
  temporaryIds: Record<string, string>,
  write?: (request: SchematicLayoutWriteRequest, signal?: AbortSignal) => Promise<SchematicLayoutWriteResult>,
): Promise<WriteOutcome> {
  const logs: StageLog[] = []
  if (!operations.length) return { ok: true, logs, temporaryIds }
  if (!deps.writeSchematic && !write) throw new Error('缺少 schematic_write 写入通道。')
  for (let start = 0; start < operations.length; start += MAX_LAYOUT_WRITE_OPERATIONS) {
    signal?.throwIfAborted()
    const chunk = operations.slice(start, start + MAX_LAYOUT_WRITE_OPERATIONS)
    const request: SchematicLayoutWriteRequest = { target, operations: chunk }
    let response: SchematicLayoutWriteResult
    try {
      response = deps.writeSchematic ? await deps.writeSchematic(request, signal) : await write!(request, signal)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const log: StageLog = { stage, operationCount: chunk.length, saved: false, verified: false, temporaryIds: {}, failures: [{ error: message }] }
      logs.push(log)
      return { ok: false, logs, temporaryIds, message, failedStage: stage }
    }
    const details = asObject(response.details)
    const result = asObject(details.result)
    const receipt = asObject(details.receipt)
    const status = typeof details.status === 'string' ? details.status : undefined
    const saved = result.saved === true || (receipt.saved === true && status === 'applied')
    const verified = !response.isError && status === 'applied' && saved && receipt.saved !== false && receipt.verified !== false
    const localTemporaryIds: Record<string, string> = {}
    collectTemporaryIds(details, localTemporaryIds)
    Object.assign(temporaryIds, localTemporaryIds)
    const failures = Array.isArray(result.failures) ? result.failures : Array.isArray(details.failures) ? details.failures : []
    const message = typeof details.error === 'string' ? details.error
      : typeof asObject(failures[0]).error === 'string' ? String(asObject(failures[0]).error)
        : !saved ? 'schematic_write 未返回已保存的核验结果。' : 'EDA 写入未通过完整核验或保存。'
    const log: StageLog = {
      stage,
      operationCount: chunk.length,
      ...(typeof details.reviewId === 'string' ? { reviewId: details.reviewId } : {}),
      ...(status ? { status } : {}),
      saved,
      verified,
      temporaryIds: localTemporaryIds,
      failures,
    }
    logs.push(log)
    if (!verified) return { ok: false, logs, temporaryIds, message, failedStage: stage }
  }
  return { ok: true, logs, temporaryIds }
}

function actualComponentsForWires(
  plan: LayoutPlan,
  compilation: LayoutCompilation,
  freshGeometry: NormalizedGeometry,
  temporaryIds: Record<string, string>,
) {
  const byId = new Map(freshGeometry.components.map(component => [component.id, component]))
  const byDesignator = new Map<string, LayoutGeometryComponent[]>()
  for (const component of freshGeometry.components) {
    const list = byDesignator.get(component.designator) ?? []
    list.push(component)
    byDesignator.set(component.designator, list)
  }
  const actualByPlanId = new Map<string, LayoutGeometryComponent>()
  const placementByPlanId = new Map(compilation.placements.map(placement => [placement.planId, placement]))
  for (const component of plan.components) {
    const existing = compilation.existingByPlanId.get(component.id)
    if (existing) {
      const actual = byId.get(existing.id) ?? (byDesignator.get(existing.designator)?.length === 1 ? byDesignator.get(existing.designator)![0] : undefined)
      if (!actual) throw new Error(`回读失败：找不到现有器件 ${existing.designator || existing.id}。`)
      actualByPlanId.set(component.id, actual)
      continue
    }
    const placement = placementByPlanId.get(component.id)
    if (!placement) continue
    const actualId = temporaryIds[placement.tempId] ?? temporaryIds[component.id]
    const actual = actualId ? byId.get(actualId) : (byDesignator.get(component.id)?.length === 1 ? byDesignator.get(component.id)![0] : undefined)
    if (!actual) throw new Error(`回读失败：无法确认新增器件 ${component.id} 的实际对象 ID 和引脚。`)
    actualByPlanId.set(component.id, actual)
  }
  return actualByPlanId
}

function connectOperationsForPlan(
  compilation: LayoutCompilation,
  actualByPlanId: Map<string, LayoutGeometryComponent>,
) {
  const operations: Array<Record<string, unknown>> = []
  const wireSummaries: Array<Record<string, unknown>> = []
  for (const wire of compilation.wires) {
    const resolve = (endpoint: CompiledWireEndpoint) => {
      const actual = actualByPlanId.get(endpoint.planId)
      if (!actual) throw new Error(`缺少器件 ${endpoint.planId} 的实际回读数据。`)
      const pin = actual.pins.find(item => String(item.number) === endpoint.pinNumber)
      if (!pin) throw new Error(`器件 ${actual.designator || actual.id} 上找不到引脚 ${endpoint.pinNumber}。`)
      return {
        actual,
        pin,
        ref: {
          componentId: actual.id,
          ...(actual.designator ? { designator: actual.designator } : {}),
          pinNumber: pin.number,
        },
        point: { x: pin.x, y: pin.y },
      }
    }
    const from = resolve(wire.from)
    const to = resolve(wire.to)
    const via = recomputeOrthogonalVia({ mode: wire.mode, points: wire.points }, from.point, to.point)
    const operation: Record<string, unknown> = {
      type: 'connect',
      from: from.ref,
      to: to.ref,
      lineWidth: wire.width,
      ...(via.length ? { via } : {}),
    }
    operations.push(operation)
    wireSummaries.push({
      index: wire.index,
      from: { designator: from.actual.designator, pinNumber: from.pin.number },
      to: { designator: to.actual.designator, pinNumber: to.pin.number },
      via,
      lineWidth: wire.width,
    })
  }
  return { operations, wireSummaries }
}

function revisionSummary(revision: StoredRevision) {
  return {
    revisionId: revision.revisionId,
    revisionNumber: revision.revisionNumber,
    createdAt: revision.createdAt,
    title: revision.title,
    grid: revision.grid,
    baseGeometryHash: revision.baseGeometryHash,
    check: revision.plan.check,
    validation: revision.validation,
    hasSvg: Boolean(revision.svg),
    componentCount: revision.plan.components.length,
    wireCount: revision.plan.wires.length,
    codeBytes: Buffer.byteLength(revision.code, 'utf8'),
  }
}

function storedGeometrySummary(geometry: StoredGeometry) {
  return { ...geometrySummary(geometry), savedAt: geometry.savedAt }
}

async function applyLayoutRevision(
  workspace: string,
  target: LayoutTarget,
  deps: SchematicLayoutDeps,
  revisionId: string | undefined,
  signal: AbortSignal | undefined,
) {
  if (!schematicWritesEnabled) throw new Error('原理图写入已关闭，不能应用布局方案。')
  const revision = await resolveRevision(workspace, target, revisionId)
  const compilation = compileLayoutPlan(revision.plan, revision.baseGeometry)
  const validation = validationOf(revision.plan, compilation)
  if (!validation.ok) {
    const message = validation.issues.filter(issue => issue.severity === 'error').map(issue => issue.message).join('；')
    throw new Error(`布局方案未通过校验，未写入 EDA：${message || '存在未解决的错误。'}`)
  }
  const readSource = deps.readSource ?? ((item: LayoutTarget) => readSchematicLayoutSource(item))
  const freshGeometry = normalizeGeometry(await readSource(target), target)
  if (freshGeometry.hash !== revision.baseGeometryHash) {
    throw new Error('图页几何在布局方案生成后已发生变化。请重新调用 get_geometry 并 execute 生成新方案；未写入 EDA。')
  }
  await saveGeometry(workspace, target, freshGeometry)
  const moveOperations: Array<Record<string, unknown>> = compilation.moves.map(move => ({
    type: 'modifyObject',
    objectType: 'component',
    objectId: move.objectId,
    patch: move.patch,
  }))
  const placeOperations: Array<Record<string, unknown>> = compilation.placements.map(placement => ({
    type: 'placeComponent',
    deviceUuid: placement.deviceUuid,
    libraryUuid: placement.libraryUuid,
    x: placement.x,
    y: placement.y,
    rotation: placement.rotation,
    tempId: placement.tempId,
  }))
  if (!moveOperations.length && !placeOperations.length && !compilation.wires.length) {
    return {
      ok: true,
      status: 'noop',
      revisionId: revision.revisionId,
      message: '布局方案与当前图页没有差异，未调用 schematic_write。',
      stages: [],
      edaSaved: false,
    }
  }
  const stages: StageLog[] = []
  const temporaryIds: Record<string, string> = {}
  signal?.throwIfAborted()
  const movesResult = await writeStage(deps, workspace, target, 'moves', moveOperations, signal, temporaryIds)
  stages.push(...movesResult.logs)
  if (!movesResult.ok) {
    return { ok: false, status: 'failed', failedStage: 'moves', message: movesResult.message, revisionId: revision.revisionId, stages, edaSaved: false, hint: '请先回读实际图页，禁止直接重放；必要时从 EDA 历史恢复。' }
  }
  const placementsResult = await writeStage(deps, workspace, target, 'placements', placeOperations, signal, temporaryIds)
  stages.push(...placementsResult.logs)
  if (!placementsResult.ok) {
    return { ok: false, status: 'failed', failedStage: 'placements', message: placementsResult.message, revisionId: revision.revisionId, stages, edaSaved: false, hint: '请先回读实际图页，禁止直接重放；必要时从 EDA 历史恢复。' }
  }
  let wiringGeometry = freshGeometry
  if (compilation.wires.length && (moveOperations.length || placeOperations.length)) {
    try {
      wiringGeometry = normalizeGeometry(await readSource(target), target)
    } catch (error) {
      return {
        ok: false,
        status: 'failed',
        failedStage: 'connects',
        message: `器件写入后回读实际引脚失败：${error instanceof Error ? error.message : String(error)}`,
        revisionId: revision.revisionId,
        stages,
        edaSaved: false,
        hint: '移动或放置阶段可能已保存到 EDA；连接尚未执行。请先完整回读实际图页，禁止直接重放。',
      }
    }
  }
  let wireSummaries: Array<Record<string, unknown>> = []
  if (compilation.wires.length) {
    let operations: Array<Record<string, unknown>>
    try {
      const actualByPlanId = actualComponentsForWires(revision.plan, compilation, wiringGeometry, temporaryIds)
      const prepared = connectOperationsForPlan(compilation, actualByPlanId)
      operations = prepared.operations
      wireSummaries = prepared.wireSummaries
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, status: 'failed', failedStage: 'connects', message, revisionId: revision.revisionId, stages, edaSaved: false, hint: '器件已写入但连接未执行；请先完整回读引脚和网络，再决定是否补写。' }
    }
    const connectsResult = await writeStage(deps, workspace, target, 'connects', operations, signal, temporaryIds)
    stages.push(...connectsResult.logs)
    if (!connectsResult.ok) {
      return { ok: false, status: 'failed', failedStage: 'connects', message: connectsResult.message, revisionId: revision.revisionId, stages, edaSaved: false, hint: '部分或全部图元可能已写入；请先用 schematic_operations 完整回读并核对差异，禁止盲目重放。' }
    }
  }
  let finalGeometry: NormalizedGeometry | undefined
  try {
    finalGeometry = normalizeGeometry(await readSource(target), target)
    await saveGeometry(workspace, target, finalGeometry)
  } catch {
    // The write stages already verified and saved their results; refreshing the local cache is best effort.
  }
  return {
    ok: true,
    status: 'applied',
    revisionId: revision.revisionId,
    stages,
    temporaryIds,
    summary: {
      moves: compilation.moves.length,
      placements: compilation.placements.length,
      connects: compilation.wires.length,
      wires: wireSummaries,
    },
    baseGeometryHash: revision.baseGeometryHash,
    finalGeometryHash: finalGeometry?.hash,
    edaSaved: true,
  }
}

const layoutActionSchema = Type.Union([
  Type.Literal('get_geometry'),
  Type.Literal('execute'),
  Type.Literal('inspect'),
  Type.Literal('validate'),
  Type.Literal('render'),
  Type.Literal('apply'),
  Type.Literal('undo'),
  Type.Literal('list'),
])

const layoutSchema = Type.Object({
  action: layoutActionSchema,
  target: Type.Object({ projectUuid: Type.String({ minLength: 1 }), sheetId: Type.String({ minLength: 1 }) }),
  code: Type.Optional(Type.String({ maxLength: MAX_CODE_LENGTH, description: 'execute 时的 Python 布局代码。必须将 SDK Layout 赋值给变量 layout。' })),
  revisionId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
}, { additionalProperties: false })

function layoutResult(result: unknown, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }], details: result, isError }
}

export function createSchematicLayoutTool(workspaceOrDeps?: string | SchematicLayoutDeps, extraDeps?: SchematicLayoutDeps): ToolDefinition<typeof layoutSchema> {
  const baseDeps: SchematicLayoutDeps = typeof workspaceOrDeps === 'string'
    ? { workspace: workspaceOrDeps, ...extraDeps }
    : workspaceOrDeps ?? {}
  return {
    name: 'schematic_layout',
    label: '原理图布局',
    description: '用受限 Python 相对布局 SDK 计算原理图布局，校验和预览后经 schematic_write 分阶段应用到嘉立创 EDA。动作：get_geometry 读取当前图页真实器件/引脚/导线几何；execute 在受限 Python 中运行布局代码并保存版本；inspect/list 查看方案版本；validate 检查方案；render 输出 SVG；apply 依次移动现有器件、放置新增器件、回读实际引脚并重算正交走线后连接；undo 只切换布局方案版本，不撤销已写入 EDA 的改动。',
    promptSnippet: '用于兼容旧布局方案或原生 SDK 未覆盖的功能。使用时先 get_geometry，再 execute（layout = make_layout(...); layout.add_existing("R1") 或 layout.add_part("C1", C, deviceUuid=..., libraryUuid=...)）。wire 端点必须是零偏移引脚锚点。validate 通过且图页未变化后才 apply；undo 只恢复布局方案。',
    parameters: layoutSchema,
    executionMode: 'sequential',
    async execute(_toolCallId, input, signal, _onUpdate, context) {
      const workspace = resolve(baseDeps.workspace ?? context?.cwd ?? process.cwd())
      const target = input.target
      if (!target?.projectUuid || !target?.sheetId) return layoutResult({ error: '请指定工程和图页 ID。' }, true)
      const deps: SchematicLayoutDeps = { ...baseDeps, workspace }
      const readSource = deps.readSource ?? ((item: LayoutTarget) => readSchematicLayoutSource(item))
      try {
        signal?.throwIfAborted()
        if (input.action === 'get_geometry') {
          const geometry = normalizeGeometry(await readSource(target), target)
          const saved = await saveGeometry(workspace, target, geometry)
          return layoutResult({ status: 'ok', geometry: storedGeometrySummary(saved) })
        }
        if (input.action === 'execute') {
          const code = input.code ?? ''
          if (!code.trim()) return layoutResult({ error: 'execute 需要非空 code。' }, true)
          const geometry = normalizeGeometry(await readSource(target), target)
          await saveGeometry(workspace, target, geometry)
          const run = await runLayoutCode({
            geometry,
            code,
            workspace,
            pythonPath: deps.pythonPath,
            runtimeDir: deps.runtimeDir,
            timeoutMs: deps.timeoutMs,
            signal,
          })
          if (!run.ok) {
            const failure = { ...run, geometryHash: geometry.hash, createdAt: new Date().toISOString() }
            await writeJson(join(layoutSessionDir(workspace, target), 'last-run.json'), failure)
            return layoutResult(failure, true)
          }
          const plan: LayoutPlan = {
            title: run.title || `Layout ${geometry.sheetName}`,
            grid: Number.isFinite(run.grid) ? run.grid : 10,
            components: Array.isArray(run.components) ? run.components : [],
            wires: Array.isArray(run.wires) ? run.wires : [],
            labels: Array.isArray(run.labels) ? run.labels : [],
            annotations: Array.isArray(run.annotations) ? run.annotations : [],
            groups: Array.isArray(run.groups) ? run.groups : [],
            check: run.check && typeof run.check === 'object' ? run.check : { ok: false, issues: [], counts: {} },
            logs: Array.isArray(run.logs) ? run.logs : [],
            ...(run.checkError ? { checkError: run.checkError } : {}),
          }
          const compilation = compileLayoutPlan(plan, geometry)
          const validation = validationOf(plan, compilation)
          const revision = await saveRevision(workspace, target, {
            target,
            title: plan.title,
            grid: plan.grid,
            baseGeometryHash: geometry.hash,
            baseGeometry: geometry,
            code,
            plan,
            svg: run.svg,
            svgError: run.svgError,
            validation,
          })
          const svgPath = revision.svg ? join(layoutSessionDir(workspace, target), 'preview.svg') : undefined
          const output = {
            ok: validation.ok,
            status: validation.ok ? 'ready' : 'invalid',
            revisionId: revision.revisionId,
            revisionNumber: revision.revisionNumber,
            geometryHash: geometry.hash,
            title: plan.title,
            grid: plan.grid,
            check: plan.check,
            validation,
            plan: { ...plan, logs: undefined },
            logs: plan.logs,
            ...(svgPath ? { svgPath } : {}),
            ...(run.svgError ? { svgError: run.svgError } : {}),
          }
          await writeJson(join(layoutSessionDir(workspace, target), 'last-run.json'), {
            ok: validation.ok,
            revisionId: revision.revisionId,
            geometryHash: geometry.hash,
            validation,
            createdAt: new Date().toISOString(),
          })
          return layoutResult(output, !validation.ok)
        }
        if (input.action === 'inspect') {
          const revision = await resolveRevision(workspace, target, input.revisionId)
          const stored = await loadGeometry(workspace, target)
          const currentRevisionId = await getCurrentRevisionId(workspace, target)
          const { baseGeometry: _baseGeometry, ...revisionData } = revision
          return layoutResult({
            status: 'ok',
            target,
            currentRevisionId,
            geometry: stored ? { geometryHash: stored.hash, savedAt: stored.savedAt, componentCount: stored.components.length, wireCount: stored.wires.length } : null,
            staleGeometry: stored ? stored.hash !== revision.baseGeometryHash : undefined,
            revision: revisionData,
          })
        }
        if (input.action === 'validate') {
          const revision = await resolveRevision(workspace, target, input.revisionId)
          const compilation = compileLayoutPlan(revision.plan, revision.baseGeometry)
          const validation = validationOf(revision.plan, compilation)
          const stored = await loadGeometry(workspace, target)
          return layoutResult({
            ok: validation.ok,
            revisionId: revision.revisionId,
            baseGeometryHash: revision.baseGeometryHash,
            cachedGeometryHash: stored?.hash ?? null,
            staleGeometry: stored ? stored.hash !== revision.baseGeometryHash : undefined,
            issues: validation.issues,
            check: revision.plan.check,
            counts: { moves: compilation.moves.length, placements: compilation.placements.length, wires: compilation.wires.length },
          }, !validation.ok)
        }
        if (input.action === 'render') {
          const revision = await resolveRevision(workspace, target, input.revisionId)
          if (!revision.svg) return layoutResult({ error: revision.svgError || '该布局版本没有可用的 SVG 预览。', revisionId: revision.revisionId }, true)
          const svgPath = join(layoutSessionDir(workspace, target), 'preview.svg')
          await writeFile(svgPath, revision.svg, 'utf8')
          return layoutResult({ status: 'ok', revisionId: revision.revisionId, svgPath, svg: revision.svg })
        }
        if (input.action === 'apply') {
          if (!schematicWritesEnabled) return layoutResult({ error: '原理图写入已关闭，不能应用布局方案。' }, true)
          const writer = deps.writeSchematic ? undefined : createSchematicWriteTool(workspace)
          const effectiveDeps: SchematicLayoutDeps = writer ? {
            ...deps,
            writeSchematic: (request, writeSignal) => writer.execute(
              `schematic-layout-${randomUUID().slice(0, 8)}`,
              request as never,
              writeSignal,
              undefined,
              { cwd: workspace } as never,
            ),
          } : deps
          const result = await applyLayoutRevision(workspace, target, effectiveDeps, input.revisionId, signal)
          await writeJson(join(layoutSessionDir(workspace, target), 'last-apply.json'), { ...result, createdAt: new Date().toISOString() })
          return layoutResult(result, !result.ok)
        }
        if (input.action === 'undo') {
          const revisions = await listRevisionIds(workspace, target)
          if (!revisions.length) return layoutResult({ error: '当前图页没有可恢复的布局版本。' }, true)
          const currentRevisionId = await getCurrentRevisionId(workspace, target)
          let restoredId = input.revisionId
          if (restoredId) {
            if (!revisions.includes(restoredId)) return layoutResult({ error: `找不到布局版本 ${restoredId}。` }, true)
          } else {
            if (!currentRevisionId) return layoutResult({ error: '当前图页没有活动的布局版本。' }, true)
            const index = revisions.indexOf(currentRevisionId)
            if (index <= 0) return layoutResult({ error: '没有更早的布局版本可恢复。' }, true)
            restoredId = revisions[index - 1]
          }
          await setCurrentRevision(workspace, target, restoredId)
          const restored = await loadRevision(workspace, target, restoredId)
          return layoutResult({
            status: 'ok',
            restoredRevisionId: restoredId,
            previousRevisionId: currentRevisionId,
            edaTouched: false,
            message: '已恢复布局方案版本；该操作不会撤销已经写入嘉立创 EDA 的改动。',
            revision: revisionSummary(restored),
          })
        }
        if (input.action === 'list') {
          const ids = await listRevisionIds(workspace, target)
          const currentRevisionId = await getCurrentRevisionId(workspace, target)
          const stored = await loadGeometry(workspace, target)
          const revisions = []
          for (const id of ids) revisions.push(revisionSummary(await loadRevision(workspace, target, id)))
          return layoutResult({
            status: 'ok',
            target,
            currentRevisionId,
            geometry: stored ? { geometryHash: stored.hash, savedAt: stored.savedAt, componentCount: stored.components.length, wireCount: stored.wires.length } : null,
            revisions,
          })
        }
        return layoutResult({ error: '未知的布局操作。' }, true)
      } catch (error) {
        return layoutResult({ error: error instanceof Error ? error.message : String(error) }, true)
      }
    },
  }
}
