// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAgentSession, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { createBoardxResourceLoader } from './agent-policy.js'
import { createSchematicTool } from './easyeda-schematic.js'
import { createPromptSkills } from './prompt-skills.js'

test('only skills for available tools are selectable, and invalid selections load nothing', async () => {
  assert.equal(createPromptSkills(['read']), undefined)
  const skills = createPromptSkills(['web_search'])!
  const select = (ids: string[]) => skills.tool.execute('load', { skills: ids }, undefined, undefined, undefined as never)
  assert.match(skills.tool.promptSnippet ?? '', /web-search/)
  assert.doesNotMatch(skills.tool.promptSnippet ?? '', /schematic-sdk/)
  assert.equal((await select(['schematic-sdk'])).isError, true)
  assert.equal((await select(['../agent-policy'])).isError, true)
  const result = await select(['web-search'])
  assert.equal(result.isError, false)
  assert.deepEqual(result.details, { loaded: ['web-search'] })
  assert.doesNotMatch(JSON.stringify(result), /CH340C datasheet/)
})

test('Pi sends selected guides in the next system prompt without putting them in histories or other replies', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'boardx-prompt-skills-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const runtime = await ModelRuntime.create({ authPath: join(cwd, 'auth.json'), modelsPath: null, refreshOnCreate: false })
  runtime.registerProvider('fixture', {
    baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-only', api: 'openai-completions',
    models: [{ id: 'test', name: 'test', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  })
  const model = runtime.getModel('fixture', 'test')
  assert.ok(model)
  const requests: string[] = []
  const selections = [['web-search'], ['web-search', 'schematic-sdk', 'pcb-sdk']]
  const stream = runtime.streamSimple.bind(runtime)
  runtime.streamSimple = (model, context, options) => stream(model, context, { ...options, fetch: async (_url, init) => {
    requests.push(String(init?.body))
    const selection = selections.shift()
    const delta = selection ? { tool_calls: [{ index: 0, type: 'function', id: `call_${requests.length}`,
      function: { name: 'load_skills', arguments: JSON.stringify({ skills: selection }) } }] } : { content: 'done' }
    const chunk = { id: 'test', choices: [{ index: 0, delta, finish_reason: selection ? 'tool_calls' : 'stop' }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  } })

  async function open(sessionManager: SessionManager, toolNames: string[]) {
    const skills = createPromptSkills(toolNames)!
    const resourceLoader = createBoardxResourceLoader(cwd, 'normal', false, skills.extension, [...toolNames, skills.tool.name])
    await resourceLoader.reload()
    const customTools = [skills.tool, ...(toolNames.includes('schematic_operations') ? [createSchematicTool()] : [])]
    const { session } = await createAgentSession({ cwd, agentDir: cwd, sessionManager, settingsManager: SettingsManager.inMemory(),
      resourceLoader, modelRuntime: runtime, model, noTools: 'builtin', customTools })
    return session
  }

  const searchGuide = '## Boardx 技能：公开技术资料搜索'
  const sdkGuide = '## Boardx 技能：原生 Schematic SDK 脚本'
  const pcbGuide = '# Boardx PCB SDK'
  const prompt = (index: number) => JSON.parse(requests[index]).messages.find((m: { role: string }) => m.role === 'system').content as string
  const manager = SessionManager.create(cwd, cwd)
  const first = await open(manager, ['web_search', 'schematic_operations', 'schematic_sdk_run', 'pcb_inspect', 'pcb_sdk_run', 'pcb_operations', 'pcb_history'])
  try {
    await first.prompt('先查 USB 芯片数据手册，再画原理图。')
    assert.equal(first.getLastAssistantText(), 'done')
    assert.ok(!prompt(0).includes(searchGuide) && !prompt(0).includes(sdkGuide) && !prompt(0).includes(pcbGuide))
    const schematicTool = JSON.parse(requests[0]).tools.find((tool: { function: { name: string } }) => tool.function.name === 'schematic_operations')
    assert.ok(schematicTool.function.parameters.properties.action.anyOf.some((action: { const: string }) => action.const === 'get_target'))
    assert.equal(schematicTool.function.parameters.properties.queries.maxItems, 6)
    assert.match(prompt(0), /get_saved_revision.*prepare_background.*run_background.*verify_background/)
    assert.match(prompt(0), /pcb_sdk_run.*pcb-sdk.*trial: true.*verified_on_copy/)
    assert.match(prompt(0), /reconcile_required.*pcb_history/)
    assert.ok(prompt(1).includes(searchGuide) && !prompt(1).includes(sdkGuide))
    assert.ok(prompt(2).includes(sdkGuide) && prompt(2).includes(pcbGuide))
    assert.doesNotMatch(prompt(0), /align_y\(left\.pin/)
    assert.match(prompt(2), /align_y\(left\.pin/)
    assert.match(prompt(2), /item\.pin\("1", by="number"\)/)
    assert.match(prompt(2), /search_devices.{0,120}queries:/)
    assert.match(prompt(2), /后台不要调用 `add_net_label`/)
    assert.match(prompt(2), /`hotspot: \{designators:/)
    assert.equal(prompt(2).split(searchGuide).length, 2)
    assert.doesNotMatch(JSON.stringify(manager.getBranch()), /## Boardx 技能：/)
  } finally { first.dispose() }

  const path = manager.getSessionFile()
  assert.ok(path)
  const next = await open(SessionManager.open(path, cwd), ['web_search', 'schematic_operations'])
  try {
    await next.prompt('继续')
    assert.ok(!prompt(3).includes(searchGuide) && !prompt(3).includes(sdkGuide) && !prompt(3).includes(pcbGuide))
    assert.doesNotMatch(prompt(3), /pcb_sdk_run|schematic_sdk_run|prepare_background|pcb_history/)
  } finally { next.dispose() }
})
