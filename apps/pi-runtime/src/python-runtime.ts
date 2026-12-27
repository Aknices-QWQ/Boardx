// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Type } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

const runtimeDirName = 'python'
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const defaultBundledPython = resolve(projectRoot, 'src-tauri/resources/python/python.exe')
const MAX_OUTPUT_LENGTH = 24_000
const MAX_FILE_RESULTS = 60
const DEFAULT_TIMEOUT_MS = 60_000
const MAX_TIMEOUT_MS = 120_000

export type PythonRuntimeConfig = {
  pythonPath?: string
  runtimeDir?: string
  runnerPath?: string
}

export type PythonRunMode = 'code' | 'script'

export type PythonRunRequest = {
  mode: PythonRunMode
  code?: string
  scriptPath?: string
  args?: string[]
  cwd?: string
  timeoutMs?: number
}

export type PythonFileEntry = {
  path: string
  size: number
  modifiedAt: number
}

export type PythonRunResult = {
  status: 'completed' | 'failed' | 'timeout' | 'unavailable'
  mode?: PythonRunMode
  script?: string
  exitCode: number | null
  timedOut: boolean
  stdout: string
  stderr: string
  outputTruncated?: boolean
  files: PythonFileEntry[]
  error?: string
}

const parameters = Type.Object({
  mode: Type.Optional(Type.Union([Type.Literal('code'), Type.Literal('script')], {
    description: 'code 运行内联 Python 代码；script 运行工作区内已有脚本文件。',
  })),
  code: Type.Optional(Type.String({ maxLength: 200_000, description: 'mode=code 时的 Python 源码。' })),
  scriptPath: Type.Optional(Type.String({ maxLength: 1000, description: 'mode=script 时工作区内的脚本路径，可相对工作区。' })),
  args: Type.Optional(Type.Array(Type.String({ maxLength: 2000 }), { maxItems: 64, description: '传给脚本 sys.argv[1:] 的参数。' })),
  cwd: Type.Optional(Type.String({ maxLength: 1000, description: '相对于工作区的运行目录，默认工作区根目录。' })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: MAX_TIMEOUT_MS, description: '超时毫秒数，默认 60000。' })),
})

export function resolveBundledPythonPath(runtimeDir?: string) {
  const configured = runtimeDir ?? (process.env.BOARDX_PYTHON_RUNTIME_DIR?.trim() || undefined)
  return configured ? join(resolve(configured), 'python.exe') : defaultBundledPython
}

export function resolveBundledRuntimeDir(runtimeDir?: string) {
  const configured = runtimeDir ?? (process.env.BOARDX_PYTHON_RUNTIME_DIR?.trim() || undefined)
  return configured ? resolve(configured) : resolve(projectRoot, 'src-tauri/resources/python')
}

export function pythonRunnerScript() {
  return [
    'import json, os, sys, traceback',
    'payload_path = sys.argv[1]',
    'with open(payload_path, "r", encoding="utf-8") as handle:',
    '    payload = json.load(handle)',
    'mode = payload["mode"]',
    'script_dir = os.path.dirname(os.path.abspath(payload["file"]))',
    'for entry in (os.getcwd(), script_dir):',
    '    if entry and entry not in sys.path:',
    '        sys.path.insert(0, entry)',
    'sys.argv = payload["argv"]',
    'try:',
    '    if mode == "code":',
    '        source = payload["source"]',
    '        code = compile(source, "<boardx_python>", "exec")',
    '        namespace = {"__name__": "__main__", "__file__": payload["file"], "__builtins__": __builtins__}',
    '    else:',
    '        filename = payload["file"]',
    '        code = compile(open(filename, "rb").read(), filename, "exec")',
    '        namespace = {"__name__": "__main__", "__file__": filename, "__builtins__": __builtins__}',
    '    exec(code, namespace)',
    'except SystemExit as exc:',
    '    code = exc.code',
    '    if code is None:',
    '        sys.exit(0)',
    '    if isinstance(code, int):',
    '        sys.exit(code)',
    '    sys.stderr.write(str(code) + "\\n")',
    '    sys.exit(1)',
    'except BaseException:',
    '    traceback.print_exc()',
    '    sys.exit(1)',
  ].join('\n')
}

function isWithin(root: string, target: string) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

async function pathExists(target: string) {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

async function resolveWorkspaceDirectory(root: string, requested?: string) {
  const resolvedRoot = await realpath(root)
  const candidate = requested ? resolve(resolvedRoot, requested) : resolvedRoot
  let realCandidate: string
  try {
    realCandidate = await realpath(candidate)
  } catch {
    throw new Error('运行目录不存在。')
  }
  const info = await stat(realCandidate)
  if (!info.isDirectory()) throw new Error('运行目录不是文件夹。')
  if (!isWithin(resolvedRoot, realCandidate)) throw new Error('运行目录必须位于当前项目工作区内。')
  return { resolvedRoot, cwd: realCandidate }
}

function system32Path(name: string) {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  return join(root, 'System32', name)
}

async function runProtectedWritable(target: string, operation: 'lock' | 'unlock') {
  if (process.platform !== 'win32') return
  const identity = process.env.USERDOMAIN && process.env.USERNAME
    ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
    : process.env.USERNAME
  if (!identity) {
    if (operation === 'lock') throw new Error('无法识别当前 Windows 用户，不能设置内置 Python 运行时只读保护。')
    return
  }
  // Windows 上如果拒绝当前用户读取/执行 python.exe 或 python314.dll 会导致进程无法启动；
  // 因此只在运行时根目录设置可继承的拒绝写入/追加/删除/改权限 ACE，阻止脚本修改、删除、重命名或新增运行时文件和库文件。
  // 不在 exe/dll/zip 或数千个库文件上单独设置 ACE，避免加载器读失败、MAX_PATH 与耗时问题。
  if (operation === 'lock') {
    await runIcacls([target, '/deny', `${identity}:(OI)(CI)(WD,AD,WEA,WA,DE,DC,WDAC)`])
    return
  }
  await runIcacls([target, '/remove:d', identity]).catch(() => undefined)
}

async function runIcacls(args: string[]) {
  await new Promise<void>((resolveCommand, reject) => {
    const child = spawn(system32Path('icacls.exe'), args, { windowsHide: true, stdio: 'ignore' })
    child.on('error', reject)
    child.on('exit', code => code === 0 ? resolveCommand() : reject(new Error(`icacls 失败 (${code})`)))
  })
}

/**
 * Windows 下临时移除当前用户对内置 Python 目录的写/删权限，避免脚本或子进程修改运行时与预装库。
 * 为保证安装目录可升级/卸载，运行前后会恢复原来的继承权限；脚本运行期间权限保持只读。
 */
let readOnlyRuntimeQueue: Promise<void> = Promise.resolve()

export function withReadOnlyRuntime<T>(runtimeDir: string, operation: () => Promise<T>): Promise<T> {
  const run = readOnlyRuntimeQueue.then(async () => {
    // 锁设置失败时不运行脚本，避免在运行时失去只读保护的情况下执行。
    await runProtectedWritable(runtimeDir, 'lock')
    try {
      return await operation()
    } finally {
      await runProtectedWritable(runtimeDir, 'unlock').catch(() => undefined)
    }
  })
  readOnlyRuntimeQueue = run.then(() => undefined, () => undefined)
  return run
}

function collectFiles(files: Map<string, { size: number; modifiedAt: number }>, path: string, size: number, modifiedAt: number) {
  const previous = files.get(path)
  if (!previous || previous.modifiedAt < modifiedAt) files.set(path, { size, modifiedAt })
}

async function snapshotWorkspaceFiles(root: string) {
  const files = new Map<string, { size: number; modifiedAt: number }>()
  const visit = async (dir: string) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.boardx') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await visit(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await stat(full)
        collectFiles(files, full, info.size, info.mtimeMs)
      } catch {
        // Ignore files disappearing during the run.
      }
    }
  }
  await visit(root)
  return files
}

function changedFiles(before: Map<string, { size: number; modifiedAt: number }>, after: Map<string, { size: number; modifiedAt: number }>, root: string) {
  const changes: PythonFileEntry[] = []
  for (const [path, info] of after) {
    const previous = before.get(path)
    if (!previous || previous.size !== info.size || previous.modifiedAt !== info.modifiedAt) {
      changes.push({ path: relative(root, path).replaceAll('\\', '/'), size: info.size, modifiedAt: info.modifiedAt })
    }
  }
  changes.sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path))
  return changes.slice(0, MAX_FILE_RESULTS)
}

function trimOutput(output: string) {
  if (output.length <= MAX_OUTPUT_LENGTH) return { output, truncated: false }
  return { output: `${output.slice(0, MAX_OUTPUT_LENGTH)}\n…（输出已截断）`, truncated: true }
}

function toTextResult(result: PythonRunResult) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
    details: result,
    isError: result.status !== 'completed',
  }
}

export function createPythonTool(workspace: string, config: PythonRuntimeConfig = {}): ToolDefinition<typeof parameters> {
  const pythonPath = config.pythonPath ?? resolveBundledPythonPath(config.runtimeDir)
  const runtimeDir = config.runtimeDir
    ? resolve(config.runtimeDir)
    : config.pythonPath
      ? dirname(resolve(config.pythonPath))
      : resolveBundledRuntimeDir()
  return {
    name: 'python_run',
    label: 'Python 运行',
    description: '使用 Boardx 随应用内置的 Python 运行时（离线可用，预装 numpy、scipy、matplotlib 和 boardx 官方库）运行内联代码或工作区脚本。脚本可读写文件、联网；内置运行时和已安装库为只读。返回 stdout、stderr、退出码和本次运行修改/生成的文件列表。matplotlib 建议使用 boardx.new_figure/save_figure（Agg 后端）。',
    promptSnippet: '需要 Python 计算、数据分析、绘图或运行项目脚本时使用 python_run。mode=code 传代码，mode=script 传工作区内脚本路径。用 boardx 官方库做常用电路计算/绘图，结果文件写入工作区。内置运行时只读，不得修改或安装库；报告结果前核对 exitCode 和文件。',
    parameters,
    executionMode: 'sequential',
    async execute(_toolCallId, input, signal, _update, context) {
      const mode: PythonRunMode = input.mode === 'script' ? 'script' : 'code'
      if (signal?.aborted) return toTextResult({ status: 'failed', mode, exitCode: null, timedOut: false, stdout: '', stderr: '', files: [], error: 'Python 运行已取消。' })
      if (!(await pathExists(pythonPath))) {
        return toTextResult({ status: 'unavailable', mode, exitCode: null, timedOut: false, stdout: '', stderr: '', files: [], error: `未找到内置 Python 运行时：${pythonPath}` })
      }
      const workspaceRoot = await realpath(workspace)
      let cwd: string
      try {
        cwd = (await resolveWorkspaceDirectory(workspaceRoot, input.cwd)).cwd
      } catch (error) {
        return toTextResult({ status: 'failed', mode, exitCode: null, timedOut: false, stdout: '', stderr: '', files: [], error: error instanceof Error ? error.message : String(error) })
      }
      if (mode === 'code' && (!input.code || !input.code.trim())) {
        return toTextResult({ status: 'failed', mode, exitCode: null, timedOut: false, stdout: '', stderr: '', files: [], error: 'mode=code 时需要非空 code。' })
      }
      if (mode === 'script') {
        if (!input.scriptPath || !input.scriptPath.trim()) {
          return toTextResult({ status: 'failed', mode, exitCode: null, timedOut: false, stdout: '', stderr: '', files: [], error: 'mode=script 时需要 scriptPath。' })
        }
      }
      let scriptTarget: string | undefined
      if (mode === 'script') {
        try {
          const candidate = resolve(workspaceRoot, input.scriptPath!)
          try {
            scriptTarget = await realpath(candidate)
          } catch {
            throw new Error('脚本文件不存在。')
          }
          if (!isWithin(workspaceRoot, scriptTarget)) throw new Error('脚本路径必须位于当前项目工作区内。')
          if (!(await stat(scriptTarget)).isFile()) throw new Error('脚本路径不是文件。')
        } catch (error) {
          return toTextResult({ status: 'failed', mode, exitCode: null, timedOut: false, stdout: '', stderr: '', files: [], error: error instanceof Error ? error.message : String(error) })
        }
      }
      const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
      const tempDir = await mkdtemp(join(tmpdir(), 'boardx-python-'))
      const payloadPath = join(tempDir, 'payload.json')
      const runnerPath = config.runnerPath ?? join(tempDir, 'runner.py')
      const inlineFile = join(cwd, `.boardx-python-${randomUUID().slice(0, 8)}.py`)
      const before = await snapshotWorkspaceFiles(workspaceRoot)
      try {
        if (config.runnerPath) {
          await readFile(runnerPath, 'utf8')
        } else {
          await writeFile(runnerPath, pythonRunnerScript(), 'utf8')
        }
        const file = mode === 'script' ? scriptTarget! : inlineFile
        if (mode === 'code') await writeFile(inlineFile, input.code!, 'utf8')
        const argv = [file, ...(input.args ?? [])]
        await writeFile(payloadPath, JSON.stringify({ mode, source: mode === 'code' ? input.code : undefined, file, argv }), 'utf8')
        const childEnv = { ...process.env }
        for (const key of ['PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'PYTHONUSERBASE']) delete childEnv[key]
        childEnv.PYTHONNOUSERSITE = '1'
        childEnv.PYTHONDONTWRITEBYTECODE = '1'
        childEnv.PYTHONIOENCODING = 'utf-8'
        childEnv.MPLBACKEND = 'Agg'
        childEnv.MPLCONFIGDIR = join(tempDir, 'mplconfig')
        await mkdir(childEnv.MPLCONFIGDIR, { recursive: true })
        const result = await withReadOnlyRuntime(runtimeDir, () => executePython(pythonPath, [runnerPath, payloadPath], tempDir, cwd, childEnv, timeoutMs, signal))
        await rm(inlineFile, { force: true }).catch(() => undefined)
        const after = await snapshotWorkspaceFiles(workspaceRoot)
        const files = changedFiles(before, after, workspaceRoot)
        const trimmedOut = trimOutput(result.stdout)
        const trimmedErr = trimOutput(result.stderr)
        const status: PythonRunResult['status'] = result.timedOut ? 'timeout' : result.exitCode === 0 ? 'completed' : 'failed'
        return toTextResult({
          status,
          mode,
          script: mode === 'script' ? relative(workspaceRoot, scriptTarget!).replaceAll('\\', '/') : undefined,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          stdout: trimmedOut.output,
          stderr: trimmedErr.output,
          ...(trimmedOut.truncated || trimmedErr.truncated ? { outputTruncated: true } : {}),
          files,
          ...(status === 'timeout' ? { error: `Python 运行超过 ${timeoutMs} ms 已终止。` } : {}),
        })
      } catch (error) {
        await rm(inlineFile, { force: true }).catch(() => undefined)
        return toTextResult({ status: 'failed', mode, exitCode: null, timedOut: false, stdout: '', stderr: '', files: [], error: error instanceof Error ? error.message : String(error) })
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
      }
    },
  }
}

export function executePython(
  pythonPath: string,
  args: string[],
  tempDir: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ exitCode: number | null; timedOut: boolean; stdout: string; stderr: string }> {
  return new Promise((resolveExecution) => {
    let child: ChildProcess | undefined
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let finished = false
    let terminating = false
    let killTimer: NodeJS.Timeout | undefined
    const finish = (exitCode: number | null) => {
      if (finished) return
      finished = true
      clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
      signal?.removeEventListener('abort', abort)
      resolveExecution({ exitCode, timedOut, stdout, stderr })
    }
    const terminate = () => {
      if (!child || terminating) return
      terminating = true
      if (process.platform === 'win32' && child.pid) {
        const killer = spawn(system32Path('taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        killer.on('error', () => { try { child?.kill() } catch { /* ignore */ } })
        killTimer = setTimeout(() => { try { child?.kill() } catch { /* ignore */ } }, 1500)
      } else {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }
      killTimer?.unref?.()
    }
    const abort = () => {
      if (finished) return
      stderr += `${stderr && !stderr.endsWith('\n') ? '\n' : ''}Python 运行已取消。\n`
      terminate()
    }
    const timeoutTimer = setTimeout(() => {
      timedOut = true
      terminate()
    }, timeoutMs)
    timeoutTimer.unref?.()
    try {
      child = spawn(pythonPath, ['-s', '-B', ...args], {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      stderr += error instanceof Error ? error.message : String(error)
      finish(null)
      return
    }
    child.stdout?.on('data', chunk => { if (stdout.length < MAX_OUTPUT_LENGTH * 4) stdout += chunk.toString('utf8') })
    child.stderr?.on('data', chunk => { if (stderr.length < MAX_OUTPUT_LENGTH * 4) stderr += chunk.toString('utf8') })
    child.on('error', error => {
      stderr += error instanceof Error ? error.message : String(error)
      finish(null)
    })
    child.on('close', code => finish(code))
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}
