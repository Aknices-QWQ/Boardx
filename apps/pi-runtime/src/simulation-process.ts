// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import koffi from 'koffi'

const PROCESS_SET_QUOTA = 0x0100
const PROCESS_TERMINATE = 0x0001
const JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x0008
const JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x0100
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
const engineMemoryBytes = 384 * 1024 * 1024

function windowsJobs() {
  const kernel = koffi.load('kernel32.dll')
  const basic = koffi.struct({
    processTime: 'int64_t', jobTime: 'int64_t', limitFlags: 'uint32_t', minimumWorkingSet: 'size_t', maximumWorkingSet: 'size_t',
    activeProcesses: 'uint32_t', affinity: 'uintptr_t', priorityClass: 'uint32_t', schedulingClass: 'uint32_t',
  })
  const ioCounters = koffi.array('uint64_t', 6)
  const limit = koffi.struct({
    basic, ioCounters, processMemory: 'size_t', jobMemory: 'size_t', peakProcessMemory: 'size_t', peakJobMemory: 'size_t',
  })
  return {
    limit, create: kernel.func('void * __stdcall CreateJobObjectW(void *attributes, void *name)'),
    open: kernel.func('void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t processId)'),
    close: kernel.func('int __stdcall CloseHandle(void *handle)'),
    assign: kernel.func('int __stdcall AssignProcessToJobObject(void *job, void *process)'),
    configure: kernel.func('SetInformationJobObject', 'int', ['void *', 'int', koffi.pointer(limit), 'uint32_t']),
    query: kernel.func('QueryInformationJobObject', 'int', ['void *', 'int', koffi.out(koffi.pointer(limit)), 'uint32_t', 'void *']),
  }
}

let api: ReturnType<typeof windowsJobs> | undefined

// Kill-on-close ties the solver lifetime to this Runtime, including a crash or
// a desktop process being forcibly terminated. The handle is never inherited.
export function containSimulationProcess(pid: number) {
  if (process.platform !== 'win32') return undefined
  const windows = api ??= windowsJobs()
  const job = windows.create(null, null)
  if (!job) throw new Error('无法创建 ngspice 的 Windows 资源限制。')
  try {
    const basic = { processTime: 0, jobTime: 0, limitFlags: JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      minimumWorkingSet: 0, maximumWorkingSet: 0, activeProcesses: 1, affinity: 0, priorityClass: 0, schedulingClass: 0 }
    if (!windows.configure(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, {
      basic, ioCounters: [0, 0, 0, 0, 0, 0], processMemory: engineMemoryBytes, jobMemory: 0, peakProcessMemory: 0, peakJobMemory: 0,
    }, koffi.sizeof(windows.limit))) throw new Error('无法设置 ngspice 的 Windows 资源限制。')
    const process = windows.open(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid)
    if (!process) throw new Error('无法打开新启动的 ngspice 进程。')
    try { if (!windows.assign(job, process)) throw new Error('无法将 ngspice 纳入当前 Runtime 的 Windows 作业。') }
    finally { windows.close(process) }
    return () => {
      try {
        const current: { peakProcessMemory?: number | bigint } = {}
        if (!windows.query(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, current, koffi.sizeof(windows.limit), null)) return undefined
        const bytes = Number(current.peakProcessMemory)
        return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined
      } catch { return undefined }
      finally { windows.close(job) }
    }
  } catch (error) {
    windows.close(job)
    throw error
  }
}
