// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { WebSocketServer, WebSocket } from 'ws'
import type { Server } from 'node:http'
import { randomUUID } from 'node:crypto'

const protocolName = 'boardx-easyeda-l2'
const protocolVersion = 1
const requestTimeoutMs = 30_000

type ConnectedPlugin = { socket: WebSocket; connectedAt: string; lastHeartbeatAt: number; extensionVersion?: string }
type PendingRequest = { plugin: ConnectedPlugin; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
type PluginRequest = { type: 'request'; id: string; method: string; params: unknown }

const pending = new Map<string, PendingRequest>()
const connectedPlugins = new Set<ConnectedPlugin>()

function parseJson(data: WebSocket.RawData): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(data.toString()) as unknown
    return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

function settlePending(id: string, result?: unknown, error?: string, plugin?: ConnectedPlugin) {
  const item = pending.get(id)
  if (!item || (plugin && item.plugin !== plugin)) return
  clearTimeout(item.timer)
  pending.delete(id)
  if (error) item.reject(new Error(error))
  else item.resolve(result)
}

export function attachEasyedaExtensionBridge(server: Server) {
  const webSocketServer = new WebSocketServer({ noServer: true, maxPayload: 1_000_000 })
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/api/easyeda/l2') return
    webSocketServer.handleUpgrade(request, socket, head, webSocket => webSocketServer.emit('connection', webSocket, request))
  })

  webSocketServer.on('connection', socket => {
    const plugin: ConnectedPlugin = { socket, connectedAt: new Date().toISOString(), lastHeartbeatAt: Date.now() }
    connectedPlugins.add(plugin)
    socket.send(JSON.stringify({ type: 'handshake', service: protocolName, version: protocolVersion }))
    const heartbeat = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return
      if (Date.now() - plugin.lastHeartbeatAt > 20_000) {
        socket.close(4000, 'L2 heartbeat timeout')
        return
      }
      socket.send(JSON.stringify({ type: 'ping', service: protocolName, version: protocolVersion }))
    }, 5000)

    socket.on('message', raw => {
      const message = parseJson(raw)
      if (!message) return
      if (message.type === 'pong' && message.service === protocolName && message.version === protocolVersion) {
        plugin.lastHeartbeatAt = Date.now()
        return
      }
      if (message.type === 'hello' && message.service === protocolName && message.version === protocolVersion) {
        plugin.extensionVersion = typeof message.extensionVersion === 'string' ? message.extensionVersion : undefined
        plugin.lastHeartbeatAt = Date.now()
        return
      }
      if (message.type === 'response' && typeof message.id === 'string') {
        plugin.lastHeartbeatAt = Date.now()
        if (message.success === true) settlePending(message.id, message.result, undefined, plugin)
        else settlePending(message.id, undefined, typeof message.error === 'string' ? message.error : '嘉立创 EDA L2 插件操作失败。', plugin)
      }
    })

    socket.on('close', () => {
      clearInterval(heartbeat)
      connectedPlugins.delete(plugin)
      for (const [id, item] of pending) {
        if (item.plugin !== plugin) continue
        clearTimeout(item.timer)
        item.reject(new Error('嘉立创 EDA L2 插件连接中断。应用状态未知，请刷新原理图后再重试。'))
        pending.delete(id)
      }
    })

    socket.on('error', () => {
      clearInterval(heartbeat)
      connectedPlugins.delete(plugin)
    })
  })

  return webSocketServer
}

export function getEasyedaExtensionStatus() {
  return getAvailablePlugins().map(plugin => ({
    connected: true,
    connectedAt: plugin.connectedAt,
    extensionVersion: plugin.extensionVersion ?? null,
  }))
}

export function isEasyedaExtensionConnected() {
  return getAvailablePlugins().length > 0
}

function getAvailablePlugins() {
  const now = Date.now()
  return [...connectedPlugins]
    .filter(plugin => plugin.socket.readyState === WebSocket.OPEN && plugin.extensionVersion && now - plugin.lastHeartbeatAt <= 20_000)
    .sort((left, right) => (right.extensionVersion ?? '').localeCompare(left.extensionVersion ?? '', undefined, { numeric: true }) || right.lastHeartbeatAt - left.lastHeartbeatAt)
}

export async function callEasyedaExtension<T>(method: string, params: unknown): Promise<T> {
  const plugins = getAvailablePlugins()
  if (!plugins.length) throw new Error('嘉立创 EDA L2 插件未连接。')
  const canFailOver = ['getCurrentContext', 'getContext', 'listObjects', 'searchDevices', 'getSimulationNetlist'].includes(method)
  let lastError: unknown
  for (const plugin of canFailOver ? plugins : plugins.slice(0, 1)) {
    try {
      return await sendPluginRequest<T>(plugin, method, params)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error('嘉立创 EDA L2 请求失败。')
}

function sendPluginRequest<T>(plugin: ConnectedPlugin, method: string, params: unknown): Promise<T> {
  if (plugin.socket.readyState !== WebSocket.OPEN) {
    connectedPlugins.delete(plugin)
    throw new Error('嘉立创 EDA L2 插件连接已关闭。')
  }
  const id = randomUUID()
  const request: PluginRequest = { type: 'request', id, method, params }
  const result = new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      connectedPlugins.delete(plugin)
      plugin.socket.close(4001, 'L2 request timeout')
      reject(new Error('嘉立创 EDA L2 插件请求超时。若这是写入操作，请先刷新图页确认实际结果再重试。'))
    }, requestTimeoutMs)
    pending.set(id, { plugin, resolve, reject, timer })
  })
  plugin.socket.send(JSON.stringify(request), error => {
    if (error) {
      connectedPlugins.delete(plugin)
      settlePending(id, undefined, error.message, plugin)
    }
  })
  return result as Promise<T>
}
