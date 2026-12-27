// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { Type } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve } from 'node:path'

export type ApprovalMode = 'manual' | 'auto_safe' | 'allow_all'

export type CommandRequest = {
  id: string
  program: string
  args: string[]
  cwd: string
  workspacePath: string
  timeoutMs: number
  createdAt: number
}

export type CommandExecutionResult = {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

type PendingCommand = {
  request: CommandRequest
  settle: (value: { result?: CommandExecutionResult; error?: string }) => void
  timer: NodeJS.Timeout
}

const pending = new Map<string, PendingCommand>()
const MAX_PENDING_COMMANDS = 8
const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000
let approvalMode: ApprovalMode = 'manual'
const commandSchema = Type.Object({
  program: Type.String({ minLength: 1, maxLength: 260 }),
  args: Type.Array(Type.String({ maxLength: 4000 }), { maxItems: 64 }),
  cwd: Type.Optional(Type.String({ maxLength: 1000 })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 120000 })),
})

export function createCommandTool(workspace: string): ToolDefinition<typeof commandSchema> {
  return {
    name: 'exec_command',
    label: 'Run command',
    description: 'Run a command in the project workspace. Approval behavior follows the user-configured command policy.',
    promptSnippet: 'Run executables with separate arguments, never through a shell. The user controls whether each command requires approval.',
    parameters: commandSchema,
    execute: async (_toolCallId, input, signal) => {
      if (pending.size >= MAX_PENDING_COMMANDS) {
        return { content: [{ type: 'text', text: 'Too many commands are waiting for approval.' }], details: {}, isError: true }
      }

      const root = await realpath(workspace)
      const requestedCwd = typeof input.cwd === 'string' ? input.cwd : root
      const cwd = await realpath(isAbsolute(requestedCwd) ? requestedCwd : resolve(root, requestedCwd))
      const relativeCwd = relative(root, cwd)
      if (relativeCwd === '..' || relativeCwd.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(relativeCwd)) {
        return { content: [{ type: 'text', text: 'Command working directory must stay inside the project workspace.' }], details: {}, isError: true }
      }

      const request: CommandRequest = {
        id: randomUUID(),
        program: input.program,
        args: input.args,
        cwd,
        workspacePath: root,
        timeoutMs: input.timeoutMs ?? 30000,
        createdAt: Date.now(),
      }
      const decision = await new Promise<{ result?: CommandExecutionResult; error?: string }>((settle) => {
        if (signal?.aborted) {
          settle({ error: 'Command request was cancelled.' })
          return
        }
        const cancel = () => void resolveCommand(request.id, { error: 'Command request was cancelled.' })
        const timer = setTimeout(() => {
          resolveCommand(request.id, { error: 'Command approval expired.' })
        }, APPROVAL_TIMEOUT_MS)
        pending.set(request.id, { request, timer, settle: (value) => {
          signal?.removeEventListener('abort', cancel)
          settle(value)
        } })
        signal?.addEventListener('abort', cancel, { once: true })
      })

      if (decision.error) return { content: [{ type: 'text', text: decision.error }], details: {}, isError: true }
      const result = decision.result!
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        details: result,
        isError: result.exitCode !== 0 || result.timedOut,
      }
    },
  }
}

export function listPendingCommands() {
  return [...pending.values()].map(({ request }) => ({
    ...request,
    requiresApproval: requiresApproval(request.program, request.args),
  }))
}

export function getApprovalMode() {
  return approvalMode
}

export function setApprovalMode(value: unknown): value is ApprovalMode {
  if (value !== 'manual' && value !== 'auto_safe' && value !== 'allow_all') return false
  approvalMode = value
  return true
}

export function resolveCommand(id: string, decision: { result?: CommandExecutionResult; error?: string }) {
  const entry = pending.get(id)
  if (!entry) return false
  clearTimeout(entry.timer)
  pending.delete(id)
  entry.settle(decision)
  return true
}

function requiresApproval(program: string, args: string[]) {
  if (approvalMode === 'allow_all') return false
  if (approvalMode === 'manual') return true
  return !isSafeAutoCommand(program, args)
}

function isSafeAutoCommand(program: string, args: string[]) {
  const executable = basename(program).toLowerCase().replace(/\.exe$/i, '')
  const argumentKey = args.join('\0')
  if (executable === 'git') {
    return argumentKey === '--version'
      || argumentKey === 'status'
      || argumentKey === 'status\0--short'
      || argumentKey === 'status\0--short\0--branch'
  }
  return ['node', 'npm', 'python', 'python3', 'rustc', 'cargo'].includes(executable)
    && argumentKey === '--version'
}
