import assert from 'node:assert/strict'
import test from 'node:test'
import { boardxAgentPolicy } from './agent-policy.js'

test('hardware design policy requires clarification instead of guessing key specifications', () => {
  const policy = boardxAgentPolicy('C:/Boardx/project')
  assert.match(policy, /必须先调用 ask_user/)
  assert.match(policy, /空白图页、常见做法或参考设计都不能作为用户规格/)
  assert.match(policy, /不得基于猜测检索参考设计、选型、仿真或改图/)
  assert.match(policy, /仍有缺项或歧义时继续询问/)
})

test('Sleep policy does not request interactive clarification', () => {
  const policy = boardxAgentPolicy('C:/Boardx/project', 'sleep')
  assert.doesNotMatch(policy, /必须先调用 ask_user/)
  assert.match(policy, /缺少关键规格或目标不唯一则不启动写入/)
})
