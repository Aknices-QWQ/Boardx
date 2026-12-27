// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { readFile } from 'node:fs/promises'
import type { ExtensionFactory, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from '@sinclair/typebox'

const skills = [
  { id: 'web-search', requires: 'web_search', summary: '查找公开技术资料、原厂数据手册和参考电路' },
  { id: 'schematic-sdk', requires: 'schematic_sdk_run', summary: '在已绑定的本地 EDA 工程中用原生 SDK 编写原理图脚本' },
  { id: 'pcb-sdk', requires: 'pcb_sdk_run', summary: '根据 PCB 快照进行分析和候选规划' },
] as const

export function createPromptSkills(toolNames: readonly string[]) {
  const available = skills.filter(skill => toolNames.includes(skill.requires))
  if (!available.length) return undefined

  const loaded = new Map<string, string>()
  const parameters = Type.Object({
    skills: Type.Array(Type.String({ enum: available.map(skill => skill.id) }), {
      minItems: 1, maxItems: available.length, uniqueItems: true,
    }),
  }, { additionalProperties: false })

  const tool: ToolDefinition<typeof parameters> = {
    name: 'load_skills',
    label: '加载技能',
    description: '按需把 Boardx 技能指引加入本轮后续模型请求。可一次选择多个。',
    promptSnippet: `执行相关任务前调用 load_skills，一次选择需要的技能：${available.map(skill => `${skill.id}（${skill.summary}）`).join('；')}。技能在本轮持续生效；新一轮按需重新加载。`,
    parameters,
    async execute(_id, input, signal) {
      const requested = input.skills
      const respond = (text: string, ids: string[], isError = false) => ({
        content: [{ type: 'text' as const, text }], details: { loaded: ids }, isError,
      })
      if (!Array.isArray(requested) || !requested.length || requested.length > available.length
        || new Set(requested).size !== requested.length
        || !requested.every((id): id is string => typeof id === 'string' && available.some(skill => skill.id === id))) {
        return respond('请从当前工具列出的技能 ID 中选择，且不要重复。', [], true)
      }

      const selected = available.filter(skill => requested.includes(skill.id) && !loaded.has(skill.id))
      try {
        signal?.throwIfAborted()
        const guides = await Promise.all(selected.map(async ({ id }) => {
          const text = (await readFile(new URL(`./prompt-skills/${id}.md`, import.meta.url), 'utf8')).trim()
          if (!text || text.length > 12_000) throw new Error('技能内容为空或超出大小限制。')
          return [id, text] as const
        }))
        signal?.throwIfAborted()
        for (const [id, text] of guides) loaded.set(id, text)
        return respond(`本轮已加载：${requested.join('、')}。后续请求会携带技能指引。`, requested)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return respond(`未能加载技能：${message}`, [], true)
      }
    },
  }

  const extension: ExtensionFactory = pi => {
    pi.on('context_with_system', ({ messages }) => {
      if (!loaded.size) return
      const guide = available.flatMap(({ id }) => loaded.get(id) ?? []).join('\n\n')
      const head = messages[0]
      // Project onto the outgoing request only: Pi keeps the original transcript.
      if (head?.role !== 'system') return { messages: [{ role: 'system', content: guide, timestamp: 0 }, ...messages] }
      return { messages: [{ ...head, sections: { ...head.sections, boardxSkills: guide } }, ...messages.slice(1)] }
    })
  }
  return { tool, extension }
}
