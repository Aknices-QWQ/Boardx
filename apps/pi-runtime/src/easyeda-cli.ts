// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { existsSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import type { EasyedaOpenDecision, EasyedaOpenResult } from '../../../shared/easyeda-project-opening.js'
import { traceActive, traceObservation } from './sch-dev/capture.js'
import { managedEdaActive, routeManagedCli } from './eda-sandbox-runtime.js'

type CliEnvelope<T> = { ok: boolean; value?: T; durationMs?: number; error?: { message?: string; code?: string } | string }
type CliPhase = 'session_list' | 'session_probe' | 'project_binding' | 'invoke' | 'render' | 'other'
class EasyedaCliTimeout extends Error {}
class EasyedaBridgeNotReady extends Error {}
export class EasyedaOriginalSessionUnavailable extends Error {
  constructor() { super('嘉立创 EDA 会话列表中已没有原会话。') }
}
type EasyedaSession = { sessionId: string; status: string; title?: string; headless?: boolean; path?: string | null; origin?: string; mode?: string }
type SessionContext = { session: EasyedaSession; projectUuid: string; documentId: string | null }

const invocationTimeoutMs = 45_000
const maxOutputBytes = 4_000_000
const sessionContextScript = 'const project=await eda.dmt_Project.getCurrentProjectInfo();if(!project?.uuid)return null;let documentId=null;try{const doc=await eda.dmt_SelectControl.getCurrentDocumentInfo();documentId=doc?.uuid??null}catch{}return {projectUuid:project.uuid,documentId};'

function findCliPath(allowLocalOnly = false) {
  if (!allowLocalOnly && easyedaTaskContext.getStore()?.offline) {
    throw new Error('当前为 EDA 离线模式。请从 Boardx 状态栏连接嘉立创 EDA 后重试。')
  }
  const configured = process.env.BOARDX_JLCEDA_CLI?.trim()
  if (configured && existsSync(configured)) return configured

  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
  const candidates = [
    join(programFiles, 'lceda-pro', 'lceda-pro.exe'),
    ...(process.env['ProgramFiles(x86)'] ? [join(process.env['ProgramFiles(x86)']!, 'lceda-pro', 'lceda-pro.exe')] : []),
    ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Programs', 'lceda-pro', 'lceda-pro.exe')] : []),
    ...(process.env.PATH ?? '').split(delimiter).map(directory => join(directory, 'lceda-pro.exe')),
  ]
  return candidates.find(candidate => existsSync(candidate))
}

function runCli<T>(cliPath: string, args: string[], source?: string, timeoutMs = invocationTimeoutMs,
  phase: CliPhase = args[0] === 'session' && args[1] === 'list' ? 'session_list' : 'other'): Promise<T> {
  if (managedEdaActive() && args[0] !== 'format') return routeManagedCli<T>(args, source, timeoutMs)
  return new Promise((resolve, reject) => {
    const observation = traceActive() ? { id: randomUUID(), started: performance.now() } : undefined
    if (observation) traceObservation('eda.cli', { step: observation.id, phase, state: 'started', timeoutMs })
    const child = spawn(cliPath, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let outputBytes = 0
    let settled = false
    const timeout = setTimeout(() => {
      child.kill()
      finish(new EasyedaCliTimeout('嘉立创 EDA CLI 调用超时。操作是否完成尚未确认，请先重新读取目标工程状态。'))
    }, timeoutMs + 5_000)

    function finish(error?: Error, output?: T, cliDurationMs?: number, bridgeNotReady?: boolean) {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (observation) traceObservation('eda.cli', { step: observation.id, phase, state: 'finished',
        outcome: error instanceof EasyedaCliTimeout ? 'timeout' : error ? 'error' : 'ok',
        durationMs: Math.round(performance.now() - observation.started), outputBytes,
        ...(bridgeNotReady && { reason: 'bridge_not_ready' }),
        cliDurationMs: typeof cliDurationMs === 'number' && Number.isFinite(cliDurationMs) && cliDurationMs >= 0 ? cliDurationMs : undefined })
      if (error) reject(error)
      else resolve(output as T)
    }

    function collect(chunks: Buffer[], chunk: Buffer) {
      outputBytes += chunk.length
      if (outputBytes > maxOutputBytes) {
        child.kill()
        finish(new Error('嘉立创 EDA CLI 返回内容超出限制。'))
        return
      }
      chunks.push(chunk)
    }

    child.stdout.on('data', (chunk: Buffer) => collect(stdout, chunk))
    child.stderr.on('data', (chunk: Buffer) => collect(stderr, chunk))
    child.stdin.on('error', error => finish(new Error(`向嘉立创 EDA CLI 发送操作代码失败：${error.message}`)))
    child.on('error', error => finish(new Error(`无法启动嘉立创 EDA CLI：${error.message}`)))
    child.on('close', code => {
      if (settled) return
      const outputText = Buffer.concat(stdout).toString('utf8').trim()
      const errorText = Buffer.concat(stderr).toString('utf8').trim()
      const jsonStart = outputText.indexOf('{')
      if (jsonStart < 0) {
        finish(new Error(errorText || outputText || `嘉立创 EDA CLI 退出，代码 ${code ?? '未知'}。`))
        return
      }

      let envelope: CliEnvelope<T>
      try {
        envelope = JSON.parse(outputText.slice(jsonStart)) as CliEnvelope<T>
      } catch {
        finish(new Error('嘉立创 EDA CLI 返回了无法解析的结果。'))
        return
      }
      if (code !== 0 || envelope.ok !== true) {
        const message = typeof envelope.error === 'string' ? envelope.error : envelope.error?.message
        const errorCode = typeof envelope.error === 'object' ? envelope.error?.code : undefined
        const ErrorType = errorCode === 'REQUEST_TIMEOUT' ? EasyedaCliTimeout : errorCode === 'BRIDGE_NOT_READY' ? EasyedaBridgeNotReady : Error
        finish(new ErrorType(message || errorText || `嘉立创 EDA CLI 调用失败，代码 ${code ?? '未知'}。`), undefined, envelope.durationMs, errorCode === 'BRIDGE_NOT_READY')
        return
      }
      finish(undefined, envelope.value as T, envelope.durationMs)
    })

    if (source === undefined) child.stdin.end()
    else child.stdin.end(source, 'utf8')
  })
}

async function invokeInSession<T>(cliPath: string, session: EasyedaSession, code: string, timeoutMs = invocationTimeoutMs,
  phase: CliPhase = 'invoke'): Promise<T> {
  return await runCli<T>(cliPath, [
    'invoke', '--session', session.sessionId, '--code-file', '-', '--timeout', String(timeoutMs),
  ], code, timeoutMs, phase)
}

async function readSessionContexts(cliPath: string, sessions: EasyedaSession[], requireAllReadable = false) {
  const results = await Promise.all(sessions.map(async session => {
    try {
      const context = await invokeInSession<Pick<SessionContext, 'projectUuid' | 'documentId'> | null>(cliPath, session, sessionContextScript, undefined, 'session_probe')
      return context ? { session, ...context } : null
    } catch {
      if (requireAllReadable) throw new Error('有嘉立创 EDA 会话无法核对工程身份，不能确认目标图页只有一个编辑会话。')
      return null
    }
  }))
  return results.filter((context): context is SessionContext => context !== null)
}

function describeSessions(contexts: SessionContext[]) {
  return contexts.map(context => `${context.session.title ?? context.session.sessionId} [project ${context.projectUuid}, document ${context.documentId ?? '未激活'}]`).join('、')
}

type CliTarget = { projectUuid?: string; sheetId?: string; documentId?: string }
export type EasyedaSessionChoice = { sessionId: string; label: string; projectUuid: string; documentId: string | null }
type InvokeOptions = { verifiesProject?: boolean; uniqueProjectSession?: boolean; onCommand?: () => void; timeoutMs?: number; onSessionSelection?: (choices: EasyedaSessionChoice[]) => Promise<string | undefined>; beforeInvoke?: (sessionId: string) => void; sessionId?: string; phase?: 'render' }
type EasyedaTaskContext = { offline: boolean; projectUuid?: string; onSessionSelection?: InvokeOptions['onSessionSelection'] }
const easyedaTaskContext = new AsyncLocalStorage<EasyedaTaskContext>()
const sdkSessionStorage = new AsyncLocalStorage<{ cliPath: string; session: EasyedaSession; projectUuid: string }>()

export function withEasyedaTaskContext<T>(context: EasyedaTaskContext, run: () => Promise<T>) {
  return easyedaTaskContext.run(context, run)
}

export async function assertEasyedaSessionClosed(sessionId: string) {
  const cliPath = findCliPath()
  if (!cliPath) throw new Error('找不到嘉立创 EDA 官方 CLI，无法确认原会话已关闭。')
  const sessions = await runCli<EasyedaSession[]>(cliPath, ['session', 'list'])
  if (!Array.isArray(sessions) || sessions.some(session => typeof session?.sessionId !== 'string' || typeof session.status !== 'string')) {
    throw new Error('嘉立创会话列表无法核验。')
  }
  if (sessions.some(session => session.sessionId === sessionId && session.status !== 'closed')) {
    throw new Error('原嘉立创会话尚未确认关闭，请继续查询原会话回执。')
  }
}

async function selectSession(cliPath: string, requestedProjectUuid?: string, requestedDocumentId?: string, options?: InvokeOptions) {
  options?.onCommand?.()
  const sessions = (await runCli<EasyedaSession[]>(cliPath, ['session', 'list']))
    .filter(session => session.status === 'alive')
  if (options?.sessionId && !sessions.some(session => session.sessionId === options.sessionId)) {
    throw new EasyedaOriginalSessionUnavailable()
  }
  if (!sessions.length) throw new Error('没有可用的嘉立创 EDA CLI 会话。请先打开嘉立创 EDA。')
  if (sessions.length === 1 && (!requestedProjectUuid || options?.verifiesProject)) return sessions[0]

  for (const _session of sessions) options?.onCommand?.()
  const contexts = await readSessionContexts(cliPath, sessions, options?.uniqueProjectSession)
  if (requestedProjectUuid) {
    const matchingProject = contexts.filter(context => context.projectUuid === requestedProjectUuid)
    if (options?.uniqueProjectSession && matchingProject.length > 1) {
      throw new Error(`多个嘉立创 EDA 会话打开目标工程，无法确认图页编辑状态：${describeSessions(matchingProject)}。`)
    }
    const matchingDocument = requestedDocumentId
      ? matchingProject.filter(context => context.documentId === requestedDocumentId)
      : matchingProject
    if (matchingDocument.length === 1) return matchingDocument[0].session
    if (matchingDocument.length > 1) {
      throw new Error(`多个嘉立创 EDA 会话匹配目标工程和文档，请关闭重复窗口后重试：${describeSessions(matchingDocument)}。`)
    }
    if (requestedDocumentId && matchingProject.length === 1) return matchingProject[0].session
    if (matchingProject.length > 1) {
      throw new Error(`多个嘉立创 EDA 会话匹配目标工程，请指定活动文档或关闭重复窗口：${describeSessions(matchingProject)}。`)
    }
    throw new Error(`没有嘉立创 EDA 会话打开目标工程 ${requestedProjectUuid}。`)
  }

  if (contexts.length === 1) return contexts[0].session
  if (contexts.length > 1) {
    const selectedSessionId = await (options?.onSessionSelection ?? easyedaTaskContext.getStore()?.onSessionSelection)?.(contexts.map(context => ({
      sessionId: context.session.sessionId,
      label: `${context.session.title ?? context.session.sessionId} [工程 ${context.projectUuid}，图页 ${context.documentId ?? '未激活'}]`,
      projectUuid: context.projectUuid,
      documentId: context.documentId,
    })))
    if (selectedSessionId) {
      const selected = contexts.find(context => context.session.sessionId === selectedSessionId)
      if (selected) return selected.session
    }
    throw new Error(`检测到多个已打开工程的嘉立创 EDA 会话。请在 Boardx 中指定目标工程和图页：${describeSessions(contexts)}。`)
  }
  throw new Error('多个嘉立创 EDA 会话当前没有可识别的工程。请先在目标会话中打开工程后重试。')
}

export async function invokeEasyedaCli<T>(code: string, target?: CliTarget, options?: InvokeOptions): Promise<T> {
  const binding = sdkSessionStorage.getStore()
  if (binding) {
    if (target?.projectUuid !== binding.projectUuid) throw new Error('本次 SDK 操作已绑定其他嘉立创 EDA 工程。')
    if (options?.sessionId && options.sessionId !== binding.session.sessionId) throw new Error('原嘉立创 EDA 会话不可用。')
    options?.onCommand?.()
    options?.beforeInvoke?.(binding.session.sessionId)
    return invokeInSession<T>(binding.cliPath, binding.session, code, options?.timeoutMs, options?.phase)
  }
  const cliPath = findCliPath()
  if (!cliPath) throw new Error('找不到嘉立创 EDA 官方 CLI。请安装 V4.1.70 或更新版本，或设置 BOARDX_JLCEDA_CLI。')
  const explicitProject = target?.projectUuid
  const projectUuid = explicitProject ?? easyedaTaskContext.getStore()?.projectUuid
  // Keep targetless chat reads on the bound project even if its window changes
  // between session selection and execution.
  const implicitProject = !explicitProject && projectUuid
  const selectionOptions = implicitProject ? { ...options, verifiesProject: true } : options
  const session = await selectSession(cliPath, projectUuid, target?.documentId ?? target?.sheetId, selectionOptions)
  if (options?.sessionId && options.sessionId !== session.sessionId) throw new Error('原嘉立创 EDA 会话不可用。')
  options?.onCommand?.()
  const source = implicitProject ? `if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid !== ${JSON.stringify(implicitProject)}) throw Error('当前 EDA 工程与聊天绑定不一致。');\n${code}` : code
  options?.beforeInvoke?.(session.sessionId)
  return await invokeInSession<T>(cliPath, session, source, options?.timeoutMs, options?.phase)
}

export async function validateEasyedaSourceFile(path: string) {
  const executable = findCliPath(true)
  if (!executable) throw new Error('找不到嘉立创 EDA 官方 CLI，未运行原生格式校验。')
  const result = await runCli<{ ok: boolean; summary: unknown; problems: unknown[] }>(executable,
    ['format', 'validate', '--file', path, '--max-problems', '12'])
  if (typeof result?.ok !== 'boolean') throw new Error('嘉立创 CLI 没有返回格式校验结论。')
  return { status: result.ok ? 'format_valid' as const : 'format_invalid' as const, summary: result.summary, problems: result.problems }
}

export function assertEasyedaLibraryCopyAvailable() {
  if (!findCliPath()) throw new Error('找不到嘉立创 EDA 官方 CLI，不能创建半离线库副本。')
}

/** Own a half-offline session opened on a newly created Boardx staging library. */
export async function withEasyedaLibraryCopy<T>(path: string, run: (session: {
  id: string; invoke: <R>(code: string, timeout?: number) => Promise<R>
}) => Promise<T>) {
  const cliPath = findCliPath()
  if (!cliPath || !/^Boardx-Library-[a-f0-9]{16}\.elib$/.test(basename(path)) || await realpath(path) !== path) {
    throw new Error('半离线库副本路径或 CLI 不可用。')
  }
  const sessions = () => runCli<EasyedaSession[]>(cliPath, ['session', 'list'])
  const before = await sessions()
  if (before.some(s => s.status === 'alive' && s.path && resolve(s.path) === path)) throw new Error('库副本已由其他会话打开。')
  const openLibrary = async (): Promise<EasyedaSession> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await runCli<EasyedaSession>(cliPath, ['open', '--path', path, '--mode', 'half_offline', '--headless'])
      } catch (error) {
        if (!(error instanceof EasyedaBridgeNotReady) || attempt === 2 ||
            (await sessions()).some(s => s.status === 'alive' && s.path && resolve(s.path) === path)) throw error
      }
    }
  }
  const opened = await openLibrary()
  if (!opened?.sessionId || before.some(s => s.sessionId === opened.sessionId)) throw new Error('CLI 未返回新库会话。')
  const owned = (s: EasyedaSession) => s.origin === 'cli' && s.headless === true && s.mode === 'HALF_OFFLINE' &&
    Boolean(s.path && resolve(s.path) === path)
  try {
    const session = (await sessions()).find(s => s.sessionId === opened.sessionId && s.status === 'alive')
    if (!session || !owned(session)) throw new Error('无法证明 CLI 会话绑定到半离线库副本。')
    return await run({ id: session.sessionId, invoke: (code, timeout) => invokeInSession(cliPath, session, code, timeout) })
  } finally {
    const active = (await sessions()).find(s => s.sessionId === opened.sessionId && s.status === 'alive')
    if (active) {
      if (!owned(active)) throw new Error('库会话归属变化，未关闭未知会话。')
      const closed = await runCli<{ status: string }>(cliPath, ['session', 'close', '--session', active.sessionId, '--destroy'])
      if (closed?.status !== 'closed') throw new Error('未确认库副本会话已关闭。')
    }
  }
}

export async function withEasyedaSdkProject<T>(target: { projectUuid: string; sheetId: string }, run: (binding: {
  executable: string; sessionId: string; projectPath: string
  sheet: { uuid: string; name: string; parentSchematicUuid: string }; schematicName: string; projectName: string
}) => Promise<T>, onCommand?: () => void): Promise<T> {
  const cliPath = findCliPath()
  if (!cliPath) throw new Error('找不到嘉立创 EDA 官方 CLI。')
  const session = await selectSession(cliPath, target.projectUuid, target.sheetId, { verifiesProject: true, uniqueProjectSession: true, onCommand })
  onCommand?.()
  const project = await invokeInSession<{ names: string[]; roots: string[]; sheet: { uuid: string; name: string; parentSchematicUuid: string }; schematicName: string }>(cliPath, session, `
const project = await eda.dmt_Project.getCurrentProjectInfo();
if (project?.uuid !== ${JSON.stringify(target.projectUuid)}) throw Error('当前会话与目标工程不一致。');
const sheet = await eda.dmt_Schematic.getSchematicPageInfo(${JSON.stringify(target.sheetId)});
if (sheet?.uuid !== ${JSON.stringify(target.sheetId)}) throw Error('目标图页不属于当前工程。');
const schematic = await eda.dmt_Schematic.getSchematicInfo(sheet.parentSchematicUuid);
if (schematic?.uuid !== sheet.parentSchematicUuid || !schematic.name) throw Error('目标原理图不可用。');
return { names: [project.friendlyName, project.name].filter(Boolean), roots: await eda.sys_FileSystem.getProjectsPaths(),
  sheet: {uuid:sheet.uuid,name:sheet.name,parentSchematicUuid:sheet.parentSchematicUuid}, schematicName: schematic.name };`, undefined, 'project_binding')

  const projectPath = await resolveFolderManifest(target.projectUuid, session, project)
  return sdkSessionStorage.run({ cliPath, session, projectUuid: target.projectUuid }, () => run({
    executable: resolve(cliPath), sessionId: session.sessionId, projectPath,
    sheet: project.sheet, schematicName: project.schematicName, projectName: project.names[0] ?? '',
  }))
}

export async function withEasyedaPcbFolder<T>(target: { projectUuid: string; pcbUuid: string }, run: (projectPath: string) => Promise<T>) {
  const cliPath = findCliPath()
  if (!cliPath) throw new Error('找不到嘉立创 EDA 官方 CLI。')
  const session = await selectSession(cliPath, target.projectUuid, target.pcbUuid, { verifiesProject: true, uniqueProjectSession: true })
  const project = await invokeInSession<{ names: string[]; roots: string[] }>(cliPath, session, `
const project = await eda.dmt_Project.getCurrentProjectInfo();
if (project?.uuid !== ${JSON.stringify(target.projectUuid)}) throw Error('当前会话与目标工程不一致。');
return { names: [project.friendlyName, project.name].filter(Boolean), roots: await eda.sys_FileSystem.getProjectsPaths() };`)
  const projectPath = await resolveFolderManifest(target.projectUuid, session, project)
  return sdkSessionStorage.run({ cliPath, session, projectUuid: target.projectUuid }, () => run(projectPath))
}

async function resolveFolderManifest(projectUuid: string, session: EasyedaSession, project: { names: string[]; roots: string[] }) {
  const localManifest = async (path: string) => {
    try {
      const manifest = await realpath(path)
      return manifest.toLowerCase().endsWith('.eprj3') && (await stat(manifest)).isFile()
        && createHash('sha256').update(dirname(manifest)).digest('hex') === projectUuid ? manifest : undefined
    } catch { return undefined }
  }
  let projectPath: string | undefined
  if (session.path && isAbsolute(session.path)) {
    projectPath = await localManifest(session.path)
      ?? await localManifest(join(session.path, `${basename(session.path)}.eprj3`))
  }
  if (!projectPath) {
    const names = project.names.filter(name => basename(name) === name && name !== '.' && name !== '..')
    const candidates = project.roots.filter(isAbsolute).flatMap(root => names.flatMap(name => [
      join(root, name, `${name}.eprj3`), join(root, `${name}.eprj3`),
    ]))
    const manifests = new Set((await Promise.all(candidates.map(localManifest))).filter(Boolean))
    if (manifests.size !== 1) throw new Error('无法唯一定位目标工程的本地 .eprj3 文件；请在嘉立创 EDA 中打开目标文件夹工程。')
    projectPath = [...manifests][0]!
  }
  return projectPath
}

/** Opens and owns a fresh offline CLI session for a Boardx-created local trial. */
export async function withOfflinePcbTrial<T>(manifest: string, target: { projectUuid: string; pcbUuid: string }, run: () => Promise<T>) {
  const cliPath = findCliPath()
  if (!cliPath || createHash('sha256').update(dirname(manifest)).digest('hex') !== target.projectUuid || await realpath(manifest) !== manifest) {
    throw new Error('PCB 试验副本路径或 CLI 不可用。')
  }
  const sessions = () => runCli<EasyedaSession[]>(cliPath, ['session', 'list'])
  if ((await sessions()).some(s => s.path && resolve(s.path) === manifest && s.status === 'alive')) throw new Error('试验副本已被其他会话打开。')
  const opened = await runCli<EasyedaSession>(cliPath, ['open', '--path', manifest, '--mode', 'offline', '--headless'])
  const assertOwned = async () => {
    const session = (await sessions()).find(s => s.sessionId === opened.sessionId && s.status === 'alive')
    if (session?.origin !== 'cli' || session.headless !== true || session.mode !== 'OFFLINE' || !session.path || resolve(session.path) !== manifest) {
      throw new Error('无法证明这是 Boardx 创建的独立离线会话。')
    }
    return session
  }
  const targetCode = `const target=${JSON.stringify(target)};`
  try {
    const owned = await assertOwned()
    const probe = (code: string, timeoutMs: number) => invokeInSession<boolean>(cliPath, owned, targetCode + code, timeoutMs).catch(error => {
      if (error instanceof EasyedaCliTimeout) return false
      throw error
    })
    // Short, separate probes let the renderer finish loading the project between invocations.
    // Never retry opening a tab after an ambiguous CLI timeout.
    let ready = false
    for (let attempt = 0; attempt < 6 && !ready; attempt++) {
      if (attempt) await delay(600)
      ready = await probe(`
const project=await eda.dmt_Project.getCurrentProjectInfo();
if (!project?.uuid) return false;
if (project.uuid!==target.projectUuid) throw Error('试验会话打开了其他工程。');
const pcb=await eda.dmt_Pcb.getPcbInfo(target.pcbUuid);
return pcb?.uuid===target.pcbUuid && pcb.parentProjectUuid===project.uuid;`, 8_000)
    }
    if (!ready) throw new Error('试验会话未加载指定 PCB。')
    let activationError: unknown
    try {
      await invokeInSession(cliPath, owned, `${targetCode}
const board=await eda.dmt_Pcb.getPcbInfo(target.pcbUuid);
if (board?.uuid!==target.pcbUuid || board.parentProjectUuid!==target.projectUuid ||
    (await eda.dmt_Project.getCurrentProjectInfo())?.uuid!==target.projectUuid) throw Error('试验 PCB 已切换');
if ((await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid===board.uuid) return true;
const tab=await eda.dmt_EditorControl.openDocument(board.uuid);
return (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid===board.uuid || Boolean(tab && await eda.dmt_EditorControl.activateDocument(tab));`, 20_000)
    } catch (error) {
      if (!(error instanceof EasyedaCliTimeout)) throw error
      activationError = error
    }
    let active = false
    for (let attempt = 0; attempt < 3 && !active; attempt++) {
      if (attempt) await delay(500)
      active = await probe(`
const doc=await eda.dmt_SelectControl.getCurrentDocumentInfo();
return doc?.uuid===target.pcbUuid && doc.parentProjectUuid===target.projectUuid;`, 15_000)
    }
    if (!active) throw new Error('未能确认试验 PCB 已激活。', { cause: activationError })
    await assertOwned()
    return await sdkSessionStorage.run({ cliPath, session: owned, projectUuid: target.projectUuid }, run)
  } finally {
    const sessionsAfter = await sessions()
    const sessionAfter = sessionsAfter.find(s => s.sessionId === opened.sessionId && s.status === 'alive')
    if (sessionAfter) {
      if (sessionAfter.origin !== 'cli' || sessionAfter.headless !== true || sessionAfter.mode !== 'OFFLINE' ||
          !sessionAfter.path || resolve(sessionAfter.path) !== manifest) {
        throw new Error('试验会话归属已变化，未关闭不明确会话。')
      }
      await runCli(cliPath, ['session', 'close', '--session', opened.sessionId, '--destroy'])
      if ((await sessions()).some(s => s.sessionId === opened.sessionId && s.status === 'alive')) {
        throw new Error('试验会话尚未关闭，不能确认已完成清理。')
      }
    }
  }
}

async function selectProjectManagementSession(cliPath: string, requestedProjectUuid: string | undefined, action: string) {
  const sessions = (await runCli<EasyedaSession[]>(cliPath, ['session', 'list']))
    .filter(session => session.status === 'alive')
  if (!sessions.length) throw new Error('没有可用的嘉立创 EDA CLI 会话。请先打开嘉立创 EDA。')
  if (sessions.length === 1) return sessions[0]

  const contexts = await readSessionContexts(cliPath, sessions)
  if (requestedProjectUuid) {
    const matchingProject = contexts.filter(context => context.projectUuid === requestedProjectUuid)
    if (matchingProject.length === 1) return matchingProject[0].session
    if (matchingProject.length > 1) {
      throw new Error(`多个嘉立创 EDA 会话匹配目标工程，请关闭重复窗口后重试：${describeSessions(matchingProject)}。`)
    }
  }
  if (contexts.length === 1) return contexts[0].session
  if (contexts.length > 1) {
    throw new Error(`检测到多个已打开工程的嘉立创 EDA 会话，无法确定要${action}的会话，请关闭多余窗口后重试：${describeSessions(contexts)}。`)
  }
  throw new Error(`检测到多个嘉立创 EDA 会话，但都无法识别当前工程，无法确定要${action}的会话。请关闭多余窗口后重试。`)
}

async function invokeProjectManagement<T>(code: string, requestedProjectUuid: string | undefined, action: string, timeoutMs = invocationTimeoutMs): Promise<T> {
  const cliPath = projectManagementCli()
  const session = await selectProjectManagementSession(cliPath, requestedProjectUuid, action)
  return await invokeInSession<T>(cliPath, session, code, timeoutMs)
}

function projectManagementCli() {
  const cliPath = findCliPath()
  if (!cliPath) throw new Error('找不到嘉立创 EDA 官方 CLI。请安装 V4.1.79 或更新版本，或设置 BOARDX_JLCEDA_CLI。')
  return cliPath
}

type EasyedaProjectSummary = { uuid: string; name: string }
export type EasyedaWorkspaceProject = { uuid: string; name: string; teamName: string | null; folderName: string | null }
export type EasyedaWorkspaceProjectList = { workspaceName: string; projects: EasyedaWorkspaceProject[] }
export const easyedaCliMessages = {
  noProjectOpen: '嘉立创 EDA 当前没有打开工程。请先在嘉立创 EDA 中打开或创建工程。',
  createFailed: '嘉立创 EDA 未创建工程。名称可能重复，或当前账号没有创建权限。',
  openFailed: '嘉立创 EDA 未能打开关联工程。',
  listFailed: '无法读取嘉立创 EDA 当前工作空间的工程列表。',
} as const

const workspaceProjectsScript = `
const workspace = await eda.dmt_Workspace.getCurrentWorkspaceInfo();
let tree;
if (typeof eda.dmt_Workspace.getWorkspaceTree === 'function') {
  try { tree = await eda.dmt_Workspace.getWorkspaceTree(workspace?.uuid); } catch {}
}
if (tree && Array.isArray(tree.teams)) {
  const projects = [];
  const seen = new Set();
  const add = (project, teamName, folderName) => {
    if (!project?.uuid || seen.has(project.uuid)) return;
    seen.add(project.uuid);
    projects.push({ uuid: project.uuid, name: project.friendlyName || project.name || '未命名工程', teamName: teamName || null, folderName: folderName || null });
  };
  const walkFolder = (folder, teamName) => {
    for (const project of folder.projects ?? []) add(project, teamName, folder.name);
    for (const child of folder.childrenFolders ?? []) walkFolder(child, teamName);
  };
  for (const team of tree.teams) {
    for (const project of team.projects ?? []) add(project, team.name, null);
    for (const folder of team.folders ?? []) walkFolder(folder, team.name);
  }
  return { workspaceName: tree.name || workspace?.name || '当前工作空间', projects };
}
let teams = [];
try {
  teams = typeof eda.dmt_Team.getAllInvolvedTeamInfo === 'function'
    ? await eda.dmt_Team.getAllInvolvedTeamInfo()
    : await eda.dmt_Team.getAllTeamsInfo();
} catch {
  teams = await eda.dmt_Team.getAllTeamsInfo();
}
const seen = new Set();
const entries = [];
let anyTeamSucceeded = false;
for (const team of teams ?? []) {
  let uuids = [];
  try {
    uuids = await eda.dmt_Project.getAllProjectsUuid(team.uuid, undefined, workspace?.uuid);
    anyTeamSucceeded = true;
  } catch {}
  for (const uuid of uuids ?? []) {
    if (!uuid || seen.has(uuid)) continue;
    seen.add(uuid);
    entries.push({ uuid, teamName: team.name || null });
  }
}
if ((teams ?? []).length > 0 && !anyTeamSucceeded) throw new Error('工程列表接口不可用');
const projects = (await Promise.all(entries.map(async entry => {
  try {
    const info = await eda.dmt_Project.getProjectInfo(entry.uuid);
    if (!info) return null;
    return { uuid: entry.uuid, name: info.friendlyName || info.name || '未命名工程', teamName: entry.teamName, folderName: null };
  } catch {
    return null;
  }
}))).filter(Boolean);
return { workspaceName: workspace?.name || '当前工作空间', projects };
`

export async function listEasyedaWorkspaceProjectsViaCli(): Promise<EasyedaWorkspaceProjectList> {
  try {
    const cliPath = projectManagementCli()
    const visible = (await liveEditorSessions(cliPath)).filter(session => session.headless !== true)
    const session = visible[0] ?? await openVisibleEditor(cliPath)
    if (visible.length > 1) {
      const workspaces = await Promise.all(visible.map(window => invokeInSession<string | null>(cliPath, window,
        'return (await eda.dmt_Workspace.getCurrentWorkspaceInfo())?.uuid ?? null;', 8_000)))
      if (!workspaces[0] || workspaces.some(uuid => uuid !== workspaces[0])) {
        throw new Error('多个嘉立创 EDA 窗口的工作空间不一致或无法识别，请只保留目标工作空间后重试。')
      }
    }
    const result = await invokeInSession<Partial<EasyedaWorkspaceProjectList> | null>(cliPath, session, workspaceProjectsScript, 60_000)
    return {
      workspaceName: result?.workspaceName || '当前工作空间',
      projects: (result?.projects ?? []).filter((project): project is EasyedaWorkspaceProject => Boolean(project && project.uuid)),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.startsWith('无法读取嘉立创 EDA 当前工作空间的工程列表')) throw error
    throw new Error(`${easyedaCliMessages.listFailed}${message ? `原因：${message}` : '请确认嘉立创 EDA 已启动并已登录。'}`)
  }
}

export async function getCurrentEasyedaProjectViaCli(preferredTitle?: string): Promise<EasyedaProjectSummary> {
  const cliPath = projectManagementCli()
  const preferred = preferredTitle ? (await runCli<EasyedaSession[]>(cliPath, ['session', 'list']))
    .filter(session => session.status === 'alive' && session.headless !== true && session.title === preferredTitle) : []
  const session = preferred.length === 1 ? preferred[0] : await selectProjectManagementSession(cliPath, undefined, '读取当前工程')
  const project = await invokeInSession<{ uuid?: string; friendlyName?: string; name?: string } | null>(cliPath, session,
    'const project = await eda.dmt_Project.getCurrentProjectInfo(); if (!project?.uuid) return null; return { uuid: project.uuid, friendlyName: project.friendlyName ?? null, name: project.name ?? null };')
  if (!project?.uuid) throw new Error(easyedaCliMessages.noProjectOpen)
  return { uuid: project.uuid, name: project.friendlyName || project.name || '未命名工程' }
}

type OpenTab = { id: string; title: string; type: number; dirty: boolean }
type EditorState = { project: EasyedaProjectSummary | null; tabs: OpenTab[] }
const readEditorStateScript = `
async function readEditorState() {
  const project = await eda.dmt_Project.getCurrentProjectInfo();
  const tree = await eda.dmt_EditorControl.getSplitScreenTree();
  if (!tree) throw new Error('无法读取嘉立创 EDA 的标签页，请先在 EDA 中检查已打开的文件。');
  const tabs = [];
  function walk(node) {
    for (const tab of node.tabs ?? []) {
      if (![-1, 0, 5, 12, 15, 27].includes(tab.documentType) || tab.isUnSaved === true) {
        tabs.push({ id: tab.tabId, title: tab.title || tab.tabId, type: tab.documentType, dirty: tab.isUnSaved === true });
      }
    }
    for (const child of node.children ?? []) walk(child);
  }
  walk(tree);
  return { project: project?.uuid ? { uuid: project.uuid, name: project.friendlyName || project.name || '未命名工程' } : null,
    tabs: tabs.sort((a, b) => a.id.localeCompare(b.id)) };
}`

async function openVisibleEditor(cliPath: string): Promise<EasyedaSession> {
  const session = await runCli<EasyedaSession>(cliPath, ['open', '--no-headless'], undefined, 35_000)
  if (!session?.sessionId) throw new Error('嘉立创 EDA 未返回新窗口的会话 ID。')
  return session
}

async function liveEditorSessions(cliPath: string) {
  const list = async () => (await runCli<EasyedaSession[]>(cliPath, ['session', 'list'], undefined, 10_000))
    .filter(session => session.status === 'alive')
  try {
    return await list()
  } catch {
    // A stopped CLI server may not answer session list. Launch an editor, then enumerate again before making any switch.
    await openVisibleEditor(cliPath)
    return await list()
  }
}

function documentSaveApi(type: number) {
  if ([1, 2, 7, 8, 9, 17, 18, 19, 20, 21, 22, 25, 32].includes(type)) return 'sch_Document'
  if (type === 3 || type === 4) return 'pcb_Document'
  if (type === 26) return 'pnl_Document'
}

async function saveEditorTabs(cliPath: string, session: EasyedaSession, state: EditorState) {
  const tabs = state.tabs.filter(tab => tab.dirty).map(tab => ({ ...tab, api: documentSaveApi(tab.type) }))
  if (!tabs.length) return
  await invokeInSession(cliPath, session, `${readEditorStateScript}
const expected = ${JSON.stringify(state)};
if (JSON.stringify(await readEditorState()) !== JSON.stringify(expected)) {
  throw new Error('嘉立创 EDA 标签页已变化，请重新确认工程切换。');
}
const previous = await eda.dmt_SelectControl.getCurrentDocumentInfo();
try {
  for (const tab of ${JSON.stringify(tabs)}) {
    const activated = await eda.dmt_EditorControl.activateDocument(tab.id);
    const ready = activated && await eda.dmt_EditorControl.waitForDocumentReady(tab.id, 8000);
    if (!ready || (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.tabId !== tab.id) {
      throw new Error('无法激活待保存文件“' + tab.title + '”，未打开目标工程。');
    }
    if (await eda[tab.api].save() !== true || (await readEditorState()).tabs.find(item => item.id === tab.id)?.dirty !== false) {
      throw new Error('文件“' + tab.title + '”未确认保存，请在嘉立创 EDA 中检查后重试。');
    }
  }
} finally {
  if (previous?.tabId) await eda.dmt_EditorControl.activateDocument(previous.tabId).catch(() => false);
}
return true;`, 55_000)
}

type OpenProjectOptions = { decision?: EasyedaOpenDecision; restoring?: boolean; preferredTitle?: string; signal?: AbortSignal }

async function openSelectedProject(projectUuid: string, { decision, restoring, preferredTitle, signal }: OpenProjectOptions): Promise<EasyedaOpenResult> {
  const cliPath = projectManagementCli()
  const sessions = await liveEditorSessions(cliPath)
  const visible = await Promise.all(sessions.filter(session => session.headless !== true).map(async session => ({
    session, state: await invokeInSession<EditorState>(cliPath, session, `${readEditorStateScript}\nreturn await readEditorState();`, 10_000),
  })))
  if (!visible.length) throw new Error('没有可用的嘉立创 EDA 窗口。请从 Boardx 状态栏连接 EDA 后重试。')
  const matching = visible.filter(window => window.state.project?.uuid === projectUuid)
  if (matching.length > 1) throw new Error('目标工程已在多个嘉立创 EDA 窗口打开，请关闭重复窗口后重试。')
  if (!matching.length) {
    const headless = await readSessionContexts(cliPath, sessions.filter(window => window.headless === true))
    if (headless.some(window => window.projectUuid === projectUuid)) {
      throw new Error('目标工程已被嘉立创 EDA 后台会话打开，请先结束该会话，以免重复打开同一工程。')
    }
  }
  const preferred = preferredTitle ? visible.filter(window => window.session.title === preferredTitle) : []
  const destination = matching[0] ?? (preferred.length === 1 ? preferred[0] : undefined)
    ?? visible.find(window => !window.state.project && !window.state.tabs.length) ?? visible[0]
  const replacing = destination && destination.state.project?.uuid !== projectUuid
    && (destination.state.project || destination.state.tabs.length)
    ? destination.state.project?.name ?? destination.session.title ?? '当前嘉立创 EDA 窗口' : undefined
  const affected = visible.filter(({ state }) => (state.project && state.project.uuid !== projectUuid) || state.tabs.some(tab => tab.dirty))
    .sort((a, b) => a.session.sessionId.localeCompare(b.session.sessionId))
  if ((affected.length || replacing) && !(restoring && matching.length === 1)) {
    const snapshot = createHash('sha256').update(JSON.stringify([projectUuid, destination, affected])).digest('hex')
    if (decision?.snapshot !== snapshot) return {
      status: 'confirm', snapshot, replacing,
      projects: [...new Set(affected.flatMap(({ state }) => state.project && state.project.uuid !== projectUuid ? [state.project.name] : []))],
      unsaved: affected.flatMap(({ state }) => state.tabs.filter(tab => tab.dirty).map(tab => tab.title)),
    }
    if (decision.action === 'save') {
      const unsupported = affected.flatMap(({ state }) => state.tabs.filter(tab => tab.dirty && !documentSaveApi(tab.type)))
      if (unsupported.length) throw new Error(`请先在嘉立创 EDA 中手动保存这些文件：${unsupported.map(tab => tab.title).join('、')}。`)
      for (const { session, state } of affected) {
        signal?.throwIfAborted()
        await saveEditorTabs(cliPath, session, state)
      }
    }
  }
  signal?.throwIfAborted()
  const session = destination?.session ?? await openVisibleEditor(cliPath)
  signal?.throwIfAborted()
  const expected = destination?.state ?? { project: null, tabs: [] }
  const expectedTabs = expected.tabs.map(tab => ({ ...tab, dirty: decision?.action === 'save' ? false : tab.dirty }))
  const project = await invokeInSession<EasyedaProjectSummary>(cliPath, session, `${readEditorStateScript}
const target = ${JSON.stringify(projectUuid)};
const before = await readEditorState();
if (before.project?.uuid !== target) {
  if ((before.project?.uuid ?? null) !== ${JSON.stringify(expected.project?.uuid ?? null)}
    || JSON.stringify(before.tabs) !== JSON.stringify(${JSON.stringify(expectedTabs)})) {
    throw new Error('嘉立创 EDA 窗口中的工程或文件已变化，请重新选择工程。');
  }
  if (!await eda.dmt_Project.openProject(target)) throw new Error('嘉立创 EDA 未能打开目标工程。');
}
if (!await eda.dmt_Project.waitForReady(target, 20000)) throw new Error('等待目标工程就绪超时，请在嘉立创 EDA 中检查。');
const opened = await eda.dmt_Project.getCurrentProjectInfo();
if (opened?.uuid !== target) throw new Error('嘉立创 EDA 当前工程与所选工程不一致。');
return { uuid: opened.uuid, name: opened.friendlyName || opened.name || '未命名工程' };`, 35_000)
  const updated = await runCli<EasyedaSession[]>(cliPath, ['session', 'list']).catch(() => [])
  return { status: 'opened', project, windowTitle: updated.find(window => window.sessionId === session.sessionId)?.title }
}

let openingProject = false
export async function openEasyedaProjectViaCli(projectUuid: string, options: OpenProjectOptions = {}): Promise<EasyedaOpenResult> {
  if (!projectUuid) throw new Error('缺少要打开的嘉立创 EDA 工程 UUID。')
  if (openingProject) throw new Error('另一个嘉立创 EDA 工程正在打开，请稍后重试。')
  openingProject = true
  try {
    return await openSelectedProject(projectUuid, options)
  } finally {
    openingProject = false
  }
}

export async function createEasyedaProjectViaCli(name: string): Promise<string> {
  const uuid = await invokeProjectManagement<string | undefined>(
    `const uuid = await eda.dmt_Project.createProject(${JSON.stringify(name)}); if (!uuid) return undefined; try { await eda.dmt_Project.waitForReady(uuid, 15000); } catch {} return uuid;`,
    undefined,
    '创建工程',
    60_000,
  )
  if (!uuid) throw new Error(easyedaCliMessages.createFailed)
  return uuid
}
