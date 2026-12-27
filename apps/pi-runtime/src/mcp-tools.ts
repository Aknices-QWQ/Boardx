// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Type } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

type ServerConfig = {
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
}

type McpConfig = { mcpServers?: Record<string, ServerConfig> }

const lcscEndpoint = 'https://agent.szlcsc.com/mcp'
const lcscTools = [
  'search_components', 'get_component_detail', 'get_datasheet_info', 'find_alternatives', 'create_bom',
  'get_bom_progress', 'get_bom_page_url', 'get_spot_pre_order_url', 'match_components', 'get_more_channels',
  'convert_product_code', 'search_channel_products', 'get_component_details_list',
]
const lcscCredentialPath = join(resolve(process.env.LOCALAPPDATA ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'Boardx'), 'lcsc-credentials.json')
const lcscNamespace = {
  name: 'mcp__lcsc',
  aliases: ['lcsc'],
  description: '立创商城元器件与工业品：搜索、详情、替代料、规格书、渠道、BOM 和现货链接。商城数据仅以工具返回为准。',
  instructions: '所有商城商品信息必须来自本组工具返回；不得编造字段或拼接商品、BOM、规格书链接。只生成链接，不代用户下单或支付。API Key 不得放入工具参数或回复。',
}
type LcscConnectionStatus = {
  apiKeyConfigured: boolean
  endpointConfigured: boolean
  connected: boolean
  tools: string[]
  missingTools: string[]
  webViewEnabled: boolean
  error?: string
}

export class LcscMcpSettings {
  private apiKey = ''
  private webViewEnabled = false
  private pendingWrite: Promise<unknown> = Promise.resolve()
  private liveStatus: LcscConnectionStatus = {
    apiKeyConfigured: false, endpointConfigured: true, connected: false, tools: [], missingTools: lcscTools, webViewEnabled: false, error: '尚未连接',
  }

  async load() {
    try {
      const stored = JSON.parse(await readFile(lcscCredentialPath, 'utf8')) as { apiKey?: unknown; webViewEnabled?: unknown }
      if (stored.apiKey !== null && stored.apiKey !== undefined) this.apiKey = validateLcscKey(stored.apiKey)
      this.webViewEnabled = stored.webViewEnabled === true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('无法读取立创商城凭据文件。')
    }
  }

  status(): LcscConnectionStatus {
    return { ...this.liveStatus, apiKeyConfigured: Boolean(this.apiKey), webViewEnabled: this.webViewEnabled }
  }

  setLiveStatus(status: LcscConnectionStatus) {
    this.liveStatus = status
  }

  async save(value: unknown) {
    const key = validateLcscKey(value)
    const operation = this.pendingWrite.then(async () => {
      try {
        await mkdir(dirname(lcscCredentialPath), { recursive: true })
        const temp = `${lcscCredentialPath}.tmp`
        await writeFile(temp, JSON.stringify({ apiKey: key, webViewEnabled: this.webViewEnabled }), { encoding: 'utf8', mode: 0o600 })
        await rename(temp, lcscCredentialPath)
      } catch {
        throw new Error('无法保存立创商城凭据，请检查本机配置目录权限。')
      }
      this.apiKey = key
      return this.status()
    })
    this.pendingWrite = operation.catch(() => undefined)
    return operation
  }

  async remove() {
    const operation = this.pendingWrite.then(async () => {
      try {
        await mkdir(dirname(lcscCredentialPath), { recursive: true })
        const temp = `${lcscCredentialPath}.tmp`
        await writeFile(temp, JSON.stringify({ apiKey: null, webViewEnabled: this.webViewEnabled }), { encoding: 'utf8', mode: 0o600 })
        await rename(temp, lcscCredentialPath)
      } catch {
        throw new Error('无法移除立创商城凭据。')
      }
      this.apiKey = ''
      return this.status()
    })
    this.pendingWrite = operation.catch(() => undefined)
    return operation
  }

  setWebViewEnabled(value: unknown) {
    if (typeof value !== 'boolean') throw new Error('WebView2 开关值无效。')
    const operation = this.pendingWrite.then(async () => {
      try {
        await mkdir(dirname(lcscCredentialPath), { recursive: true })
        const temp = `${lcscCredentialPath}.tmp`
        await writeFile(temp, JSON.stringify({ apiKey: this.apiKey || null, webViewEnabled: value }), { encoding: 'utf8', mode: 0o600 })
        await rename(temp, lcscCredentialPath)
      } catch {
        throw new Error('无法保存立创商城 WebView2 设置。')
      }
      this.webViewEnabled = value
      return this.status()
    })
    this.pendingWrite = operation.catch(() => undefined)
    return operation
  }

  async connect(apiKey = this.apiKey) {
    if (!apiKey) return { tools: [], status: { ...this.status(), webViewEnabled: this.webViewEnabled, error: '尚未配置 API Key' }, close: async () => {} }
    const client = new Client({ name: 'boardx-lcsc', version: '1.0.0' })
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(lcscEndpoint), {
        requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
      }))
      const listed = await client.listTools()
      const byName = new Map(listed.tools.map(tool => [tool.name, tool]))
      const tools: ToolDefinition<any>[] = []
      for (const name of lcscTools) {
        const tool = byName.get(name)
        if (!tool) continue
        tools.push({
          name: `lcsc_${name}`,
          label: `立创商城：${name}`,
          description: tool.description ?? `立创商城工具 ${name}`,
          promptSnippet: `立创商城工具组：${name}`,
          namespace: lcscNamespace,
          promptGuidelines: ['按本组服务端 inputSchema 传参；只依据工具返回的数据和链接作答。'],
          parameters: Type.Unsafe<Record<string, unknown>>(tool.inputSchema),
          execute: async (_id, params, signal) => {
            const result = await client.callTool({ name, arguments: params as Record<string, unknown> }, CallToolResultSchema, { signal }) as CallToolResult
            const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = []
            for (const item of result.content) {
              if (item.type === 'text') content.push({ type: 'text', text: item.text })
              if (item.type === 'image') content.push({ type: 'image', data: item.data, mimeType: item.mimeType })
            }
            if (!content.length) content.push({ type: 'text', text: JSON.stringify(result.structuredContent ?? result) })
            return { content, details: { server: 'lcsc', tool: name, result: result.structuredContent ?? null }, isError: result.isError === true }
          },
        })
      }
      const missingTools = lcscTools.filter(name => !byName.has(name))
      const connectionStatus = { apiKeyConfigured: true, endpointConfigured: true, connected: true, tools: tools.map(tool => tool.name.replace('lcsc_', '')), missingTools, webViewEnabled: this.webViewEnabled, error: missingTools.length ? `服务端缺少工具：${missingTools.join(', ')}` : undefined }
      return {
        tools: missingTools.length ? [] : tools,
        status: connectionStatus,
        close: async () => client.close().catch(() => undefined),
      }
    } catch (error) {
      await client.close().catch(() => undefined)
      return { tools: [], status: { apiKeyConfigured: true, endpointConfigured: true, connected: false, tools: [], missingTools: lcscTools, webViewEnabled: this.webViewEnabled, error: safeLcscError(error) }, close: async () => {} }
    }
  }
}

function validateLcscKey(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 8192 || /[^\x21-\x7e]/.test(value.trim())) throw new Error('请填写有效的 API Key。')
  return value.trim()
}

function safeLcscError(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  if (/401|403|unauthori[sz]ed|forbidden|api.?key|token/i.test(message)) return '认证失败或服务拒绝连接，请检查 API Key。'
  return '连接立创商城服务失败，请检查网络后重试。'
}

export type McpServerStatus = {
  name: string
  connected: boolean
  tools: string[]
  error?: string
}

export async function connectMcpTools(configPath: string, workspace: string) {
  const clients: Client[] = []
  const statuses: McpServerStatus[] = []
  let config: McpConfig = {}

  try {
    config = JSON.parse(await readFile(configPath, 'utf8')) as McpConfig
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const tools: ToolDefinition<any>[] = []
  for (const [name, serverConfig] of Object.entries(config.mcpServers ?? {})) {
    const client = new Client({ name: 'boardx-pi-runtime', version: '0.1.0' })
    try {
      await client.connect(createTransport(name, serverConfig, workspace))
      const response = await client.listTools()
      clients.push(client)
      statuses.push({ name, connected: true, tools: response.tools.map((tool) => tool.name) })
      for (const tool of response.tools) {
        tools.push({
          name: `mcp_${name}_${tool.name}`.replace(/[^a-zA-Z0-9_-]/g, '_'),
          label: `${name}: ${tool.name}`,
          description: tool.description ?? `MCP tool ${tool.name} from ${name}`,
          promptSnippet: `MCP ${name} tool ${tool.name}`,
          parameters: Type.Unsafe<Record<string, unknown>>(tool.inputSchema),
          execute: async (_toolCallId, params, signal, _onUpdate, _context) => {
            const result = await client.callTool(
              { name: tool.name, arguments: params as Record<string, unknown> },
              CallToolResultSchema,
              { signal },
            ) as CallToolResult
            const content: Array<
              { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
            > = []
            for (const item of result.content) {
              if (item.type === 'text') content.push({ type: 'text', text: item.text })
              if (item.type === 'image') content.push({ type: 'image', data: item.data, mimeType: item.mimeType })
            }
            if (content.length === 0) {
              content.push({ type: 'text', text: JSON.stringify(result.structuredContent ?? result) })
            }
            return {
              content,
              details: { server: name, tool: tool.name, result: result.structuredContent ?? null },
              isError: result.isError === true,
            }
          },
        })
      }
    } catch (error) {
      await client.close().catch(() => undefined)
      statuses.push({
        name,
        connected: false,
        tools: [],
        error: error instanceof Error ? error.message : 'MCP server connection failed.',
      })
    }
  }

  return {
    tools,
    statuses,
    close: async () => {
      await Promise.all(clients.map((client) => client.close().catch(() => undefined)))
    },
  }
}

function createTransport(name: string, config: ServerConfig, workspace: string) {
  if (config.url) {
    return new StreamableHTTPClientTransport(new URL(config.url), {
      requestInit: { headers: config.headers },
    })
  }
  if (!config.command) throw new Error(`MCP server ${name} needs either a url or command.`)

  return new StdioClientTransport({
    command: config.command,
    args: config.args,
    cwd: resolve(workspace, config.cwd ?? '.'),
    env: {
      PATH: process.env.PATH ?? '',
      SYSTEMROOT: process.env.SYSTEMROOT ?? '',
      TEMP: process.env.TEMP ?? '',
      TMP: process.env.TMP ?? '',
      ...config.env,
    },
  })
}
