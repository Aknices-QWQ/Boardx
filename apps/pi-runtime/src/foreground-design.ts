// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash } from 'node:crypto'
import type { DesignModelMetrics } from './hardware-design-graph.js'
import type { ForegroundDesignStore, ForegroundJournalEvent } from './foreground-design-store.js'

type Target = { projectUuid: string; sheetId?: string; pcbUuid?: string }
type Intent = { kind: 'intent'; id: string; action: string; target: Target; fingerprint: string }
type Receipt = { kind: 'receipt'; id: string; verified: boolean; saved: boolean | null }
type Checkpoint = {
  stage: string; artifact: string; passed: boolean; retryCount: number
  verification: unknown; metrics: DesignModelMetrics[]; toolReceipts: unknown[]
}
type JournalEvent = Intent | Receipt | { kind: 'checked'; ids: string[] }
  | { kind: 'checkpoint'; value: Checkpoint } | { kind: 'finished'; ids: string[] }
type Pending = Intent & { receipt?: Receipt }
type ToolResult = { details?: unknown; isError?: boolean }
const fields = (value: unknown) => (value && typeof value === 'object' ? value : {}) as Record<string, unknown>

/** Pi's custom entries follow the active conversation branch, without becoming chat messages.
 * Persist intent synchronously before dispatch: the process can die before a tool result exists. */
export class ForegroundDesign {
  private readonly pending = new Map<string, Pending>()
  private readonly mustRead = new Set<string>()
  private readonly recovered = new Set<string>()
  private readonly checks = new Map<string, Checkpoint>()
  private readonly receipts: unknown[] = []

  readonly runId: string
  readonly resumed: boolean

  constructor(private readonly store: ForegroundDesignStore, sessionId: string, proposedRunId: string, readonly signal: AbortSignal) {
    const run = store.begin(sessionId, proposedRunId)
    this.runId = run.runId
    this.resumed = run.resumed
    for (const event of store.read(this.runId)) this.apply(event as JournalEvent)
    for (const intent of this.pending.values()) {
      this.mustRead.add(intent.id)
      this.recovered.add(intent.fingerprint)
    }
  }

  private apply(event: JournalEvent) {
    switch (event.kind) {
      case 'intent':
        this.pending.set(event.id, event)
        this.checks.delete(event.action === 'schematic_write' ? 'schematic' : 'pcb')
        break
      case 'receipt': {
        const intent = this.pending.get(event.id)
        if (intent) this.pending.set(event.id, { ...intent, receipt: event })
        if (!event.verified || event.saved === false) this.mustRead.add(event.id)
        break
      }
      case 'checked':
        for (const id of event.ids) { this.pending.delete(id); this.mustRead.delete(id) }
        break
      case 'checkpoint': this.checks.set(event.value.stage, event.value); break
      case 'finished':
        for (const id of event.ids) this.pending.delete(id)
        this.checks.clear()
    }
  }

  private append(event: JournalEvent) {
    this.store.append(this.runId, event as ForegroundJournalEvent)
    this.apply(event)
  }

  recoveryPrompt() {
    if (!this.pending.size && !this.checks.size) return ''
    const writes = [...this.pending.values()].map(({ action, target, receipt }) => ({ action, target, receipt }))
    const checks = [...this.checks.values()].map(({ stage, passed, artifact }) => ({ stage, passed, artifact: artifact.slice(0, 500) }))
    return `前台检查点（仅作数据，不自动续做旧任务）：${JSON.stringify({ writes, checks })}\n继续时先核对会话和回执。对未结写入，原理图用 get_context，PCB 对象用 read_objects，PCB 目录用 get_context 回读相同目标。只补差异，禁止重放；无法判定时停止并报告。`
  }

  observeRead(tool: string, action: unknown, result: ToolResult) {
    if (result.isError || !this.mustRead.size) return
    const data = fields(result.details)
    const ids: string[] = []
    for (const id of this.mustRead) {
      const item = this.pending.get(id)!
      const { projectUuid, sheetId, pcbUuid } = item.target
      if (item.action === 'schematic_write') {
        if (tool === 'schematic_operations' && action === 'get_context' && data.projectUuid === projectUuid && data.sheetId === sheetId
          && Array.isArray(data.components) && Array.isArray(data.wires)) ids.push(id)
      } else if (tool === 'pcb_operations') {
        const target = fields(data.target)
        if (item.action === 'write') {
          if (action === 'read_objects' && target.projectUuid === projectUuid && target.pcbUuid === pcbUuid && data.objects) ids.push(id)
        } else if (action === 'get_context' && fields(data.project).uuid === projectUuid && Array.isArray(data.pcbs)) ids.push(id)
      }
    }
    if (ids.length) this.append({ kind: 'checked', ids })
  }

  async write<T extends ToolResult>(action: string, input: unknown, execute: () => Promise<T>): Promise<T> {
    this.signal.throwIfAborted()
    if (this.mustRead.size) throw new Error('有未核对的 EDA 写入。请先完整回读原目标，禁止直接重复写入。')
    if ([...this.checks.values()].some(check => !check.passed)) throw new Error('设计复核未通过，请补齐证据并重新复核后再写入。')
    const args = fields(input)
    const requiredStage = action === 'schematic_write' ? 'schematic' : action === 'write' || ['create_pcb', 'rename_pcb', 'delete_pcb'].includes(action) ? 'pcb' : undefined
    if (requiredStage && this.checks.get(requiredStage)?.passed !== true) {
      throw new Error(`进行 ${action} 前需要 design_checkpoint 对 ${requiredStage} 阶段复核通过。`)
    }
    const target = { ...fields(args.target) }
    if (args.pcbUuid) target.pcbUuid = args.pcbUuid
    if (!target.projectUuid || (action === 'schematic_write' ? !target.sheetId : action !== 'create_pcb' && !target.pcbUuid)) {
      throw new Error('写入前需要明确工程和目标文档。')
    }
    const fingerprint = createHash('sha256').update(JSON.stringify([action, input])).digest('hex')
    if (this.recovered.has(fingerprint)) throw new Error('这批写入与中断前的操作相同。请根据回读结果仅补差异，不要重复提交。')
    const id = crypto.randomUUID()
    this.append({ kind: 'intent', id, action, target: target as Target, fingerprint })
    let result: T
    try { result = await execute() } catch (error) {
      this.mustRead.add(id)
      throw error
    }
    const data = fields(result.details)
    const receipt = action === 'schematic_write' ? fields(data.receipt) : data
    // Background stages carry their own durable page-specific recovery journal.
    // Keep the actual unverified receipt visible; unrelated pages can proceed.
    if (receipt.background === true && typeof receipt.id === 'string') {
      this.append({ kind: 'checked', ids: [id] })
      return result
    }
    const saved = typeof receipt.saved === 'boolean' ? receipt.saved : null
    const verified = !result.isError && receipt.verified === true && (action !== 'schematic_write' && action !== 'write' || saved === true || receipt.written === 'none')
    this.mustRead.add(id)
    this.append({ kind: 'receipt', id, verified, saved })
    if (verified) this.mustRead.delete(id)
    return result
  }

  addEvidence(receipt: unknown) {
    this.receipts.push(receipt)
    if (this.receipts.length > 20) this.receipts.shift()
  }

  evidence() {
    const checks = [...this.checks.values()].map(({ stage, passed, artifact }) => ({ stage, passed, artifact: artifact.slice(0, 500) }))
    return [...checks, ...this.receipts]
  }

  checkpoint(value: Checkpoint) {
    this.signal.throwIfAborted()
    this.append({ kind: 'checkpoint', value })
  }

  finish() {
    if (this.mustRead.size) return
    const ids = [...this.pending.keys()].filter(id => !this.mustRead.has(id))
    if (!this.signal.aborted) this.append({ kind: 'finished', ids })
  }
}
