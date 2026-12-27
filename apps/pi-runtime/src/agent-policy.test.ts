// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import assert from 'node:assert/strict'
import test from 'node:test'
import { boardxAgentPolicy, createBoardxResourceLoader, foregroundDesignInstruction } from './agent-policy.js'

test('hardware design policy requires clarification instead of guessing key specifications', () => {
  const policy = boardxAgentPolicy('C:/Boardx/project')
  assert.match(policy, /先用 ask_user 合并询问/)
  assert.match(policy, /空白图页、常见做法或参考设计不能作为用户规格/)
  assert.match(policy, /不得基于猜测检索参考设计、选型、仿真或改图/)
  assert.match(policy, /目标不唯一时询问，不猜测/)
  assert.match(policy, /存在歧义时停止相关写入并说明/)
})

test('schematic policy keeps only Boardx-specific pitfalls and hard boundaries', () => {
  const policy = boardxAgentPolicy('C:/Boardx/project')
  assert.match(policy, /原理图绘制要点/)
  assert.match(policy, /统一使用页面现有栅格/)
  assert.match(policy, /相邻无源器件中心距 40–60/)
  assert.match(policy, /普通导线默认省略 netName/)
  assert.match(policy, /电气审查和视觉审查分别进行/)
  assert.match(policy, /只有 EDA 明确确认 saved=true 才报告已保存/)
  assert.match(policy, /存在歧义时停止相关写入并说明/)
  assert.match(policy, /用 modifyObject.*单独移动文字/)
  assert.match(policy, /读取 get_context 的 labels/)
  assert.match(policy, /标记视觉审查未完成/)
  assert.match(policy, /不在每次写入后自动创建 Review 或显示整页彩框/)
  assert.match(policy, /仿真候选不得用 schematic_write 直接写回/)
  assert.doesNotMatch(policy, /USB-C 5V 输入、3\.3V MCU 传感器板/)
  assert.doesNotMatch(policy, /模块内部紧凑，模块之间留白/)
  assert.doesNotMatch(policy, /同一模块内.*局部母线/s)
})

test('Sleep policy does not request interactive clarification', () => {
  const policy = boardxAgentPolicy('C:/Boardx/project', 'sleep')
  assert.doesNotMatch(policy, /先用 ask_user 合并询问/)
  assert.match(policy, /缺少关键规格或目标不唯一则不启动写入/)
})

test('Python policy routes calculations, scripts and plots through the bundled python_run tool', () => {
  const policy = boardxAgentPolicy('C:/Boardx/project')
  assert.match(policy, /Python 计算、数据处理或绘图使用 python_run/)
  assert.match(policy, /不得修改或安装内置运行时和库/)
  assert.match(policy, /不要把 Python 输出当作 EDA 写入或已验证的仿真结论/)
})

test('local PDF guidance takes precedence over scripts and repeated web search when the tool is available', () => {
  const withPdf = boardxAgentPolicy('C:/Boardx/project', 'normal', ['pdf', 'python_run'])
  assert.match(withPdf, /用户指定本地 PDF 或项目已有对应手册时，优先使用 pdf 查阅/)
  assert.match(withPdf, /未命中，从目录或相关文字定位候选页，再传局部原图核对/)
  assert.match(withPdf, /即使文字命中也要核对原图。结论注明手册和页码/)
  const withoutPdf = boardxAgentPolicy('C:/Boardx/project', 'normal', ['python_run'])
  assert.doesNotMatch(withoutPdf, /优先使用 pdf|再传局部原图核对/)
})

test('bound schematic projects prefer native SDK scripts and never replay uncertain writes through the legacy tool', () => {
  const policy = boardxAgentPolicy('C:/Boardx/project')
  assert.match(policy, /本地 \.eprj3.*先用 load_skills 加载 schematic-sdk.*用 SDK 脚本完成布局、放置和连线/)
  assert.doesNotMatch(policy, /def run\(project, sch\)/)
  assert.match(policy, /SDK 已执行或结果不明，禁止切换旧工具补写/)
})

test('tool failures allow one safe correction before concise escalation', () => {
  const policy = boardxAgentPolicy('C:/Boardx/project')
  assert.match(policy, /确认未产生副作用.*修正并重试一次.*禁止原样重复调用/)
  assert.match(policy, /部分写入或结果不明.*先只读核对.*禁止重放/)
  assert.match(policy, /取消、拒绝.*不重试该操作/)
  assert.match(policy, /不得修改或安装内置运行时和库/)
  assert.doesNotMatch(policy, /不自我辩护/)
  assert.doesNotMatch(policy, /不列能力对照表/)
  assert.doesNotMatch(policy, /不主动展开后续方案/)
})

test('long design guidance stays in the foreground Pi chat instead of routing to start_long_design', async () => {
  const loader = createBoardxResourceLoader('C:/Boardx/project', 'normal', true)
  await loader.reload()
  const appended = loader.getAppendSystemPrompt().join('\n')
  assert.match(appended, /留在当前聊天会话前台持续完成/)
  assert.match(appended, /不要转交后台长程流程或其他会话/)
  assert.match(appended, /检索、选型、EDA 操作、仿真与核验/)
  assert.match(appended, /直到任务完成或确实受阻/)
  assert.match(appended, /只询问会阻止安全或正确完成的关键问题/)
  assert.match(appended, /不要预先输出详尽计划，也不要重复汇报阶段进度/)
  assert.match(appended, /只依据工具回执和实际核验结果报告结论/)
  assert.match(appended, /EDA、写入、仿真和安全约束仍按现有规则执行/)
  assert.match(appended, /关键决策、可能改变设计的关键写入前以及最终交付前使用 design_checkpoint/)
  assert.match(appended, /普通工具调用、局部操作和一般咨询不要调用/)
  assert.match(appended, /在同一前台对话中正常调用/)
  assert.match(appended, /保持聊天连续性/)
  assert.match(appended, /没有 design_checkpoint 或核验回执支持时不得声称复核通过/)
  assert.doesNotMatch(appended, /start_long_design/)
  assert.doesNotMatch(appended, /design_memory|设计记忆/)
  assert.doesNotMatch(foregroundDesignInstruction, /start_long_design/)
  assert.doesNotMatch(foregroundDesignInstruction, /第一个工具必须/)
})
