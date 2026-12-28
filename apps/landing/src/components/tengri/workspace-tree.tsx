'use client'

import {
  Atom,
  Braces,
  ChevronRight,
  CodeXml,
  File,
  FileImage,
  FileText,
  GitBranch,
  Search,
  Workflow,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import type { TengriFileEntry, TengriFileList, TengriFileSearchResult } from '@/lib/tengri/types'
import { runTengriAction } from './client'
import { FINDER_WORKSPACE_PATH as root, finderBreadcrumbs } from './finder-model'
import styles from './workspace-reader.module.css'

export function FileIcon({ path }: { path: string }) {
  const name = path.split('/').at(-1)!.toLowerCase()
  const ext = name.split('.').at(-1)!
  if (path.startsWith('.github/workflows/') && (ext === 'yml' || ext === 'yaml'))
    return <Workflow color="#ff645f" aria-hidden />
  if (name.startsWith('.git')) return <GitBranch color="#ef8962" aria-hidden />
  if (['tsx', 'jsx'].includes(ext)) return <Atom color="#69d5ee" aria-hidden />
  if (['json', 'jsonc'].includes(ext)) return <Braces color="#edb66e" aria-hidden />
  if (['htm', 'html', 'xml', 'vue', 'svelte'].includes(ext)) return <CodeXml color="#f39a61" aria-hidden />
  if (['jpg', 'webp', 'jpeg', 'png', 'gif', 'svg'].includes(ext)) return <FileImage color="#e7ad77" aria-hidden />
  if (['md', 'markdown', 'mdx'].includes(ext)) return <FileText color="#86cb8d" aria-hidden />
  const color = ['ts', 'mts', 'cts', 'go', 'py'].includes(ext)
    ? '#82bffa'
    : ['js', 'mjs', 'cjs'].includes(ext)
      ? '#f4d169'
      : ['css', 'scss'].includes(ext)
        ? '#c299fe'
        : null
  if (color)
    return (
      <svg viewBox="0 0 16 16" aria-hidden style={{ color }}>
        <rect width="16" height="16" rx="4" fill="currentColor" fillOpacity=".17" stroke="none" />
        <text
          x="8"
          y="11.4"
          textAnchor="middle"
          fontFamily="monospace"
          fontWeight="600"
          fontSize="9"
          fill="currentColor"
          stroke="none"
        >
          {ext.toUpperCase().slice(-2)}
        </text>
      </svg>
    )
  return <File aria-hidden color="#929298" />
}

type TreeProps = {
  agentId: string
  current: string | null
  reveal?: { path: string }
  changes: ReadonlyMap<string, string>
  onSelect: (path: string, changes?: boolean) => void
  onReveal: (path: string) => void
  filterRef: RefObject<HTMLInputElement | null>
}
type BranchProps = Pick<TreeProps, 'agentId' | 'current' | 'onSelect' | 'onReveal' | 'reveal'> & {
  expanded: ReadonlySet<string>
  toggle: (path: string) => void
  path: string
  query?: string
}
type FileItem = Pick<TengriFileEntry, 'name' | 'path' | 'directory'>
const byName = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
const pageSize = 200
function Branch(props: BranchProps) {
  const { agentId, path, query, current, onSelect, onReveal, expanded, toggle, reveal } = props
  const [files, setFiles] = useState<TengriFileEntry[]>()
  const [error, setError] = useState('')
  const [truncated, setTruncated] = useState(false)
  const [revision, setRevision] = useState(0)
  const [count, setCount] = useState(pageSize)
  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const result = query
          ? await runTengriAction<TengriFileSearchResult>(
              { action: 'search-files', agentId, path, query },
              controller.signal,
            )
          : await runTengriAction<TengriFileList>({ action: 'list-files', agentId, path }, controller.signal)
        if (controller.signal.aborted) return
        setTruncated('truncated' in result && result.truncated)
        setFiles(
          [...result.entries].sort(
            (a, b) => Number(b.directory) - Number(a.directory) || byName.compare(a.name, b.name),
          ),
        )
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Couldn’t load files.')
      }
    }
    const timer = window.setTimeout(load, query ? 160 : 0)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [agentId, path, query, revision])
  if (error)
    return (
      <li className={styles.message}>
        <span role="alert">{error}</span>{' '}
        <button
          type="button"
          onClick={() => {
            setError('')
            setRevision((v) => v + 1)
          }}
        >
          Retry
        </button>
      </li>
    )
  if (!files)
    return (
      <li>
        <p className={styles.message} role="status">
          {query ? 'Searching…' : 'Loading…'}
        </p>
      </li>
    )
  if (!files.length)
    return (
      <li className={styles.message}>
        {query ? (truncated ? 'No matches yet. Narrow your search.' : 'No matching files.') : 'Empty folder'}
      </li>
    )
  const target = reveal?.path ?? current
  const targetIndex =
    target && !query ? files.findIndex((entry) => target === entry.path || target.startsWith(entry.path + '/')) : -1
  const visible = files.slice(0, count)
  if (targetIndex >= count) visible.push(files[targetIndex])
  return (
    <>
      {visible.map((entry) => {
        const folder = entry.directory
        const open = folder && !query && expanded.has(entry.path)
        return (
          <li key={entry.path}>
            <FileRow
              entry={entry}
              current={current}
              open={query ? undefined : open}
              detail={!!query}
              reveal={reveal}
              onClick={() => (folder ? (query ? onReveal(entry.path) : toggle(entry.path)) : onSelect(entry.path))}
            />
            {open && (
              <ul className={styles.branch}>
                <Branch {...props} path={entry.path} />
              </ul>
            )}
          </li>
        )
      })}
      {count < files.length && (
        <li>
          <button className={styles.more} type="button" onClick={() => setCount((n) => n + pageSize)}>
            Show more files
          </button>
        </li>
      )}
      {truncated && <li className={styles.message}>Some results are hidden. Refine your search.</li>}
    </>
  )
}
function FileRow({
  entry,
  current,
  open,
  detail,
  reveal,
  onClick,
}: {
  entry: FileItem
  current: string | null
  open?: boolean
  detail: boolean
  reveal?: { path: string }
  onClick: () => void
}) {
  const ref = useRef<HTMLButtonElement>(null)
  const { name, path, directory } = entry
  const selected = current === path
  useEffect(() => {
    if (reveal?.path === path || (!reveal && selected))
      ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selected, reveal, path])
  return (
    <button
      ref={ref}
      type="button"
      className={styles.row}
      title={path}
      aria-label={(directory ? 'Folder ' : 'Open ') + path}
      aria-current={selected ? 'true' : undefined}
      aria-expanded={directory ? open : undefined}
      onClick={onClick}
    >
      {directory ? <ChevronRight aria-hidden /> : <FileIcon path={path} />}
      <span>
        {name}
        {detail && <small>{path.slice(root.length + 1, -name.length - 1) || 'Workspace'}</small>}
      </span>
    </button>
  )
}

function navigate(event: KeyboardEvent<HTMLElement>) {
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'))
  const target = event.target as HTMLElement
  const i = buttons.indexOf(target as HTMLButtonElement)
  if (i < 0) return
  const expanded = target.getAttribute('aria-expanded')
  if ((event.key === 'ArrowRight' && expanded === 'false') || (event.key === 'ArrowLeft' && expanded === 'true')) {
    event.preventDefault()
    target.click()
    return
  }
  const next =
    event.key === 'ArrowDown' || (event.key === 'ArrowRight' && expanded === 'true')
      ? buttons[i + 1]
      : event.key === 'ArrowUp'
        ? buttons[i - 1]
        : event.key === 'Home'
          ? buttons[0]
          : event.key === 'End'
            ? buttons.at(-1)
            : event.key === 'ArrowLeft'
              ? target.closest('ul')?.previousElementSibling
              : null
  if (next instanceof HTMLButtonElement) {
    event.preventDefault()
    next.focus()
  }
}

export function WorkspaceTree({ agentId, current, changes, onSelect, onReveal, filterRef, reveal }: TreeProps) {
  const [value, setValue] = useState('')
  const query = value.trim()
  const [showChanges, setShowChanges] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set([root]))
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const path = reveal?.path ?? current
    if (!path) return
    if (reveal) setValue('')
    setExpanded((prev) => {
      const copy = new Set(prev)
      for (const folder of finderBreadcrumbs(path)) {
        if (folder.path !== path || reveal) copy.add(folder.path)
      }
      return copy
    })
  }, [current, reveal])
  function toggle(path: string) {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }
  const all = expanded.has(root)
  return (
    <aside className={styles.tree} aria-label="Workspace files">
      <div className={styles.filter}>
        <Search aria-hidden />
        <input
          aria-label="Filter files"
          placeholder="Filter files…"
          spellCheck={false}
          value={value}
          ref={filterRef}
          maxLength={240}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && value) {
              event.preventDefault()
              event.stopPropagation()
              setValue('')
            }
            const first = list.current?.querySelector<HTMLButtonElement>('button')
            if (event.key === 'ArrowDown') first?.focus()
            if (event.key === 'Enter' && query && !event.nativeEvent.isComposing) first?.click()
          }}
        />
        {value && (
          <button
            type="button"
            aria-label="Clear filter"
            onClick={() => {
              setValue('')
              filterRef.current?.focus()
            }}
          >
            <X aria-hidden />
          </button>
        )}
      </div>
      <div className={styles.list} onKeyDown={navigate} ref={list}>
        {!query && (
          <>
            <button
              className={styles.group}
              type="button"
              aria-expanded={showChanges}
              onClick={() => setShowChanges(!showChanges)}
              title="Changes in this chat"
            >
              <ChevronRight aria-hidden />
              Changed files{changes.size > 0 && <small>{changes.size}</small>}
            </button>
            {showChanges &&
              (changes.size ? (
                <ul>
                  {Array.from(changes.keys()).map((path) => (
                    <li key={path}>
                      <FileRow
                        entry={{ path, name: path.split('/').at(-1)!, directory: false }}
                        current={current}
                        detail
                        onClick={() => onSelect(path, true)}
                      />
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={styles.message}>No changes in this chat.</p>
              ))}
            <button className={styles.group} type="button" aria-expanded={all} onClick={() => toggle(root)}>
              <ChevronRight aria-hidden />
              All files
            </button>
          </>
        )}
        {(all || query) && (
          <ul aria-label={query ? 'Matching files' : 'All files'}>
            <Branch
              key={query}
              {...{ current, onSelect, onReveal, agentId, reveal, expanded, toggle, query }}
              path={root}
            />
          </ul>
        )}
      </div>
    </aside>
  )
}
