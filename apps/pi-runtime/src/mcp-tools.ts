import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Type } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

type ServerConfig = {
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
}

type McpConfig = { mcpServers?: Record<string, ServerConfig> }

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
    const client = new Client({ name: 'forge-lab-pi-runtime', version: '0.1.0' })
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
