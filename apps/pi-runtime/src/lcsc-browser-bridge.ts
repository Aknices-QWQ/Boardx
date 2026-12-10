import { randomUUID } from 'node:crypto'

export type LcscBrowserCommand = {
  id: string
  method: string
  params: Record<string, unknown>
}

type PendingCommand = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

type LoginStatus = {
  required: boolean
  message: string
}

const commandQueue: LcscBrowserCommand[] = []
const pendingCommands = new Map<string, PendingCommand>()
let loginStatus: LoginStatus = { required: false, message: '' }
let resumeLogin: (() => void) | undefined

export function executeLcscBrowserCommand(method: string, params: Record<string, unknown> = {}) {
  const id = randomUUID()
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCommands.delete(id)
      const queuedIndex = commandQueue.findIndex((command) => command.id === id)
      if (queuedIndex >= 0) commandQueue.splice(queuedIndex, 1)
      reject(new Error('Boardx WebView2 未能在 30 秒内完成立创商城操作。'))
    }, 30_000)
    pendingCommands.set(id, { resolve, reject, timer })
    commandQueue.push({ id, method, params })
  })
}

export async function diagnoseLcscWebView() {
  const expression = `JSON.stringify((() => {
    const body = document.body?.innerText || '';
    const visible = element => {
      const rectangle = element.getBoundingClientRect();
      return rectangle.width > 0 && rectangle.height > 0
        && getComputedStyle(element).visibility !== 'hidden';
    };
    const loginLinkVisible = Array.from(document.querySelectorAll('a,button')).some(element =>
      visible(element) && /^(登录|请登录|登录\\s*\\/\\s*注册)$/.test((element.innerText || '').trim())
    );
    const accountLinkVisible = Boolean(document.querySelector('a[href*=\"/member/center\"],a[href*=\"/member/workbench\"]'));
    const accountGreetingVisible = /您好[，,]?/.test(body);
    const loginPromptVisible = /请先登录|登录后继续|请登录/.test(body);
    const authenticationState = accountLinkVisible && accountGreetingVisible
      ? 'authenticated'
      : loginPromptVisible && !accountLinkVisible
        ? 'login_required'
        : 'unknown';
    return {
      host: location.hostname,
      readyState: document.readyState,
      authenticationState,
      loginPromptVisible,
      loginLinkVisible,
      accountLinkVisible,
      accountGreetingVisible
    };
  })())`;
  const page = await executeLcscBrowserCommand('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (typeof page !== 'string') throw new Error('WebView2 diagnostic returned an unreadable result.');

  return {
    windowFound: true,
    mainDomain: 'szlcsc.com',
    loginTaskWaiting: loginStatus.required,
    page: JSON.parse(page) as {
      host: string
      readyState: string
      loginPromptVisible: boolean
      loginLinkVisible: boolean
      accountLinkVisible: boolean
      accountGreetingVisible: boolean
    },
  };
}

export function takeLcscBrowserCommand() {
  return commandQueue.shift() ?? null
}

export function completeLcscBrowserCommand(id: string, result: unknown, error?: string) {
  const pending = pendingCommands.get(id)
  if (!pending) return false
  clearTimeout(pending.timer)
  pendingCommands.delete(id)
  if (error) pending.reject(new Error(error))
  else pending.resolve(result)
  return true
}

export function getLcscLoginStatus() {
  return loginStatus
}

export async function pauseForLcscLogin(message = '立创商城要求登录或安全验证。') {
  loginStatus = { required: true, message }
  await new Promise<void>((resolve) => { resumeLogin = resolve })
  loginStatus = { required: false, message: '' }
  resumeLogin = undefined
}

export function resumeLcscLogin() {
  if (!loginStatus.required || !resumeLogin) return false
  const resume = resumeLogin
  resumeLogin = undefined
  resume()
  return true
}
