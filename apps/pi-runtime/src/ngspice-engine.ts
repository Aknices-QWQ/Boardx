// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { spawn } from 'node:child_process'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkCards } from './spice-models.js'

export const MAX_NETLIST_LENGTH = 1_000_000
const MAX_OUTPUT_LENGTH = 24_000
const SIMULATION_TIMEOUT_MS = 120_000

type ProcessResult = {
  exitCode: number | null
  timedOut: boolean
  output: string
}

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

function runNgspice(executable: string, netlistPath: string, logPath: string, workingDirectory: string, signal?: AbortSignal) {
  return new Promise<ProcessResult>((resolveResult, reject) => {
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutLength = 0
    let stderrLength = 0
    let timedOut = false
    signal?.throwIfAborted()
    const child = spawn(executable, ['-n', '-b', '-o', logPath, netlistPath], {
      cwd: workingDirectory,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timeout = setTimeout(() => {
      timedOut = true
      child.kill()
    }, SIMULATION_TIMEOUT_MS)
    const cancel = () => child.kill()
    signal?.addEventListener('abort', cancel, { once: true })
    child.stdout.on('data', (chunk: Buffer) => { stdoutLength = captureOutput(stdout, chunk, stdoutLength) })
    child.stderr.on('data', (chunk: Buffer) => { stderrLength = captureOutput(stderr, chunk, stderrLength) })
    child.once('error', (error) => {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', cancel)
      reject(error)
    })
    child.once('close', (exitCode) => {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', cancel)
      const output = Buffer.concat([...stdout, ...stderr]).toString('utf8')
      resolveResult({ exitCode, timedOut, output })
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
    const diagnostic = output.match(/^.*(?:fatal error|error[: ]|no circuit loaded|no analysis found|aborting simulation|simulation\(s\) aborted|can't open file|timestep too small|measure.*failed|unrecognized parameter|unknown parameter|singular matrix).*$/im)?.[0]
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

