import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

type CliEnvelope<T> = { ok: boolean; value?: T; error?: { message?: string } | string }
type EasyedaSession = { sessionId: string; status: string; title?: string; headless?: boolean }
type SessionContext = { session: EasyedaSession; projectUuid: string; sheetId: string | null }

const invocationTimeoutMs = 45_000
const processTimeoutMs = 50_000
const maxOutputBytes = 4_000_000
const sessionContextScript = 'const project=await eda.dmt_Project.getCurrentProjectInfo();if(!project?.uuid)return null;let sheetId=null;try{const page=await eda.dmt_Schematic.getCurrentSchematicPageInfo();sheetId=page?.uuid??null}catch{}return {projectUuid:project.uuid,sheetId};'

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

function runCli<T>(cliPath: string, args: string[], source?: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(cliPath, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let outputBytes = 0
    let settled = false
    const timeout = setTimeout(() => {
      child.kill()
      finish(new Error('嘉立创 EDA CLI 调用超时。操作是否完成尚未确认，请先重新读取目标工程状态。'))
    }, processTimeoutMs)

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

async function invokeInSession<T>(cliPath: string, session: EasyedaSession, code: string): Promise<T> {
  return await runCli<T>(cliPath, [
    'invoke', '--session', session.sessionId, '--code-file', '-', '--timeout', String(invocationTimeoutMs),
  ], code)
}

async function readSessionContexts(cliPath: string, sessions: EasyedaSession[]) {
  const results = await Promise.all(sessions.map(async session => {
    try {
      const context = await invokeInSession<Pick<SessionContext, 'projectUuid' | 'sheetId'> | null>(cliPath, session, sessionContextScript)
      return context ? { session, ...context } : null
    } catch {
      return null
    }
  }))
  return results.filter((context): context is SessionContext => context !== null)
}

function describeSessions(contexts: SessionContext[]) {
  return contexts.map(context => `${context.session.title ?? context.session.sessionId} [project ${context.projectUuid}, page ${context.sheetId ?? '未激活'}]`).join('、')
}

async function selectSession(cliPath: string, requestedProjectUuid?: string, requestedSheetId?: string) {
  const sessions = (await runCli<EasyedaSession[]>(cliPath, ['session', 'list']))
    .filter(session => session.status === 'alive')
  if (!sessions.length) throw new Error('没有可用的嘉立创 EDA CLI 会话。请先打开嘉立创 EDA。')
  if (sessions.length === 1 && !requestedProjectUuid) return sessions[0]

  const contexts = await readSessionContexts(cliPath, sessions)
  if (requestedProjectUuid) {
    const matchingProject = contexts.filter(context => context.projectUuid === requestedProjectUuid)
    const matchingPage = requestedSheetId
      ? matchingProject.filter(context => context.sheetId === requestedSheetId)
      : matchingProject
    if (matchingPage.length === 1) return matchingPage[0].session
    if (matchingPage.length > 1) {
      throw new Error(`多个嘉立创 EDA 会话匹配目标工程和图页，请关闭重复窗口后重试：${describeSessions(matchingPage)}。`)
    }
    if (requestedSheetId && matchingProject.length === 1) return matchingProject[0].session
    if (matchingProject.length > 1) {
      throw new Error(`多个嘉立创 EDA 会话匹配目标工程，请指定活动图页或关闭重复窗口：${describeSessions(matchingProject)}。`)
    }
    throw new Error(`没有嘉立创 EDA 会话打开目标工程 ${requestedProjectUuid}。`)
  }

  if (contexts.length === 1) return contexts[0].session
  if (contexts.length > 1) {
    throw new Error(`检测到多个已打开工程的嘉立创 EDA 会话。请在 Boardx 中指定目标工程和图页：${describeSessions(contexts)}。`)
  }
  throw new Error('多个嘉立创 EDA 会话当前没有可识别的工程。请先在目标会话中打开工程后重试。')
}

export async function invokeEasyedaCli<T>(code: string, target?: { projectUuid?: string; sheetId?: string }): Promise<T> {
  const cliPath = findCliPath()
  if (!cliPath) throw new Error('找不到嘉立创 EDA 官方 CLI。请安装 V4.1.70 或更新版本，或设置 BOARDX_JLCEDA_CLI。')
  const session = await selectSession(cliPath, target?.projectUuid, target?.sheetId)
  return await invokeInSession<T>(cliPath, session, code)
}
