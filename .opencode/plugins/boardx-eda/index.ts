// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

import { Plugin } from '@opencode/plugin'
import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'

function callRuntime(port: number, token: string, payload: object, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    // Queue admission has its own Runtime deadline. Keep the local transport
    // open until that deadline or the OpenCode tool's cancellation signal.
    const body = JSON.stringify(payload)
    const call = request({ hostname: '127.0.0.1', port, path: '/api/eda-sandboxes/opencode', method: 'POST', signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, response => {
      let output = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { output += chunk })
      response.on('error', reject)
      response.on('end', () => {
        const status = response.statusCode ?? 0
        if (status >= 200 && status < 300) resolve(output)
        else reject(new Error(output || `Boardx EDA Runtime HTTP ${status}`))
      })
    })
    call.on('error', reject)
    call.end(body)
  })
}

export default Plugin.define({
  id: 'boardx-eda-sandbox',
  async setup(ctx) {
    if (process.platform !== 'win32') return
    await ctx.tool.transform(editor => {
      editor.add({
        name: 'boardx_eda',
        description: '操作本会话已登记的嘉立创离线工程。由 Boardx 自动申请和释放沙箱；用 directory 查看目标，用 invoke 执行官方 EDA API。写入后请在同一次调用中保存并验证。不要提供其他工程或宿主 CLI 会话。',
        input: { type: 'object', properties: {
          action: { type: 'string', enum: ['directory', 'invoke'] },
          code: { type: 'string', maxLength: 128000, description: 'invoke 时执行的嘉立创 EDA JavaScript。' },
        }, required: ['action'], additionalProperties: false },
        execute: async (input, context) => {
          const args = input as { action: 'directory' | 'invoke'; code?: string }
          if (args.action === 'invoke') await ctx.permission.assert({
            sessionID: context.sessionID, agent: context.agent,
            source: { type: 'tool', messageID: context.messageID, id: context.id },
            action: 'boardx_eda.invoke', resources: [context.sessionID], save: [context.sessionID],
          })
          const data = process.env.BOARDX_EDA_SANDBOX_ROOT ?? join(process.env.LOCALAPPDATA ?? homedir(), 'Boardx', 'eda-sandboxes')
          const token = await readFile(join(data, 'opencode-token'), 'utf8')
          const body = await callRuntime(Number(process.env.PI_RUNTIME_PORT ?? 4180), token.trim(), { ...args, session: context.sessionID }, context.signal)
          return { content: body }
        },
      })
    })
  },
})
