// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import koffi from 'koffi'
import type { BoxProcess, HostPressure } from './eda-sandbox-windows.js'

export function windowsSandboxMetrics() {
  const kernel = koffi.load('kernel32.dll')
  const psapi = koffi.load('psapi.dll')
  const performance = koffi.struct({
    cb: 'uint32_t', commit: 'size_t', limit: 'size_t', peak: 'size_t', total: 'size_t', available: 'size_t',
    cache: 'size_t', kernel: 'size_t', paged: 'size_t', nonpaged: 'size_t', page: 'size_t',
    handles: 'uint32_t', count: 'uint32_t', threads: 'uint32_t',
  })
  const processEntry = koffi.struct({
    size: 'uint32_t', usage: 'uint32_t', pid: 'uint32_t', heap: 'uintptr_t', module: 'uint32_t', threads: 'uint32_t',
    parent: 'uint32_t', priority: 'int32_t', flags: 'uint32_t', file: koffi.array('char16_t', 260, 'String'),
  })
  const counters = koffi.struct({
    cb: 'uint32_t', faults: 'uint32_t', peak: 'size_t', working: 'size_t', peakPaged: 'size_t', paged: 'size_t',
    peakNonPaged: 'size_t', nonPaged: 'size_t', pagefile: 'size_t', peakPagefile: 'size_t', privateBytes: 'size_t',
  })
  const readPerformance = psapi.func('GetPerformanceInfo', 'int', [koffi.out(koffi.pointer(performance)), 'uint32_t'])
  const readTimes = kernel.func('GetSystemTimes', 'int', Array.from({ length: 3 }, () => koffi.out(koffi.pointer('uint64_t'))))
  const makeSnapshot = kernel.func('CreateToolhelp32Snapshot', 'intptr_t', ['uint32_t', 'uint32_t'])
  const first = kernel.func('Process32FirstW', 'int', ['intptr_t', koffi.inout(koffi.pointer(processEntry))])
  const next = kernel.func('Process32NextW', 'int', ['intptr_t', koffi.inout(koffi.pointer(processEntry))])
  const open = kernel.func('OpenProcess', 'intptr_t', ['uint32_t', 'int', 'uint32_t'])
  const close = kernel.func('CloseHandle', 'int', ['intptr_t'])
  const memory = psapi.func('GetProcessMemoryInfo', 'int', ['intptr_t', koffi.out(koffi.pointer(counters)), 'uint32_t'])
  function cpuTotals() {
    const idle = [0], system = [0], user = [0]
    if (!readTimes(idle, system, user)) throw new Error('无法读取 CPU 时间。')
    return { idle: Number(idle[0]), total: Number(system[0]) + Number(user[0]) }
  }
  let previous = cpuTotals()
  return {
    sample(): HostPressure {
      const values = { commit: 0, limit: 0, available: 0, page: 0 }
      if (!readPerformance(values, koffi.sizeof(performance))) throw new Error('无法读取 Windows 提交内存。')
      const now = cpuTotals()
      const elapsed = now.total - previous.total
      const cpu = elapsed > 0 ? Math.round(100 * (1 - (now.idle - previous.idle) / elapsed)) : 0
      previous = now
      return { free: Number(values.available) * Number(values.page), commitFree: (Number(values.limit) - Number(values.commit)) * Number(values.page), cpu }
    },
    processes(ids: number[]): BoxProcess[] {
      const table = makeSnapshot(2, 0)
      if (Number(table) === -1) throw new Error('无法读取 Windows 进程清单。')
      const wanted = new Set(ids)
      const rows: BoxProcess[] = []
      const item = { size: koffi.sizeof(processEntry), pid: 0, parent: 0, file: '' }
      try {
        for (let result = first(table, item); result; result = next(table, item)) {
          if (!wanted.has(item.pid)) continue
          const handle = open(0x0410, 0, item.pid)
          const stats = { privateBytes: 0 }
          if (handle) {
            try { memory(handle, stats, koffi.sizeof(counters)) } finally { close(handle) }
          }
          rows.push({ pid: item.pid, parent: item.parent, name: item.file.replace(/\.exe$/i, ''), privateBytes: Number(stats.privateBytes) })
        }
      } finally { close(table) }
      return rows
    },
  }
}
