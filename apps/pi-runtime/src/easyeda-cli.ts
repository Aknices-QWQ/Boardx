import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { delimiter, join } from 'node:path'

type CliEnvelope<T> = { ok: boolean; value?: T; error?: { message?: string } | string }
type EasyedaSession = { sessionId: string; status: string; title?: string; headless?: boolean }
type SessionContext = { session: EasyedaSession; projectUuid: string; documentId: string | null }

const invocationTimeoutMs = 45_000
const maxOutputBytes = 4_000_000
const sessionContextScript = 'const project=await eda.dmt_Project.getCurrentProjectInfo();if(!project?.uuid)return null;let documentId=null;try{const doc=await eda.dmt_SelectControl.getCurrentDocumentInfo();documentId=doc?.uuid??null}catch{}return {projectUuid:project.uuid,documentId};'

function findCliPath() {
  const configured = process.env.BOARDX_JLCEDA_CLI?.trim()
  if (configured && existsSync(configured)) return configured

  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
  const candidates = [
    join(programFiles, 'lceda-pro', 'lceda-pro.exe'),
    ...(process.env['ProgramFiles(x86)'] ? [join(process.env['ProgramFiles(x86)']!, 'lceda-pro', 'lceda-pro.exe')] : []),
    ...(process.env.PATH ?? '').split(delimiter).map(directory => join(directory, 'lceda-pro.exe')),
  ]
  return candidates.find(candidate => existsSync(candidate))
}

function runCli<T>(cliPath: string, args: string[], source?: string, timeoutMs = invocationTimeoutMs): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(cliPath, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let outputBytes = 0
    let settled = false
    const timeout = setTimeout(() => {
      child.kill()
      finish(new Error('嘉立创 EDA CLI 调用超时。操作是否完成尚未确认，请先重新读取目标工程状态。'))
    }, timeoutMs + 5_000)

    function finish(error?: Error, output?: T) {
      if (settled) return
      settled = true
      clearTimeout(timeout)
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
        finish(new Error(message || errorText || `嘉立创 EDA CLI 调用失败，代码 ${code ?? '未知'}。`))
        return
      }
      finish(undefined, envelope.value as T)
    })

    if (source === undefined) child.stdin.end()
    else child.stdin.end(source, 'utf8')
  })
}

async function invokeInSession<T>(cliPath: string, session: EasyedaSession, code: string, timeoutMs = invocationTimeoutMs): Promise<T> {
  return await runCli<T>(cliPath, [
    'invoke', '--session', session.sessionId, '--code-file', '-', '--timeout', String(timeoutMs),
  ], code, timeoutMs)
}

async function readSessionContexts(cliPath: string, sessions: EasyedaSession[]) {
  const results = await Promise.all(sessions.map(async session => {
    try {
      const context = await invokeInSession<Pick<SessionContext, 'projectUuid' | 'documentId'> | null>(cliPath, session, sessionContextScript)
      return context ? { session, ...context } : null
    } catch {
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
type InvokeOptions = { verifiesProject?: boolean; onCommand?: () => void; timeoutMs?: number; onSessionSelection?: (choices: EasyedaSessionChoice[]) => Promise<string | undefined> }
const sessionSelectionStorage = new AsyncLocalStorage<InvokeOptions['onSessionSelection']>()

export function withEasyedaSessionSelectionHandler<T>(handler: InvokeOptions['onSessionSelection'], run: () => Promise<T>) {
  return sessionSelectionStorage.run(handler, run)
}

async function selectSession(cliPath: string, requestedProjectUuid?: string, requestedDocumentId?: string, options?: InvokeOptions) {
  options?.onCommand?.()
  const sessions = (await runCli<EasyedaSession[]>(cliPath, ['session', 'list']))
    .filter(session => session.status === 'alive')
  if (!sessions.length) throw new Error('没有可用的嘉立创 EDA CLI 会话。请先打开嘉立创 EDA。')
  if (sessions.length === 1 && (!requestedProjectUuid || options?.verifiesProject)) return sessions[0]

  for (const _session of sessions) options?.onCommand?.()
  const contexts = await readSessionContexts(cliPath, sessions)
  if (requestedProjectUuid) {
    const matchingProject = contexts.filter(context => context.projectUuid === requestedProjectUuid)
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
    const selectedSessionId = await (options?.onSessionSelection ?? sessionSelectionStorage.getStore())?.(contexts.map(context => ({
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
  const cliPath = findCliPath()
  if (!cliPath) throw new Error('找不到嘉立创 EDA 官方 CLI。请安装 V4.1.70 或更新版本，或设置 BOARDX_JLCEDA_CLI。')
  const session = await selectSession(cliPath, target?.projectUuid, target?.documentId ?? target?.sheetId, options)
  options?.onCommand?.()
  return await invokeInSession<T>(cliPath, session, code, options?.timeoutMs)
}
