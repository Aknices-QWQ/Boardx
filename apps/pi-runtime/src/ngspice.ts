import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Type, type Static } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { getSchematicSimulationNetlist } from './easyeda-schematic.js'

const MAX_NETLIST_LENGTH = 1_000_000
const MAX_OUTPUT_LENGTH = 24_000
const SIMULATION_TIMEOUT_MS = 120_000

const simulationParameters = Type.Object({
  target: Type.Object({ projectUuid: Type.String({ minLength: 1, maxLength: 120 }), sheetId: Type.String({ minLength: 1, maxLength: 120 }) }),
  baseNetlistHash: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
  candidateNetlist: Type.Optional(Type.String({ maxLength: MAX_NETLIST_LENGTH })),
})

type SimulationInput = Static<typeof simulationParameters>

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
  if (!/^\s*\.end\s*$/im.test(netlist)) throw new Error('仿真网表缺少 .end 结束指令。')

  for (const [index, line] of netlist.split(/\r?\n/).entries()) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('*')) continue
    const command = trimmed.replace(/^\./, '').split(/\s+/, 1)[0].toLowerCase()
    if (['shell', 'source', 'exec', 'system', 'cd', 'setenv', 'load'].includes(command) || trimmed.startsWith('!')) {
      throw new Error(`仿真网表第 ${index + 1} 行包含不允许的命令“${command}”。`)
    }
    if (['write', 'wrdata', 'hardcopy', 'plot', 'gnuplot'].includes(command)) {
      const outputPath = trimmed.split(/\s+/)[1]?.replace(/^['"]|['"]$/g, '')
      if (!outputPath || !/^[\w.-]+$/i.test(outputPath) || outputPath === '.' || outputPath === '..') {
        throw new Error(`仿真网表第 ${index + 1} 行的输出文件必须是临时工作目录中的简单文件名。`)
      }
    }
  }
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
    const child = spawn(executable, ['-b', '-o', logPath, netlistPath], {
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

function hasSimulationError(output: string) {
  return /(?:fatal error|error on line|no circuit loaded|no analysis found|aborting simulation|can't open file)/i.test(output)
}

function resultToolResponse(result: Record<string, unknown>, isError: boolean) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
    details: result,
    isError,
  }
}

async function simulate(input: SimulationInput, signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('仿真请求已取消。')
  const exported = await getSchematicSimulationNetlist(input.target)
  if (input.candidateNetlist && input.baseNetlistHash !== exported.netlistHash) {
    throw new Error('原理图仿真网表已变化。请重新读取仿真网表，再生成候选版本。')
  }
  const netlist = input.candidateNetlist ?? exported.netlist
  validateNetlist(netlist)

  const executable = bundledNgspicePath()
  const workingDirectory = await mkdtemp(join(tmpdir(), 'boardx-ngspice-'))
  const netlistPath = join(workingDirectory, 'simulation.cir')
  const logPath = join(workingDirectory, 'simulation.log')
  try {
    await writeFile(netlistPath, netlist, 'utf8')
    const processResult = await runNgspice(executable, netlistPath, logPath, workingDirectory, signal)
    const log = await readFile(logPath, 'utf8').catch(() => '')
    const output = [processResult.output, log].filter(Boolean).join('\n').trim()
    const hasAnalysisOutput = /doing analysis|no\. of data rows/i.test(output)
    const failed = processResult.exitCode !== 0 || processResult.timedOut || signal?.aborted === true || hasSimulationError(output) || !hasAnalysisOutput
    return {
      status: failed ? 'failed' : 'completed',
      engine: 'ngspice 47',
      projectName: exported.projectName,
      sheetName: exported.sheetName,
      netlistHash: exported.netlistHash,
      candidateNetlist: Boolean(input.candidateNetlist),
      exitCode: processResult.exitCode,
      timedOut: processResult.timedOut,
      cancelled: signal?.aborted === true,
      error: hasAnalysisOutput ? undefined : 'ngspice 没有返回已执行分析的数据。',
      output: output.slice(0, MAX_OUTPUT_LENGTH),
    }
  } finally {
    await rm(workingDirectory, { recursive: true, force: true }).catch(() => undefined)
  }
}

export function createNgspiceTool(): ToolDefinition<typeof simulationParameters> {
  return {
    name: 'ngspice_simulate',
    label: 'ngspice simulation',
    description: 'Export the current Boardx schematic as an ngspice netlist and run it with the engine bundled with Boardx. For a candidate, first read the simulation netlist with schematic_operations and pass its hash with the candidate text. Candidate runs do not edit the schematic.',
    promptSnippet: 'Use ngspice_simulate only when simulation is warranted. First read the target schematic context and its Ngspice simulation netlist. Mature circuits copied unchanged from datasheets or trusted sources can skip simulation. For a requested improvement without a mature reference, iterate candidate netlists through ngspice_simulate, compare actual results with the user goals, and submit any selected schematic edit through schematic_operations Review.',
    parameters: simulationParameters,
    execute: async (_toolCallId, input, signal) => {
      try {
        const result = await simulate(input, signal)
        return resultToolResponse(result, result.status !== 'completed')
      } catch (error) {
        return resultToolResponse({ status: 'failed', error: error instanceof Error ? error.message : 'ngspice 仿真失败。' }, true)
      }
    },
  }
}
