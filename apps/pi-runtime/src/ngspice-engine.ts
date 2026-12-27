// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { spawn } from 'node:child_process'
import { mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkCards } from './spice-models.js'
import { containSimulationProcess } from './simulation-process.js'

export const MAX_NETLIST_LENGTH = 1_000_000
const MAX_OUTPUT_LENGTH = 24_000
const SIMULATION_TIMEOUT_MS = 120_000

type ProcessResult = {
  exitCode: number | null
  timedOut: boolean
  outputTooLarge: boolean
  containmentError?: string
  peakCommitBytes?: number
  output: string
}

export const MAX_WAVEFORM_BYTES = 32 * 1024 * 1024
export const MAX_EXPERIMENT_WAVEFORM_BYTES = 64 * 1024 * 1024

function bundledNgspicePath() {
  const configuredPath = process.env.BOARDX_NGSPICE_PATH?.trim()
  if (configuredPath) return configuredPath
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  return resolve(projectRoot, 'src-tauri/resources/ngspice/Spice64/bin/ngspice_con.exe')
}

function validateNetlist(netlist: string) {
  if (!netlist.trim()) throw new Error('仿真网表为空。')
  if (netlist.length > MAX_NETLIST_LENGTH) throw new Error('仿真网表超过 1 MB 上限。')
  if (!/\n\s*\.end\s*$/i.test(netlist)) throw new Error('仿真网表缺少 .end 结束指令。')
  checkCards(netlist)
}

function captureOutput(chunks: Buffer[], chunk: Buffer, currentLength: number) {
  if (currentLength >= MAX_OUTPUT_LENGTH) return currentLength
  const captured = chunk.subarray(0, MAX_OUTPUT_LENGTH - currentLength)
  chunks.push(captured)
  return currentLength + captured.length
}

function runNgspice(executable: string, netlistPath: string, logPath: string, workingDirectory: string, signal?: AbortSignal,
  { rawPath, outputPaths }: { rawPath?: string; outputPaths?: string[] } = {}) {
  return new Promise<ProcessResult>((resolveResult, reject) => {
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutLength = 0
    let stderrLength = 0
    let timedOut = false
    let outputTooLarge = false
    let checking = false
    let release: (() => number | undefined) | undefined
    let containmentError: string | undefined
    signal?.throwIfAborted()
    const child = spawn(executable, ['-n', '-b', '-o', logPath, ...(rawPath ? ['-r', rawPath] : []), netlistPath], {
      cwd: workingDirectory,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(outputPaths && { env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: workingDirectory, TMP: workingDirectory,
        HOME: workingDirectory, USERPROFILE: workingDirectory, LC_ALL: 'C', OMP_NUM_THREADS: '1' } }),
    })
    if (outputPaths && child.pid) {
      try { release = containSimulationProcess(child.pid) }
      catch (error) {
        containmentError = error instanceof Error ? error.message : String(error)
        child.kill()
      }
    }
    const timeout = setTimeout(() => {
      timedOut = true
      child.kill()
    }, SIMULATION_TIMEOUT_MS)
    const cancel = () => child.kill()
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    const monitor = outputPaths && setInterval(async () => {
      if (checking) return
      checking = true
      try {
        const checks = await Promise.allSettled([stat(logPath), ...outputPaths.map(path => stat(path))])
        const total = checks.slice(1).reduce((bytes, entry) => bytes + (entry.status === 'fulfilled' ? entry.value.size : 0), 0)
        outputTooLarge ||= total > MAX_EXPERIMENT_WAVEFORM_BYTES ||
          checks.some((entry, index) => entry.status === 'fulfilled' && entry.value.size > (index ? MAX_WAVEFORM_BYTES : 4_000_000))
        if (outputTooLarge) child.kill()
      } finally { checking = false }
    }, 100)
    const cleanup = () => {
      clearTimeout(timeout)
      if (monitor) clearInterval(monitor)
      signal?.removeEventListener('abort', cancel)
      const peak = release?.()
      release = undefined
      return peak
    }
    child.stdout.on('data', (chunk: Buffer) => { stdoutLength = captureOutput(stdout, chunk, stdoutLength) })
    child.stderr.on('data', (chunk: Buffer) => { stderrLength = captureOutput(stderr, chunk, stderrLength) })
    child.once('error', (error) => {
      cleanup()
      reject(error)
    })
    child.once('close', (exitCode) => {
      const peakCommitBytes = cleanup()
      const output = Buffer.concat([...stdout, ...stderr]).toString('utf8')
      resolveResult({ exitCode, timedOut, outputTooLarge, containmentError, peakCommitBytes, output })
    })
  })
}

function readMetrics(netlist: string, output: string) {
  const metrics: Record<string, number> = Object.create(null)
  const expected = Array.from(netlist.matchAll(/^\s*\.meas(?:ure)?\s+\S+\s+(\S+)/gim), m => m[1].toLowerCase())
  let op = false
  for (const line of output.split(/\r?\n/)) {
    if (/^\s*Node\s+Voltage\s*$/i.test(line) && /^\s*\.op\s*$/im.test(netlist) && !/^\s*\.(?:tran|dc|ac)\b/im.test(netlist)) op = true
    if (!line.trim()) op = false
    const pair = op ? /^\s*(\S+)\s+([-+.\de]+)\s*$/i.exec(line) : /^\s*(\S+)\s*=\s*([-+.\de]+)(?:\s|$)/i.exec(line)
    if (!pair || !Number.isFinite(Number(pair[2]))) continue
    const key = pair[1].toLowerCase()
    if (op || expected.includes(key)) metrics[op ? `v(${key})` : key] = Number(pair[2])
  }
  return { metrics, missing: expected.filter(name => !Object.hasOwn(metrics, name)) }
}

async function readLog(path: string) {
  const file = await open(path, 'r')
  try {
    const size = (await file.stat()).size
    if (size > 4_000_000) throw new Error('仿真日志过大，请用 .meas 缩小输出。')
    return await file.readFile('utf8')
  } finally { await file.close() }
}

const diagnosticPattern = /^.*(?:fatal error|error[: ]|no circuit loaded|no analysis found|aborting simulation|simulation\(s\) aborted|can't open file|timestep too small|measure.*failed|unrecognized parameter|unknown parameter|singular matrix).*$/im

export function validateWaveformDeck(netlist: string) {
  validateNetlist(netlist)
  const cards = netlist.split(/\r?\n/).slice(1).map(line => line.trim()).filter(line => line && !line.startsWith('*'))
  const analysis = cards.filter(card => /^\.(?:op|ac|tran|dc)\b/i.test(card))
  if (analysis.length !== 1) throw new Error('每组仿真必须恰有一个 .op、.dc、.ac 或 .tran 分析。')
  for (const [index, card] of cards.entries()) {
    if (!/^(?:\.(?:op|ac|dc|tran|ic|nodeset|temp|save|param|func|model|subckt|ends|global|end)(?:\s|$)|(?:[vrcliefghbdqjmswx]\S*\s|\+))/i.test(card) ||
      /(?:\b(?:file|tablefile|external)\b|["`\\])/i.test(card) || /^\.end\b/i.test(card) && index !== cards.length - 1) {
      throw new Error('波形模式只接受独立声明式网表；不能使用 .measure、外部模型依赖或控制脚本。')
    }
    const passive = /^[rcl]\S*\s+\S+\s+\S+\s+([+-]?(?:\d|\.)\S*)/i.exec(card)?.[1]
    if (passive && (passive.endsWith('M') || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+|meg|mil|[tgkmunpf])?$/i.test(passive))) {
      throw new Error('R/C/L 字面值请使用 SI 数字或合法 SPICE 后缀；兆用 Meg，毫用小写 m。')
    }
  }
}

// Only this fixed control command is injected, after validation. In the Windows
// bundle the system spinit defaults to ASCII, even when -n is passed.
export async function simulateWaveform(netlist: string, directory: string, signal: AbortSignal): Promise<{
  durationMs: number; exitCode: number | null; error?: string; diagnostic?: string; peakCommitBytes?: number
}> {
  signal.throwIfAborted()
  validateWaveformDeck(netlist)
  const actualDeck = netlist.trimEnd().replace(/^\s*\.end\s*$/im, '.control\nset filetype=binary\n.endc\n.end')
  const deckPath = join(directory, 'input.cir')
  const logPath = join(directory, 'engine.log')
  const rawPath = join(directory, 'waveform.raw')
  await writeFile(deckPath, actualDeck, { encoding: 'utf8', flag: 'wx' })
  const started = performance.now()
  const processResult = await runNgspice(bundledNgspicePath(), deckPath, logPath, directory, signal, { rawPath, outputPaths: [rawPath] })
  const result = { durationMs: Math.round(performance.now() - started), exitCode: processResult.exitCode, peakCommitBytes: processResult.peakCommitBytes }
  if (signal.aborted) return { ...result, error: '仿真已取消。' }
  if (processResult.containmentError) return { ...result, error: processResult.containmentError }
  if (processResult.timedOut) return { ...result, error: '仿真超时。' }
  const rawBytes = (await stat(rawPath).catch(() => null))?.size ?? 0
  if (processResult.outputTooLarge || rawBytes > MAX_WAVEFORM_BYTES) {
    return { ...result, error: '波形或日志超出大小限制，请限制 .save 信号和分析区间。' }
  }
  const log = await readLog(logPath).catch(error => error.code === 'ENOENT' ? '' : Promise.reject(error))
  const output = `${processResult.output}\n${log}`
  const error = output.match(diagnosticPattern)?.[0]?.trim() || (processResult.exitCode !== 0 ? `ngspice 退出码 ${processResult.exitCode}` :
    !/no\. of data rows\s*:\s*[1-9]/i.test(output) ? '没有有效仿真数据。' : undefined)
  return { ...result, diagnostic: output.trim().slice(-1500), error }
}

export function validateGroupedOperatingPointDeck(netlist: string) {
  validateWaveformDeck(netlist)
  if (!/^\s*\.op\s*$/im.test(netlist) || /^\s*\.(?:ac|dc|tran)\b/im.test(netlist)) {
    throw new Error('共享引擎批执行仅支持 OP；其他分析请使用默认的逐候选隔离执行。')
  }
  if (/^\s*\.temp\b/im.test(netlist)) throw new Error('有显式温度工况的实验须使用隔离执行，避免继承上一候选的引擎温度。')
}

// Never interpolate model-supplied commands or paths into ngspice control
// language. The numeric indices select separately validated input files.
export async function simulateOperatingPointGroup(directory: string, entries: { index: number; deck: string }[], signal: AbortSignal) {
  signal.throwIfAborted()
  const lines = ['Boardx grouped OP driver', 'Vbootstrap unused 0 0', '.control', 'set filetype=binary']
  const paths: string[] = []
  for (const { index, deck } of entries) {
    if (!Number.isInteger(index) || index < 0 || index > 11) throw new Error('仿真候选编号无效。')
    validateGroupedOperatingPointDeck(deck)
    const name = `case-${index}`
    await writeFile(join(directory, name, 'input.cir'), deck, { encoding: 'utf8', flag: 'wx' })
    paths.push(join(directory, name, 'waveform.raw'))
    lines.push(`echo BOARDX_CASE_${index}`, `source ${name}/input.cir`, 'op', `write ${name}/waveform.raw`, 'destroy $curplot', 'remcirc')
  }
  lines.push('echo BOARDX_GROUP_END', 'quit', '.endc', '.end')
  const driver = join(directory, 'batch.cir')
  const logPath = join(directory, 'batch.log')
  await writeFile(driver, lines.join('\n') + '\n', { encoding: 'utf8', flag: 'wx' })
  const start = performance.now()
  const result = await runNgspice(bundledNgspicePath(), driver, logPath, directory, signal, { outputPaths: paths })
  const rawSizes = await Promise.all(paths.map(async path => (await stat(path).catch(() => undefined))?.size ?? 0))
  const overBudget = result.outputTooLarge || rawSizes.reduce((sum, size) => sum + size, 0) > MAX_EXPERIMENT_WAVEFORM_BYTES
  const text = await readLog(logPath).catch(error => error.code === 'ENOENT' ? '' : Promise.reject(error))
  const markers = Array.from(text.matchAll(/^BOARDX_(?:CASE_(\d+)|GROUP_END)\s*$/gm))
  const cases = new Map<number, { log: string; error?: string }>()
  for (const [i, marker] of markers.entries()) {
    const next = markers[i + 1]
    if (!marker[1] || !next) break
    const log = text.slice(marker.index + marker[0].length, next.index).trim()
    const diagnostic = log.match(diagnosticPattern)?.[0]?.trim()
    cases.set(Number(marker[1]), { log, error: diagnostic || (!/no\. of data rows\s*:\s*[1-9]/i.test(log) ? '该候选没有有效求解数据。' : undefined) })
  }
  const error = result.containmentError || (signal.aborted ? '共享引擎批执行已取消。' : overBudget ? '共享引擎批执行输出过大。' :
    result.timedOut ? '共享引擎批执行超时。' : result.exitCode !== 0 || !/^BOARDX_GROUP_END\s*$/m.test(text) ? '共享引擎未正常执行到批次终点。' : undefined)
  return { cases, exitCode: result.exitCode, peakCommitBytes: result.peakCommitBytes, elapsedMs: Math.round(performance.now() - start), error }
}

export async function simulate(netlist: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  validateNetlist(netlist)

  const executable = bundledNgspicePath()
  const workingDirectory = await mkdtemp(join(tmpdir(), 'boardx-ngspice-'))
  const netlistPath = join(workingDirectory, 'simulation.cir')
  const logPath = join(workingDirectory, 'simulation.log')
  try {
    await writeFile(netlistPath, netlist, 'utf8')
    const processResult = await runNgspice(executable, netlistPath, logPath, workingDirectory, signal)
    const log = await readLog(logPath)
    const output = [processResult.output, log].filter(Boolean).join('\n').trim()
    const { metrics, missing } = readMetrics(netlist, output)
    const diagnostic = output.match(diagnosticPattern)?.[0]
    const error = signal?.aborted ? '仿真已取消。' : processResult.timedOut ? '仿真超时。' : diagnostic?.trim() ||
      (processResult.exitCode !== 0 ? `ngspice 退出码 ${processResult.exitCode}` :
        !/no\. of data rows\s*:\s*[1-9]/i.test(output) ? '没有有效仿真数据。' :
          missing.length ? `缺少测量结果：${missing.join(', ')}` : undefined)
    return {
      status: error ? 'failed' : 'completed',
      engine: 'ngspice 47',
      metrics: error ? {} : metrics,
      exitCode: processResult.exitCode,
      timedOut: processResult.timedOut,
      cancelled: signal?.aborted === true,
      error,
      truncated: output.length > MAX_OUTPUT_LENGTH,
      output: output.slice(0, MAX_OUTPUT_LENGTH),
    }
  } finally {
    await rm(workingDirectory, { recursive: true, force: true }).catch(() => undefined)
  }
}

