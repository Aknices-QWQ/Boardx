// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Type, type Static } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { schematicWritesEnabled } from '../../../shared/schematic-review.js'
import type { DrawingMode, SheetTarget } from '../../../shared/schematic-history.js'
import { withEasyedaSdkProject } from './easyeda-cli.js'
import { edaDocumentTabStateScript } from './easyeda-document-state.js'
import { traceSdkMode } from './sch-dev/capture.js'
import { streamSdkObservations } from './sch-dev/sdk-stream.js'
import { applySchematicSdkScript, duringReviewWrite, schematicExpectedConnectivitySchema, verifyBackgroundCanvas } from './easyeda-schematic.js'
import { runBackgroundSchematic, verifyBackgroundSchematic, verifyDependencyVersions, type BackgroundSdkBinding } from './schematic-background.js'
import { DesignStore, digest } from './design-store.js'
import { readBoundSavedSheet } from './schematic-saved-source.js'
import { savedPageBodyRevision, type AddedSchematicPrimitive } from './schematic-source-diff.js'
import { executePython, resolveBundledPythonPath } from './python-runtime.js'
import { withSandboxPythonBridge } from './eda-sandbox-runtime.js'

export const schematicSdkToolName = 'schematic_sdk_run'
const maxScriptBytes = 200_000
const schema = Type.Object({
  action: Type.Optional(Type.Union([Type.Literal('run'), Type.Literal('prepare_background'), Type.Literal('run_background'), Type.Literal('verify_background')])),
  target: Type.Object({ projectUuid: Type.String({ minLength: 1 }), sheetId: Type.String({ minLength: 1 }) }),
  scriptPath: Type.Optional(Type.String({ minLength: 1, maxLength: 512, description: '运行脚本需提供项目工作区内的相对 .py 路径。' })),
  source: Type.Optional(Type.String({ maxLength: maxScriptBytes, description: '可选的新脚本源码，含 def run(project, sch)；已有文件不会被覆盖。' })),
  sourceRevision: Type.Optional(Type.String({ pattern: '^[0-9a-f]{64}$', description: '后台写入需提供目标页保存版几何查询返回的 sourceRevision。' })),
  dependencies: Type.Optional(Type.Array(Type.Object({ sheetId: Type.String({ minLength: 1 }), sourceRevision: Type.String({ pattern: '^[0-9a-f]{64}$' }) },
    { additionalProperties: false }), { maxItems: 20, description: '后台绘制依赖的跨页接口所在页，携带规划时的保存版版本。' })),
  receiptId: Type.Optional(Type.String({ minLength: 1, description: 'verify_background 需提供后台写入回执 ID。' })),
  planId: Type.Optional(Type.String({ pattern: '^[0-9a-f]{64}$', description: 'run_background 可提交 prepare_background 已记录的脚本和基线。' })),
  expectedConnectivity: schematicExpectedConnectivitySchema,
}, { additionalProperties: false })

type PreparedScript = Pick<Static<typeof schema>, 'target' | 'dependencies' | 'expectedConnectivity'> & {
  kind: 'schematic-sdk-plan'
  scriptPath: string
  scriptRevision: string
  sourceRevision: string
  schematicUuid: string
}

async function prepareScript(workspace: string, scriptPath: string, source?: string) {
  if (isAbsolute(scriptPath) || extname(scriptPath).toLowerCase() !== '.py') throw new Error('请提供工作区内的相对 .py 路径。')
  const root = await realpath(workspace)
  const candidate = resolve(root, scriptPath)
  const directory = await realpath(dirname(candidate)).catch(() => { throw new Error('脚本目录不存在，请指定项目内已有目录。') })
  const isOutside = (path: string) => {
    const rel = relative(root, path)
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
  }
  if (isOutside(directory)) throw new Error('脚本目录不在当前项目工作区内。')
  if (source !== undefined) {
    if (!source.trim() || Buffer.byteLength(source, 'utf8') > maxScriptBytes) throw new Error('脚本源码为空或超过 200 KB。')
    await writeFile(join(directory, basename(candidate)), source, { encoding: 'utf8', flag: 'wx' }).catch(error => {
      if (error?.code === 'EEXIST') throw new Error('脚本已存在。请编辑已有文件后不传 source 运行，或使用新的脚本路径。')
      throw error
    })
  }
  const file = await realpath(candidate)
  if (isOutside(file)) throw new Error('脚本不在当前项目工作区内。')
  const info = await stat(file)
  if (!info.isFile() || extname(file).toLowerCase() !== '.py' || info.size > maxScriptBytes) {
    throw new Error('脚本必须是 200 KB 以内的 .py 文件。')
  }
  return { file, root, displayPath: relative(root, file).replaceAll('\\', '/') }
}

export async function runSchematicSdkPython(script: string, workspace: string, binding: SheetTarget & {
  executable: string; sessionId: string; projectPath: string; background?: BackgroundSdkBinding; scriptRevision?: string
}, signal?: AbortSignal, pythonPath = resolveBundledPythonPath()) {
  return withSandboxPythonBridge(bridge => runSchematicPython(script, workspace, binding, signal, pythonPath, bridge))
}

async function runSchematicPython(script: string, workspace: string, binding: SheetTarget & {
  executable: string; sessionId: string; projectPath: string; background?: BackgroundSdkBinding; scriptRevision?: string
}, signal: AbortSignal | undefined, pythonPath: string, bridge?: { url: string; token: string }) {
  const directory = await mkdtemp(join(tmpdir(), 'boardx-schematic-sdk-'))
  const diagnosticMode = traceSdkMode()
  const traceFile = join(directory, 'sdk-observations.jsonl')
  const finishObserving = diagnosticMode ? streamSdkObservations(traceFile, { projectUuid: binding.projectUuid, sheetId: binding.sheetId }) : undefined
  try {
    const payload = join(directory, 'request.json')
    const reply = join(directory, 'result.json')
    const progressPath = join(directory, 'progress.json')
    await writeFile(payload, JSON.stringify({ ...binding, bridge, script, workspace, progressPath, tabProbe: edaDocumentTabStateScript,
      diagnostic: diagnosticMode ? { mode: diagnosticMode, path: traceFile } : undefined }), 'utf8')
    signal?.throwIfAborted()
    const env = { ...process.env }
    for (const key of Object.keys(env)) if (key.toUpperCase().startsWith('PYTHON')) delete env[key]
    env.PYTHONIOENCODING = 'utf-8'
    const result = await executePython(pythonPath, ['-m', 'boardx.schematic_sdk_runner', payload, reply], directory, directory, env, 120_000, signal)
    const output = { stdout: result.stdout.slice(0, 4000), stderr: result.stderr.slice(0, 4000) }
    if (result.timedOut || signal?.aborted || result.exitCode !== 0) {
      const reason = result.timedOut ? 'SDK 脚本执行超时。' : signal?.aborted ? 'SDK 脚本执行已取消。' : 'SDK Python 执行器异常退出。'
      const progress = binding.background ? await readFile(progressPath, 'utf8').then(text => JSON.parse(text) as {
        settled: boolean; mutations: AddedSchematicPrimitive[]
      }).catch(() => undefined) : undefined
      return { ...output, ok: false as const, settled: progress?.settled === true, mutations: progress?.mutations,
        error: `${reason} 操作可能已落盘，请核对目标图页。` }
    }
    const encoded = await readFile(reply, 'utf8')
    if (Buffer.byteLength(encoded, 'utf8') > 96_000) throw new Error('SDK 返回结果过大。')
    const parsed = JSON.parse(encoded) as { ok?: unknown; value?: unknown; error?: unknown; mutations?: AddedSchematicPrimitive[]; settled?: boolean; sourceWriteDispatched?: boolean }
    const evidence = { ...output, mutations: parsed?.mutations, settled: parsed?.settled === true }
    if (parsed?.ok === true) return { ...evidence, ok: true as const, value: parsed.value, sourceWriteDispatched: parsed.sourceWriteDispatched === true }
    return { ...evidence, ok: false as const, error: typeof parsed?.error === 'string' ? parsed.error : 'SDK 未返回有效的运行结果。' }
  } finally {
    await finishObserving?.()
    await rm(directory, { recursive: true, force: true }).catch(() => undefined)
  }
}

export function createSchematicSdkTool(workspace: string, projectUuid?: string, mode: DrawingMode = 'normal'): ToolDefinition<typeof schema> {
  let halted = false
  return {
    name: schematicSdkToolName,
    label: '原理图 SDK 脚本',
    executionMode: 'parallel',
    description: '通过 Boardx 执行当前工程中的可信 Python 脚本，使用原生 schematic SDK、独立回读并返回写入和保存回执。',
    promptSnippet: '本地 .eprj3 的布局、放置和连线优先走此工具。人工编辑其他页时，先取得保存版 sourceRevision，再用 run_background；后台写入后等独立核验，不重放。先用 load_skills 加载 schematic-sdk 获取完整流程。',
    parameters: schema,
    async execute(_id, input, signal) {
      const respond = (details: unknown, isError = false) => ({ content: [{ type: 'text' as const, text: JSON.stringify(details) }], details, isError })
      try {
        if (!schematicWritesEnabled || halted) throw new Error('原理图写入已关闭或本次 Sleep 已停止写入。')
        if (!projectUuid || projectUuid !== input.target?.projectUuid || !input.target.sheetId?.trim()) {
          throw new Error('SDK 脚本必须指向当前 Boardx 已绑定的 EDA 工程和明确图页。')
        }
        signal?.throwIfAborted()
        const result = await withEasyedaSdkProject(input.target, async binding => {
          signal?.throwIfAborted()
          if (input.action === 'verify_background') {
            if (!input.receiptId) throw new Error('请提供待核验的后台回执 ID。')
            return duringReviewWrite(() => verifyBackgroundSchematic(input.target, binding, workspace, input.receiptId!,
              (expected, requiresNetlist, saved) => verifyBackgroundCanvas(input.target, expected, requiresNetlist, saved)), input.target)
          }
          let plan: PreparedScript | undefined
          const store = new DesignStore(workspace, input.target.projectUuid)
          if (input.planId) {
            if (input.action !== 'run_background' || input.scriptPath || input.source !== undefined || input.sourceRevision || input.dependencies || input.expectedConnectivity) {
              throw new Error('提交已准备的计划仅需目标和 planId；修改计划时请重新准备。')
            }
            plan = JSON.parse((await store.resource(input.planId)).toString('utf8')) as PreparedScript
            if (plan?.kind !== 'schematic-sdk-plan' || plan.target.projectUuid !== input.target.projectUuid || plan.target.sheetId !== input.target.sheetId ||
                plan.schematicUuid !== binding.sheet.parentSchematicUuid) throw new Error('准备记录与目标图页不一致。')
          }
          const scriptPath = plan?.scriptPath ?? input.scriptPath
          if (!scriptPath) throw new Error('请提供原理图 SDK 脚本路径。')
          const script = await prepareScript(workspace, scriptPath, input.source)
          const baseRevision = plan?.sourceRevision ?? input.sourceRevision
          if (input.action === 'prepare_background') {
            if (!baseRevision) throw new Error('请提供规划时读取的保存版 sourceRevision。')
            const scriptBytes = await readFile(script.file)
            const [before] = await Promise.all([
              readBoundSavedSheet(input.target, binding, { write: true, signal }),
              verifyDependencyVersions(workspace, input.target, input.dependencies, signal),
            ])
            if (before.revision !== baseRevision) throw new Error('准备期间图页版本变化，请重新规划。')
            savedPageBodyRevision(before.bytes, input.target.sheetId)
            signal?.throwIfAborted()
            const prepared: PreparedScript = {
              kind: 'schematic-sdk-plan', target: input.target, scriptPath: script.displayPath, scriptRevision: digest(scriptBytes),
              sourceRevision: baseRevision, schematicUuid: binding.sheet.parentSchematicUuid,
              expectedConnectivity: input.expectedConnectivity, dependencies: input.dependencies,
            }
            const planId = await store.cache(Buffer.from(JSON.stringify(prepared)))
            return { status: 'prepared', planId, target: input.target, sheetName: binding.sheet.name, scriptPath: prepared.scriptPath, sourceRevision: baseRevision }
          }
          if (input.action === 'run_background') {
            if (!baseRevision) throw new Error('后台写入需先读取目标页并携带保存版 sourceRevision。')
            if (plan && digest(await readFile(script.file)) !== plan.scriptRevision) throw new Error('准备后脚本内容已变化，请重新准备。')
            const result = await duringReviewWrite(() => runBackgroundSchematic({ workspace, mode, target: input.target, location: binding,
              baseRevision, expectedConnectivity: plan?.expectedConnectivity ?? input.expectedConnectivity, dependencies: plan?.dependencies ?? input.dependencies, signal },
            background => runSchematicSdkPython(script.file, script.root, { ...binding, ...input.target, background, scriptRevision: plan?.scriptRevision }, signal)), input.target)
            return { scriptPath: script.displayPath, ...result }
          }
          const result = await applySchematicSdkScript({ workspace, mode, target: input.target, savedSheet: binding, expectedConnectivity: input.expectedConnectivity, signal },
            () => runSchematicSdkPython(script.file, script.root, { ...binding, ...input.target }, signal))
          return { scriptPath: script.displayPath, ...result }
        })
        const error = 'error' in result && Boolean(result.error)
        if (mode === 'sleep' && error) halted = true
        return respond(result, error)
      } catch (error) {
        return respond({ error: error instanceof Error ? error.message : String(error) }, true)
      }
    },
  }
}
