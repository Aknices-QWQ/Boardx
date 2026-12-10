type BridgeHealth = { service: string; edaConnected: boolean }
type BridgeResponse<T> = { success?: boolean; result?: T; error?: string }

async function findConnectedBridge(): Promise<string> {
  for (let port = 49620; port <= 49629; port += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) })
      if (!response.ok) continue
      const health = await response.json() as BridgeHealth
      if (health.service === 'easyeda-bridge' && health.edaConnected) return `http://127.0.0.1:${port}`
    } catch {
      // Try the next port in the bridge's documented range.
    }
  }
  throw new Error('嘉立创EDA未连接。请打开嘉立创EDA并确认 API Gateway 扩展已连接。')
}

export async function getCurrentEasyedaProject(): Promise<{ uuid: string; name: string }> {
  const bridge = await findConnectedBridge()
  const response = await fetch(`${bridge}/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'return await eda.dmt_Project.getCurrentProjectInfo();' }),
    signal: AbortSignal.timeout(15000),
  })
  const body = await response.json() as BridgeResponse<{ uuid?: string; friendlyName?: string; name?: string }>
  if (!response.ok || !body.success || !body.result?.uuid) {
    throw new Error(body.error ?? '无法读取当前嘉立创EDA工程。')
  }
  return { uuid: body.result.uuid, name: body.result.friendlyName || body.result.name || '未命名工程' }
}

export async function openEasyedaProject(projectUuid: string): Promise<void> {
  const bridge = await findConnectedBridge()
  const code = `return await eda.dmt_Project.openProject(${JSON.stringify(projectUuid)});`
  const response = await fetch(`${bridge}/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
    signal: AbortSignal.timeout(30000),
  })
  const body = await response.json() as BridgeResponse<boolean>
  if (!response.ok || !body.success || body.result !== true) {
    throw new Error(body.error ?? '嘉立创EDA未能打开关联工程。')
  }
}

export async function createEasyedaProject(name: string): Promise<string> {
  const bridge = await findConnectedBridge()
  const code = `const uuid = await eda.dmt_Project.createProject(${JSON.stringify(name)}); if (!uuid) return undefined; await new Promise(resolve => setTimeout(resolve, 1500)); return uuid;`
  const response = await fetch(`${bridge}/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
    signal: AbortSignal.timeout(45000),
  })
  const body = await response.json() as BridgeResponse<string>
  if (!response.ok || !body.success) {
    throw new Error(body.error ?? '嘉立创EDA创建工程失败。')
  }
  if (!body.result) {
    throw new Error('嘉立创EDA未创建工程。名称可能重复，或当前账号没有创建权限。')
  }
  return body.result
}
