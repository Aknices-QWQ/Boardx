// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, rm, statfs, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { windowsSandboxMetrics } from './eda-sandbox-metrics.js'

const execute = promisify(execFile)
const defaultInstall = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Sandboxie-Plus')
const trialBoxes = new Set(['BxEdaA_1228113025', 'BxEdaB_1228113025'])
const generatedBoxes = /^BoardxEda_[a-f\d]{12}$/
const boxName = /^[A-Za-z0-9_]{1,32}$/
const dirtyTabs = `
const tree = await eda.dmt_EditorControl.getSplitScreenTree();
if (!tree) throw Error('无法读取嘉立创标签页状态。');
const isDirty = node => (node.tabs ?? []).some(tab => tab.isUnSaved === true) || (node.children ?? []).some(isDirty);
return isDirty(tree);`

export type HostPressure = { free: number; commitFree: number; cpu: number }
export type EdaInstance = { id: string; pid: number; project: string; manifest: string }
type EditorSession = { sessionId: string; status: string; origin: string; path: string | null; headless: boolean; mode: string }
export type BoxProcess = { pid: number; parent: number; name: string; privateBytes: number }

export class SandboxCliError extends Error {
  constructor(message: string, readonly uncertain = true) { super(message) }
}

export interface SandboxDriver {
  list(): Promise<string[]>
  configure(box: string, working: string | null): Promise<void>
  processes(box: string): Promise<BoxProcess[]>
  sample(): Promise<HostPressure>
  start(box: string, manifest: string): Promise<EdaInstance>
  invoke<T>(box: string, instance: EdaInstance, source: string, timeout?: number): Promise<T>
  verify(box: string, instance: EdaInstance): Promise<void>
  clean(box: string, instance: EdaInstance): Promise<void>
  reopen?(box: string, instance: EdaInstance): Promise<EdaInstance>
  stop(box: string, instance: EdaInstance): Promise<void>
  recycleExited?(box: string): Promise<void>
}

export class WindowsSandboxDriver implements SandboxDriver {
  private readonly startExe: string
  private readonly iniExe: string
  private readonly eda: string
  private readonly metrics: ReturnType<typeof windowsSandboxMetrics>

  constructor(private readonly root: string, install = defaultInstall,
    eda = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'lceda-pro', 'lceda-pro.exe')) {
    this.startExe = join(install, 'Start.exe')
    this.iniExe = join(install, 'SbieIni.exe')
    this.eda = eda
    if (process.platform !== 'win32' || ![this.startExe, this.iniExe, eda].every(existsSync)) {
      throw new Error('需要 Windows、Sandboxie-Plus 及嘉立创 EDA 专业版。')
    }
    this.metrics = windowsSandboxMetrics()
  }

  async list() {
    // Only import the two named trial boxes or boxes explicitly marked by this pool.
    const result = await readFile(join(process.env.SystemRoot ?? 'C:\\Windows', 'Sandboxie.ini'))
    const text = result[0] === 255 && result[1] === 254 ? result.toString('utf16le') : result.toString('utf8')
    const found = [...text.matchAll(/^\[([A-Za-z0-9_]+)\]\s*$/gm)].map(match => match[1]!)
    const owned = await Promise.all(found.filter(name => generatedBoxes.test(name)).map(async name => {
      const transport = join(this.root, 'bridge', name)
      const allowed = (await this.ini('query', name, 'OpenFilePath')).split(/\r?\n/)
      return allowed.some(rule => rule === `cmd.exe,${transport}` || rule === `powershell.exe,${transport}`) ? name : null
    }))
    return [...new Set([...found.filter(name => trialBoxes.has(name)), ...owned.filter(name => name !== null)])].sort()
  }

  private async ini(...args: string[]) {
    return (await execute(this.iniExe, args, { windowsHide: true, timeout: 8000 })).stdout.trim()
  }

  async configure(box: string, working: string | null) {
    if (!trialBoxes.has(box) && !generatedBoxes.test(box)) throw new Error('拒绝配置第三方沙箱。')
    if ((await this.list()).includes(box) && (await this.processes(box)).length) throw new Error('沙箱内仍有进程，不改变目录映射。')
    const transport = join(this.root, 'bridge', box)
    const profileBase = join(this.root, 'isolated', box)
    const previousProfile = await this.ini('query', box, 'FileRootPath')
    if (working) {
      const disk = await statfs(this.root)
      if (disk.bavail * disk.bsize < 3 * 1024 ** 3) throw new Error('嘉立创沙箱卷剩余磁盘空间少于 3 GiB。')
    }
    await mkdir(transport, { recursive: true })
    const expectedTransport = `cmd.exe,${transport}`
    const allowed = (await this.ini('query', box, 'OpenFilePath')).split(/\r?\n/).filter(Boolean)
    const prefix = `lceda-pro.exe,${join(this.root, 'workspaces')}\\`
    if (allowed.some(value => value !== expectedTransport && value !== `powershell.exe,${transport}` && !value.startsWith(prefix))) throw new Error('已存在其他直通路径，拒绝接管沙箱。')
    await this.ini('set', box, 'Enabled', 'y')
    await this.ini('set', box, 'UseElectronDetection', 'n')
    await this.ini('set', box, 'AllowNetworkAccess', 'n')
    await this.ini('set', box, 'BlockNetworkFiles', 'y')
    // Free Sandboxie rules must not overlap: explicitly close peer workspaces and the checkpoint store.
    await this.ini('set', box, 'UseRuleSpecificity', 'n')
    const root = join(this.root, 'workspaces')
    const others = (await readdir(root, { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    })).filter(item => item.isDirectory()).map(item => join(root, item.name))
    const retained = (await this.ini('query', box, 'ClosedFilePath')).split(/\r?\n/).filter(rule => rule && !rule.startsWith(this.root + '\\'))
    const denied = [...new Set([...retained, join(this.root, 'resources.sqlite*'), join(this.root, 'opencode-token'), join(this.root, 'isolated'),
      ...others.map(directory => join(directory, 'project') === working ? join(directory, 'revisions') : directory)])]
    await this.ini('set', box, 'ClosedFilePath', denied[0]!)
    for (const directory of denied.slice(1)) await this.ini('append', box, 'ClosedFilePath', directory)
    await this.ini('set', box, 'OpenFilePath', expectedTransport)
    const sourceRule = `lceda-pro.exe,${transport}`
    const readable = (await this.ini('query', box, 'ReadFilePath')).split(/\r?\n/)
    if (!readable.includes(sourceRule)) await this.ini('append', box, 'ReadFilePath', sourceRule)
    if (working) {
      const rule = `lceda-pro.exe,${working}`
      if (!rule.startsWith(prefix) || resolve(working) !== working) throw new Error('无效的工作目录映射。')
      await this.ini('append', box, 'OpenFilePath', rule)
      // A lease gets its own application profile and overlay. Old virtual files cannot seed the next editor.
      const profile = join(profileBase, randomUUID())
      await this.ini('set', box, 'FileRootPath', profile)
      const rules = (await this.ini('query', box, 'OpenFilePath')).split(/\r?\n/)
      if (!rules.includes(expectedTransport) || !rules.includes(rule) ||
        (await this.ini('query', box, 'FileRootPath')).toLowerCase() !== profile.toLowerCase()) throw new Error('Sandboxie 工程映射或应用目录未生效。')
    } else if (dirname(previousProfile).toLowerCase() === profileBase.toLowerCase() &&
      /^[a-f0-9-]{36}$/i.test(basename(previousProfile))) {
      // This path is ours, and configure is reached only after the caller has reconciled the project.
      const state = await lstat(previousProfile).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      })
      if (state?.isDirectory() && !state.isSymbolicLink()) {
        await this.ini('set', box, 'FileRootPath', join(profileBase, 'idle'))
        await rm(previousProfile, { recursive: true })
      }
    }
  }

  async processes(box: string): Promise<BoxProcess[]> {
    if (!boxName.test(box)) throw new Error('无效的沙箱名称。')
    const { stdout } = await execute(this.startExe, [`/box:${box}`, '/silent', '/listpids'], { windowsHide: true, timeout: 8000 })
    const [count, ...ids] = stdout.trim().split(/\s+/).map(Number)
    if (count !== ids.length || ids.some(pid => !Number.isSafeInteger(pid) || pid <= 0)) throw new Error('无法核验沙箱进程清单。')
    return ids.length ? this.metrics.processes(ids) : []
  }

  async sample(): Promise<HostPressure> {
    const sample = this.metrics.sample()
    if (!Number.isFinite(sample.commitFree) || sample.commitFree <= 0 || !Number.isFinite(sample.cpu)) throw new Error('无法读取 Windows 资源指标。')
    return sample
  }

  private async launch(box: string, args: string[], timeout: number) {
    // Do not attach inherited pipes: the Electron child can keep them open after Start.exe exits.
    const child = spawn(this.startExe, [`/box:${box}`, '/silent', ...args], { windowsHide: true, stdio: 'ignore' })
    return new Promise<number | null>((ok, fail) => {
      const timer = setTimeout(() => { child.kill(); fail(new SandboxCliError('沙箱启动器未在时限内返回。')) }, timeout)
      child.once('error', error => { clearTimeout(timer); fail(error) })
      child.once('exit', code => { clearTimeout(timer); ok(code) })
    })
  }

  private async command<T>(box: string, args: string[], source?: string, timeout = 25_000): Promise<T> {
    const dir = join(this.root, 'bridge', box)
    const stem = join(dir, randomUUID())
    const script = `${stem}.cmd`, output = `${stem}.out`, code = `${stem}.js`
    const argv = args.map(arg => arg === '{source}' ? code : arg)
    if (source !== undefined) await writeFile(code, source, { flag: 'wx' })
    const quote = (arg: string) => {
      if (/["\r\n\0]/.test(arg)) throw new Error('Windows 嘉立创路由参数无效。')
      return `"${arg.replaceAll('%', '%%')}"`
    }
    await writeFile(script, [
      '@echo off', 'setlocal DisableDelayedExpansion', 'chcp 65001 >nul',
      `${[this.eda, ...argv].map(quote).join(' ')} > ${quote(output)} 2> ${quote(output + '.err')}`,
    ].join('\r\n') + '\r\n', { flag: 'wx' })
    try {
      // The GUI launcher can return early; a parseable JSON envelope completes this unique receipt.
      const deadline = Date.now() + timeout
      let launcherError: unknown
      const exit = await this.launch(box, ['/wait', join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'), '/d', '/c', script], Math.min(timeout, 16_000))
        .catch(error => { launcherError = error; return null })
      if (exit !== 0 && exit !== null && !existsSync(output)) throw new SandboxCliError('Sandboxie 拒绝启动 CLI 代理。')
      let envelope: { ok?: boolean; error?: { message?: string }; value: T } | undefined
      do {
        const raw = await readFile(output, 'utf8').catch(() => '')
        for (const line of raw.split(/\r?\n/)) {
          if (!line.trimStart().startsWith('{')) continue
          try { envelope = JSON.parse(line); break } catch { /* The receipt can still be in transit. */ }
        }
        if (!envelope) await delay(100)
      } while (!envelope && Date.now() < deadline)
      if (!envelope) {
        const stderr = (await readFile(output + '.err', 'utf8').catch(() => '')).trim().slice(0, 300)
        throw new SandboxCliError(`沙箱 ${args.slice(0, 2).join(' ')} 没有有效 CLI 回执。${stderr || (launcherError instanceof Error ? ' ' + launcherError.message : '')}`)
      }
      if (!envelope.ok) throw new SandboxCliError(envelope.error?.message ?? '沙箱内嘉立创 CLI 失败。')
      return envelope.value
    } finally {
      await Promise.all([script, output, output + '.err', code].map(file => unlink(file).catch(() => undefined)))
    }
  }

  private async waitEmpty(box: string, timeout = 8000) {
    const until = Date.now() + timeout
    do {
      if (!(await this.processes(box)).length) return
      await delay(250)
    } while (Date.now() < until)
    throw new Error('未确认沙箱进程退出。')
  }

  async start(box: string, manifest: string): Promise<EdaInstance> {
    if (!isAbsolute(manifest) || (await this.processes(box)).length) throw new Error('沙箱已有运行现场或工程路径无效。')
    // CLI bootstrap depends on WMIC on some Windows builds; start the editor directly.
    if (await this.launch(box, [this.eda], 9000) !== 0) throw new Error('无法启动沙箱里的嘉立创 EDA。')
    const deadline = Date.now() + 65_000
    let lastError = '未发现匹配的编辑器进程。'
    while (Date.now() < deadline) {
      const pids = (await this.processes(box)).filter(process => process.name.toLowerCase() === 'lceda-pro')
      const roots = pids.filter(row => !pids.some(candidate => candidate.pid === row.parent) && pids.some(child => child.parent === row.pid))
      if (roots.length === 1) {
        const remaining = deadline - Date.now()
        if (remaining < 1_000) break
        const doctor = await this.command<{ connected: boolean; versionMatch: boolean; resultChannel: boolean | null }>(
          box, ['doctor'], undefined, Math.min(remaining, 34_000),
        ).catch(error => { lastError = error instanceof Error ? error.message : String(error); return undefined })
        if (doctor) {
          // A bare editor may have no result channel to report yet. The owned,
          // offline project must prove its result channel by returning its UUID.
          if (doctor.connected === true && doctor.versionMatch === true && (doctor.resultChannel === true || doctor.resultChannel === null)) {
            return this.openBound(box, manifest, roots[0]!.pid)
          }
          lastError = `已连接=${doctor.connected}，版本匹配=${doctor.versionMatch}，结果通道=${doctor.resultChannel}。`
        }
      }
      await delay(500)
    }
    throw new Error(`独立嘉立创桥未就绪：${lastError}`)
  }

  private async openBound(box: string, manifest: string, ownerPid: number): Promise<EdaInstance> {
    const opened = await this.command<{ sessionId: string }>(box, ['open', '--path', manifest, '--mode', 'offline', '--headless'], undefined, 65_000)
    const session = (await this.command<EditorSession[]>(box, ['session', 'list'])).find(row => row.sessionId === opened.sessionId)
    if (!session || !this.matches(session, manifest)) throw new Error('嘉立创未返回本租约的离线工程。')
    const expectedProject = createHash('sha256').update(dirname(manifest)).digest('hex')
    let project = ''
    for (let attempt = 0; attempt < 5 && !project; attempt++) {
      if (attempt) await delay(500)
      project = await this.rawInvoke<string | null>(box, session.sessionId, `
 const current = await eda.dmt_Project.getCurrentProjectInfo();
 if (!current?.uuid) return null;
 if (current.uuid !== ${JSON.stringify(expectedProject)}) return current.uuid;
 if (!await eda.dmt_Project.waitForReady(current.uuid, 6000)) return null;
 return (await eda.dmt_Project.getCurrentProjectInfo())?.uuid ?? null;`, 12_000).then(value => value ?? '', () => '')
    }
    if (!project) throw new Error('无法核验嘉立创工程标识。')
    if (project !== expectedProject) throw new Error('嘉立创项目身份与固定工作目录不匹配。')
    const instance = { id: session.sessionId, pid: ownerPid, project, manifest }
    await this.verifySession(box, instance)
    return instance
  }

  private matches(session: EditorSession, manifest: string) {
    return session.status === 'alive' && session.origin === 'cli' && session.headless === true && session.mode === 'OFFLINE' &&
      session.path !== null && resolve(session.path).toLowerCase() === manifest.toLowerCase()
  }

  async verify(box: string, instance: EdaInstance) {
    const processes = await this.processes(box)
    if (!processes.some(row => row.pid === instance.pid && row.name.toLowerCase() === 'lceda-pro')) throw new SandboxCliError('本租约的嘉立创进程已退出。')
  }

  private async verifySession(box: string, instance: EdaInstance) {
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.verify(box, instance)
      const sessions = await this.command<EditorSession[]>(box, ['session', 'list'])
      const session = sessions.find(row => row.sessionId === instance.id)
      if (sessions.some(row => row.status === 'alive' && row.path && row.sessionId !== instance.id)) {
        throw new SandboxCliError('沙箱中出现租约以外的活动工程。')
      }
      if (session && this.matches(session, instance.manifest)) return
      if (session?.status === 'closed' || (session?.status === 'alive' && session.path)) {
        throw new SandboxCliError(`嘉立创会话与租约不一致（${session.status}、${session.mode}）。`)
      }
      if (attempt < 2) await delay(500)
    }
    throw new SandboxCliError('嘉立创会话未出现在桥接清单，未派发写入。')
  }

  private rawInvoke<T>(box: string, session: string, source: string, timeout: number) {
    return this.command<T>(box, ['invoke', '--session', session, '--code-file', '{source}', '--timeout', String(timeout)], source, timeout + 5000)
  }

  invoke<T>(box: string, instance: EdaInstance, source: string, timeout = 45_000) {
    const guarded = `if ((await eda.dmt_Project.getCurrentProjectInfo())?.uuid !== ${JSON.stringify(instance.project)}) throw Error('嘉立创工程身份已变化。');\n${source}`
    return this.rawInvoke<T>(box, instance.id, guarded, timeout)
  }

  async clean(box: string, instance: EdaInstance) {
    const dirty = await this.invoke<boolean>(box, instance, dirtyTabs)
    if (dirty !== false) throw new Error('嘉立创还有未保存的编辑，保留恢复现场。')
  }

  async stop(box: string, instance: EdaInstance) {
    await this.closeProject(box, instance)
    const remaining = (await this.command<EditorSession[]>(box, ['session', 'list'])).filter(session => session.status === 'alive')
    for (const session of remaining) {
      // The blank launcher is never routed to a conversation. It cannot have a leased project's drafts.
      if (session.path || session.origin !== 'user' || session.headless) throw new Error('沙箱中出现非租约的编辑器，保留现场。')
    }
    await this.command(box, ['stop']).catch(async error => {
      if ((await this.processes(box)).some(row => row.name.toLowerCase() === 'lceda-pro')) throw error
    })
    // Only after every live editor was confirmed clean, close the disposable box's remaining helpers.
    const processes = await this.processes(box)
    if (processes.length && await this.launch(box, ['/terminate'], 8000) !== 0) throw new Error('无法释放已退出 EDA 的沙箱。')
    await this.waitEmpty(box)
  }

  private async closeProject(box: string, instance: EdaInstance) {
    await this.verifySession(box, instance)
    await this.clean(box, instance)
    const closed = await this.command<{ status: string }>(box, ['session', 'close', '--session', instance.id, '--destroy'])
    if (closed.status !== 'closed') throw new Error('嘉立创未确认关闭项目。')
  }

  async reopen(box: string, instance: EdaInstance) {
    await this.closeProject(box, instance)
    const reopened = await this.openBound(box, instance.manifest, instance.pid)
    if (reopened.id === instance.id || reopened.project !== instance.project) throw new Error('未取得独立工程重开回执。')
    return reopened
  }

  async recycleExited(box: string) {
    const processes = await this.processes(box)
    const unknown = processes.filter(row => !/^(Sandboxie[A-Za-z]+|ImeWatchdog)$/i.test(row.name))
    if (unknown.length && !await this.areCacheProbes(unknown)) {
      throw new Error('无法确认旧沙箱只剩已知辅助进程。')
    }
    if (processes.length && await this.launch(box, ['/terminate'], 8000) !== 0) throw new Error('无法清理沙箱辅助进程。')
    await this.waitEmpty(box)
  }

  private async areCacheProbes(processes: BoxProcess[]) {
    // JLCEDA 4.1 may leave its read-only cache-size probes after the editor is gone.
    // Match the entire command, not the executable name or a cache-related substring.
    if (processes.some(row => !/^(cmd|powershell)$/i.test(row.name))) return false
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const ids = processes.map(row => row.pid)
    const { stdout } = await execute(shell, ['-NoProfile', '-NonInteractive', '-Command',
      `$p = @(Get-CimInstance Win32_Process | Where-Object ProcessId -in ${ids.join(',')} | Select-Object ProcessId,CommandLine); ConvertTo-Json -InputObject $p -Compress`],
    { windowsHide: true, timeout: 10_000 })
    const current = JSON.parse(stdout) as { ProcessId: number; CommandLine: string }[]
    const cacheRoot = join(process.env.LOCALAPPDATA ?? '', 'LCEDA-Pro')
    const expected = ['cache.x64.3', 'cache.model.2', 'updater'].map((folder, index) =>
      `$s${index}=(Get-ChildItem -Path '${join(cacheRoot, folder)}' -Recurse -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum`).join('; ')
      + '; Write-Output ($s0,$s1,$s2)'
    return current.every(row => {
      const proc = processes.find(item => item.pid === row.ProcessId)
      const match = (row.CommandLine ?? '').match(proc?.name.toLowerCase() === 'cmd'
        ? /^(?:"?[^"\r\n]*\\)?cmd\.exe"? \/d \/s \/c "powershell\s+-command "(.*)""$/i
        : /^powershell\s+-command "(.*)"$/i)
      return !!match && match[1]!.toLowerCase() === expected.toLowerCase()
    })
  }
}
