// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { ChevronDown, CircuitBoard, Link2, Unlink, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

type Mode = 'checking' | 'needsLaunch' | 'starting' | 'chooseWindow' | 'linked' | 'paused' | 'offline' | 'unavailable'
type LinkStatus = {
  revision: number
  mode: Mode
  windows: { id: string; title: string }[]
  boundId: string | null
  closed: boolean
  error?: string | null
}
type LinkAction = { action: 'connect' | 'launch' | 'pause' | 'offline' | 'refresh' }
  | { action: 'select'; id: string }
  | { action: 'openProject'; title: string }

const initialStatus: LinkStatus = { revision: -1, mode: 'checking', windows: [], boundId: null, closed: false }
export const offlineEdaMessage = '嘉立创 EDA 未连接。请从状态栏连接 EDA 后重试。'

export function useEdaWindowLink() {
  const [status, setStatus] = useState(initialStatus)
  const [commandError, setCommandError] = useState('')
  useEffect(() => {
    let active = true
    let unlisten: (() => void) | undefined
    function update(next: LinkStatus) {
      if (active) setStatus(previous => next.revision > previous.revision ? next : previous)
    }
    void (async () => {
      try {
        unlisten = await listen<LinkStatus>('eda-window-link', event => update(event.payload))
        if (!active) {
          unlisten()
          return
        }
        update(await invoke<LinkStatus>('get_eda_window_link_status'))
      } catch {
        update({ ...initialStatus, revision: 0, mode: 'unavailable' })
      }
    })()
    return () => {
      active = false
      unlisten?.()
    }
  }, [])

  function send(request: LinkAction) {
    setCommandError('')
    void invoke('update_eda_window_link', { request }).catch(error => setCommandError(String(error)))
  }

  const edaOffline = status.mode === 'offline' || status.mode === 'needsLaunch' || status.mode === 'starting' || status.mode === 'chooseWindow' || status.mode === 'checking'
  return { status, send, edaOffline, commandError }
}

export function EdaWindowLink({ status, send, commandError }: ReturnType<typeof useEdaWindowLink>) {
  const [showPicker, setShowPicker] = useState(false)
  const [selectedId, setSelectedId] = useState<string>()
  const trigger = useRef<HTMLButtonElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const { mode, windows, boundId, closed, error } = status
  const linked = mode === 'linked'
  const bound = windows.find(window => window.id === boundId)
  const showLaunch = mode === 'needsLaunch' || mode === 'starting'
  const open = showLaunch || mode === 'chooseWindow' || (linked && showPicker && selectedId !== boundId)

  useEffect(() => {
    const element = dialog.current
    if (open && element && !element.open) element.showModal()
    if (!open && element?.open) element.close()
  }, [open])

  function dismiss() {
    if (!linked) send({ action: 'offline' })
    setShowPicker(false)
    setSelectedId(undefined)
  }

  function showWindows() {
    if (linked) {
      setSelectedId(undefined)
      setShowPicker(true)
      send({ action: 'refresh' })
    } else send({ action: 'connect' })
  }

  const label = linked ? 'EDA 窗口' : mode === 'offline' ? 'EDA 离线 · 连接'
    : mode === 'starting' ? '正在启动 EDA…' : mode === 'checking' ? '正在检测 EDA…'
      : mode === 'unavailable' ? 'EDA 联动不可用' : '连接 EDA'
  const title = mode === 'starting' ? '正在启动嘉立创 EDA'
    : mode === 'needsLaunch' ? closed ? '嘉立创 EDA 窗口已关闭' : '没有找到嘉立创 EDA 窗口'
      : '选择嘉立创 EDA 窗口'

  return <>
    <button ref={trigger} className="ide-status-link-button" type="button" title={commandError || (linked && bound ? `当前联动：${bound.title}` : label)} aria-haspopup="dialog" disabled={mode === 'checking' || mode === 'starting' || mode === 'unavailable'} onClick={showWindows}>
      {linked ? <Link2 size={12} /> : <Unlink size={12} />}{label}{linked && <ChevronDown size={12} />}
    </button>
    <dialog ref={dialog} className="eda-project-picker eda-window-picker" aria-labelledby="eda-window-picker-title" onCancel={event => { event.preventDefault(); dismiss() }} onClose={() => trigger.current?.focus()}>
      <header className="eda-project-picker-header">
        <div>
          <strong id="eda-window-picker-title">{title}</strong>
          <small>{showLaunch ? mode === 'starting' ? '正在等待嘉立创 EDA 窗口出现…' : '是否启动嘉立创 EDA？' : closed ? '原联动窗口已关闭，请选择另一个窗口。' : '选择要和 Boardx 并排联动的窗口。'}</small>
        </div>
        <button type="button" className="eda-picker-icon-button" aria-label="关闭窗口联动设置" onClick={dismiss}><X size={16} /></button>
      </header>
      {(error || commandError || !showLaunch) && <div className="eda-project-picker-body">
        {(error || commandError) && <div className="eda-project-picker-error" role="alert">{commandError || error}</div>}
        {!showLaunch && <div className="eda-project-list">
          {windows.map(window => <button type="button" key={window.id} className="eda-project-row" aria-current={window.id === boundId ? 'true' : undefined} onClick={() => {
            if (window.id === boundId) dismiss()
            else {
              setSelectedId(window.id)
              send({ action: 'select', id: window.id })
            }
          }}>
            <span className="eda-project-row-icon" aria-hidden="true"><CircuitBoard size={16} /></span>
            <span className="eda-project-row-copy"><strong title={window.title}>{window.title}</strong></span>
            <span className="eda-project-row-action">{window.id === boundId ? '当前联动' : '切换'}</span>
          </button>)}
        </div>}
      </div>}
      <footer className="eda-project-picker-footer eda-window-picker-actions">
        {linked ? <button type="button" onClick={() => { dismiss(); send({ action: 'pause' }) }}>停止窗口联动</button>
          : <button type="button" onClick={dismiss}>离线使用</button>}
        {mode === 'needsLaunch' && <button className="primary" type="button" onClick={() => send({ action: 'launch' })}>{closed ? '重新打开嘉立创 EDA' : '启动嘉立创 EDA'}</button>}
      </footer>
    </dialog>
  </>
}
