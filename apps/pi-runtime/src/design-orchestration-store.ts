// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export type OrchestrationStageRecord = {
  status: 'running' | 'completed' | 'failed'
  artifact?: string
  metrics?: unknown[]
  verification?: unknown
  retryCount?: number
  error?: string
  toolReceipts: unknown[]
  updatedAt: number
}

export type DesignRunCheckpoint = {
  workflowId: string
  prompt: string
  workspacePath: string
  edaProjectUuid?: string
  stages: Record<string, OrchestrationStageRecord>
  updatedAt: number
}

export type BeginStageResult = {
  checkpoint: DesignRunCheckpoint
  stage?: OrchestrationStageRecord
  cached: boolean
  recovering: boolean
  recoveryReceipts: unknown[]
}

const checkpointDirectory = resolve(
  process.env.LOCALAPPDATA ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
  'Boardx',
  'design-workflows',
)

/** Durable local journal for stage outputs and tool receipts; Temporal remains the workflow source of truth. */
export class DesignOrchestrationStore {
  private readonly writes = new Map<string, Promise<void>>()

  constructor(private readonly directory = checkpointDirectory) {}

  async getStage(workflowId: string, stageId: string) {
    validateWorkflowId(workflowId)
    return (await this.read(workflowId)).stages[stageId]
  }

  async assertRunInput(workflowId: string, input: Pick<DesignRunCheckpoint, 'prompt' | 'workspacePath' | 'edaProjectUuid'>) {
    validateWorkflowId(workflowId)
    assertRunIdentity(await this.read(workflowId), input)
  }

  async beginStage(workflowId: string, stageId: string, input: Omit<DesignRunCheckpoint, 'workflowId' | 'stages' | 'updatedAt'>): Promise<BeginStageResult> {
    validateWorkflowId(workflowId)
    return this.update(workflowId, (checkpoint) => {
      assertRunIdentity(checkpoint, input)
      const current = checkpoint.stages[stageId]
      const next = current?.status === 'completed'
        ? current
        : { status: 'running' as const, toolReceipts: current?.toolReceipts ?? [], updatedAt: Date.now() }
      const updated = {
        ...checkpoint,
        prompt: input.prompt,
        workspacePath: input.workspacePath,
        ...(input.edaProjectUuid ? { edaProjectUuid: input.edaProjectUuid } : {}),
        stages: { ...checkpoint.stages, [stageId]: next },
        updatedAt: Date.now(),
      }
      return {
        value: {
          checkpoint: updated,
          stage: next,
          cached: current?.status === 'completed',
          recovering: Boolean(current && current.status !== 'completed'),
          recoveryReceipts: current?.status === 'completed' ? [] : [
            ...(current ? [{
              kind: 'recovery_notice',
              stageId,
              previousStatus: current.status,
              warning: '此前的阶段尝试可能在保存回执前触发了副作用。先只读核对当前实际状态；不得重放写入。',
            }] : []),
            ...(current?.toolReceipts ?? []),
            ...(current?.status === 'failed' ? [{
              kind: 'previous_stage_attempt',
              artifact: current.artifact,
              metrics: current.metrics,
              verification: current.verification,
              error: current.error,
            }] : []),
          ],
        },
        checkpoint: updated,
      }
    })
  }

  async recordToolReceipt(workflowId: string, stageId: string, receipt: unknown) {
    validateWorkflowId(workflowId)
    await this.update(workflowId, (checkpoint) => {
      const current = checkpoint.stages[stageId] ?? { status: 'running' as const, toolReceipts: [], updatedAt: Date.now() }
      const toolReceipts = [...current.toolReceipts, receipt].slice(-100)
      const updated = {
        ...checkpoint,
        stages: { ...checkpoint.stages, [stageId]: { ...current, toolReceipts, updatedAt: Date.now() } },
        updatedAt: Date.now(),
      }
      return { value: undefined, checkpoint: updated }
    })
  }

  async completeStage(
    workflowId: string,
    stageId: string,
    result: { artifact: string; metrics: unknown[]; verification: unknown; retryCount: number; passed: boolean },
  ) {
    validateWorkflowId(workflowId)
    await this.update(workflowId, (checkpoint) => {
      const current = checkpoint.stages[stageId]
      const updated = {
        ...checkpoint,
        stages: {
          ...checkpoint.stages,
          [stageId]: {
            status: result.passed ? 'completed' as const : 'failed' as const,
            artifact: result.artifact,
            metrics: result.metrics,
            verification: result.verification,
            retryCount: result.retryCount,
            toolReceipts: current?.toolReceipts ?? [],
            ...(!result.passed && typeof result.verification === 'object' && result.verification !== null
              && 'result' in result.verification && typeof result.verification.result === 'string'
              ? { error: result.verification.result }
              : {}),
            updatedAt: Date.now(),
          },
        },
        updatedAt: Date.now(),
      }
      return { value: undefined, checkpoint: updated }
    })
  }

  async failStage(workflowId: string, stageId: string, error: string) {
    validateWorkflowId(workflowId)
    await this.update(workflowId, (checkpoint) => {
      const current = checkpoint.stages[stageId] ?? { status: 'running' as const, toolReceipts: [], updatedAt: Date.now() }
      const updated = {
        ...checkpoint,
        stages: { ...checkpoint.stages, [stageId]: { ...current, status: 'failed' as const, error, updatedAt: Date.now() } },
        updatedAt: Date.now(),
      }
      return { value: undefined, checkpoint: updated }
    })
  }

  private async update<T>(workflowId: string, apply: (checkpoint: DesignRunCheckpoint) => { value: T; checkpoint: DesignRunCheckpoint }): Promise<T> {
    const previous = this.writes.get(workflowId) ?? Promise.resolve()
    let release!: () => void
    const currentWrite = new Promise<void>((resolveWrite) => { release = resolveWrite })
    const tail = previous.then(() => currentWrite)
    this.writes.set(workflowId, tail)
    await previous
    try {
      const checkpoint = await this.read(workflowId)
      const result = apply(checkpoint)
      await mkdir(this.directory, { recursive: true })
      const path = this.path(workflowId)
      const temporary = `${path}.${randomUUID()}.tmp`
      await writeFile(temporary, JSON.stringify(result.checkpoint), { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, path)
      return result.value
    } finally {
      release()
      if (this.writes.get(workflowId) === tail) this.writes.delete(workflowId)
    }
  }

  private async read(workflowId: string): Promise<DesignRunCheckpoint> {
    try {
      const value = JSON.parse(await readFile(this.path(workflowId), 'utf8')) as Partial<DesignRunCheckpoint>
      if (value.workflowId !== workflowId || typeof value.prompt !== 'string' || typeof value.workspacePath !== 'string') throw new Error('Invalid design checkpoint.')
      return {
        workflowId,
        prompt: value.prompt,
        workspacePath: value.workspacePath,
        ...(typeof value.edaProjectUuid === 'string' ? { edaProjectUuid: value.edaProjectUuid } : {}),
        stages: value.stages && typeof value.stages === 'object' ? value.stages as Record<string, OrchestrationStageRecord> : {},
        updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : Date.now(),
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('无法读取持久化的硬件设计检查点。')
      return { workflowId, prompt: '', workspacePath: '', stages: {}, updatedAt: Date.now() }
    }
  }

  private path(workflowId: string) {
    validateWorkflowId(workflowId)
    return join(this.directory, `${workflowId}.json`)
  }
}

function validateWorkflowId(workflowId: string) {
  if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(workflowId)) throw new Error('工作流 ID 格式无效。')
}

function assertRunIdentity(
  checkpoint: DesignRunCheckpoint,
  input: Pick<DesignRunCheckpoint, 'prompt' | 'workspacePath' | 'edaProjectUuid'>,
) {
  if (checkpoint.prompt && (
    checkpoint.prompt !== input.prompt
    || checkpoint.workspacePath !== input.workspacePath
    || (checkpoint.edaProjectUuid ?? '') !== (input.edaProjectUuid ?? '')
  )) {
    throw new Error('该工作流 ID 已绑定到不同的设计任务或 EDA 项目；为避免复用错误检查点，阶段未启动。')
  }
}
