import { Agent, request as undiciRequest } from 'undici'
import { Type } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { executeLcscBrowserCommand, pauseForLcscLogin } from './lcsc-browser-bridge.js'

type CategoryLink = {
  name: string
  url: string
  id: string
}

type FilterValue = string | { min?: number; max?: number }
type FilterSelection = { facet: string; value: FilterValue }

export type LcscCatalogRequest = {
  action: 'list_categories' | 'open_category' | 'search'
  category?: string
  query?: string
  filters?: FilterSelection[]
  maxResults?: number
}

const CATALOG_URL = 'https://www.szlcsc.com/catalog.html'
const CATEGORY_HOST = 'list.szlcsc.com'
const directDispatcher = new Agent()
const MAX_PAGE_TEXT_LENGTH = 18_000
const MAX_FILTERS = 12

let activeSearch: Promise<void> = Promise.resolve()

const filterValueSchema = Type.Union([
  Type.String({ minLength: 1, maxLength: 120 }),
  Type.Object({
    min: Type.Optional(Type.Number()),
    max: Type.Optional(Type.Number()),
  }),
])

const catalogParameters = Type.Object({
  action: Type.Union([
    Type.Literal('list_categories'),
    Type.Literal('open_category'),
    Type.Literal('search'),
  ]),
  category: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
  filters: Type.Optional(Type.Array(Type.Object({
    facet: Type.String({ minLength: 1, maxLength: 80 }),
    value: filterValueSchema,
  }), { maxItems: MAX_FILTERS })),
  maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
})

class BoardxWebViewConnection {
  command(method: string, params: Record<string, unknown> = {}) {
    return executeLcscBrowserCommand(method, params)
  }
}

async function withSearchLock<T>(operation: () => Promise<T>): Promise<T> {
  const previous = activeSearch
  let release: (() => void) | undefined
  activeSearch = new Promise<void>((resolve) => { release = resolve })
  await previous
  try {
    return await operation()
  } finally {
    release?.()
  }
}

async function connectToCatalogPage() {
  return { connection: new BoardxWebViewConnection() }
}

async function evaluate<T>(connection: BoardxWebViewConnection, expression: string): Promise<T> {
  const value = await connection.command('Runtime.evaluate', {
    expression: `JSON.stringify(${expression})`,
    returnByValue: true,
    awaitPromise: true,
  })
  if (typeof value !== 'string') throw new Error('Boardx WebView2 页面没有返回可读结果。')
  return JSON.parse(value) as T
}

async function waitFor<T>(
  connection: BoardxWebViewConnection,
  read: () => Promise<T | undefined>,
  timeoutMs = 30_000,
  resumeUrl = CATALOG_URL,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const state = await evaluatePageState(connection)
      if (requiresLogin(state)) {
        await pauseForLcscLogin()
        await connection.command('Page.navigate', { url: resumeUrl })
        continue
      }
      const value = await read()
      if (value !== undefined) return value
    } catch {
      // Retry while the category page is navigating or hydrating.
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error('Boardx 立创商城 WebView2 页面加载超时。')
}

async function evaluatePageState(connection: BoardxWebViewConnection) {
  return evaluate<{
    url: string
    title: string
    readyState: string
    text: string
  }>(connection, `(() => ({
    url: location.href,
    title: document.title,
    readyState: document.readyState,
    text: (document.body?.innerText || '').slice(0, ${MAX_PAGE_TEXT_LENGTH})
  }))()`)
}

function requiresLogin(state: { url: string; text: string }) {
  return /您好[，,]?\s*请\s*登录|请先登录|登录后继续/.test(state.text)
    || /\/(?:login|signin|sign-in)(?:\/|$)/i.test(new URL(state.url).pathname)
}

async function navigateToCatalog(connection: BoardxWebViewConnection) {
  await connection.command('Page.navigate', { url: CATALOG_URL })
  await waitFor(connection, async () => {
    const state = await evaluatePageState(connection)
    return state.url === CATALOG_URL
      && state.readyState === 'complete'
      && await evaluate<boolean>(connection, "!!document.querySelector('#global-search-input')")
      ? state
      : undefined
  })
}

function normalizeCategoryName(value: string) {
  return value.replace(/（[\d,]+）$/, '').trim().toLocaleLowerCase()
}

async function readCategories(connection: BoardxWebViewConnection, query = '', maxResults = 60) {
  const queryLiteral = JSON.stringify(query.trim().toLocaleLowerCase())
  const maxResultsLiteral = Math.max(1, Math.min(maxResults, 120))
  return evaluate<CategoryLink[]>(connection, `(() => {
    const query = ${queryLiteral};
    const maxResults = ${maxResultsLiteral};
    const categories = Array.from(document.querySelectorAll('a[href]'))
      .map(anchor => {
        const name = (anchor.innerText || '').trim().replace(/（[\\d,]+）$/, '');
        const url = new URL(anchor.href);
        const id = url.pathname.match(/^\\/catalog\\/(\\d+)\\.html$/)?.[1];
        return { name, id, url: id ? 'https://' + url.host + url.pathname : '' };
      })
      .filter(category => category.name && category.id && category.url)
      .filter(category => !query || category.name.toLocaleLowerCase().includes(query));
    return categories.slice(0, maxResults);
  })()`)
}

async function openCategory(connection: BoardxWebViewConnection, requestedCategory: string) {
  await navigateToCatalog(connection)
  const categoryLiteral = JSON.stringify(normalizeCategoryName(requestedCategory))
  const selection = await evaluate<{
    status: 'opened' | 'missing' | 'ambiguous'
    selected?: CategoryLink
    candidates?: CategoryLink[]
  }>(connection, `(() => {
    const requested = ${categoryLiteral};
    const normalize = value => value.replace(/（[\\d,]+）$/, '').trim().toLocaleLowerCase();
    const categories = Array.from(document.querySelectorAll('a[href]'))
      .map(anchor => {
        const name = (anchor.innerText || '').trim().replace(/（[\\d,]+）$/, '');
        const url = new URL(anchor.href);
        const id = url.pathname.match(/^\\/catalog\\/(\\d+)\\.html$/)?.[1];
        return { anchor, category: { name, id, url: id ? 'https://' + url.host + url.pathname : '' } };
      })
      .filter(item => item.category.name && item.category.id && item.category.url);
    const exact = categories.filter(item => normalize(item.category.name) === requested);
    const matching = exact.length ? exact : categories.filter(item => normalize(item.category.name).includes(requested));
    if (matching.length === 0) return { status: 'missing', candidates: [] };
    if (matching.length > 1) return { status: 'ambiguous', candidates: matching.slice(0, 12).map(item => item.category) };
    const selected = matching[0];
    selected.anchor.click();
    return { status: 'opened', selected: selected.category };
  })()`)

  if (selection.status !== 'opened' || !selection.selected) {
    const candidates = selection.candidates ?? []
    const message = selection.status === 'ambiguous'
      ? `分类名称“${requestedCategory}”匹配多个类别，请从候选类别中选择。`
      : `分类页没有找到“${requestedCategory}”。`
    return { error: message, candidates }
  }

  await waitFor(connection, async () => {
    const state = await evaluatePageState(connection)
    const url = new URL(state.url)
    return url.hostname === CATEGORY_HOST
      && /^\/catalog\/\d+\.html$/.test(url.pathname)
      && state.readyState === 'complete'
      ? state
      : undefined
  }, 30_000, selection.selected.url)
  await new Promise((resolve) => setTimeout(resolve, 1_200))
  return { category: selection.selected }
}

async function readCategorySnapshot(connection: BoardxWebViewConnection, maxResults: number) {
  const limit = Math.max(1, Math.min(maxResults, 20))
  return evaluate<{
    url: string
    title: string
    summary: string
    authenticationRequired: boolean
    facets: Array<{ name: string; options: string[]; hasSearch: boolean; hasRange: boolean }>
    components: Array<{ model: string; url: string; visibleText: string }>
    visibleText: string
  }>(connection, `(() => {
    const visibleText = (document.body?.innerText || '').trim().slice(0, ${MAX_PAGE_TEXT_LENGTH});
    const authenticationRequired = /您好[，,]?\\s*请\\s*登录|请先登录|登录后继续/.test(visibleText)
      || /\\/(?:login|signin|sign-in)(?:\\/|$)/i.test(location.pathname);
    const filterBar = Array.from(document.querySelectorAll('ul'))
      .find(list => list.className.includes('overflow-x-auto') && list.querySelector('h2'));
    const facets = Array.from(filterBar?.querySelectorAll('h2') || [])
      .map(heading => {
        const group = heading.parentElement?.parentElement;
        if (!group) return null;
        const options = Array.from(group.querySelectorAll('li[title],li'))
          .map(option => (option.getAttribute('title') || option.innerText || '').trim())
          .filter(Boolean)
          .slice(0, 50);
        const hasSearch = Boolean(group.querySelector('input[placeholder="搜索筛选条件"]'));
        const hasRange = Boolean(group.querySelector('input[placeholder="最小值"]') && group.querySelector('input[placeholder="最大值"]'));
        if (!options.length && !hasSearch && !hasRange) return null;
        return {
          name: (heading.innerText || '').trim(),
          options,
          hasSearch,
          hasRange
        };
      })
      .filter(Boolean);
    const components = [];
    if (!authenticationRequired) {
      const links = Array.from(document.querySelectorAll('a[href*="item.szlcsc.com/"]')).slice(0, 80);
      const seen = new Set();
      for (const link of links) {
        const model = (link.innerText || '').trim();
        const url = new URL(link.href);
        const cleanUrl = 'https://' + url.host + url.pathname;
        if (!model || seen.has(cleanUrl)) continue;
        seen.add(cleanUrl);
        let card = link;
        for (let depth = 0; card && depth < 8; depth++, card = card.parentElement) {
          const text = (card.innerText || '').trim();
          if (text.includes('编号') && (text.includes('价格梯度') || text.includes('近30天最低价')) && text.includes('库存')) {
            components.push({ model, url: cleanUrl, visibleText: text.slice(0, 4500) });
            break;
          }
        }
        if (components.length >= ${limit}) break;
      }
    }
    const summary = visibleText.match(/自营结果数[^\\n]*/)?.[0] || '';
    return { url: location.href, title: document.title, summary, authenticationRequired, facets, components, visibleText };
  })()`)
}

async function typeIntoInput(connection: BoardxWebViewConnection, inputExpression: string, value: string) {
  const focusResult = await evaluate<{ found: boolean }>(connection, `(() => {
    const input = ${inputExpression};
    if (!(input instanceof HTMLInputElement)) return { found: false };
    input.focus();
    input.select();
    return { found: true };
  })()`)
  if (!focusResult.found) return false
  if (value) await connection.command('Input.insertText', { text: value })
  return true
}

async function pressEnter(connection: BoardxWebViewConnection) {
  await connection.command('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
  })
  await connection.command('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
  })
}

async function applyFilter(connection: BoardxWebViewConnection, filter: FilterSelection) {
  const facetLiteral = JSON.stringify(filter.facet.trim())

  if (typeof filter.value !== 'string') {
    const minValue = filter.value.min === undefined ? '' : String(filter.value.min)
    const maxValue = filter.value.max === undefined ? '' : String(filter.value.max)
    const rangeResult = await evaluate<{ found: boolean; minimum: boolean; maximum: boolean }>(connection, `(() => {
      const heading = Array.from(document.querySelectorAll('h2')).find(item => (item.innerText || '').trim() === ${facetLiteral});
      const group = heading?.parentElement?.parentElement;
      const min = group?.querySelector('input[placeholder="最小值"]');
      const max = group?.querySelector('input[placeholder="最大值"]');
      if (!min || !max) return { found: false, minimum: false, maximum: false };
      return { found: true, minimum: min === document.activeElement, maximum: max === document.activeElement };
    })()`)
    if (!rangeResult.found) return { facet: filter.facet, applied: false, error: '此类别没有对应的数值范围筛选器。' }
    const rangeInputs = await evaluate<string[]>(connection, `(() => {
      const heading = Array.from(document.querySelectorAll('h2')).find(item => (item.innerText || '').trim() === ${facetLiteral});
      const group = heading?.parentElement?.parentElement;
      return Array.from(group?.querySelectorAll('input[placeholder="最小值"],input[placeholder="最大值"]') || [])
        .map(input => input.placeholder);
    })()`)
    for (let index = 0; index < rangeInputs.length; index += 1) {
      const value = index === 0 ? minValue : maxValue
      const placeholder = rangeInputs[index]
      const placeholderLiteral = JSON.stringify(placeholder)
      const inputExpression = `(() => { const heading = Array.from(document.querySelectorAll('h2')).find(item => (item.innerText || '').trim() === ${facetLiteral}); return heading?.parentElement?.parentElement?.querySelector('input[placeholder=' + ${placeholderLiteral} + ']') ?? null; })()`
      await typeIntoInput(connection, inputExpression, value)
    }
    await pressEnter(connection)
    await new Promise((resolve) => setTimeout(resolve, 700))
    return { facet: filter.facet, value: filter.value, applied: true }
  }

  const valueLiteral = JSON.stringify(filter.value.trim())
  const firstAttempt = await clickFacetOption(connection, facetLiteral, valueLiteral)
  if (firstAttempt.clicked) return { facet: filter.facet, value: filter.value, applied: true }
  if (!firstAttempt.hasSearch) {
    return { facet: filter.facet, value: filter.value, applied: false, availableOptions: firstAttempt.options }
  }

  const searchInputSelector = `(() => { const heading = Array.from(document.querySelectorAll('h2')).find(item => (item.innerText || '').trim() === ${facetLiteral}); return heading?.parentElement?.parentElement?.querySelector('input[placeholder="搜索筛选条件"]') ?? null; })()`
  const searchInput = await evaluate<{ found: boolean }>(connection, `({ found: Boolean(${searchInputSelector}) })`)
  if (!searchInput.found) return { facet: filter.facet, value: filter.value, applied: false, availableOptions: firstAttempt.options }

  await typeIntoInput(connection, searchInputSelector, filter.value)
  await new Promise((resolve) => setTimeout(resolve, 300))
  const searchedAttempt = await clickFacetOption(connection, facetLiteral, valueLiteral)
  if (!searchedAttempt.clicked) {
    return { facet: filter.facet, value: filter.value, applied: false, availableOptions: searchedAttempt.options }
  }
  return { facet: filter.facet, value: filter.value, applied: true }
}

async function clickFacetOption(connection: BoardxWebViewConnection, facetLiteral: string, valueLiteral: string) {
  return evaluate<{ clicked: boolean; hasSearch: boolean; options: string[] }>(connection, `(() => {
    const heading = Array.from(document.querySelectorAll('h2')).find(item => (item.innerText || '').trim() === ${facetLiteral});
    const group = heading?.parentElement?.parentElement;
    if (!group) return { clicked: false, hasSearch: false, options: [] };
    const options = Array.from(group.querySelectorAll('li[title],li'));
    const option = options.find(item => (item.getAttribute('title') || item.innerText || '').trim() === ${valueLiteral});
    if (option) {
      option.click();
      return { clicked: true, hasSearch: Boolean(group.querySelector('input[placeholder="搜索筛选条件"]')), options: [] };
    }
    return {
      clicked: false,
      hasSearch: Boolean(group.querySelector('input[placeholder="搜索筛选条件"]')),
      options: options.map(item => (item.getAttribute('title') || item.innerText || '').trim()).filter(Boolean).slice(0, 30)
    };
  })()`)
}

async function searchWithinCategory(connection: BoardxWebViewConnection, query: string) {
  const input = await typeIntoInput(connection, "document.querySelector('input[placeholder=\"在结果中再搜索\"]')", query)
  if (!input) throw new Error('当前类别页没有“在结果中再搜索”输入框。')
  await pressEnter(connection)
  await new Promise((resolve) => setTimeout(resolve, 1_000))
}

async function runCatalogRequest(request: LcscCatalogRequest) {
  return withSearchLock(async () => {
    const { connection } = await connectToCatalogPage()
    if (request.action === 'list_categories') {
      await navigateToCatalog(connection)
      const categories = await readCategories(connection, request.query, request.maxResults)
      return { page: CATALOG_URL, categories }
    }

    const category = request.category?.trim()
    if (!category) throw new Error('此操作需要提供分类名称。请先用 list_categories 查询分类。')
    const opened = await openCategory(connection, category)
    if ('error' in opened) return opened

    let page = await readCategorySnapshot(connection, request.maxResults ?? 10)
    if (page.authenticationRequired) {
      await pauseForLcscLogin()
      await connection.command('Page.navigate', { url: opened.category.url })
      await waitFor(connection, async () => {
        const state = await evaluatePageState(connection)
        const url = new URL(state.url)
        return url.hostname === CATEGORY_HOST && /^\/catalog\/\d+\.html$/.test(url.pathname)
          ? state
          : undefined
      }, 30_000, opened.category.url)
      page = await readCategorySnapshot(connection, request.maxResults ?? 10)
      if (page.authenticationRequired) throw new Error('立创商城登录状态尚未生效，请完成登录后重试。')
    }

    const filters: Array<Record<string, unknown>> = []
    for (const filter of request.filters ?? []) filters.push(await applyFilter(connection, filter))
    const failedFilter = filters.find((filter) => filter.applied !== true)
    if (failedFilter) {
      return { ...opened, filters, error: `未能应用筛选条件“${String(failedFilter.facet)}”。请先读取该分类的可用筛选项。` }
    }
    if (request.action === 'search' && request.query?.trim()) {
      await searchWithinCategory(connection, request.query.trim())
    }
    page = await readCategorySnapshot(connection, request.maxResults ?? 10)
    return { ...opened, filters, page }
  })
}

export async function searchLcscCatalog(request: LcscCatalogRequest) {
  if (request.action !== 'list_categories' && !request.category?.trim()) {
    throw new Error('请指定分类名称，或先使用 list_categories 查询分类。')
  }
  if (request.query && request.query.length > 160) throw new Error('分类内搜索词不能超过 160 个字符。')
  if ((request.filters?.length ?? 0) > MAX_FILTERS) throw new Error(`一次最多应用 ${MAX_FILTERS} 个筛选条件。`)
  return runCatalogRequest(request)
}

export function createLcscCatalogTool(apiBase: string): ToolDefinition<typeof catalogParameters> {
  return {
    name: 'lcsc_catalog',
    label: 'LCSC catalog selection',
    description: 'Browse the LCSC catalog through Boardx WebView2. List categories, open a category, inspect its visible filters and components, or apply UI filters and a within-category search.',
    promptSnippet: 'Use lcsc_catalog to list categories, open a named category, inspect its available facets and visible components, then search within that category or apply facet filters.',
    parameters: catalogParameters,
    execute: async (_toolCallId, input, signal) => {
      try {
        const response = await undiciRequest(`${apiBase}/api/selection/lcsc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
          signal,
          dispatcher: directDispatcher,
        })
        const body = await response.body.json() as { error?: string; result?: unknown }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          return {
            content: [{ type: 'text', text: body.error ?? '立创商城分类检索失败。' }],
            details: body,
            isError: true,
          }
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(body.result, null, 2) }],
          details: body.result,
        }
      } catch (error) {
        return {
          content: [{ type: 'text', text: error instanceof Error ? error.message : '无法连接立创商城选型接口。' }],
          details: {},
          isError: true,
        }
      }
    },
  }
}
