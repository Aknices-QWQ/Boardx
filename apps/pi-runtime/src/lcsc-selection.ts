// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { Agent, request as undiciRequest } from 'undici'
import { Type } from '@sinclair/typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { executeLcscBrowserCommand, pauseForLcscLogin, readLcscPageStateScript } from './lcsc-browser-bridge.js'

type CategoryLink = {
  name: string
  url: string
  id: string
}

type FilterValue = string | { min?: number; max?: number }
type FilterSelection = { facet: string; value: FilterValue }
type FilterResult = FilterSelection & { applied: boolean; error?: string; availableOptions?: string[] }
export type LcscDatasheetLink = { title: string; url: string; hostname: string }
const filterResultLabels: Record<string, string[]> = {
  '品牌归属地': ['品牌归属地'],
  '电阻类型': ['电阻类型'],
  '封装/规格': ['封装', '规格'],
}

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
  url: string,
  read: () => Promise<T | undefined>,
  timeoutMessage = 'Boardx 立创商城 WebView2 页面加载超时。',
  restoreSearch?: () => Promise<void>,
) {
  let deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    let state: { url: string; readyState: string; authenticationState: string }
    try {
      state = await evaluate<{ url: string; readyState: string; authenticationState: string }>(
        connection, readLcscPageStateScript,
      )
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250))
      continue
    }
    if (state.readyState === 'complete' && state.authenticationState === 'login_required') {
      await pauseForLcscLogin()
      await connection.command('Page.navigate', { url })
      await restoreSearch?.()
      deadline = Date.now() + 30_000
    } else if (state.url === url && state.readyState === 'complete') {
      try {
        const value = await read()
        if (value !== undefined) return value
      } catch {
        // Retry while the category results are navigating or hydrating.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(timeoutMessage)
}

async function navigateToCatalog(connection: BoardxWebViewConnection) {
  await connection.command('Page.navigate', { url: CATALOG_URL })
  await waitFor(connection, CATALOG_URL, async () =>
    (await readCategories(connection, '', 1)).length ? true : undefined)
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
        const id = url.hostname === ${JSON.stringify(CATEGORY_HOST)} && url.pathname.match(/^\\/catalog\\/(\\d+)\\.html$/)?.[1];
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
        const id = url.hostname === ${JSON.stringify(CATEGORY_HOST)} && url.pathname.match(/^\\/catalog\\/(\\d+)\\.html$/)?.[1];
        return { name, id, url: id ? 'https://' + url.host + url.pathname : '' };
      })
      .filter(category => category.name && category.id && category.url);
    const unique = Array.from(new Map(categories.map(category => [category.id, category])).values());
    const exact = unique.filter(category => normalize(category.name) === requested);
    const matching = exact.length ? exact : unique.filter(category => normalize(category.name).includes(requested));
    if (matching.length === 0) return { status: 'missing', candidates: [] };
    if (matching.length > 1) return { status: 'ambiguous', candidates: matching.slice(0, 12) };
    return { status: 'opened', selected: matching[0] };
  })()`)

  if (selection.status !== 'opened' || !selection.selected) {
    const candidates = selection.candidates ?? []
    const message = selection.status === 'ambiguous'
      ? `分类名称“${requestedCategory}”匹配多个类别，请从候选类别中选择。`
      : `分类页没有找到“${requestedCategory}”。`
    return { error: message, candidates }
  }

  await connection.command('Page.navigate', { url: selection.selected.url })
  return { category: selection.selected }
}

async function readCategorySnapshot(connection: BoardxWebViewConnection, maxResults: number) {
  const limit = Math.max(1, Math.min(maxResults, 20))
  return evaluate<{
    url: string
    title: string
    summary: string
    facets: Array<{ name: string; options: string[]; hasSearch: boolean; hasRange: boolean }>
    components: Array<{
      model: string
      url: string
      attributes: Record<string, string>
      description: string
      stock: string
      priceTiers: Array<{ quantity: string; price: string }>
      datasheetLinks: LcscDatasheetLink[]
      visibleText: string
    }>
    visibleText: string
  }>(connection, `(() => {
    const visibleText = (document.body?.innerText || '').trim().slice(0, ${MAX_PAGE_TEXT_LENGTH});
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
    const seen = new Set();
    for (const card of document.querySelectorAll('section[class*="__MainCard"]')) {
      const link = card.querySelector('dl dd a[href*="item.szlcsc.com/"]');
      const model = link?.innerText.trim();
      if (!model || !link.getClientRects().length) continue;
      const url = new URL(link.href);
      if (url.hostname !== 'item.szlcsc.com') continue;
      const cleanUrl = url.origin + url.pathname;
      if (seen.has(cleanUrl)) continue;
      seen.add(cleanUrl);
      const visibleText = card.innerText.trim().slice(0, 4500);
      const lines = visibleText.split('\n').map(line => line.trim()).filter(Boolean);
      const attributeNames = ['品牌','封装','类目','编号','电感值','电容值','阻值','电阻类型','精度','额定电流','饱和电流(Isat)','直流电阻(DCR)','功率','耐压','频率','工作温度','引脚数','磁芯'];
      const attributes = {};
      for (let index = 0; index < lines.length - 1; index++) {
        if (attributeNames.includes(lines[index]) && !attributes[lines[index]]) attributes[lines[index]] = lines[index + 1];
      }
      const descriptionLine = lines.find(line => line.startsWith('描述'));
      const description = descriptionLine?.replace(/^描述\\s*/, '') || '';
      const inventoryLine = lines.find(line => line.includes('嘉立创库存'));
      const stock = inventoryLine?.replace('嘉立创库存', '').trim() || '';
      const priceTiers = [];
      for (let index = 0; index < lines.length - 1; index++) {
        if (/^\\d+\\+$/.test(lines[index]) && /^￥[\\d.]+$/.test(lines[index + 1])) {
          priceTiers.push({ quantity: lines[index], price: lines[index + 1] });
        }
      }
      const datasheetLinks = [];
      const seenDocuments = new Set();
      for (const anchor of card.querySelectorAll('a[href]')) {
        try {
          const documentUrl = new URL(anchor.href);
          const title = (anchor.innerText || anchor.title || anchor.getAttribute('aria-label') || '').trim();
          const clue = title + ' ' + documentUrl.href;
          const decodedClue = decodeURIComponent(clue).toLocaleLowerCase();
          const productId = url.pathname.match(/\/(\d+)\.html$/)?.[1];
          const belongsToProduct = decodedClue.includes(model.toLocaleLowerCase())
            || (Boolean(productId) && documentUrl.pathname.includes('/' + productId + '.html'));
          if (!['http:', 'https:'].includes(documentUrl.protocol)
            || documentUrl.username || documentUrl.password
            || !/数据手册|规格书|datasheet|data[- ]?sheet|\\.pdf(?:[?#]|$)/i.test(clue)
            || !belongsToProduct
            || seenDocuments.has(documentUrl.href)) continue;
          seenDocuments.add(documentUrl.href);
          datasheetLinks.push({ title: title || '数据手册', url: documentUrl.href, hostname: documentUrl.hostname });
        } catch {
          // Ignore malformed document links.
        }
      }
      components.push({ model, url: cleanUrl, attributes, description, stock, priceTiers, datasheetLinks, visibleText });
      if (components.length >= ${limit}) break;
    }
    const summary = visibleText.match(/自营结果数[^\\n]*/)?.[0] || '';
    return { url: location.href, title: document.title, summary, facets, components, visibleText };
  })()`)
}

export async function findLcscProductDatasheetLinks(productUrl: string, productModel = ''): Promise<LcscDatasheetLink[]> {
  let url: URL
  try {
    url = new URL(productUrl)
  } catch {
    throw new Error('立创商城商品页地址无效。')
  }
  if (url.protocol !== 'https:' || url.hostname !== 'item.szlcsc.com'
    || !/^\/\d+\.html$/.test(url.pathname) || url.username || url.password || url.port) {
    throw new Error('只允许读取立创商城商品详情页。')
  }
  const productId = url.pathname.match(/\/(\d+)\.html$/)?.[1]

  return withSearchLock(async () => {
    const { connection } = await connectToCatalogPage()
    const normalizedUrl = url.origin + url.pathname
    await connection.command('Page.navigate', { url: normalizedUrl })
    return waitFor(connection, normalizedUrl, async () => {
      await new Promise(resolve => setTimeout(resolve, 600))
      return evaluate<LcscDatasheetLink[]>(connection, `(() => {
        const links = [];
        const seen = new Set();
        const candidates = [
          ...Array.from(document.querySelectorAll('a[href]')).map(element => ({
            url: element.href,
            title: (element.innerText || element.title || element.getAttribute('aria-label') || '').trim()
          })),
          ...Array.from(document.querySelectorAll('iframe[src],embed[src]')).map(element => ({
            url: element.src,
            title: (element.title || element.getAttribute('aria-label') || '').trim()
          }))
        ];
        for (const candidate of candidates) {
          try {
            const url = new URL(candidate.url);
            const clue = candidate.title + ' ' + url.href;
            const decodedClue = decodeURIComponent(clue).toLocaleLowerCase();
            const belongsToProduct = productModel
              ? decodedClue.includes(productModel.toLocaleLowerCase())
                || (Boolean(productId) && url.pathname.includes('/' + productId + '.html'))
              : Boolean(productId) && url.pathname.includes('/' + productId + '.html');
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
              || !/数据手册|规格书|datasheet|data[- ]?sheet|\\.pdf(?:[?#]|$)/i.test(clue)
              || !belongsToProduct
              || seen.has(url.href)) continue;
            seen.add(url.href);
            links.push({ title: candidate.title || '数据手册', url: url.href, hostname: url.hostname });
            if (links.length >= 12) break;
          } catch {
            // Ignore malformed or non-web links.
          }
        }
        return links;
      })()`)
    }, '立创商城商品页暂时无法读取数据手册链接。')
  })
}

async function scrollCategoryResults(connection: BoardxWebViewConnection) {
  await evaluate<boolean>(connection, `(() => {
    if (!document.body) return false;
    const text = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (text.nextNode()) {
      const node = text.currentNode;
      if (node.textContent.trim().startsWith('自营结果数') && node.parentElement?.getClientRects().length) {
        node.parentElement.scrollIntoView({ block: 'start', behavior: 'instant' });
        return true;
      }
    }
    return false;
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
}

async function applyFilter(connection: BoardxWebViewConnection, filter: FilterSelection): Promise<FilterResult> {
  const facetLiteral = JSON.stringify(filter.facet.trim())

  if (typeof filter.value !== 'string') {
    const { min, max } = filter.value
    for (const [placeholder, value] of [['最小值', min], ['最大值', max]] as const) {
      if (value === undefined) continue
      const selector = JSON.stringify(`input[placeholder="${placeholder}"]`)
      const inputExpression = `(() => {
        const heading = Array.from(document.querySelectorAll('h2')).find(item => (item.innerText || '').trim() === ${facetLiteral});
        return heading?.parentElement?.parentElement?.querySelector(${selector});
      })()`
      if (!await typeIntoInput(connection, inputExpression, String(value))) {
        return { facet: filter.facet, value: filter.value, applied: false, error: '此类别没有对应的数值范围筛选器。' }
      }
    }
    await pressEnter(connection)
    await evaluate(connection, 'document.activeElement?.blur() ?? null')
    return confirmFacetSelection(connection, filter)
  }

  const valueLiteral = JSON.stringify(filter.value.trim())
  const firstAttempt = await clickFacetOption(connection, facetLiteral, valueLiteral)
  if (firstAttempt.clicked) return confirmFacetSelection(connection, filter)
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
  return confirmFacetSelection(connection, filter)
}

async function confirmFacetSelection(connection: BoardxWebViewConnection, filter: FilterSelection) {
  const prefix = JSON.stringify(`${filter.facet.trim()}=`)
  const value = JSON.stringify(typeof filter.value === 'string' ? filter.value.trim() : filter.value)
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    const selected = await evaluate<boolean>(connection, `(() => {
      const prefix = ${prefix};
      const value = ${value};
      return (document.body?.innerText || '').split('\\n').map(line => line.trim()).some(line => {
        if (!line.startsWith(prefix)) return false;
        const label = line.slice(prefix.length);
        if (typeof value === 'string') return label === value;
        const bounds = label.match(/-?\\d+(?:\\.\\d+)?/g)?.map(Number) ?? [];
        if (value.min !== undefined && value.max !== undefined) {
          return bounds.length === 2 && bounds[0] === value.min && bounds[1] === value.max;
        }
        return bounds.length === 1 && bounds[0] === (value.min ?? value.max);
      });
    })()`)
    if (selected) return { facet: filter.facet, value: filter.value, applied: true }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return { facet: filter.facet, value: filter.value, applied: false,
    error: '商城页面未确认该筛选条件。' }
}

async function clickFacetOption(connection: BoardxWebViewConnection, facetLiteral: string, valueLiteral: string) {
  return evaluate<{ clicked: boolean; hasSearch: boolean; options: string[] }>(connection, `(() => {
    const heading = Array.from(document.querySelectorAll('h2')).find(item => (item.innerText || '').trim() === ${facetLiteral});
    const group = heading?.parentElement?.parentElement;
    if (!group) return { clicked: false, hasSearch: false, options: [] };
    const options = Array.from(group.querySelectorAll('li[title],li'));
    const option = options.find(item => (item.getAttribute('title') || item.innerText || '').trim() === ${valueLiteral});
    if (option) {
      // The virtual list selects on mouseup after tracking mousedown for dragging.
      option.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const { left, top, width, height } = option.getBoundingClientRect();
      const mouse = { bubbles: true, cancelable: true, view: window, button: 0, clientX: left + width / 2, clientY: top + height / 2 };
      option.dispatchEvent(new MouseEvent('mousedown', { ...mouse, buttons: 1 }));
      setTimeout(() => {
        option.dispatchEvent(new MouseEvent('mouseup', mouse));
        option.click();
      }, 50);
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

    const maxResults = request.maxResults ?? 10
    const readResults = (restoreSearch?: () => Promise<void>) => waitFor(connection, opened.category.url, async () => {
      const page = await readCategorySnapshot(connection, maxResults)
      if (page.components.length || /自营结果数\s*0\s*$/.test(page.summary)) return page
      await scrollCategoryResults(connection)
      return undefined
    }, '无法读取立创商城分类结果，请稍后重试。', restoreSearch)
    const initialPage = await readResults()

    const query = request.action === 'search' ? request.query?.trim() : undefined
    const refineSearch = async () => {
      const filters = []
      for (const filter of request.filters ?? []) filters.push(await applyFilter(connection, filter))
      const failedFilter = filters.find((filter) => !filter.applied)
      if (failedFilter) {
        const reason = failedFilter.error ?? '请先读取该分类的可用筛选项。'
        return { filters, error: `未能应用筛选条件“${failedFilter.facet}”。${reason}` }
      }
      if (filters.length) {
        const submitted = await evaluate<boolean>(connection, `(() => {
          const button = Array.from(document.querySelectorAll('button')).find(element =>
            element.innerText.trim() === '应用筛选' && element.getClientRects().length);
          if (!button) return false;
          if (!button.disabled) button.click();
          return true;
        })()`)
        if (!submitted) return { filters, error: '商城页面没有可用的“应用筛选”按钮。' }
        await new Promise(resolve => setTimeout(resolve, 1_000))
      }
      if (query) await searchWithinCategory(connection, query)
      return { filters }
    }
    if (!request.filters?.length && !query) return { ...opened, filters: [], page: initialPage }

    let refined = await refineSearch()
    if (refined.error) return { ...opened, ...refined }
    const page = await waitFor(
      connection,
      opened.category.url,
      async () => {
        const currentPage = await readCategorySnapshot(connection, maxResults)
        const matchingFilters = refined.filters.every((filter, index) => {
          if (typeof filter.value !== 'string') return true
          const requestedFilter = request.filters?.[index]
          const requestedValue = typeof requestedFilter?.value === 'string' ? requestedFilter.value.trim() : ''
          return requestedValue === filter.value.trim()
            && currentPage.visibleText.split('\n')
              .some(line => line.trim() === filter.facet + '=' + requestedValue)
        })
        const matchingQuery = !query || currentPage.components.some(component =>
          component.model.toLocaleLowerCase().includes(query.toLocaleLowerCase())
          || component.visibleText.toLocaleLowerCase().includes(query.toLocaleLowerCase())
        )
        const matchingProducts = refined.filters.every(filter => {
          const value = filter.value
          if (typeof value !== 'string') return true
          const labels = filterResultLabels[filter.facet] ?? [filter.facet]
          return currentPage.components.every(component => {
            const lines = component.visibleText.split('\n').map(line => line.trim())
            const labelIndex = lines.findIndex(line => labels.includes(line))
            return labelIndex >= 0 && lines[labelIndex + 1] === value.trim()
          })
        })
        const hasResults = currentPage.components.length > 0 || /自营结果数\s*0\s*$/.test(currentPage.summary)
        if (!matchingFilters || !matchingProducts || !matchingQuery || !hasResults) {
          await scrollCategoryResults(connection)
          return undefined
        }
        return currentPage
      },
      '立创商城未返回与筛选条件匹配的器件结果，请调整条件后重试。',
      async () => {
      await readResults()
      refined = await refineSearch()
      if (refined.error) throw new Error(refined.error)
      },
    )
    return { ...opened, ...refined, page }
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

function compactLcscCatalogResult(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const result = value as Record<string, unknown>
  const page = result.page
  if (!page || typeof page !== 'object' || Array.isArray(page)) return result
  const pageResult = page as Record<string, unknown>
  const facets = Array.isArray(pageResult.facets) ? pageResult.facets.map(facet => {
    if (!facet || typeof facet !== 'object' || Array.isArray(facet)) return facet
    const value = facet as Record<string, unknown>
    return { ...value, options: Array.isArray(value.options) ? value.options.slice(0, 12) : [] }
  }) : []
  const components = Array.isArray(pageResult.components) ? pageResult.components.map(component => {
    if (!component || typeof component !== 'object' || Array.isArray(component)) return component
    const value = component as Record<string, unknown>
    return {
      model: value.model,
      url: value.url,
      attributes: value.attributes ?? {},
      description: value.description ?? '',
      stock: value.stock ?? '',
      priceTiers: value.priceTiers ?? [],
      datasheetLinks: value.datasheetLinks ?? [],
    }
  }) : []
  return {
    category: result.category,
    filters: result.filters ?? [],
    page: {
      url: pageResult.url,
      title: pageResult.title,
      summary: pageResult.summary,
      facets,
      components,
    },
  }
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
        const body = await response.body.json() as { error?: string; result?: { error?: string } & Record<string, unknown> }
        const error = body.error ?? body.result?.error
        if (error || response.statusCode < 200 || response.statusCode >= 300) {
          return {
            content: [{ type: 'text', text: error ?? '立创商城分类检索失败。' }],
            details: body,
            isError: true,
          }
        }
        const result = compactLcscCatalogResult(body.result)
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          details: result,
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
