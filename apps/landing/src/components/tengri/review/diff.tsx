'use client'

import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  Copy,
  ExternalLink,
  FileCode2,
  ListTree,
  MessageSquareText,
  PanelRight,
  Rows2,
  Search,
  Square,
  SquareCheck,
  WrapText,
  X,
} from 'lucide-react'
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import type { ReviewFile } from '@/lib/tengri/review-api'
import { diffAnchor, githubPullUrl, reviewKey } from '@/lib/tengri/review-target'
import { FileIcon } from '../workspace-tree'
import type { CommentThread } from './client'
import { ContextGap, Rows, type Selection } from './diff-lines'
import { threads } from './model'
import { deferredPatches, fileGroups, parsePatch, unified } from './patch'
import { storageKey, usePreference } from './storage'
import { Button, copyText, Counts, External, Failure, Loading, type Location, Menu, useReview } from './ui'
import s from './diff.module.css'

const noNotes: CommentThread[] = []
const minWidthForDockedTree = 800

const FilePatch = memo(function FilePatch({
  file,
  split,
  query,
  focus,
  notes,
  includeComments,
}: {
  file: ReviewFile
  split: boolean
  query: string
  focus?: Location
  notes: CommentThread[]
  includeComments: boolean
}) {
  const {
    client,
    pr,
    overview: { pull },
  } = useReview()
  const [selection, select] = useState<Selection>()
  const [source, setSource] = useState<string[]>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  const patch = useMemo(() => parsePatch(file), [file])
  const hunks = useMemo(
    () => (split ? patch.hunks : patch.hunks.map((hunk) => ({ ...hunk, rows: unified(hunk.rows) }))),
    [patch, split],
  )
  const grouped = useMemo(() => {
    const map = new Map<string, CommentThread[]>()
    if (includeComments)
      for (const t of notes) {
        if (!t.note.line) continue
        const key = (t.note.side ?? 'RIGHT') + t.note.line
        map.set(key, [...(map.get(key) ?? []), t])
      }
    return map
  }, [notes, includeComments])
  async function load() {
    if (!file.sha || loading) return
    const controller = new AbortController()
    request.current = controller
    setError('')
    setLoading(true)
    try {
      const lines = await client.context(file.sha, controller.signal)
      if (!controller.signal.aborted) {
        setSource(lines)
        return lines
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not expand context.')
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }
  const props = { file, split, query, source, load, loading }
  if (patch.incomplete || !patch.hunks.length)
    return (
      <div className={s.missing}>
        {patch.tooLarge
          ? 'This patch is too large to display here.'
          : file.status === 'renamed' && !file.additions && !file.deletions
            ? 'Renamed without content changes.'
            : file.patch
              ? 'GitHub returned a partial patch.'
              : 'GitHub didn’t provide a text patch for this file.'}
        <External href={githubPullUrl(pr) + '/files'}>View on GitHub</External>
      </div>
    )
  return (
    <div className={s.patch} aria-label={'Changes in ' + file.filename}>
      {error && <p role="alert">{error}</p>}
      {hunks.map(({ rows, gap }, i) => (
        <div key={i}>
          {gap && file.sha && <ContextGap gap={gap} {...props} />}
          <Rows
            pairs={rows}
            file={file}
            split={split}
            query={query}
            selected={selection}
            focus={focus}
            notes={grouped}
            select={pull.state === 'open' ? select : undefined}
          />
        </div>
      ))}
      {patch.trailing && <ContextGap gap={patch.trailing} {...props} />}
    </div>
  )
})

function FileTree({
  files,
  active,
  pick,
  viewed,
}: {
  files: ReviewFile[]
  active: string
  pick: (path: string) => void
  viewed: Set<string>
}) {
  const groups = useMemo(() => fileGroups(files), [files])
  const [closed, toggle] = useState(new Set<string>())
  const selected = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active])
  return (
    <nav aria-label="Changed files" className={s.tree}>
      {groups.map(([path, items]) => (
        <div key={path}>
          {path && (
            <button
              type="button"
              className={s.folder}
              title={path}
              aria-expanded={!closed.has(path)}
              onClick={() => toggle(toggled(closed, path))}
            >
              <ChevronRight aria-hidden />
              <span>{path.replaceAll('/', ' / ')}</span>
            </button>
          )}
          {!closed.has(path) &&
            items.map((file) => (
              <button
                key={file.filename}
                type="button"
                className={s.treeFile}
                data-nested={!!path || undefined}
                aria-current={active === file.filename ? 'location' : undefined}
                ref={active === file.filename ? selected : null}
                title={file.filename}
                aria-label={'Go to ' + file.filename}
                onClick={() => pick(file.filename)}
              >
                {viewed.has(file.filename) ? <SquareCheck aria-label="Viewed" /> : <FileIcon path={file.filename} />}
                <span>{file.filename.split('/').at(-1)}</span>
                <Counts {...file} short />
              </button>
            ))}
        </div>
      ))}
    </nav>
  )
}

function toggled(values: Set<string>, key: string) {
  const next = new Set(values)
  if (!next.delete(key)) next.add(key)
  return next
}
function readViewed(value: string) {
  try {
    const raw: unknown = JSON.parse(value || '[]')
    if (Array.isArray(raw) && raw.every((name) => typeof name === 'string')) return new Set<string>(raw)
  } catch {
    /* Invalid local markers have no effect on the GitHub review. */
  }
  return new Set<string>()
}

export function Diff({ focus: link, visible }: { focus?: Location; visible: boolean }) {
  const {
    pr,
    account,
    overview: { pull, notes },
    client,
    notice,
    draft,
  } = useReview()
  const [files, setFiles] = useState<ReviewFile[]>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState(false)
  const [width, setWidth] = useState(0)
  const [sideBySide, setSideBySide] = useState<boolean>()
  const [dockedTree, setDockedTree] = useState<boolean>()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [wrap, setWrap] = useState(true)
  const [comments, setComments] = useState(true)
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const [revealed, setRevealed] = useState(new Set<string>())
  const reveal = useCallback(
    (path: string) => setRevealed((prev) => (prev.has(path) ? prev : new Set(prev).add(path))),
    [],
  )
  const deferred = useMemo(() => deferredPatches(files ?? []), [files])
  const [active, setActive] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const panels = useRef(new Map<string, HTMLElement>())
  const [value, save, storageError] = usePreference(storageKey(account, 'viewed:' + reviewKey(pr)))
  const prefix = pull.base.sha + ':' + pull.head.sha + ':'
  const viewed = useMemo(() => readViewed(value.startsWith(prefix) ? value.slice(prefix.length) : ''), [prefix, value])
  // A thread can select a line before the first measurement. Dismissing
  // the temporary drawer must never override the docked pane preference.
  const compact = width < minWidthForDockedTree
  const showTree = compact ? drawerOpen : (dockedTree ?? width >= 990)
  const toggleTree = () => {
    if (compact) setDrawerOpen(!drawerOpen)
    else setDockedTree(!showTree)
  }
  const split = sideBySide ?? width - (showTree && !compact ? 268 : 0) >= 680
  const term = query.trim().toLowerCase()
  const highlight = useDeferredValue(term)
  const results = useMemo(
    () =>
      files?.filter((f) => !term || f.filename.toLowerCase().includes(term) || f.patch?.toLowerCase().includes(term)) ??
      [],
    [files, term],
  )
  const grouped = useMemo(() => {
    const map = new Map<string, CommentThread[]>()
    for (const t of threads(notes)) map.set(t.note.path, [...(map.get(t.note.path) ?? []), t])
    return map
  }, [notes])
  useEffect(() => {
    const el = root.current!
    const observer = new ResizeObserver(([e]) => {
      if (e.contentRect.width) setWidth(e.contentRect.width)
      if (e.contentRect.width >= minWidthForDockedTree) setDrawerOpen(false)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    const task = client.files(pull, controller.signal)
    void task
      .then((data) => {
        if (!controller.signal.aborted) {
          setFiles(data)
          setActive((old) => (data.some((f) => f.filename === old) ? old : (data[0]?.filename ?? '')))
        }
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) setError(e.message)
      })
    return () => controller.abort()
  }, [client, pull, retry])
  useEffect(() => {
    if (search) searchRef.current?.focus()
  }, [search])
  const pick = useCallback(
    (path: string, target?: Location) => {
      setCollapsed((old) => {
        if (!old.has(path)) return old
        return toggled(old, path)
      })
      reveal(path)
      setDrawerOpen(false)
      setActive(path)
      requestAnimationFrame(() => {
        const panel = panels.current.get(path)
        if (!panel) {
          notice('That file is absent from the latest patch.')
          return
        }
        const line = target?.line
          ? panel.querySelector<HTMLElement>(`[data-${target.side === 'LEFT' ? 'old' : 'new'}="${target.line}"]`)
          : null
        const thread = target?.note ? panel.querySelector<HTMLElement>(`[data-note="${target.note}"]`) : null
        if (target?.note && !thread && !line) notice('This comment is on an earlier revision. It remains in Activity.')
        const el = thread ?? line ?? panel
        el.scrollIntoView({ block: el === panel ? 'start' : 'center', inline: 'nearest' })
      })
    },
    [notice, reveal],
  )
  const [resolved, setResolved] = useState<Location>()
  const focus = link?.hash ? (resolved?.hash === link.hash ? resolved : undefined) : link
  useEffect(() => {
    if (!link?.hash || !files || !visible) return
    let cancelled = false
    async function resolveFile(target: Location, changes: ReviewFile[]) {
      for (const file of changes) {
        if (cancelled) return
        if ((await diffAnchor(file.filename)) === target.hash) {
          if (!cancelled) setResolved({ ...target, path: file.filename })
          return
        }
      }
      if (!cancelled) notice('The linked file is absent from this revision.')
    }
    void resolveFile(link, files).catch(() => {
      if (!cancelled) notice('Could not locate that file in this diff.')
    })
    return () => {
      cancelled = true
    }
  }, [files, link, visible, notice])
  const lastTarget = useRef<Location | undefined>(undefined)
  useEffect(() => {
    if (!focus || !files || !visible || focus === lastTarget.current) return
    lastTarget.current = focus
    setQuery('')
    setComments(true)
    pick(focus.path, focus)
  }, [visible, focus, files, pick])
  useEffect(() => {
    const el = viewport.current
    if (!el || !files || !visible) return
    const observer = new IntersectionObserver(
      (entries) => {
        const top = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0]
        const name = (top?.target as HTMLElement | undefined)?.dataset.filename
        if (name) setActive(name)
      },
      { root: el, rootMargin: '0px 0px -' + Math.max(0, el.clientHeight - 50) + 'px 0px' },
    )
    panels.current.forEach((panel) => observer.observe(panel))
    return () => observer.disconnect()
  }, [files, results, visible, error, width])
  function findOrClose(open: boolean) {
    setSearch(open)
    if (!open) setQuery('')
  }
  function step(by: number) {
    if (!results.length) return
    const i = results.findIndex((f) => f.filename === active)
    pick(results[(i + by + results.length) % results.length].filename)
  }
  const allCollapsed = results.length > 0 && results.every((f) => collapsed.has(f.filename))
  const collapseLabel = allCollapsed ? 'Expand all files' : 'Collapse all files'
  return (
    <div
      className={s.diff}
      ref={root}
      data-wrap={wrap || undefined}
      data-split={split || undefined}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
          e.preventDefault()
          findOrClose(true)
          searchRef.current?.focus()
        }
        if (e.key === 'Escape' && search) findOrClose(false)
        else if (e.key === 'Escape' && drawerOpen) setDrawerOpen(false)
      }}
    >
      <div className={s.tools}>
        <Button
          icon={split ? Columns2 : Rows2}
          label={split ? 'Switch to unified diff' : 'Switch to split diff'}
          onClick={() => setSideBySide(!split)}
        />
        <Button
          icon={allCollapsed ? ChevronsUpDown : ChevronsDownUp}
          label={collapseLabel}
          onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(results.map((f) => f.filename)))}
        />
        <Menu
          label="Diff options"
          align="start"
          items={[
            { label: 'Split view', icon: Columns2, checked: split, select: () => setSideBySide(true) },
            { label: 'Unified view', icon: Rows2, checked: !split, select: () => setSideBySide(false) },
            { label: 'Wrap lines', icon: WrapText, checked: wrap, select: () => setWrap(!wrap) },
            {
              label: 'Inline comments',
              icon: MessageSquareText,
              checked: comments,
              select: () => setComments(!comments),
            },
            { label: 'Changed files', icon: ListTree, checked: showTree, select: toggleTree },
          ]}
        />
        <span className={s.flex} />
        {viewed.size > 0 && (
          <span className={s.progress}>
            {files?.filter((f) => viewed.has(f.filename)).length}/{pull.changed_files} viewed
          </span>
        )}
        <Button label="Search diff" icon={Search} aria-pressed={search} onClick={() => findOrClose(!search)} />
        <Button label="Toggle file tree" icon={PanelRight} aria-pressed={showTree} onClick={toggleTree} />
      </div>
      {search && (
        <div className={s.tools}>
          <Search aria-hidden />
          <input
            type="search"
            ref={searchRef}
            aria-label="Find in diff"
            placeholder="Find in files and changes"
            value={query}
            onKeyDown={(e) => {
              if (e.key === 'Enter') step(e.shiftKey ? -1 : 1)
            }}
            onChange={(e) => setQuery(e.target.value)}
          />
          <small>
            {results.length} {results.length === 1 ? 'file' : 'files'}
          </small>
          <Button label="Previous file" icon={ArrowUp} disabled={!results.length} onClick={() => step(-1)} />
          <Button label="Next file" icon={ArrowDown} disabled={!results.length} onClick={() => step(1)} />
          <Button label="Close diff search" icon={X} onClick={() => findOrClose(false)} />
        </div>
      )}
      {storageError && <p role="alert">Viewed markers could not be saved on this device.</p>}
      {error ? (
        <Failure message={error} retry={() => setRetry((v) => v + 1)}>
          <External href={githubPullUrl(pr) + '/files'}>Open on GitHub</External>
        </Failure>
      ) : !files ? (
        <Loading text="Loading changed files…" />
      ) : !results.length ? (
        <div className={s.missing}>{term ? 'No matching files or lines.' : 'No changed files.'}</div>
      ) : (
        <div className={s.content}>
          <div className={s.viewport} ref={viewport}>
            {results.map((file) => {
              const path = file.filename
              const dir = path.slice(0, path.lastIndexOf('/') + 1)
              const closed = collapsed.has(path)
              const marked = viewed.has(path)
              const marker = (marked ? 'Mark as unviewed' : 'Mark as viewed') + ' · ' + path
              return (
                <section
                  className={s.file}
                  data-filename={path}
                  key={path}
                  ref={(el) => {
                    if (el) panels.current.set(path, el)
                    else panels.current.delete(path)
                  }}
                >
                  <div className={s.fileBar}>
                    <button
                      type="button"
                      onClick={() => setCollapsed(toggled(collapsed, path))}
                      aria-expanded={!closed}
                      title={file.previous_filename ? file.previous_filename + ' → ' + path : path}
                    >
                      {closed ? <ChevronRight aria-hidden /> : <FileIcon path={path} />}
                      <span>
                        <span>{dir}</span>
                        {path.slice(dir.length)}
                      </span>
                    </button>
                    {!['modified', 'changed'].includes(file.status) && <small>{file.status}</small>}
                    <Counts {...file} />
                    <Button
                      label={marker}
                      icon={marked ? SquareCheck : Square}
                      aria-pressed={marked}
                      onClick={() => {
                        const next = toggled(viewed, path)
                        save(next.size ? prefix + JSON.stringify([...next]) : '')
                        setCollapsed((current) => {
                          if (current.has(path) === next.has(path)) return current
                          return toggled(current, path)
                        })
                      }}
                    />
                    <Menu
                      label={'File options for ' + path}
                      items={[
                        { label: 'Copy path', icon: Copy, select: () => copyText(path, notice) },
                        {
                          label: 'Copy link to file',
                          icon: Copy,
                          select: () => {
                            void diffAnchor(path).then(
                              (hash) => copyText(githubPullUrl(pr) + '/files#diff-' + hash, notice),
                              () => notice('Couldn’t create a file link.'),
                            )
                          },
                        },
                        {
                          label: 'Ask Codex about this file',
                          icon: MessageSquareText,
                          select: () =>
                            draft(
                              'Explain the changes to ' + JSON.stringify(path) + ' and check them for regressions.',
                            ),
                        },
                        {
                          label: 'Open source on GitHub',
                          icon: ExternalLink,
                          select: () => {
                            const ref = file.status === 'removed' ? pull.base : pull.head
                            const name = file.status === 'removed' ? (file.previous_filename ?? path) : path
                            window.open(
                              `https://github.com/${pr.owner}/${pr.repo}/blob/${ref.sha}/${name.split('/').map(encodeURIComponent).join('/')}`,
                              '_blank',
                              'noopener,noreferrer',
                            )
                          },
                        },
                      ]}
                    />
                  </div>
                  <div hidden={closed}>
                    {deferred.has(path) && !revealed.has(path) && focus?.path !== path ? (
                      <div className={s.missing}>
                        <Button label={'Show diff for ' + path} icon={FileCode2} onClick={() => reveal(path)}>
                          Show diff
                        </Button>
                      </div>
                    ) : (
                      <FilePatch
                        key={file.sha ?? path}
                        file={file}
                        split={split}
                        query={highlight}
                        focus={focus?.path === path ? focus : undefined}
                        notes={grouped.get(path) ?? noNotes}
                        includeComments={comments}
                      />
                    )}
                  </div>
                </section>
              )
            })}
          </div>
          {showTree && compact && (
            <button
              type="button"
              className={s.dismiss}
              onClick={() => setDrawerOpen(false)}
              aria-label="Close file tree"
            />
          )}
          {showTree && <FileTree files={results} active={active} pick={pick} viewed={viewed} />}
        </div>
      )}
    </div>
  )
}
