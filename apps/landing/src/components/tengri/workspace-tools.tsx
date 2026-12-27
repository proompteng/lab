'use client'

import { ChevronLeft, Expand, Minimize, X } from 'lucide-react'
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { AppPreviewTarget } from '@/lib/tengri/app-preview'
import { ChromeApp } from './chrome-app'
import { WorkspaceReader } from './workspace-reader'
import { FileIcon } from './workspace-tree'
import { WorkspaceTabStrip, type PanelTab } from './workspace-tab-strip'
import { TerminalApp } from './terminal-app'
import type { useAppDiscovery, useAppPreview } from './use-app-preview'
import { useWorkspaceResources } from './workspace-file-context'
import { WorkspaceFileLinkProvider } from './workspace-file-link'
import type { OpenSettings } from './tengri-settings'
import { WorkspaceLauncher, workspaceTools } from './workspace-launcher'
import { WorkspacePage } from './workspace-page'
import type { BrowserNavigation, SideTool, WorkspaceTab } from './workspace-tools-model'
import styles from './workspace-tools.module.css'

export function WorkspaceTools(props: Parameters<typeof ToolPanels>[0]) {
  return (
    <WorkspaceFileLinkProvider key={props.agentId} agentId={props.agentId} rememberTabs={false}>
      <ToolPanels {...props} />
    </WorkspaceFileLinkProvider>
  )
}

function ToolPanels({
  onOpenCode,
  onSettings,
  changes,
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
  onOpenCode?: (path: string) => void
  onSettings: OpenSettings
  changes: ReadonlyMap<string, string>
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
  const { openFile, closeFile, files, activePath } = useWorkspaceResources()
  const [folder, setFolder] = useState<{ path: string }>()
  const [paneId] = useState(() => crypto.randomUUID())
  const terminal = useRef<(() => void) | null>(null)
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
  function choose(key: WorkspaceTab) {
    setTab(key)
    if (key === 'start') requestAnimationFrame(() => addressRef.current?.focus({ preventScroll: true }))
  }
  function closeTool(key: WorkspaceTab) {
    if (key === 'terminal') terminal.current?.()
    if (key === 'browser') setNavigation(undefined)
    if (key === 'files') setFolder(undefined)
    if (key === 'app') {
      discovery.dismiss()
      preview.clear()
    } else setTools((current) => current.filter((tool) => tool !== key))
    if (key !== tab) return
    const idx = tabs.findIndex((item) => item.active)
    const neighbor = tabs[idx - 1] ?? tabs[idx + 1]
    if (neighbor) neighbor.select()
    else choose('start')
  }
  const tabs: PanelTab[] = []
  function add(key: WorkspaceTab) {
    const { label, Icon } = workspaceTools[key]
    tabs.push({
      id: key,
      label,
      icon: <Icon aria-hidden />,
      active: key === tab,
      select: () => choose(key),
      close: key === 'start' && !tabs.length ? undefined : () => closeTool(key),
    })
  }
  if (preview.target) add('app')
  for (const tool of tools) {
    if (tool !== 'files') {
      add(tool)
      continue
    }
    if (!activePath) add('files')
    for (const [i, file] of files.entries()) {
      const { path } = file
      tabs.push({
        id: path,
        label: path.split('/').at(-1)!,
        title: path,
        icon: <FileIcon path={path} />,
        active: tab === 'files' && activePath === path,
        select: () => {
          openFile(file)
          choose('files')
        },
        close: () => {
          closeFile(path)
          const neighbor = files[i + 1] ?? files[i - 1]
          if (path === activePath && neighbor) openFile(neighbor)
        },
      })
    }
  }
  if (tab === 'start') add('start')
  return (
    <>
      <div className={styles.strip} data-browser={tab === 'browser' || undefined}>
        {preview.compact && (
          <button type="button" className={styles.icon} onClick={onChat} aria-label="Back to chat" title="Back to chat">
            <ChevronLeft aria-hidden />
          </button>
        )}
        <WorkspaceTabStrip
          visible={preview.visible}
          tabs={tabs}
          onNew={tab === 'start' ? undefined : () => choose('start')}
        />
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
          onSettings={onSettings}
          onOpen={open}
          onFile={(entry) => {
            if (entry.directory) {
              setFolder({ path: entry.path })
            } else openFile({ path: entry.path })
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
              <WorkspaceReader onOpenCode={onOpenCode} active={focused} folder={folder} changes={changes} />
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
