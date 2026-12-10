import { useEffect, useState, type FormEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { ArrowUpRight, BookOpen, CircleAlert, ExternalLink, FileText, Globe2, LoaderCircle, Search, ShieldCheck } from 'lucide-react'

type ResearchResult = {
  title: string
  url: string
  hostname: string
  snippet: string
  sourceKind: 'manufacturer' | 'distributor' | 'community' | 'other'
  evidenceStatus: 'search_snippet_unverified'
}

type ResearchPlan = {
  planner: 'pi' | 'fallback'
  targets: { domain: string; query: string; reason: string }[]
}

type FetchOutcome =
  | { url: string; title: string; content: string; requestId: string }
  | { url: string; accessRequired: boolean; message: string }

type PlatformPreset = {
  id: string
  name: string
  url: string
  connection: 'direct' | 'system'
  detail: string
}

type LcscWebViewDiagnostic = {
  windowFound: boolean
  mainDomain: string
  loginTaskWaiting: boolean | null
  page: null | {
    host: string
    readyState: string
    authenticationState?: 'authenticated' | 'login_required' | 'unknown'
    loginPromptVisible: boolean
    loginLinkVisible: boolean
    accountLinkVisible: boolean
    accountGreetingVisible: boolean
  }
}

const platformPresets: PlatformPreset[] = [
  { id: 'taobao', name: '淘宝', url: 'https://www.taobao.com/', connection: 'direct', detail: '直连' },
  { id: 'lcsc', name: '立创商城', url: 'https://www.szlcsc.com/', connection: 'direct', detail: '直连' },
  { id: 'digikey', name: 'DigiKey', url: 'https://www.digikey.com/', connection: 'system', detail: '系统代理' },
  { id: 'mouser', name: 'Mouser', url: 'https://www.mouser.com/', connection: 'system', detail: '系统代理' },
  { id: 'ti', name: 'TI', url: 'https://www.ti.com/', connection: 'system', detail: '系统代理' },
]

const sourceKindLabels = {
  manufacturer: '制造商官网',
  distributor: '授权分销商',
  community: '社区讨论',
  other: '其他来源',
}

function providerLabel(provider: string) {
  return provider === 'tavily' ? 'Tavily Search' : '公开网页搜索'
}

function authenticationStateLabel(page: NonNullable<LcscWebViewDiagnostic['page']>) {
  const state = page.authenticationState
    ?? (page.accountLinkVisible && page.accountGreetingVisible
      ? 'authenticated'
      : page.loginPromptVisible && !page.accountLinkVisible ? 'login_required' : 'unknown')
  return state === 'authenticated' ? '检测到已登录' : state === 'login_required' ? '页面要求登录' : '页面状态不足以判断'
}

type ResearchViewProps = { apiBase: string }

export default function ResearchView({ apiBase }: ResearchViewProps) {
  const [query, setQuery] = useState('')
  const [manufacturer, setManufacturer] = useState('')
  const [results, setResults] = useState<ResearchResult[]>([])
  const [plan, setPlan] = useState<ResearchPlan | null>(null)
  const [provider, setProvider] = useState('')
  const [fetchAvailable, setFetchAvailable] = useState(false)
  const [fetchingUrl, setFetchingUrl] = useState('')
  const [fetchOutcomes, setFetchOutcomes] = useState<Record<string, FetchOutcome>>({})
  const [searchedQuery, setSearchedQuery] = useState('')
  const [isSearching, setIsSearching] = useState(false)
  const [error, setError] = useState('')
  const [browserError, setBrowserError] = useState('')
  const [openingUrl, setOpeningUrl] = useState('')
  const [webViewDiagnostic, setWebViewDiagnostic] = useState<LcscWebViewDiagnostic | null>(null)
  const [diagnosticBusy, setDiagnosticBusy] = useState(false)

  useEffect(() => {
    let active = true
    void fetch(`${apiBase}/api/research/status`)
      .then((response) => response.json())
      .then((status) => {
        if (!active) return
        setProvider(status.provider as string)
        setFetchAvailable(Boolean(status.fetchAvailable))
      })
      .catch(() => undefined)
    return () => { active = false }
  }, [apiBase])

  useEffect(() => {
    let active = true
    let unlisten: (() => void) | undefined
    void listen<{ message: string }>('research-popup-error', (event) => {
      setBrowserError(`登录窗口打开失败：${event.payload.message}`)
    }).then((stopListening) => {
      if (active) unlisten = stopListening
      else stopListening()
    })
    return () => {
      active = false
      unlisten?.()
    }
  }, [])

  async function openPlatform(url: string, connection: 'direct' | 'system') {
    if (openingUrl) return
    setOpeningUrl(url)
    setBrowserError('')
    try {
      await invoke('open_research_browser', { url, proxyMode: connection })
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause)
      const fallbackOpened = window.open(url, '_blank', 'noopener,noreferrer')
      setBrowserError(fallbackOpened
        ? `WebView2 窗口打开失败（${detail}），已尝试使用系统浏览器。`
        : `无法打开平台页面（${detail}）。`)
    } finally {
      setOpeningUrl('')
    }
  }

  async function diagnoseLcscWebView() {
    if (diagnosticBusy) return
    setDiagnosticBusy(true)
    setBrowserError('')
    try {
      const response = await fetch(`${apiBase}/api/debug/lcsc-webview`, { cache: 'no-store' })
      const body = await response.json() as LcscWebViewDiagnostic & { error?: string }
      if (!response.ok) throw new Error(body.error ?? '无法读取立创商城 WebView2 状态。')
      setWebViewDiagnostic(body)
    } catch (cause) {
      setBrowserError(`WebView2 诊断失败：${cause instanceof Error ? cause.message : String(cause)}`)
      setWebViewDiagnostic(null)
    } finally {
      setDiagnosticBusy(false)
    }
  }

  async function fetchPage(result: ResearchResult) {
    setFetchingUrl(result.url)
    setError('')
    try {
      const response = await fetch(`${apiBase}/api/research/fetch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: result.url, query: searchedQuery }),
      })
      const body = await response.json()
      if (!response.ok) {
        setFetchOutcomes((current) => ({
          ...current,
          [result.url]: { url: result.url, accessRequired: Boolean(body.accessRequired), message: body.error ?? '网页抓取失败。' },
        }))
        return
      }
      setFetchOutcomes((current) => ({ ...current, [result.url]: body.result as FetchOutcome }))
    } catch (cause) {
      setFetchOutcomes((current) => ({
        ...current,
        [result.url]: {
          url: result.url,
          accessRequired: /403|captcha|login|verify|权限|验证/i.test(cause instanceof Error ? cause.message : ''),
          message: cause instanceof Error ? cause.message : '网页抓取失败。',
        },
      }))
    } finally {
      setFetchingUrl('')
    }
  }

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const searchTerm = query.trim()
    if (searchTerm.length < 2 || isSearching) return
    setIsSearching(true)
    setError('')
    setBrowserError('')
    try {
      const params = new URLSearchParams({ q: searchTerm })
      if (manufacturer.trim()) params.set('manufacturer', manufacturer.trim())
      const response = await fetch(`${apiBase}/api/research/search?${params}`)
      const body = await response.json()
      if (!response.ok) {
        if (body.accessRequired) setBrowserError('检索遇到登录或安全验证。请在资料平台预设中完成验证后重试。')
        throw new Error(body.error ?? '资料检索失败。')
      }
      setResults(body.results as ResearchResult[])
      setPlan(body.plan as ResearchPlan)
      setProvider(body.provider as string)
      setFetchAvailable(Boolean(body.fetchAvailable))
      setSearchedQuery(searchTerm)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法连接资料检索服务。')
      setResults([])
      setPlan(null)
      setProvider('')
      setSearchedQuery(searchTerm)
    } finally {
      setIsSearching(false)
    }
  }

  return (
    <>
      <section className="page-heading research-heading">
        <div>
          <div className="eyebrow"><span className="eyebrow-line" /> COMPONENT REFERENCE</div>
          <h1>硬件资料检索</h1>
          <p className="page-subtitle">查找器件资料和采购来源，保留原始页面供核对。</p>
        </div>
      </section>

      <section className="platform-section" aria-labelledby="platform-heading">
        <div className="section-heading platform-heading">
          <div><h2 id="platform-heading">资料平台</h2><p>登录会话保存在本机 WebView2 配置中</p></div>
          <div className="platform-actions">
            <button className="research-diagnostic-button" disabled={diagnosticBusy} onClick={() => void diagnoseLcscWebView()}>
              {diagnosticBusy ? '正在检查…' : '诊断立创商城'}
            </button>
            <span className="browser-badge"><Globe2 size={14} />WebView2</span>
          </div>
        </div>
        <div className="platform-list">
          {platformPresets.map((platform) => (
            <button className="platform-item" key={platform.id} disabled={Boolean(openingUrl)} onClick={() => void openPlatform(platform.url, platform.connection)}>
              <span className={`platform-symbol platform-${platform.id}`}><Globe2 size={16} /></span>
              <span className="platform-copy"><strong>{platform.name}</strong><span>{openingUrl === platform.url ? '正在打开…' : platform.detail}</span></span>
              <ExternalLink size={14} className="platform-open" />
            </button>
          ))}
        </div>
        {browserError && <div className="research-error" role="alert">{browserError}</div>}
        {webViewDiagnostic && <div className="research-diagnostic" role="status">
          <strong>立创商城 WebView2 诊断</strong>
          <span>窗口：{webViewDiagnostic.windowFound ? '已创建' : '未创建'}</span>
          <span>筛选任务：{webViewDiagnostic.loginTaskWaiting === null ? '状态不可用' : webViewDiagnostic.loginTaskWaiting ? '等待登录后继续' : '当前没有等待登录的任务'}</span>
          {webViewDiagnostic.page && <>
            <span>登录状态：{authenticationStateLabel(webViewDiagnostic.page)}</span>
            <span>当前主机：{webViewDiagnostic.page.host}</span>
            <span>页面：{webViewDiagnostic.page.readyState}</span>
            <span>页面检测到登录提示：{webViewDiagnostic.page.loginPromptVisible ? '是' : '否'}</span>
            <span>页面可见登录入口：{webViewDiagnostic.page.loginLinkVisible ? '是' : '否'}</span>
            <span>账户链接：{webViewDiagnostic.page.accountLinkVisible ? '存在' : '未检测到'}</span>
            <span>账户问候语：{webViewDiagnostic.page.accountGreetingVisible ? '存在' : '未检测到'}</span>
          </>}
          <span>诊断只返回页面主机名和登录状态标记，不读取 Cookie 或令牌。</span>
        </div>}
      </section>

      <section className="research-search-section" aria-labelledby="search-heading">
        <div className="section-heading">
          <div><h2 id="search-heading">搜索器件资料</h2><p>按型号和制造商查找数据手册、规格页及授权分销信息</p></div>
        </div>
        <form className="research-form" onSubmit={(event) => void search(event)}>
          <label className="research-field part-field">
            <span>型号或关键词</span>
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="例如 TPS62130、ESP32-C3-MINI-1" maxLength={160} />
          </label>
          <label className="research-field manufacturer-field">
            <span>制造商</span>
            <input value={manufacturer} onChange={(event) => setManufacturer(event.target.value)} placeholder="可选" maxLength={80} />
          </label>
          <button className="research-submit" type="submit" disabled={query.trim().length < 2 || isSearching}>
            {isSearching ? <LoaderCircle className="search-spinner" size={16} /> : <Search size={16} />}
            <span>{isSearching ? '搜索中' : '检索'}</span>
          </button>
        </form>
        <div className="evidence-note"><ShieldCheck size={14} /><span>搜索摘要仅作线索，规格、封装和版本需以制造商原始文件为准。</span></div>
        {error && <div className="research-error" role="alert"><CircleAlert size={15} />{error}</div>}
      </section>

      <section className="research-results-section" aria-label="检索结果">
        <div className="results-header">
          <div><h2>{searchedQuery ? `“${searchedQuery}” 的结果` : '检索结果'}</h2><p>{results.length ? `${results.length} 条来源` : searchedQuery && !isSearching && !error ? '没有找到可展示的结果' : '输入器件型号开始检索'}</p></div>
          <span className="provider-label"><BookOpen size={14} />{plan?.planner === 'pi' ? 'Pi 规划' : '通用检索'} · {providerLabel(provider)}</span>
        </div>
        {plan?.targets.length ? <div className="planned-sources" aria-label="检索计划">{plan.targets.map((target) => <span key={target.domain} title={target.reason}>{target.domain}</span>)}</div> : null}
        {isSearching ? (
          <div className="results-placeholder"><LoaderCircle className="search-spinner" size={19} /><span>正在查找公开资料…</span></div>
        ) : results.length ? (
          <div className="research-results-list">
            {results.map((result) => {
              const fetchOutcome = fetchOutcomes[result.url]
              return (
              <article className="research-result" key={result.url}>
                <div className={`source-mark source-${result.sourceKind}`}><BookOpen size={15} /></div>
                <div className="result-content">
                  <div className="result-title-row">
                    <h3>{result.title}</h3>
                    <span className={`source-type source-type-${result.sourceKind}`}>{sourceKindLabels[result.sourceKind]}</span>
                  </div>
                  <span className="result-host">{result.hostname}</span>
                  {result.snippet && <p className="result-snippet">{result.snippet}</p>}
                  <div className="result-actions">
                    <span className="result-evidence">待核实 · 搜索摘要</span>
                    <div className="result-command-group">
                      <button className="result-fetch" disabled={Boolean(fetchingUrl) || !fetchAvailable} title={fetchAvailable ? '抓取网页正文' : '网页抓取需要 Tavily API 配置'} onClick={() => void fetchPage(result)}>
                        {fetchingUrl === result.url ? <LoaderCircle className="search-spinner" size={13} /> : <FileText size={13} />}
                        抓取正文
                      </button>
                      <button className="result-open" onClick={() => void openPlatform(result.url, /(^|\.)(taobao|lcsc|szlcsc)\.com$/i.test(result.hostname) ? 'direct' : 'system')}>
                      打开来源<ArrowUpRight size={14} />
                      </button>
                    </div>
                  </div>
                  {fetchOutcome && ('content' in fetchOutcome ? (
                    <div className="fetched-document"><div className="fetched-document-title"><FileText size={13} /><strong>{fetchOutcome.title}</strong></div><pre>{fetchOutcome.content}</pre></div>
                  ) : (
                    <div className={`fetch-failure ${fetchOutcome.accessRequired ? 'needs-access' : ''}`}>
                      <span>{fetchOutcome.message}</span>
                      {fetchOutcome.accessRequired && <button onClick={() => void openPlatform(result.url, /(^|\.)(taobao|lcsc|szlcsc)\.com$/i.test(result.hostname) ? 'direct' : 'system')}>打开页面登录<ArrowUpRight size={13} /></button>}
                    </div>
                  ))}
                </div>
              </article>
              )
            })}
          </div>
        ) : (
          <div className="results-placeholder"><Search size={18} /><span>{searchedQuery && !error ? '无匹配结果' : '尚未检索'}</span></div>
        )}
      </section>
    </>
  )
}
