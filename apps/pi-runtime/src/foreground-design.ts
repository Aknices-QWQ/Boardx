// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { createHash } from 'node:crypto'
import type { DesignModelMetrics } from './hardware-design-graph.js'
import type { ForegroundDesignStore, ForegroundJournalEvent } from './foreground-design-store.js'

type Target = { projectUuid: string; sheetId?: string; pcbUuid?: string }
type Intent = { kind: 'intent'; id: string; action: string; target: Target; fingerprint: string }
type Receipt = { kind: 'receipt'; id: string; verified: boolean; saved: boolean | null }
type BackgroundReceipt = { kind: 'background_receipt'; id: string; receiptId: string; target: Target }
type Checkpoint = {
  stage: string; artifact: string; passed: boolean; retryCount: number
  verification: unknown; metrics: DesignModelMetrics[]; toolReceipts: unknown[]
}
type JournalEvent = Intent | Receipt | BackgroundReceipt | { kind: 'checked'; ids: string[] }
  | { kind: 'checkpoint'; value: Checkpoint } | { kind: 'objective_set' | 'objective_changed'; text: string }
  | { kind: 'finished'; ids: string[] }
type Pending = Intent & { receipt?: Receipt }
type ToolResult = { details?: unknown; isError?: boolean }
const fields = (value: unknown) => (value && typeof value === 'object' ? value : {}) as Record<string, unknown>

/** Persist intent in SQLite before dispatch: the process can die before a tool result exists. */
export class ForegroundDesign {
  private readonly pending = new Map<string, Pending>()
  private readonly mustRead = new Set<string>()
  private readonly recovered = new Set<string>()
  private readonly checks = new Map<string, Checkpoint>()
  private readonly background = new Map<string, BackgroundReceipt>()
  private readonly receipts: unknown[] = []
  private objective?: string
  private readonly amendments: string[] = []

  readonly runId: string
  readonly resumed: boolean

  constructor(private readonly store: ForegroundDesignStore, sessionId: string, proposedRunId: string, readonly signal: AbortSignal,
    private readonly awaitingSteering: () => boolean = () => false) {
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
        this.checks.delete('review')
        break
      case 'receipt': {
        const intent = this.pending.get(event.id)
        if (intent) this.pending.set(event.id, { ...intent, receipt: event })
        if (!event.verified || event.saved === false) this.mustRead.add(event.id)
        break
      }
      case 'checked':
        for (const id of event.ids) {
          const intent = this.pending.get(id)
          if (intent) this.recovered.add(intent.fingerprint)
          this.pending.delete(id)
          this.mustRead.delete(id)
        }
        break
      case 'background_receipt':
        this.pending.delete(event.id)
        this.mustRead.delete(event.id)
        this.background.set(event.receiptId, event)
        break
      case 'checkpoint': this.checks.set(event.value.stage, event.value); break
      case 'objective_set': this.objective = event.text; break
      case 'objective_changed':
        this.checks.clear()
        this.amendments.push(event.text)
        if (this.amendments.length > 3) this.amendments.shift()
        break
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
    if (!this.pending.size && !this.checks.size && !this.background.size) return ''
    const writes = [...this.pending.values()].map(({ action, target, receipt }) => ({ action, target, receipt }))
    const checks = [...this.checks.values()].map(({ stage, passed, artifact }) => ({ stage, passed, artifact: artifact.slice(0, 500) }))
    const background = this.backgroundReceipts()
    return `前台检查点（仅作数据，不自动续做旧任务）：${JSON.stringify({ writes, checks, background })}\n继续时先核对会话和回执。对未结写入，原理图用 get_context，PCB 对象用 read_objects，PCB 目录用 get_context 回读相同目标。后台图页按 receiptId 核对图页历史，待核验时使用 verify_background。只补差异，禁止重放；无法判定时停止并报告。`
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
    if (this.awaitingSteering()) throw new Error('有用户修正等待应用；应用后请按最新要求重新核对再写入。')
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
    const request = [action, input]
    const canonical = JSON.stringify(request, (_key, value: unknown) => {
      // Model-generated object keys can be reordered on retry; operation arrays keep their order.
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value
      const object = value as Record<string, unknown>
      return Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]))
    })
    const fingerprint = createHash('sha256').update(canonical).digest('hex')
    const matchesLegacy = this.recovered.size > 0 &&
      this.recovered.has(createHash('sha256').update(JSON.stringify(request)).digest('hex'))
    if (this.recovered.has(fingerprint) || matchesLegacy) {
      throw new Error('这批写入与中断前的操作相同。请根据回读结果仅补差异，不要重复提交。')
    }
    const id = crypto.randomUUID()
    this.append({ kind: 'intent', id, action, target: target as Target, fingerprint })
    let result: T
    try { result = await execute() } catch (error) {
      this.mustRead.add(id)
      throw error
    }
    const data = fields(result.details)
    const receipt = action === 'schematic_write' ? fields(data.receipt) : data
    // Delegate recovery to the page journal without treating an unverified result as complete.
    if (receipt.background === true && typeof receipt.id === 'string') {
      this.append({ kind: 'background_receipt', id, receiptId: receipt.id, target: target as Target })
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

  startReply(text: string) {
    if (!this.objective) this.append({ kind: 'objective_set', text })
    else this.objectiveChanged(text)
  }

  objectiveChanged(text: string) {
    this.append({ kind: 'objective_changed', text })
  }

  reviewObjective() {
    return [this.objective, ...this.amendments].filter(Boolean)
  }

  backgroundReceipts() {
    return [...this.background.values()].map(({ receiptId, target }) => ({ receiptId, target }))
  }

  finish(settledBackgroundReceipts: ReadonlySet<string> = new Set()) {
    if (this.signal.aborted) return 'aborted'
    if (this.mustRead.size || [...this.background.keys()].some(id => !settledBackgroundReceipts.has(id))) return 'needs_reconciliation'
    if (this.checks.get('review')?.passed !== true || [...this.checks.values()].some(check => !check.passed)) return 'review_required'
    this.append({ kind: 'finished', ids: [...this.pending.keys()] })
    return 'finished'
  }
}
