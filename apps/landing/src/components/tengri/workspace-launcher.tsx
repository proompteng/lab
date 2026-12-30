'use client'

import {
  ArrowRight,
  ChevronRight,
  Ellipsis,
  FileText,
  Folder,
  Folders,
  GitPullRequest,
  Globe,
  LayoutGrid,
  Settings,
  LoaderCircle,
  MessageCirclePlus,
  PanelsTopLeft,
  RefreshCw,
  Search,
  SquareTerminal,
  SquareMenu,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import type { AppPreviewTarget } from '@/lib/tengri/app-preview'
import type { PullRequest } from '@/lib/tengri/review-target'
import type { TengriFileEntry, TengriFileSearchResult } from '@/lib/tengri/types'
import type { OpenSettings } from './tengri-settings'
import { runTengriAction } from './client'
import { FINDER_WORKSPACE_PATH } from './finder-model'
import { AppPreviewLink } from './app-preview'
import type { useAppDiscovery } from './use-app-preview'
import { workspaceDestination, type SideTool, type WorkspaceTab } from './workspace-tools-model'
import styles from './workspace-tools.module.css'

export const workspaceTools: Record<WorkspaceTab, { label: string; Icon: LucideIcon }> = {
  start: { label: 'New tab', Icon: Search },
  app: { label: 'Preview', Icon: PanelsTopLeft },
  terminal: { label: 'Terminal', Icon: SquareTerminal },
  chat: { label: 'Side chat', Icon: MessageCirclePlus },
  page: { label: 'Page', Icon: SquareMenu },
  files: { label: 'Files', Icon: Folders },
  browser: { label: 'Browser', Icon: Globe },
  review: { label: 'Code review', Icon: GitPullRequest },
}
const shortcuts = ['terminal', 'chat', 'page', 'files', 'review'] as const

export function WorkspaceLauncher({
  agentId,
  addressRef,
  discovery,
  onOpen,
  onReview,
  onFile,
  onBrowse,
  onApp,
  onSettings,
}: {
  agentId: string
  addressRef: RefObject<HTMLInputElement | null>
  discovery: ReturnType<typeof useAppDiscovery>
  onOpen: (tool: SideTool) => void
  onReview: (pr?: PullRequest) => void
  onFile: (entry: TengriFileEntry) => void
  onBrowse: (url: string) => void
  onApp: (app: AppPreviewTarget) => void
  onSettings: OpenSettings
}) {
  const [draft, setDraft] = useState('')
  const [invalid, setInvalid] = useState(false)
  const [results, setResults] = useState<TengriFileEntry[]>([])
  const [selected, setSelected] = useState(0)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [more, setMore] = useState(false)
  const options = useRef<HTMLDivElement>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const id = useId()
  const destination = workspaceDestination(draft)
  const query = destination.kind === 'file' ? destination.query : ''
  useEffect(() => {
    if (!more) return
    const close = (e: PointerEvent) => {
      if (e.target instanceof Node && !options.current?.contains(e.target)) setMore(false)
    }
    document.addEventListener('pointerdown', close, true)
    return () => document.removeEventListener('pointerdown', close, true)
  }, [more])
  useEffect(() => {
    if (!query) return
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const found = await runTengriAction<TengriFileSearchResult>(
          { action: 'search-files', agentId, path: FINDER_WORKSPACE_PATH, query },
          controller.signal,
        )
        if (!controller.signal.aborted) setResults(found.entries.slice(0, 6))
      } catch {
        if (!controller.signal.aborted) setError('Couldn’t search the workspace. Try again.')
      } finally {
        if (!controller.signal.aborted) setPending(false)
      }
    }, 160)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [agentId, query])
  function change(value: string) {
    const next = workspaceDestination(value)
    const nextQuery = next.kind === 'file' ? next.query : ''
    if (nextQuery !== query) {
      setResults([])
      setPending(Boolean(nextQuery))
      setError('')
      setSelected(0)
    }
    setInvalid(false)
    setDraft(value)
  }
  const showList = Boolean(query)
  const hasAddress = destination.kind === 'app' || destination.kind === 'browser' || destination.kind === 'review'
  return (
    <div className={styles.start}>
      <div className={styles.launcher}>
        <form
          className={styles.search}
          role="search"
          onSubmit={(e) => {
            e.preventDefault()
            if (destination.kind === 'app') onApp(destination.target)
            else if (destination.kind === 'review') onReview(destination.pr)
            else if (destination.kind === 'browser') onBrowse(destination.url)
            else if (destination.kind === 'file' && results[selected]) onFile(results[selected])
            else if (destination.kind === 'invalid') setInvalid(true)
          }}
        >
          <Search aria-hidden />
          <input
            ref={addressRef}
            autoCapitalize="off"
            spellCheck={false}
            autoComplete="off"
            enterKeyHint="go"
            aria-label="Search files or enter a URL"
            placeholder="Search files or enter a URL"
            value={draft}
            data-1p-ignore
            data-lpignore="true"
            data-bwignore
            aria-invalid={invalid}
            aria-describedby={invalid ? id + '-error' : undefined}
            aria-controls={showList ? id + '-matches' : undefined}
            aria-activedescendant={results[selected] ? id + '-file-' + selected : undefined}
            onChange={(e) => change(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && draft) {
                e.preventDefault()
                e.stopPropagation()
                change('')
              }
              if (!results.length || !['ArrowDown', 'ArrowUp'].includes(e.key)) return
              e.preventDefault()
              const next = (selected + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length
              setSelected(next)
              document.getElementById(id + '-file-' + next)?.scrollIntoView({ block: 'nearest' })
            }}
          />
          {pending ? (
            <LoaderCircle className="motion-safe:animate-spin" aria-hidden />
          ) : hasAddress ? (
            <button
              type="submit"
              aria-label={
                destination.kind === 'app'
                  ? 'Open local app'
                  : destination.kind === 'review'
                    ? 'Open pull request'
                    : 'Open URL in browser'
              }
              className={styles.go}
            >
              <ArrowRight aria-hidden />
            </button>
          ) : null}
        </form>
        {invalid && (
          <p id={id + '-error'} className={styles.invalid} role="alert">
            Enter a file name, an app port or an HTTP or HTTPS URL without credentials.
          </p>
        )}
        {showList ? (
          <div className={styles.results} id={id + '-matches'} aria-label="Workspace search results">
            {results.map((entry, i) => {
              const Icon = entry.directory ? Folder : FileText
              return (
                <button
                  type="button"
                  key={entry.path}
                  id={id + '-file-' + i}
                  data-selected={i === selected}
                  onPointerMove={() => setSelected(i)}
                  onClick={() => onFile(entry)}
                >
                  <Icon aria-hidden />
                  <span>
                    <b>{entry.name}</b>
                    <small>{entry.path}</small>
                  </span>
                  <ChevronRight aria-hidden />
                </button>
              )
            })}
            {!results.length && <p role="status">{pending ? 'Searching files…' : error || 'No matching files'}</p>}
          </div>
        ) : (
          <>
            <div className={styles.heading}>
              <h3>Open</h3>
              <div
                className="relative"
                ref={options}
                onBlur={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget)) setMore(false)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    setMore(false)
                    moreButton.current?.focus()
                  }
                }}
              >
                <button
                  ref={moreButton}
                  className={styles.icon}
                  aria-label="More workspace actions"
                  type="button"
                  aria-expanded={more}
                  onClick={() => setMore(!more)}
                >
                  <Ellipsis aria-hidden />
                </button>
                {more && (
                  <div className={styles.popover}>
                    <button type="button" onClick={() => onOpen('browser')}>
                      <Globe aria-hidden />
                      Open browser
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        change('')
                        setMore(false)
                        discovery.search()
                        moreButton.current?.focus()
                      }}
                    >
                      <RefreshCw aria-hidden />
                      Check for running apps
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMore(false)
                        moreButton.current?.focus()
                        onSettings('apps')
                      }}
                    >
                      <LayoutGrid aria-hidden />
                      Manage apps
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMore(false)
                        moreButton.current?.focus()
                        onSettings('account')
                      }}
                    >
                      <Settings aria-hidden />
                      Tengri settings
                    </button>
                  </div>
                )}
              </div>
            </div>
            <div className={styles.cards}>
              {shortcuts.map((key) => {
                const { label, Icon } = workspaceTools[key]
                return (
                  <button type="button" key={key} onClick={() => (key === 'review' ? onReview() : onOpen(key))}>
                    <Icon aria-hidden />
                    <span>{label}</span>
                  </button>
                )
              })}
            </div>
            {(discovery.apps.length > 0 || discovery.error || discovery.pending) && (
              <div className={styles.servers}>
                {discovery.apps.map((app) => (
                  <AppPreviewLink key={app.port} target={app} onOpen={onApp} />
                ))}
                {discovery.pending ? (
                  <span role="status">Checking for apps…</span>
                ) : discovery.error ? (
                  <button type="button" onClick={() => discovery.search()}>
                    {discovery.error} Retry
                  </button>
                ) : null}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
