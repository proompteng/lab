'use client'

import { FileSearch, Folder, Play, Search, X } from 'lucide-react'
import { motion, useIsPresent } from 'motion/react'
import { useEffect, useMemo, useRef, useState } from 'react'

import type { TengriFileEntry, TengriFileSearchResult } from '@/lib/tengri/types'
import { APP_TITLES, type TengriApp } from '@/lib/tengri/window-manager'
import { runTengriAction } from './client'
import { DesktopAppIcon } from './desktop-app-icon'
import { DOCK_APPS } from './desktop-apps'
import { FINDER_WORKSPACE_PATH } from './finder-model'
import { useModalFocus } from './modal-focus'
import { useDesktopReducedMotion } from './use-desktop-reduced-motion'

type SpotlightResult =
  | { id: string; kind: 'app'; label: string; detail: string; app: TengriApp }
  | { id: string; kind: 'file'; label: string; detail: string; directory: boolean; path: string }
  | { id: string; kind: 'action'; label: string; detail: string; run: () => void }

type FileSearchState = {
  entries: TengriFileEntry[]
  query: string
  truncated: boolean
}

export function Spotlight({
  agentId,
  onClose,
  onNewApp,
  onOpenApp,
  onOpenDirectory,
  onOpenFile,
}: {
  agentId: string
  onClose: () => void
  onNewApp: (app: TengriApp) => void
  onOpenApp: (app: TengriApp) => void
  onOpenDirectory: (path: string) => void
  onOpenFile: (path: string) => void
}) {
  const present = useIsPresent()
  const modalFocus = useModalFocus<HTMLElement>(present)
  const reducedMotion = useDesktopReducedMotion()
  const [query, setQuery] = useState('')
  const [fileSearch, setFileSearch] = useState<FileSearchState>({ entries: [], query: '', truncated: false })
  const [recentIds, setRecentIds] = useState<string[]>([])
  const [searchError, setSearchError] = useState('')
  const [searching, setSearching] = useState(false)
  const [selection, setSelection] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const resultsRef = useRef<HTMLDivElement | null>(null)
  const recentKey = `tengri:spotlight:${agentId}:recents`

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(recentKey) || '[]') as unknown
      setRecentIds(
        Array.isArray(stored)
          ? stored.filter((value): value is string => typeof value === 'string' && value.length <= 4_200).slice(0, 8)
          : [],
      )
    } catch {
      setRecentIds([])
    }
  }, [recentKey])

  useEffect(() => {
    const searchQuery = query.trim()
    if (searchQuery.length < 2) {
      setFileSearch({ entries: [], query: searchQuery, truncated: false })
      setSearchError('')
      setSearching(false)
      return
    }
    setFileSearch({ entries: [], query: searchQuery, truncated: false })
    setSearching(true)
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void runTengriAction<TengriFileSearchResult>(
        { action: 'search-files', agentId, path: FINDER_WORKSPACE_PATH, query: searchQuery },
        controller.signal,
      )
        .then((result) => {
          setFileSearch({ entries: result.entries.slice(0, 8), query: searchQuery, truncated: result.truncated })
          setSearchError('')
          setSearching(false)
        })
        .catch((cause: unknown) => {
          if (controller.signal.aborted) return
          setFileSearch({ entries: [], query: searchQuery, truncated: false })
          setSearchError(cause instanceof Error ? cause.message : 'File search is unavailable')
          setSearching(false)
        })
    }, 180)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [agentId, query])

  const results = useMemo<SpotlightResult[]>(() => {
    const needle = query.trim().toLowerCase()
    const files = fileSearch.query === query.trim() ? fileSearch.entries : []
    const apps = DOCK_APPS.filter((app) => fuzzy(APP_TITLES[app].toLowerCase(), needle)).map((app) => ({
      id: `app:${app}`,
      kind: 'app' as const,
      label: APP_TITLES[app],
      detail: 'Application',
      app,
    }))
    const actions = [
      {
        id: 'action:settings',
        kind: 'action' as const,
        label: 'Open Agent Settings',
        detail: 'Desktop action',
        run: () => onOpenApp('settings'),
      },
      {
        id: 'action:terminal',
        kind: 'action' as const,
        label: 'New Terminal',
        detail: 'Desktop action',
        run: () => onNewApp('terminal'),
      },
    ].filter((item) => fuzzy(item.label.toLowerCase(), needle))
    const fileResults = files.map((file) => ({
      id: `file:${file.path}`,
      kind: 'file' as const,
      label: file.name,
      detail: file.path,
      directory: file.directory,
      path: file.path,
    }))
    const recentPosition = new Map(recentIds.map((id, index) => [id, index]))
    return [...apps, ...actions, ...fileResults]
      .sort((left, right) => (recentPosition.get(left.id) ?? 99) - (recentPosition.get(right.id) ?? 99))
      .slice(0, 12)
  }, [fileSearch, onNewApp, onOpenApp, query, recentIds])

  useEffect(() => setSelection(0), [query])
  useEffect(() => setSelection((index) => Math.min(index, Math.max(0, results.length - 1))), [results.length])
  useEffect(() => {
    resultsRef.current
      ?.querySelector<HTMLElement>(`#spotlight-result-${selection}`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [results, selection])

  function activate(result: SpotlightResult | undefined) {
    if (!result) return
    const nextRecentIds = [result.id, ...recentIds.filter((id) => id !== result.id)].slice(0, 8)
    try {
      localStorage.setItem(recentKey, JSON.stringify(nextRecentIds))
    } catch {
      // Spotlight recents are optional; launching the selected result must still succeed.
    }
    if (result.kind === 'app') onOpenApp(result.app)
    else if (result.kind === 'file' && result.directory) onOpenDirectory(result.path)
    else if (result.kind === 'file') onOpenFile(result.path)
    else result.run()
    onClose()
  }

  return (
    <motion.div
      animate={{ opacity: 1 }}
      aria-hidden={!present}
      inert={!present}
      transition={{ duration: reducedMotion ? 0 : 0.14 }}
      className="fixed inset-x-0 top-[var(--tengri-viewport-offset,0px)] z-[4000] flex h-[var(--tengri-viewport-height,100dvh)] flex-col bg-black/10 pt-3 pb-3 sm:pt-[min(14vh,130px)]"
      exit={{ opacity: 0 }}
      initial={reducedMotion ? false : { opacity: 0 }}
      style={{ pointerEvents: present ? 'auto' : 'none' }}
      onPointerDown={(event) => event.target === event.currentTarget && onClose()}
      role="presentation"
    >
      <motion.section
        ref={modalFocus.ref}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        aria-label="Spotlight"
        aria-modal={present || undefined}
        data-tengri-modal={present || undefined}
        className="font-geist mx-auto flex min-h-0 w-[min(680px,calc(100vw-24px))] flex-col overflow-hidden rounded-[24px] border border-white/15 bg-[#29292e]/85 shadow-[0_25px_90px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.12)] backdrop-blur-3xl backdrop-saturate-150 [@media(prefers-reduced-transparency:reduce)]:bg-zinc-800"
        transition={{ duration: reducedMotion ? 0 : 0.18, ease: [0.22, 1, 0.36, 1] }}
        exit={reducedMotion ? undefined : { opacity: 0, scale: 0.985, y: -4 }}
        initial={reducedMotion ? false : { opacity: 0, scale: 0.98, y: -6 }}
        onKeyDown={modalFocus.onKeyDown}
        role="dialog"
        tabIndex={-1}
      >
        <div className="flex h-14 shrink-0 items-center gap-2 border-b border-white/[0.08] px-3 sm:h-16 sm:gap-3 sm:px-5">
          <Search aria-hidden="true" className="size-5 shrink-0 text-white/70 sm:size-6" />
          <input
            ref={inputRef}
            aria-activedescendant={results[selection] ? `spotlight-result-${selection}` : undefined}
            aria-autocomplete="list"
            aria-controls="spotlight-results"
            aria-expanded="true"
            aria-label="Spotlight search"
            className="min-w-0 flex-1 bg-transparent text-base text-white/95 outline-none placeholder:text-white/65 sm:text-xl"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                if (results.length) setSelection((index) => Math.min(results.length - 1, index + 1))
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                setSelection((index) => Math.max(0, index - 1))
              } else if (event.key === 'Enter') {
                event.preventDefault()
                activate(results[selection])
              } else if (event.key === 'Escape') {
                event.preventDefault()
                onClose()
              }
            }}
            placeholder="Search apps, actions, and files"
            role="combobox"
            value={query}
          />
          <kbd className="hidden rounded-md border border-white/12 bg-white/6 px-2 py-1 text-[11px] text-white/70 sm:block [@media(pointer:coarse)]:hidden">
            esc
          </kbd>
          <button
            type="button"
            aria-label="Close Spotlight"
            onClick={onClose}
            className="grid size-10 shrink-0 place-items-center rounded-full text-white/70 outline-none hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-blue-400 sm:hidden [@media(pointer:coarse)]:grid"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
        {searchError ? (
          <p className="border-b border-red-300/10 bg-red-500/8 px-5 py-2 text-xs text-red-200" role="alert">
            {searchError}
          </p>
        ) : null}
        {fileSearch.truncated && fileSearch.query === query.trim() ? (
          <p className="border-b border-amber-200/10 bg-amber-300/6 px-5 py-2 text-xs text-amber-100/75" role="status">
            Search limit reached. Narrow your search.
          </p>
        ) : null}
        <div
          ref={resultsRef}
          aria-label="Search results"
          className="min-h-0 max-h-[430px] overflow-y-auto overscroll-contain p-2"
          id="spotlight-results"
          role="listbox"
        >
          {searching && !results.length ? (
            <p className="px-4 py-8 text-center text-sm text-white/70" role="status">
              Searching…
            </p>
          ) : results.length ? (
            results.map((result, index) => (
              <button
                aria-selected={index === selection}
                className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left outline-none ${index === selection ? 'bg-[#165fc8] text-white' : 'text-white/90'}`}
                id={`spotlight-result-${index}`}
                key={result.id}
                onClick={() => activate(result)}
                onMouseEnter={() => setSelection(index)}
                role="option"
                type="button"
              >
                <span
                  className={`grid size-9 shrink-0 place-items-center rounded-[10px] ${result.kind === 'app' ? '' : 'bg-white/10'}`}
                >
                  {result.kind === 'app' ? (
                    <DesktopAppIcon app={result.app} className="size-9" />
                  ) : result.kind === 'file' && result.directory ? (
                    <Folder aria-hidden="true" className="h-4 w-4" />
                  ) : result.kind === 'file' ? (
                    <FileSearch aria-hidden="true" className="h-4 w-4" />
                  ) : (
                    <Play aria-hidden="true" className="h-4 w-4" />
                  )}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium">{result.label}</span>
                  <span className={`block truncate text-xs ${index === selection ? 'text-white/95' : 'text-white/65'}`}>
                    {result.detail}
                  </span>
                </span>
              </button>
            ))
          ) : (
            <p className="px-4 py-8 text-center text-sm text-white/70">No matches</p>
          )}
        </div>
      </motion.section>
    </motion.div>
  )
}

export function fuzzy(value: string, query: string) {
  if (!query) return true
  let index = 0
  for (const character of value) if (character === query[index]) index += 1
  return index === query.length
}
