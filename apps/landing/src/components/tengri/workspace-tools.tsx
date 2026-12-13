'use client'

import { ChevronLeft, Expand, Minimize, Plus, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { AppPreviewTarget } from '@/lib/tengri/app-preview'
import type { TengriFileEntry } from '@/lib/tengri/types'
import { ChromeApp } from './chrome-app'
import { FinderApp } from './finder-app'
import { TerminalApp } from './terminal-app'
import type { useAppDiscovery, useAppPreview } from './use-app-preview'
import { useWorkspaceResources } from './workspace-file-context'
import { WorkspaceFileLinkProvider, WorkspaceFileTabs } from './workspace-file-link'
import { WorkspaceLauncher, workspaceTools } from './workspace-launcher'
import { WorkspacePage } from './workspace-page'
import type { BrowserNavigation, SideTool, WorkspaceTab } from './workspace-tools-model'
import styles from './workspace-tools.module.css'

type FileRequest = { entry: TengriFileEntry; requestId: number }
function WorkspaceFiles({ active, agentId, request }: { active: boolean; agentId: string; request?: FileRequest }) {
  const { openFile, showChat, activePath } = useWorkspaceResources()
  useEffect(() => {
    if (!request) return
    if (request.entry.directory) showChat()
    else openFile({ path: request.entry.path })
  }, [openFile, request, showChat])
  return (
    <WorkspaceFileTabs home="Files">
      <FinderApp
        agentId={agentId}
        active={active && !activePath}
        request={request?.entry.directory ? { path: request.entry.path, requestId: request.requestId } : null}
        onOpenFile={(path) => openFile({ path })}
      />
    </WorkspaceFileTabs>
  )
}

export function WorkspaceTools({
  agentId,
  active,
  desktopId,
  windowId,
  previewGatewayOrigin,
  preview,
  discovery,
  addressRef,
  onFocus,
  onChat,
  onClose,
  onApp,
  children,
  sideChat,
}: {
  agentId: string
  active: boolean
  desktopId: string
  windowId: string
  previewGatewayOrigin: string
  preview: ReturnType<typeof useAppPreview>
  discovery: ReturnType<typeof useAppDiscovery>
  addressRef: RefObject<HTMLInputElement | null>
  onFocus: () => void
  onChat: () => void
  onClose: () => void
  onApp: (target: AppPreviewTarget) => void
  children: (browse: (url: string) => void) => ReactNode
  sideChat: (active: boolean) => ReactNode
}) {
  const { tab, setTab } = preview
  const [tools, setTools] = useState<SideTool[]>([])
  const [navigation, setNavigation] = useState<BrowserNavigation>()
  const [file, setFile] = useState<FileRequest>()
  const [paneId] = useState(() => crypto.randomUUID())
  const terminal = useRef<(() => void) | null>(null)
  const selected = useRef<HTMLButtonElement>(null)
  const registerClose = useCallback((_id: string, close: () => void) => {
    terminal.current = close
    return () => {
      if (terminal.current === close) terminal.current = null
    }
  }, [])
  useLayoutEffect(
    () => () => {
      terminal.current?.()
    },
    [],
  )
  const open = (tool: SideTool) => {
    setTools((current) => (current.includes(tool) ? current : [...current, tool]))
    setTab(tool)
  }
  function browse(url: string) {
    setNavigation({ id: crypto.randomUUID(), url })
    open('browser')
  }
  const tabs: WorkspaceTab[] = []
  if (preview.target) tabs.push('app')
  tabs.push(...tools)
  if (tab === 'start') tabs.push('start')
  function choose(key: WorkspaceTab) {
    setTab(key)
    if (key === 'start') requestAnimationFrame(() => addressRef.current?.focus({ preventScroll: true }))
  }
  function closeCurrent() {
    if (tab === 'terminal') terminal.current?.()
    if (tab === 'browser') setNavigation(undefined)
    if (tab === 'files') setFile(undefined)
    if (tab === 'app') {
      discovery.dismiss()
      preview.clear()
    } else setTools((current) => current.filter((tool) => tool !== tab))
    const remaining = tabs.filter((key) => key !== tab)
    choose(remaining.at(-1) ?? 'start')
    requestAnimationFrame(() => {
      if (remaining.length) selected.current?.focus({ preventScroll: true })
    })
  }
  useLayoutEffect(() => {
    if (preview.visible) selected.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [tab, preview.visible])
  return (
    <>
      <div className={styles.strip}>
        {preview.compact && (
          <button type="button" className={styles.icon} onClick={onChat} aria-label="Back to chat" title="Back to chat">
            <ChevronLeft aria-hidden />
          </button>
        )}
        <div className={styles.tabs} role="group" aria-label="Open tools">
          {tabs.map((key) => {
            const { label, Icon } = workspaceTools[key]
            return (
              <button
                key={key}
                ref={tab === key ? selected : null}
                type="button"
                aria-pressed={tab === key}
                title={label}
                aria-label={label}
                onClick={() => choose(key)}
                onKeyDown={(e) => {
                  if (e.key === 'Delete' && tab === key && tabs.length > 1) {
                    e.preventDefault()
                    closeCurrent()
                    return
                  }
                  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
                  e.preventDefault()
                  const index =
                    e.key === 'Home'
                      ? 0
                      : e.key === 'End'
                        ? tabs.length - 1
                        : (tabs.indexOf(key) + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
                  choose(tabs[index])
                  requestAnimationFrame(() => selected.current?.focus({ preventScroll: true }))
                }}
              >
                <Icon aria-hidden />
                <span>{label}</span>
              </button>
            )
          })}
        </div>
        {tabs.length > 1 && (
          <button
            type="button"
            className={styles.icon}
            onClick={closeCurrent}
            title="Close tab"
            aria-label={'Close ' + workspaceTools[tab].label + ' tab'}
          >
            <X aria-hidden />
          </button>
        )}
        {tab !== 'start' && (
          <button
            type="button"
            className={styles.icon}
            onClick={() => choose('start')}
            aria-label="New tab"
            title="New tab"
          >
            <Plus aria-hidden />
          </button>
        )}
        <div className="min-w-1 flex-1" />
        {!preview.compact && (
          <button
            type="button"
            className={styles.icon}
            title={preview.expanded ? 'Show chat' : 'Expand preview'}
            aria-label={preview.expanded ? 'Show chat' : 'Expand preview'}
            onClick={() => preview.setMode(preview.expanded ? 'split' : 'expanded')}
          >
            {preview.expanded ? <Minimize aria-hidden /> : <Expand aria-hidden />}
          </button>
        )}
        <button
          type="button"
          className={styles.icon}
          aria-label="Close preview"
          title="Close preview"
          onClick={onClose}
        >
          <X aria-hidden />
        </button>
      </div>
      {tab === 'start' && (
        <WorkspaceLauncher
          agentId={agentId}
          addressRef={addressRef}
          discovery={discovery}
          onApp={onApp}
          onOpen={open}
          onFile={(entry) => {
            setFile((previous) => ({ entry, requestId: (previous?.requestId ?? 0) + 1 }))
            open('files')
          }}
          onBrowse={browse}
        />
      )}
      {preview.target && <div className={tab === 'app' ? styles.panel : 'hidden'}>{children(browse)}</div>}
      {tools.map((tool) => {
        const focused = active && preview.visible && tab === tool
        return (
          <div
            key={tool}
            className={tab === tool ? styles.panel : 'hidden'}
            role="region"
            aria-label={workspaceTools[tool].label + ' panel'}
          >
            {tool === 'files' ? (
              <WorkspaceFileLinkProvider agentId={agentId} rememberTabs={false}>
                <WorkspaceFiles active={focused} agentId={agentId} request={file} />
              </WorkspaceFileLinkProvider>
            ) : tool === 'terminal' ? (
              <TerminalApp
                agentId={agentId}
                desktopId={desktopId}
                windowId={paneId}
                registerCloseHandler={registerClose}
              />
            ) : tool === 'chat' ? (
              sideChat(focused)
            ) : tool === 'page' ? (
              <WorkspacePage agentId={agentId} />
            ) : (
              <ChromeApp
                agentId={agentId}
                desktopId={desktopId}
                windowId={windowId + '-side'}
                onFocus={onFocus}
                previewGatewayOrigin={previewGatewayOrigin}
                navigation={navigation}
              />
            )}
          </div>
        )
      })}
    </>
  )
}
