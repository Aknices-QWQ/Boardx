// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type, type Static } from '@sinclair/typebox'
import type { SheetReceipt, SheetReviewGroup } from '../../../shared/schematic-history.js'

const schema = Type.Object({
  action: Type.Union([Type.Literal('create'), Type.Literal('publish')]),
  title: Type.String({ minLength: 1, maxLength: 100 }),
  selections: Type.Optional(Type.Array(Type.Object({
    receiptId: Type.String(),
    indices: Type.Array(Type.Integer({ minimum: 0 }), { minItems: 1 }),
  }), { minItems: 1 })),
})

// Each agent run owns its drafts and evidence. Only a successful publish emits a card.
export function createSheetReviews(project?: string) {
  const receipts = new Map<string, SheetReceipt>()
  const drafts = new Set<string>()
  const published = new Set<string>()

  function run(input: Static<typeof schema>) {
    const title = input.title.trim()
    if (!title) throw new Error('请提供功能批次名称。')
    if (input.action === 'create') {
      if (input.selections) throw new Error('请在 publish 时指定变更。')
      drafts.add(title)
      return { title, status: 'created' }
    }
    if (!drafts.has(title)) throw new Error('请先用 create 创建该功能批次。')
    if (!input.selections?.length) throw new Error('请明确选择回执和变更序号。')
    const items: SheetReviewGroup['items'] = []
    const keys = new Set<string>()
    let first: SheetReceipt | undefined
    for (const { receiptId, indices } of input.selections) {
      const receipt = receipts.get(receiptId)
      if (!receipt || (project && project !== receipt.target.projectUuid)) throw new Error('找不到本轮工程的写入回执。')
      first ??= receipt
      if (first.target.projectUuid !== receipt.target.projectUuid || first.target.sheetId !== receipt.target.sheetId) throw new Error('同一批次只能选择同一图页。')
      for (const index of indices) {
        const mark = receipt.marks[index]
        const key = `${receiptId}:${index}`
        if (!Number.isInteger(index) || !mark || published.has(key) || keys.has(key)) throw new Error('变更序号无效或已加入 Review。')
        items.push({ receiptId, index, kind: mark.kind, label: mark.label })
        keys.add(key)
      }
    }
    if (!first || !items.length) throw new Error('批次不能为空。')
    for (const key of keys) published.add(key)
    drafts.delete(title)
    return { sheetReview: { title, sheetName: first.sheetName, items } satisfies SheetReviewGroup }
  }

  const tool: ToolDefinition<typeof schema> = {
    name: 'schematic_review', label: '原理图 Review', executionMode: 'sequential', parameters: schema,
    description: 'Create a named functional review draft, then publish with the same title and explicit selections from this run. Use receipt.id and zero-based indices into receipt.marks. Only publish highlights. This never edits the sheet.',
    async execute(_id, input) {
      try {
        const details = run(input)
        return { details, content: [{ type: 'text', text: JSON.stringify(details) }] }
      } catch (cause) {
        const error = cause instanceof Error ? cause.message : '发布失败。'
        return { details: { error }, isError: true, content: [{ type: 'text', text: error }] }
      }
    },
  }
  return { tool, record(receipt: SheetReceipt) { receipts.set(receipt.id, receipt) } }
}
