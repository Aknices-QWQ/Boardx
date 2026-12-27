// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { memo, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, Copy, Ellipsis, FileText, MessageSquare, Plus, Search } from 'lucide-react'
import type { DesignSession, Run } from './project-store'
import { sessionGroups } from './chat-display'

export function BoardxMark({ size = 20 }: { size?: number }) {
  return <svg className="boardx-mark" viewBox="0 0 32 32" width={size} height={size} fill="none" aria-hidden="true">
    <path d="M5 4h15l5 5v4l-3 3 5 5v3l-4 4H5V4Z" stroke="currentColor" strokeLinejoin="round" />
    <path d="M5 10h10m-10 6h17M5 22h12" stroke="currentColor" />
    <g fill="currentColor"><circle cx="16" cy="10" r="2.4"/><circle cx="18" cy="22" r="2.4"/></g>
  </svg>
}

function ParameterTable({ children }: { children?: ReactNode }) {
  return <div className="response-table" tabIndex={0} role="region" aria-label="表格"><table>{children}</table></div>
}

export const ReplyText = memo(function ReplyText({ text }: { text: string }) {
  return <div className="chat-response markdown-body">
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ table: ParameterTable }}>{text}</ReactMarkdown>
  </div>
})

export function MoreActions({ label, children }: { label: string; children: ReactNode }) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  function close() {
    if (panel.current?.matches(':popover-open')) panel.current.hidePopover()
  }
  return <>
    <button type="button" className="more-trigger" aria-label={label} title={label} ref={trigger} popoverTarget={id}>
      <Ellipsis size={18} />
    </button>
    <div className="chat-actions-popup" popover="auto" ref={panel} id={id} role="group" aria-label={label}
      onToggle={event => {
        const el = event.currentTarget
        if (!el.matches(':popover-open') || !trigger.current) return
        const rect = trigger.current.getBoundingClientRect()
        const left = Math.max(8, rect.right - el.offsetWidth)
        const top = rect.bottom + el.offsetHeight + 12 > innerHeight ? Math.max(8, rect.top - el.offsetHeight - 4) : rect.bottom + 4
        el.style.inset = `${top}px auto auto ${left}px`
        el.querySelector('button')?.focus({ preventScroll: true })
      }}
      onClick={event => { if ((event.target as Element).closest('button')) close() }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== trigger.current) close()
      }}>
      {children}
    </div>
  </>
}

type SessionListProps = {
  sessions: DesignSession[]
  today: number
  selected?: string
  onAdd: () => void
  onOpen: (id: string) => void
  onExport: (session: DesignSession) => void
}

export function SessionList({ sessions, today, selected, onAdd, onOpen, onExport }: SessionListProps) {
  const [query, setQuery] = useState('')
  const groups = useMemo(() => sessionGroups(sessions, query, new Date(today)), [sessions, query, today])
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (query) list.current?.scrollTo(0, 0)
    else list.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
  }, [selected, query])
  return <section className="conversation-list" aria-label="项目会话">
    <button className="new-conversation" onClick={() => { setQuery(''); onAdd() }}><Plus size={17} />新建会话</button>
    <label className="conversation-search"><Search size={16} /><input type="search" value={query} aria-label="搜索会话" placeholder="搜索会话"
      onKeyDown={event => { if (event.key === 'Escape' && query) event.stopPropagation() }}
      onChange={event => setQuery(event.target.value)} /></label>
    <div className="conversation-scroll" ref={list}>
      {!groups.length && <p>{query.trim() ? '没有匹配的会话' : '暂无会话'}</p>}
      {groups.map(group => <section key={group.label}>
        <h3>{group.label}</h3>
        {group.sessions.map(session => <div className="conversation-row" key={session.id}>
          <button title={session.title} aria-current={selected === session.id ? 'page' : undefined} onClick={() => onOpen(session.id)}>{session.title}</button>
          <MoreActions label={`${session.title} · 更多操作`}>
            <button onClick={() => onOpen(session.id)}><MessageSquare size={16} />打开会话</button>
            <button onClick={() => onExport(session)}><FileText size={16} />导出 Markdown</button>
          </MoreActions>
        </div>)}
      </section>)}
    </div>
  </section>
}

export function CopyReply({ run }: { run: Run }) {
  const [status, setStatus] = useState('')
  useEffect(() => {
    if (!status) return
    const timer = setTimeout(() => setStatus(''), 2000)
    return () => clearTimeout(timer)
  }, [status])
  if (!run.result && !run.timeline?.some(item => item.type === 'text' && item.content)) return null
  async function copy() {
    const text = run.timeline?.flatMap(item => item.type === 'text' ? [item.content] : []).join('\n\n')
    try {
      await navigator.clipboard.writeText(run.result || text || '')
      setStatus('已复制')
    } catch { setStatus('复制失败，请手动选择文本') }
  }
  return <button className="copy-reply" aria-label="复制回复" title="复制回复" onClick={() => void copy()}>
    {status === '已复制' ? <Check size={15} /> : <Copy size={15} />}<span aria-live="polite">{status}</span>
  </button>
}
