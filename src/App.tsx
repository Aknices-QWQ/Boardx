import { useEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { invoke } from '@tauri-apps/api/core'
import {
  Activity,
  ArrowDownToLine,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  CircleHelp,
  Cpu,
  FileText,
  FlaskConical,
  Layers3,
  Microchip,
  MoreHorizontal,
  Plus,
  Search,
  Send,
  Settings2,
  ShieldCheck,
  Workflow,
  X,
  Zap,
} from 'lucide-react'
import './App.css'
import ResearchView from './ResearchView'

type DesignStages = { requirements: string; components: string; schematic: string; simulation: string; pcb: string }
type Run = { id: string; prompt: string; result: string; time: string; mode: 'single' | 'multi' | 'temporal'; stages?: DesignStages; workflowId?: string; status?: string }
type CommandRequest = { id: string; program: string; args: string[]; cwd: string; timeoutMs: number; createdAt: number }
type CommandExecutionResult = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }
type ApprovalMode = 'manual' | 'auto_safe' | 'allow_all'

const API_BASE = import.meta.env.VITE_AGENT_API ?? 'http://127.0.0.1:4180'
const TEMPORAL_API_BASE = import.meta.env.VITE_TEMPORAL_API ?? 'http://127.0.0.1:4181'

const stages = [
  { label: '需求分析', detail: 'Pi Runtime', icon: Bot, state: 'ready' },
  { label: '器件选型', detail: '阶段 2', icon: Microchip, state: 'planned' },
  { label: '原理图', detail: '阶段 2', icon: Workflow, state: 'planned' },
  { label: '仿真验证', detail: '阶段 2', icon: FlaskConical, state: 'planned' },
  { label: 'PCB 布局', detail: '阶段 2', icon: Layers3, state: 'planned' },
]

const starterPrompts = [
  '为一个 5V 输入、3.3V 输出的 1A 降压电源整理设计约束和验证清单',
  '分析一个基于 ESP32-C3 的低功耗环境传感器节点架构',
  '生成 USB-C 供电输入级的器件选型要求与保护方案',
]

function App() {
  const [prompt, setPrompt] = useState('')
  const [isRunning, setIsRunning] = useState(false)
  const [apiReady, setApiReady] = useState<boolean | null>(null)
  const [runs, setRuns] = useState<Run[]>([])
  const [executionMode, setExecutionMode] = useState<'single' | 'multi' | 'temporal'>('single')
  const [activeView, setActiveView] = useState('工作台')
  const [error, setError] = useState('')
  const [accessNotice, setAccessNotice] = useState('')
  const [pendingCommands, setPendingCommands] = useState<CommandRequest[]>([])
  const [resolvingCommandId, setResolvingCommandId] = useState('')
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(readStoredApprovalMode)
  const resolvingCommandRef = useRef(false)

  async function checkRuntime() {
    try {
      const response = await fetch(`${API_BASE}/health`)
      setApiReady(response.ok)
    } catch {
      setApiReady(false)
    }
  }

  useEffect(() => {
    void checkRuntime()
    const timer = window.setInterval(() => void checkRuntime(), 15000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    const activeWorkflows = runs.filter((run) => run.mode === 'temporal' && run.workflowId && run.status !== 'completed')
    if (activeWorkflows.length === 0) return
    let active = true
    const timer = window.setInterval(async () => {
      const updates = await Promise.all(activeWorkflows.map(async (run) => {
        try {
          const response = await fetch(`${TEMPORAL_API_BASE}/workflows/${encodeURIComponent(run.workflowId!)}`)
          if (!response.ok) return undefined
          const body = await response.json() as { status: string; result?: { text: string; stages: DesignStages } }
          return { id: run.id, status: body.status, result: body.result }
        } catch {
          return undefined
        }
      }))
      if (!active) return
      const byId = new Map(updates.filter((update): update is NonNullable<typeof update> => Boolean(update)).map((update) => [update.id, update]))
      setRuns((current) => current.map((run) => {
        const update = byId.get(run.id)
        if (!update) return run
        return {
          ...run,
          status: update.status,
          result: update.result?.text ?? run.result,
          stages: update.result?.stages ?? run.stages,
        }
      }))
    }, 3000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [runs])

  useEffect(() => {
    try {
      window.localStorage.setItem('forge-command-approval-mode', approvalMode)
    } catch {
      // Keep the current session preference when browser storage is unavailable.
    }
    void fetch(`${API_BASE}/api/commands/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approvalMode }),
    }).catch(() => undefined)
  }, [approvalMode])

  useEffect(() => {
    let active = true
    async function refreshPendingCommands() {
      try {
        const response = await fetch(`${API_BASE}/api/commands/pending`)
        if (!response.ok) return
        const body = await response.json() as { commands: (CommandRequest & { requiresApproval: boolean })[] }
        if (active) setPendingCommands(body.commands)
        const automaticCommand = body.commands.find((command) => !command.requiresApproval)
        if (active && automaticCommand) void resolveCommand(automaticCommand, true)
      } catch {
        if (active) setPendingCommands([])
      }
    }
    void refreshPendingCommands()
    const timer = window.setInterval(() => void refreshPendingCommands(), 900)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    let unlisten: (() => void) | undefined
    let cancelled = false
    void listen<{ url: string }>('research-access-required', (event) => {
      let host = '资料平台'
      try {
        host = new URL(event.payload.url).hostname
      } catch {
        // Keep the generic platform label if the navigation URL is incomplete.
      }
      setAccessNotice(`${host} 要求登录或安全验证。请在 WebView2 窗口完成后返回继续。`)
    }).then((dispose) => {
      if (cancelled) dispose()
      else unlisten = dispose
    })
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [])

  async function submitTask(value = prompt) {
    const task = value.trim()
    if (!task || isRunning) return
    setPrompt(task)
    setIsRunning(true)
    setError('')
    try {
      const url = executionMode === 'temporal'
        ? `${TEMPORAL_API_BASE}/workflows`
        : `${API_BASE}${executionMode === 'multi' ? '/api/designs' : '/api/tasks'}`
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: task }),
      })
      const body = await response.json() as { text?: string; stages?: DesignStages; error?: string; workflow_id?: string; status?: string }
      if (!response.ok) throw new Error(body.error ?? '任务执行失败')
      setRuns((current) => [
        {
          id: crypto.randomUUID(),
          prompt: task,
          result: body.text ?? (executionMode === 'temporal' ? '工作流已提交，Temporal 正在执行 LangGraph 设计阶段。' : ''),
          time: new Date().toLocaleTimeString(),
          mode: executionMode,
          stages: body.stages,
          workflowId: body.workflow_id,
          status: body.status,
        },
        ...current,
      ])
      setPrompt('')
      setApiReady(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法连接 Pi Runtime')
      setApiReady(false)
    } finally {
      setIsRunning(false)
    }
  }

  async function approveWorkflow(run: Run) {
    if (!run.workflowId) return
    try {
      const response = await fetch(`${TEMPORAL_API_BASE}/workflows/${encodeURIComponent(run.workflowId)}/approve`, { method: 'POST' })
      if (!response.ok) throw new Error('Temporal 无法接受批准信号。')
      setRuns((current) => current.map((item) => item.id === run.id ? { ...item, status: 'approval_sent' } : item))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '批准信号发送失败。')
    }
  }

  async function resolveCommand(command: CommandRequest, approve: boolean) {
    if (resolvingCommandRef.current) return
    resolvingCommandRef.current = true
    setResolvingCommandId(command.id)
    let result: CommandExecutionResult | undefined
    if (approve) {
      try {
        result = await invoke<CommandExecutionResult>('execute_approved_command', {
          program: command.program,
          args: command.args,
          cwd: command.cwd,
          timeoutMs: command.timeoutMs,
        })
      } catch (cause) {
        result = {
          exitCode: null,
          stdout: '',
          stderr: cause instanceof Error ? cause.message : '命令执行失败。',
          timedOut: false,
        }
      }
    }
    try {
      const response = await fetch(`${API_BASE}/api/commands/${encodeURIComponent(command.id)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(approve ? { decision: 'approve', result } : { decision: 'deny' }),
      })
      if (!response.ok) throw new Error('无法将审批结果返回给 Agent。')
      setPendingCommands((current) => current.filter((item) => item.id !== command.id))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '审批结果提交失败。')
    } finally {
      resolvingCommandRef.current = false
      setResolvingCommandId('')
    }
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-lockup">
          <div className="brand-mark"><Cpu size={18} strokeWidth={2.2} /></div>
          <div className="brand-name">FORGE<span> / LAB</span></div>
          <button className="icon-button sidebar-menu" title="更多工作区选项" aria-label="更多工作区选项"><MoreHorizontal size={18} /></button>
        </div>

        <div className="project-picker">
          <div className="project-icon"><Zap size={15} fill="currentColor" /></div>
          <div className="project-copy"><strong>硬件设计实验室</strong><span>本地工作区</span></div>
          <ChevronDown size={15} className="muted-icon" />
        </div>

        <div className="nav-label">工作区</div>
        <nav className="main-nav" aria-label="主导航">
          {[
            { name: '工作台', icon: Activity },
            { name: '资料检索', icon: Search },
            { name: '设计任务', icon: FileText, count: runs.length || undefined },
            { name: '设计流程', icon: Workflow },
          ].map(({ name, icon: Icon, count }) => (
            <button key={name} className={`nav-item ${activeView === name ? 'selected' : ''}`} onClick={() => setActiveView(name)}>
              <Icon size={17} /><span>{name}</span>{count ? <span className="nav-count">{count}</span> : null}
            </button>
          ))}
        </nav>

        <div className="nav-label agents-label">Agent 运行时</div>
        <div className="runtime-card">
          <div className="runtime-icon"><Bot size={16} /></div>
          <div className="runtime-copy"><strong>Pi Runtime</strong><span>独立任务执行</span></div>
          <span className={`status-dot ${apiReady ? 'online' : ''}`} />
        </div>
        <div className="stage-list">
          {stages.map(({ label, detail, icon: Icon, state }, index) => (
            <div className="stage-row" key={label}>
              <div className={`stage-marker ${state}`}>
                {state === 'ready' ? <Check size={11} /> : <Icon size={13} />}
              </div>
              <span className="stage-label">{label}</span>
              <span className="stage-detail">{detail}</span>
              {index < stages.length - 1 && <span className="stage-connector" />}
            </div>
          ))}
        </div>

        <div className="sidebar-bottom">
          <div className="safety-note"><ShieldCheck size={15} /><span>本地执行 · 任务目录受限</span></div>
          <button className={`nav-item ${activeView === '设置' ? 'selected' : ''}`} onClick={() => setActiveView('设置')}><Settings2 size={17} /><span>设置</span></button>
          <button className="nav-item"><CircleHelp size={17} /><span>文档与支持</span><ArrowUpRight size={13} className="external-icon" /></button>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="breadcrumbs"><span>工作区</span><span className="crumb-slash">/</span><strong>{activeView}</strong></div>
          <div className="topbar-actions">
            <div className="runtime-health"><span className={`status-dot ${apiReady ? 'online' : ''}`} />{apiReady ? 'Pi 已连接' : 'Pi 未连接'}</div>
            <button className="icon-button" title="命令执行设置" aria-label="命令执行设置" onClick={() => setActiveView('设置')}><Settings2 size={17} /></button>
            <button className="icon-button" title="导出工作区" aria-label="导出工作区"><ArrowDownToLine size={17} /></button>
            <button className="avatar" title="本地用户">A</button>
          </div>
        </header>

        <div className="workspace-content">
          {accessNotice && <div className="access-notice" role="status"><ShieldCheck size={15} /><span>{accessNotice}</span><button className="icon-button" title="关闭提示" aria-label="关闭提示" onClick={() => setAccessNotice('')}><X size={15} /></button></div>}
          {pendingCommands.length > 0 && <section className="command-approval-list" aria-label="待审批的命令">
            {pendingCommands.map((command) => <article className="command-approval" key={command.id}>
              <div className="command-approval-heading"><ShieldCheck size={16} /><strong>Agent 请求执行命令</strong><span>{Math.ceil(command.timeoutMs / 1000)} 秒超时</span></div>
              <code className="command-line">{command.program}{command.args.map((arg) => ` ${JSON.stringify(arg)}`).join('')}</code>
              <div className="command-cwd">工作目录：{command.cwd}</div>
              <div className="command-actions">
                <button className="command-deny" disabled={Boolean(resolvingCommandId)} onClick={() => void resolveCommand(command, false)}><X size={14} />拒绝</button>
                <button className="command-approve" disabled={Boolean(resolvingCommandId)} onClick={() => void resolveCommand(command, true)}>{resolvingCommandId === command.id ? <span className="spinner" /> : <Check size={14} />}批准并运行</button>
              </div>
            </article>)}
          </section>}
          {activeView === '资料检索' ? <ResearchView apiBase={API_BASE} /> : activeView === '设置' ? <CommandSettings approvalMode={approvalMode} onChange={setApprovalMode} /> : <>
          <section className="page-heading">
            <div>
              <div className="eyebrow"><span className="eyebrow-line" /> AUTONOMOUS HARDWARE DESIGN</div>
              <h1>硬件设计工作台</h1>
              <p className="page-subtitle">从设计意图开始，逐步构建可验证的硬件方案。</p>
            </div>
            <button className="new-project-button" onClick={() => setPrompt('')}><Plus size={16} />新建设计任务</button>
          </section>

          <section className="overview-strip" aria-label="项目进度">
            <div className="overview-cell active-cell"><span className="overview-kicker">当前阶段</span><div className="overview-value"><span className="live-pulse" />需求分析</div></div>
            <div className="overview-cell"><span className="overview-kicker">执行引擎</span><div className="overview-value"><Bot size={15} />Pi Runtime</div></div>
            <div className="overview-cell"><span className="overview-kicker">后续编排</span><div className="overview-value muted-value">LangGraph <span className="tiny-separator">·</span> Temporal</div></div>
            <div className="overview-cell progress-cell"><span className="overview-kicker">设计流水线</span><div className="progress-meta"><strong>01</strong><span> / 05 阶段就绪</span></div><div className="progress-track"><i /></div></div>
          </section>

          <section className="task-section">
            <div className="section-heading"><div><h2>开始一个设计任务</h2><p>描述目标、约束或需要分析的电路问题</p></div><span className="private-badge"><ShieldCheck size={13} />本地任务</span></div>
            <div className={`composer ${isRunning ? 'running' : ''}`}>
              <div className="composer-topline">
                <div className="mode-switch" role="group" aria-label="任务执行模式">
                  <button type="button" className={executionMode === 'single' ? 'active' : ''} aria-pressed={executionMode === 'single'} onClick={() => setExecutionMode('single')}><Bot size={13} />Pi Agent</button>
                  <button type="button" className={executionMode === 'multi' ? 'active' : ''} aria-pressed={executionMode === 'multi'} onClick={() => setExecutionMode('multi')}><Workflow size={13} />LangGraph</button>
                  <button type="button" className={executionMode === 'temporal' ? 'active' : ''} aria-pressed={executionMode === 'temporal'} onClick={() => setExecutionMode('temporal')}><Layers3 size={13} />Temporal</button>
                </div>
                <span className="composer-scope">范围 <b>{executionMode === 'temporal' ? '持久工作流 + 人工批准' : executionMode === 'multi' ? '专职 Agent + MCP 工具' : '工作区文件 + 审批命令'}</b></span>
              </div>
              <textarea
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') void submitTask() }}
                placeholder="例如：为 5V 转 3.3V、1A 的电源设计列出拓扑选择、关键参数和仿真验证步骤…"
                aria-label="设计任务描述"
                rows={3}
                disabled={isRunning}
              />
              <div className="composer-footer"><span className="composer-hint">{executionMode === 'temporal' ? '任务可在应用重启后恢复，审查后等待批准' : executionMode === 'multi' ? 'LangGraph 按设计阶段依次编排 Pi 专职 Agent' : 'Pi 将在当前项目目录执行任务'}</span><button className="send-button" disabled={!prompt.trim() || isRunning} onClick={() => void submitTask()}>{isRunning ? <span className="spinner" /> : <Send size={15} />}{isRunning ? '执行中' : executionMode === 'temporal' ? '启动长周期工作流' : executionMode === 'multi' ? '运行工作流' : '运行任务'}</button></div>
            </div>
            {error && <div className="error-banner">{error}<span>请确认 Pi Runtime 已启动并完成模型认证。</span></div>}
            <div className="suggestions-label">试试这些任务</div>
            <div className="suggestion-list">
              {starterPrompts.map((item, index) => <button className="suggestion" key={item} onClick={() => void submitTask(item)} disabled={isRunning}><span className={`suggestion-index index-${index + 1}`}>0{index + 1}</span><span>{item}</span><ArrowUpRight size={14} /></button>)}
            </div>
          </section>

          <section className="runs-section">
            <div className="section-heading runs-heading"><div><h2>最近的执行</h2><p>Pi Runtime 独立执行记录</p></div><button className="text-button" onClick={() => setActiveView('设计任务')}>查看全部<ArrowUpRight size={14} /></button></div>
            {runs.length === 0 ? (
              <div className="empty-runs"><div className="empty-icon"><Activity size={18} /></div><div><strong>尚无执行记录</strong><span>提交设计任务后，运行结果会显示在这里。</span></div><div className="empty-run-state"><i />等待任务</div></div>
            ) : (
              <div className="run-list">{runs.map((run) => <article className="run-item" key={run.id}><div className="run-status"><Check size={13} /></div><div className="run-content"><div className="run-meta"><strong>{run.prompt}</strong><div className="run-meta-end"><span className="run-mode">{run.mode === 'temporal' ? 'Temporal' : run.mode === 'multi' ? 'LangGraph' : 'Pi'}</span><time>{run.time}</time></div></div>{run.mode === 'temporal' && run.status && <div className="workflow-status">工作流状态 <strong>{run.status === 'awaiting_approval' ? '等待批准' : run.status === 'approval_sent' ? '批准已发送' : run.status === 'completed' ? '已完成' : '运行中'}</strong></div>}<p>{run.result}</p>{run.mode === 'temporal' && run.status === 'awaiting_approval' && <button className="approve-design-button" onClick={() => void approveWorkflow(run)}><Check size={13} />批准设计结果</button>}{run.stages && <details className="run-stages"><summary>查看 5 个设计阶段</summary>{Object.entries(run.stages).map(([stage, value]) => <section key={stage}><strong>{stage}</strong><p>{value}</p></section>)}</details>}</div></article>)}</div>
            )}
          </section>

          <footer className="workspace-footer"><span>FORGE LAB <i>0.1.0</i></span><span>Agent 执行需配置 Pi Provider 凭证</span></footer>
          </>}
        </div>
      </main>
    </div>
  )
}

export default App

function readStoredApprovalMode(): ApprovalMode {
  try {
    const value = window.localStorage.getItem('forge-command-approval-mode')
    if (value === 'auto_safe' || value === 'allow_all') return value
  } catch {
    return 'manual'
  }
  return 'manual'
}

type CommandSettingsProps = { approvalMode: ApprovalMode; onChange: (mode: ApprovalMode) => void }

function CommandSettings({ approvalMode, onChange }: CommandSettingsProps) {
  const modes: { id: ApprovalMode; title: string; description: string }[] = [
    { id: 'manual', title: '手动审批', description: '每条命令运行前都需要你批准。' },
    { id: 'auto_safe', title: '自动审批安全命令', description: '自动运行版本查询和有限的 Git 状态查询，其他命令仍需批准。' },
    { id: 'allow_all', title: '允许所有命令', description: '自动批准 Agent 提出的所有可执行文件和参数，不再逐条询问。' },
  ]

  return (
    <>
      <section className="page-heading settings-heading">
        <div>
          <div className="eyebrow"><span className="eyebrow-line" /> EXECUTION POLICY</div>
          <h1>命令执行设置</h1>
          <p className="page-subtitle">控制 Agent 命令的审批方式。</p>
        </div>
      </section>
      <section className="command-settings-section" aria-labelledby="approval-mode-heading">
        <div className="section-heading">
          <div><h2 id="approval-mode-heading">审批模式</h2><p>设置保存在此应用的本地浏览器存储中。</p></div>
        </div>
        <div className="approval-mode-list" role="radiogroup" aria-labelledby="approval-mode-heading">
          {modes.map((mode) => <button
            className={`approval-mode-option ${approvalMode === mode.id ? 'selected' : ''} ${mode.id === 'allow_all' ? 'allow-all-option' : ''}`}
            key={mode.id}
            type="button"
            role="radio"
            aria-checked={approvalMode === mode.id}
            onClick={() => onChange(mode.id)}
          >
            <span className="approval-radio" />
            <span className="approval-mode-copy"><strong>{mode.title}</strong><span>{mode.description}</span></span>
          </button>)}
        </div>
        {approvalMode === 'allow_all' && <div className="allow-all-warning" role="alert"><ShieldCheck size={16} /><span>Agent 可以运行当前操作系统用户有权运行的程序。工作目录仍限于项目工作区，单条命令最长 120 秒，输出最多保留 16 KB。</span></div>}
      </section>
    </>
  )
}
