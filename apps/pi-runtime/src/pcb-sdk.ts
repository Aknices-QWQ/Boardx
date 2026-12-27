// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { DesignStore } from './design-store.js'
import { readPcbObservation } from './pcb-inspect.js'
import { withEasyedaPcbFolder } from './easyeda-cli.js'
import { inspectPcbPublication, publishPcbCopy } from './pcb-sdk-publication.js'
import { executePython, resolveBundledPythonPath } from './python-runtime.js'

const identifier = Type.String({ pattern: '\\S', maxLength: 256 })
const pathSchema = Type.String({ minLength: 1, maxLength: 512 })
const snapshotIdSchema = Type.String({ pattern: '^[a-f0-9]{64}$' })
const requestSchema = Type.Object({
  target: Type.Object({ projectUuid: identifier, pcbUuid: identifier }, { additionalProperties: false }),
  scriptPath: pathSchema,
  snapshot: Type.Union([
    Type.Object({ snapshotId: snapshotIdSchema }, { additionalProperties: false }),
    Type.Object({ detachedPath: pathSchema }, { additionalProperties: false }),
  ]),
  scope: Type.Object({
    id: identifier,
    areaNm: Type.Array(Type.Tuple([Type.Integer(), Type.Integer()]), { minItems: 3, maxItems: 256 }),
    movableParts: Type.Array(identifier, { maxItems: 256 }),
    nets: Type.Array(identifier, { maxItems: 256 }),
    layers: Type.Array(identifier, { maxItems: 32 }),
  }, { additionalProperties: false }),
}, { additionalProperties: false })
const agentSchema = Type.Object({
  target: requestSchema.properties.target,
  snapshotId: snapshotIdSchema,
  scope: requestSchema.properties.scope,
  source: Type.Optional(Type.String({ minLength: 1, maxLength: 32_000 })),
  scriptPath: Type.Optional(pathSchema),
}, { additionalProperties: false })
const candidateLookupSchema = Type.Object({ target: requestSchema.properties.target, planId: snapshotIdSchema }, { additionalProperties: false })
const trialSchema = Type.Object({ target: requestSchema.properties.target, planId: snapshotIdSchema, trial: Type.Literal(true) }, { additionalProperties: false })
const publishSchema = Type.Object({ target: requestSchema.properties.target, planId: snapshotIdSchema,
  publish: Type.Object({ artifactId: snapshotIdSchema, directory: Type.String({ minLength: 1, maxLength: 80 }), checkOnly: Type.Optional(Type.Boolean()) },
    { additionalProperties: false }) }, { additionalProperties: false })
const publicationLookupSchema = Type.Object({ target: requestSchema.properties.target, publicationId: snapshotIdSchema }, { additionalProperties: false })
const candidateSchema = Type.Object({ candidateId: snapshotIdSchema, label: Type.String({ minLength: 1, maxLength: 100 }), score: Type.Number(),
  changeSet: Type.Record(Type.String(), Type.Unknown()), issues: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
  traceLengthNm: Type.Optional(Type.Number()) })
const storedPlanSchema = Type.Object({
  kind: Type.Literal('pcb-sdk-plan'), version: Type.Literal(1), target: requestSchema.properties.target,
  scope: requestSchema.properties.scope, snapshotId: snapshotIdSchema, boardSnapshotId: snapshotIdSchema,
  scriptRevision: snapshotIdSchema, candidate: candidateSchema,
}, { additionalProperties: false })
export const pcbSdkToolName = 'pcb_sdk_run'

async function workspaceFile(root: string, requested: string, extension: string) {
  const isWithin = (path: string) => {
    const ref = relative(root, path)
    return ref && ref !== '..' && !ref.startsWith(`..${sep}`) && !isAbsolute(ref)
  }
  const candidate = resolve(root, requested)
  if (isAbsolute(requested) || !isWithin(candidate) || extname(candidate).toLowerCase() !== extension) {
    throw new Error(`请提供工作区内的相对 ${extension} 文件路径。`)
  }
  const file = await realpath(candidate)
  if (!isWithin(file) || extname(file).toLowerCase() !== extension) throw new Error(`文件不在工作区内或扩展名不是 ${extension}。`)
  return file
}

async function readFileLimited(file: string, limit: number) {
  const info = await stat(file)
  if (!info.isFile() || info.size > limit) throw new Error(`文件不可用或超过 ${limit} 字节。`)
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(limit + 1)
    let size = 0
    while (size < buffer.byteLength) {
      const { bytesRead } = await handle.read(buffer, size, buffer.byteLength - size, null)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size > limit) throw new Error(`文件超过 ${limit} 字节。`)
    return buffer.subarray(0, size)
  } finally {
    await handle.close()
  }
}

function parseJson(bytes: Buffer): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
}

const maxDraftBytes = 256_000
const maxResultBytes = 384_000

async function runPythonStage(mode: 'plan' | 'plan-agent' | 'verify', directory: string, request: object, signal?: AbortSignal, draft?: Buffer) {
  const inputPath = join(directory, 'request.json')
  const outputPath = join(directory, 'output.json')
  const draftPath = join(directory, 'draft.json')
  await writeFile(inputPath, JSON.stringify(request), { flag: 'wx' })
  if (draft) await writeFile(draftPath, draft, { flag: 'wx' })
  signal?.throwIfAborted()
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: directory, TMP: directory, TMPDIR: directory }
  const result = await executePython(resolveBundledPythonPath(), [
    '-I', '-X', 'utf8', '-m', 'boardx.pcb_sdk_runner', mode, inputPath,
    ...(draft ? [draftPath] : []), outputPath,
  ], directory, directory, env, 30_000, signal)
  signal?.throwIfAborted()
  if (result.timedOut) throw new Error(`PCB SDK ${mode} 超时。`)
  const output = await readFileLimited(outputPath, mode === 'verify' ? maxResultBytes : maxDraftBytes).catch(error => {
    if (error?.code !== 'ENOENT') throw error
    throw new Error(`PCB SDK ${mode} 未返回结果。${result.stderr.trim().slice(0, 1000)}`)
  })
  if (result.exitCode !== 0) {
    const details = parseJson(output) as { error?: unknown } | null
    throw new Error(typeof details?.error === 'string' ? details.error : `PCB SDK ${mode} 异常退出。`)
  }
  return { output, stdout: result.stdout.slice(0, 4000), stderr: result.stderr.slice(0, 4000) }
}

async function pcbSdkTemp() {
  const preferred = join(tmpdir(), 'opencode')
  const exists = await stat(preferred).then(info => info.isDirectory(), () => false)
  return mkdtemp(join(exists ? preferred : tmpdir(), 'boardx-pcb-sdk-'))
}

/** Local, operator-invoked entry point. Separate processes are for replay, not OS isolation. */
export async function runTrustedPcbSdk(workspace: string, input: unknown, signal?: AbortSignal) {
  if (!Value.Check(requestSchema, input)) throw new Error('PCB SDK 请求无效：需要目标、快照、项目脚本和编辑范围。')
  signal?.throwIfAborted()
  const root = await realpath(workspace)
  const { scriptName, scriptBytes } = await readScript(root, input.scriptPath, 200_000)
  const observationId = 'snapshotId' in input.snapshot ? input.snapshot.snapshotId : null
  const snapshot = 'snapshotId' in input.snapshot ? await readPcbObservation(root, input.target, input.snapshot.snapshotId, signal)
    : parseJson(await readFileLimited(await workspaceFile(root, input.snapshot.detachedPath, '.json'), 16 * 1024 * 1024))
  return runPcbSdk('plan', input.target, input.scope, snapshot, observationId, scriptName, scriptBytes, signal)
}

async function readScript(root: string, scriptPath: string, limit: number) {
  const scriptFile = await workspaceFile(root, scriptPath, '.py')
  const scriptName = relative(root, scriptFile).replaceAll('\\', '/')
  if (!scriptName.startsWith('scripts/pcb/')) throw new Error('PCB 脚本必须位于工作区 scripts/pcb/ 内。')
  return { scriptName, scriptBytes: await readFileLimited(scriptFile, limit) }
}

async function runPcbSdk(mode: 'plan' | 'plan-agent', target: Static<typeof requestSchema>['target'], scope: Static<typeof requestSchema>['scope'],
  snapshot: unknown, observationId: string | null, scriptName: string, scriptBytes: Buffer, signal?: AbortSignal) {
  if (scope.areaNm.some(point => !point.every(Number.isSafeInteger))) throw new Error('编辑范围坐标超出安全整数范围。')
  const script = new TextDecoder('utf-8', { fatal: true }).decode(scriptBytes)
  if (!script.trim()) throw new Error('PCB 脚本为空。')
  const baseline = { target, scope, snapshot, snapshotKind: observationId ? 'easyeda-observation' : 'normalized' }
  const temp = await pcbSdkTemp()
  try {
    const planDir = join(temp, 'plan')
    await mkdir(planDir)
    const plan = await runPythonStage(mode, planDir, { ...baseline, script, scriptName }, signal)
    const verifyDir = join(temp, 'verify')
    await mkdir(verifyDir)
    const result = await runPythonStage('verify', verifyDir, baseline, signal, plan.output)
    const verified = parseJson(result.output) as Record<string, unknown> | null
    if (verified?.ok !== true || verified.edaWriteAttempted !== false || typeof verified.boardSnapshotId !== 'string' ||
        verified.scopeId !== scope.id || typeof verified.scopeRevision !== 'string' ||
        !Value.Check(requestSchema.properties.target, verified.target) || verified.target.projectUuid !== target.projectUuid ||
        verified.target.pcbUuid !== target.pcbUuid || !Array.isArray(verified.coverageMissing) ||
        typeof verified.rulesAvailable !== 'boolean' || !Array.isArray(verified.candidates) || !Array.isArray(verified.rejected)) {
      throw new Error('PCB SDK 未返回有效复验结果。')
    }
    return {
      target: verified.target, observationId, boardSnapshotId: verified.boardSnapshotId, scopeId: verified.scopeId,
      scopeRevision: verified.scopeRevision, scriptPath: scriptName, scriptRevision: createHash('sha256').update(scriptBytes).digest('hex'),
      coverageMissing: verified.coverageMissing, rulesAvailable: verified.rulesAvailable, analysis: verified.analysis,
      candidates: verified.candidates, rejected: verified.rejected, edaWriteAttempted: false,
      stdout: plan.stdout, stderr: plan.stderr,
    }
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function verifyRecordedPlan(root: string, target: Static<typeof requestSchema>['target'], planId: string, signal?: AbortSignal) {
  const store = new DesignStore(root, target.projectUuid)
  const plan = parseJson(await store.resource(planId))
  if (!Value.Check(storedPlanSchema, plan) || plan.target.projectUuid !== target.projectUuid || plan.target.pcbUuid !== target.pcbUuid) {
    throw new Error('PCB 计划不属于当前工程和目标板。')
  }
  const snapshot = await readPcbObservation(root, target, plan.snapshotId, signal)
  const { candidateId, label, score, changeSet } = plan.candidate
  const draft = Buffer.from(JSON.stringify({ analysis: null, candidates: [{ candidateId, label, score, changeSet }] }), 'utf8')
  const temp = await pcbSdkTemp()
  try {
    const result = await runPythonStage('verify', temp, {
      target, scope: plan.scope, snapshot, snapshotKind: 'easyeda-observation', replaySnapshotId: plan.boardSnapshotId,
    }, signal, draft)
    const verified = parseJson(result.output) as Record<string, unknown> | null
    if (verified?.ok !== true || verified.edaWriteAttempted !== false || verified.boardSnapshotId !== plan.boardSnapshotId ||
        typeof verified.projectionOutdated !== 'boolean' ||
        !Array.isArray(verified.candidates) || !Array.isArray(verified.rejected) || verified.candidates.length + verified.rejected.length !== 1) {
      throw new Error('PCB 计划未得到同一基线上的复验证据。')
    }
    return { ...verified, planId, snapshotId: plan.snapshotId, scriptRevision: plan.scriptRevision, readyForWrite: false,
      projectionOutdated: verified.projectionOutdated,
      candidates: verified.candidates, rejected: verified.rejected }
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => undefined)
  }
}

const toolSchema = Type.Union([agentSchema, candidateLookupSchema, trialSchema, publishSchema, publicationLookupSchema])

type TrialRunner = (workspace: string, manifest: string, target: Static<typeof requestSchema>['target'], planId: string, signal?: AbortSignal) => Promise<unknown>

export function createPcbSdkTool(workspace: string, projectUuid: string, withPcbFolder = withEasyedaPcbFolder,
  trialRunner: TrialRunner = async (root, manifest, target, planId, signal) => {
    const { runPcbSdkTrial } = await import('./pcb-sdk-trial.js')
    return runPcbSdkTrial(root, manifest, target, planId, signal)
  }): ToolDefinition<typeof toolSchema> {
  return {
    name: pcbSdkToolName, label: 'PCB SDK 规划', executionMode: 'sequential',
    description: '解释 PCB 受限 Python、重验或试验候选；可将已验证副本发布为新工程目录，并只读核对发布结果。不会改原工程。',
    promptSnippet: '调用前加载 pcb-sdk 技能。先用 pcb_inspect 获取快照 ID，再指定编辑范围；可以传 planId 重验或 trial:true 在封闭副本执行候选。这些结果不表示用户 PCB 已提交。',
    parameters: toolSchema,
    async execute(_id, input, signal) {
      const respond = (details: unknown, isError = false) => ({ content: [{ type: 'text' as const, text: JSON.stringify(details) }], details, isError })
      try {
        signal?.throwIfAborted()
        if (Value.Check(publicationLookupSchema, input) && input.target.projectUuid === projectUuid) {
          const result = await inspectPcbPublication(workspace, input.target, input.publicationId, signal)
          return respond(result, result.status !== 'published_copy')
        }
        if (Value.Check(publishSchema, input) && input.target.projectUuid === projectUuid) {
          const { artifactId, directory, checkOnly } = input.publish
          const result = await publishPcbCopy(workspace, input.target, input.planId, artifactId, directory, signal, undefined, checkOnly)
          return respond(result, result.status !== 'published_copy')
        }
        if (Value.Check(candidateLookupSchema, input) && input.target.projectUuid === projectUuid) {
          return respond(await verifyRecordedPlan(await realpath(workspace), input.target, input.planId, signal))
        }
        if (Value.Check(trialSchema, input) && input.target.projectUuid === projectUuid) {
          const root = await realpath(workspace)
          const evidence = await withPcbFolder(input.target, async manifest => {
            signal?.throwIfAborted()
            return trialRunner(root, manifest, input.target, input.planId, signal)
          })
          return respond(evidence)
        }
        if (!Value.Check(agentSchema, input) || input.target.projectUuid !== projectUuid ||
            Number(input.source !== undefined) + Number(input.scriptPath !== undefined) !== 1) {
          throw new Error('需要指定当前绑定工程、快照、范围，以及 source 或 scriptPath 中的一项。')
        }
        const root = await realpath(workspace)
        const snapshot = await readPcbObservation(root, input.target, input.snapshotId, signal)
        const { scriptName, scriptBytes } = input.scriptPath !== undefined ? await readScript(root, input.scriptPath, 32_000)
          : { scriptName: '<pcb-sdk-source>', scriptBytes: Buffer.from(input.source!, 'utf8') }
        if (scriptBytes.length > 32_000) throw new Error('PCB 规划源码超过 32 KB。')
        const result = await runPcbSdk('plan-agent', input.target, input.scope, snapshot, input.snapshotId, scriptName, scriptBytes, signal)
        const store = new DesignStore(root, projectUuid)
        const publish = async (value: unknown) => {
          if (!Value.Check(candidateSchema, value)) throw new Error('PCB SDK 候选结构不完整。')
          const record = { kind: 'pcb-sdk-plan', version: 1, target: input.target, scope: input.scope, snapshotId: input.snapshotId,
            boardSnapshotId: result.boardSnapshotId, scriptRevision: result.scriptRevision, candidate: value }
          signal?.throwIfAborted()
          const planId = await store.cache(Buffer.from(JSON.stringify(record), 'utf8'))
          return { ...value, planId, readyForWrite: false }
        }
        const [candidates, rejected] = await Promise.all([Promise.all(result.candidates.map(publish)), Promise.all(result.rejected.map(publish))])
        return respond({ ...result, candidates, rejected })
      } catch (error) {
        signal?.throwIfAborted()
        const trialFailure = error instanceof Error && 'trialFailure' in error ? error.trialFailure : undefined
        return respond({ error: error instanceof Error ? error.message : String(error), edaWriteAttempted: false, trialFailure }, true)
      }
    },
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [workspace, requestPath, ...extra] = process.argv.slice(2)
  try {
    if (!workspace || !requestPath || extra.length) throw new Error('用法：npm run pcb_sdk_run -- <workspace> <relative-request.json>')
    const controller = new AbortController()
    process.once('SIGINT', () => controller.abort(new Error('PCB SDK 已取消。')))
    const file = await workspaceFile(await realpath(workspace), requestPath, '.json')
    const input = parseJson(await readFileLimited(file, 256_000))
    console.log(JSON.stringify(await runTrustedPcbSdk(workspace, input, controller.signal)))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
