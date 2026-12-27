// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createPythonTool, resolveBundledPythonPath, resolveBundledRuntimeDir } from './python-runtime.js'

async function invoke(tool: ReturnType<typeof createPythonTool>, workspace: string, input: Record<string, unknown>) {
  return tool.execute('test-call', input as never, undefined, undefined, { cwd: workspace } as never)
}

test('bundled Python runtime runs inline code with numpy/scipy/matplotlib and boardx library', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'boardx-python-ws-'))
  try {
    const tool = createPythonTool(workspace)
    const code = [
      'import json, math',
      'import numpy as np',
      'import scipy',
      'import boardx',
      'from boardx import electronics, plotting',
      'x = np.linspace(0, 1, 5)',
      'fig = plotting.new_figure()',
      'fig.add_subplot(111).plot(x, x ** 2)',
      'path = plotting.save_figure(fig, "chart.png")',
      'print(json.dumps({"numpy": np.__version__, "scipy": scipy.__version__, "boardx": boardx.__version__, "parallel": electronics.parallel_resistance(1000, 1000), "chart": path, "two_pi": math.tau}))',
    ].join('\n')
    const result = await invoke(tool, workspace, { code })
    assert.equal(result.isError, false, JSON.stringify(result.details))
    const details = result.details as { status: string; exitCode: number; stdout: string; files: { path: string; size: number }[] }
    assert.equal(details.status, 'completed')
    assert.equal(details.exitCode, 0)
    const parsed = JSON.parse(details.stdout.trim()) as Record<string, unknown>
    assert.equal(parsed.numpy, '2.4.2')
    assert.equal(parsed.parallel, 500)
    assert.equal(parsed.boardx, '0.1.0')
    assert.ok(details.files.some(file => file.path === 'chart.png' && file.size > 0), JSON.stringify(details.files))
    assert.equal(details.files.some(file => file.path.startsWith('.boardx-python-')), false, JSON.stringify(details.files))
    assert.equal((await readFile(join(workspace, 'chart.png'))).subarray(1, 4).toString(), 'PNG')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('python_run runs workspace scripts with args and reports generated files', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'boardx-python-ws-'))
  try {
    const tool = createPythonTool(workspace)
    await writeFile(join(workspace, 'calc.py'), [
      'import sys, json',
      'from boardx.electronics import divider_output',
      'with open("out.txt", "w", encoding="utf-8") as handle:',
      '    handle.write(json.dumps({"args": sys.argv[1:], "vout": divider_output(5, 10_000, 10_000)}))',
      'print("ok")',
    ].join('\n'))
    const result = await invoke(tool, workspace, { mode: 'script', scriptPath: 'calc.py', args: ['a', 'b'] })
    assert.equal(result.isError, false, JSON.stringify(result.details))
    const details = result.details as { status: string; files: { path: string }[]; stdout: string }
    assert.equal(details.status, 'completed')
    assert.equal(details.stdout.trim(), 'ok')
    assert.ok(details.files.some(file => file.path === 'out.txt'))
    const out = JSON.parse(await readFile(join(workspace, 'out.txt'), 'utf8'))
    assert.deepEqual(out, { args: ['a', 'b'], vout: 2.5 })
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('python_run rejects scripts outside workspace and reports nonzero exit', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'boardx-python-ws-'))
  const outsideFile = join(tmpdir(), `boardx-outside-${Date.now()}.py`)
  await writeFile(outsideFile, 'print("outside")\n')
  try {
    const tool = createPythonTool(workspace)
    const outside = await invoke(tool, workspace, { mode: 'script', scriptPath: outsideFile })
    assert.equal(outside.isError, true)
    assert.match((outside.details as { error: string }).error, /工作区/)
    const failure = await invoke(tool, workspace, { code: 'raise ValueError("boom")' })
    assert.equal(failure.isError, true)
    const details = failure.details as { status: string; exitCode: number; stderr: string }
    assert.equal(details.status, 'failed')
    assert.equal(details.exitCode, 1)
    assert.match(details.stderr, /ValueError: boom/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
    await rm(outsideFile, { force: true })
  }
})

test('python_run keeps bundled runtime read-only during execution', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'boardx-python-ws-'))
  try {
    const tool = createPythonTool(workspace)
    const runtime = resolveBundledRuntimeDir()
    const result = await invoke(tool, workspace, { code: [
      'import os',
      `target = ${JSON.stringify(join(runtime, 'Lib', 'site-packages', 'boardx', 'evil.txt'))}`,
      'try:',
      '    open(target, "w").write("x")',
      '    print("WROTE")',
      'except Exception as exc:',
      '    print("PROTECTED:", type(exc).__name__)',
    ].join('\n') })
    assert.equal(result.isError, false, JSON.stringify(result.details))
    assert.match((result.details as { stdout: string }).stdout, /PROTECTED/)
    assert.equal(await access(join(runtime, 'Lib', 'site-packages', 'boardx', 'evil.txt')).then(() => true, () => false), false)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('python_run reports unavailable runtime clearly', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'boardx-python-ws-'))
  try {
    const tool = createPythonTool(workspace, { pythonPath: join(workspace, 'missing-python.exe') })
    const result = await invoke(tool, workspace, { code: 'print(1)' })
    assert.equal(result.isError, true)
    const details = result.details as { status: string; error: string }
    assert.equal(details.status, 'unavailable')
    assert.match(details.error, /未找到内置 Python 运行时/)
    assert.ok(resolveBundledPythonPath().endsWith('python.exe'))
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('python_run terminates timed-out scripts and rejects cwd outside workspace', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'boardx-python-ws-'))
  try {
    const tool = createPythonTool(workspace)
    const outsideCwd = await invoke(tool, workspace, { code: 'print(1)', cwd: tmpdir() })
    assert.equal(outsideCwd.isError, true)
    assert.match((outsideCwd.details as { error: string }).error, /运行目录/)
    const result = await invoke(tool, workspace, { code: 'import time\ntime.sleep(30)', timeoutMs: 1000 })
    assert.equal(result.isError, true)
    const details = result.details as { status: string; timedOut: boolean; exitCode: number | null }
    assert.equal(details.status, 'timeout')
    assert.equal(details.timedOut, true)
    assert.notEqual(details.exitCode, 0)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
