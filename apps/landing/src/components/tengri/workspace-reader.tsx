'use client'

import {
  Check,
  CodeXml,
  Copy,
  Download,
  Eye,
  FileDiff,
  FileSearch,
  Folders,
  Pin,
  PinOff,
  RefreshCw,
  SquarePen,
} from 'lucide-react'
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { artifactURL, isDownloadPath, playableType } from '@/lib/tengri/artifact-path'
import { finderBreadcrumbs, FINDER_WORKSPACE_PATH as root } from './finder-model'
import { useWorkspaceResources } from './workspace-file-context'
import { useFileSnapshot, WorkspaceMarkdown, WorkspaceImage } from './workspace-file-link'
import type { WorkspaceFileTarget } from './workspace-file-link-model'
import { MAX_WORKSPACE_RESOURCES } from './workspace-resource-storage'
import { WorkspaceTree } from './workspace-tree'
import { watchTengriEvents } from './event-stream'
import { WorkspaceSource } from './workspace-source'
import styles from './workspace-reader.module.css'

type ReaderProps = {
  active: boolean
  onOpenCode?: (path: string) => void
  folder?: { path: string }
  changes: ReadonlyMap<string, string>
}

export function WorkspaceReader({ active, folder, onOpenCode, changes }: ReaderProps) {
  const { agentId, files, activePath, openFile } = useWorkspaceResources()
  const file = files.find((item) => item.path === activePath)
  const [diff, setDiff] = useState<string | null>(null)
  const [reveal, setReveal] = useState<{ path: string }>()
  const [tree, setTree] = useState(true)
  const pane = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const breadcrumbRef = useRef<HTMLElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const [revision, refreshTree] = useState(0)
  const narrow = () => Boolean(pane.current?.clientWidth && pane.current.clientWidth < 590)
  const showingChanges = !!activePath && diff === activePath && changes.has(activePath)

  function revealFolder(path: string) {
    setTree(true)
    setReveal({ path })
  }
  useEffect(() => {
    setReveal(undefined)
    const node = pane.current
    if (!activePath || !node) {
      setTree(true)
      return
    }
    let previous = 0
    const observer = new ResizeObserver(() => {
      if (!node.clientWidth) return
      if (narrow() && (!previous || previous >= 590)) setTree(false)
      else if (previous && previous < 590 && !narrow()) setTree(true)
      previous = node.clientWidth
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [activePath])
  useEffect(() => {
    if (folder) revealFolder(folder.path)
  }, [folder])
  useEffect(() => {
    const el = breadcrumbRef.current
    if (el) el.scrollLeft = el.scrollWidth
  }, [activePath, active, tree, reveal])
  function search() {
    setTree(true)
    requestAnimationFrame(() => {
      filterRef.current?.focus()
      filterRef.current?.select()
    })
  }
  const crumbs = finderBreadcrumbs(activePath ?? reveal?.path ?? root)
  const controls = (
    <>
      <button type="button" aria-label="Find a file" title="Find a file" onClick={search}>
        <FileSearch aria-hidden />
      </button>
      <button
        ref={toggle}
        type="button"
        title={tree ? 'Hide file tree' : 'Show file tree'}
        aria-label="File tree"
        aria-pressed={tree}
        onClick={() => setTree(!tree)}
      >
        <Folders aria-hidden />
      </button>
    </>
  )
  const path = (
    <nav ref={breadcrumbRef} aria-label="File path" className={styles.crumbs}>
      {crumbs.map(({ path, name }, i) => (
        <span key={path}>
          {i > 0 && <span aria-hidden>/</span>}
          <button type="button" title={path} onClick={() => revealFolder(path)}>
            {crumbs.length > 1 ? name : '/'}
          </button>
        </span>
      ))}
    </nav>
  )
  const header = (actions?: ReactNode) => (
    <div className={styles.header}>
      {path}
      <div className={styles.actions}>
        {activePath && changes.has(activePath) && (
          <button
            type="button"
            aria-pressed={showingChanges}
            aria-label={showingChanges ? 'Show file' : 'Show changes'}
            title={showingChanges ? 'Show file' : 'Show changes in this chat'}
            onClick={() => setDiff(showingChanges ? null : activePath)}
          >
            <FileDiff aria-hidden />
            <span>{showingChanges ? 'Show file' : 'Show changes'}</span>
          </button>
        )}
        {actions}
        {controls}
      </div>
    </div>
  )
  return (
    <div
      className={styles.reader}
      ref={pane}
      data-tree={tree || undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && tree && file && narrow()) {
          event.preventDefault()
          event.stopPropagation()
          setTree(false)
          toggle.current?.focus()
        }
      }}
    >
      {file ? (
        <DocumentView
          onOpenCode={onOpenCode}
          key={file.path + ':' + (file.line ?? '')}
          active={active}
          file={file}
          diff={showingChanges ? changes.get(file.path) : undefined}
          header={header}
          refreshTree={() => refreshTree((n) => n + 1)}
          onFolder={revealFolder}
        />
      ) : (
        <>
          {header(
            <button
              type="button"
              aria-label="Refresh files"
              title="Refresh files"
              onClick={() => refreshTree((n) => n + 1)}
            >
              <RefreshCw aria-hidden />
            </button>,
          )}
          <div className={styles.empty}>
            <button type="button" onClick={search}>
              <Folders aria-hidden />
              <strong>Open file</strong>
            </button>
            <p>Select a file from the workspace tree</p>
          </div>
        </>
      )}
      {tree && (
        <WorkspaceTree
          key={revision}
          agentId={agentId}
          current={activePath}
          changes={changes}
          reveal={reveal}
          filterRef={filterRef}
          onReveal={revealFolder}
          onSelect={(path, showDiff) => {
            setDiff(showDiff ? path : null)
            setReveal(undefined)
            openFile({ path })
            if (narrow()) {
              setTree(false)
              toggle.current?.focus()
            }
          }}
        />
      )}
    </div>
  )
}

function DocumentView({
  file,
  active,
  diff,
  header,
  refreshTree,
  onFolder,
  onOpenCode,
}: {
  file: WorkspaceFileTarget
  onOpenCode?: ReaderProps['onOpenCode']
  active: boolean
  diff?: string
  header: (actions: ReactNode) => ReactNode
  refreshTree: () => void
  onFolder: (path: string) => void
}) {
  const { agentId, pins, togglePin } = useWorkspaceResources()
  const { path } = file
  const name = path.split('/').at(-1)!
  const [source, setSource] = useState(!!file.line)
  const [copy, setCopy] = useState<'ok' | 'error'>()
  const [failed, setFailed] = useState(false)
  const downloadable = isDownloadPath(path)
  const media = downloadable && playableType(path)
  const { result, error, refresh } = useFileSnapshot(agentId, path, active && !media && !diff)
  const pinned = pins.some((item) => item.path === path)
  const markdown = /\.(md|markdown|mdown)$/i.test(path)
  const content = diff ?? (result?.kind === 'file' ? result.content : undefined)
  const ext = name.split('.').at(-1)!.toLowerCase()
  const lang = diff ? 'diff' : ext === 'mjs' || ext === 'cjs' ? 'js' : ext === 'mts' || ext === 'cts' ? 'ts' : ext
  useEffect(() => {
    if (!copy) return
    const timer = setTimeout(() => setCopy(undefined), 1800)
    return () => clearTimeout(timer)
  }, [copy])
  const notify = useEffectEvent(() => refresh())
  useEffect(() => {
    if (!active || diff || media) return
    // Only observe the selected file’s parent, even in a large expanded tree.
    const folder = path.slice(0, path.lastIndexOf('/')) || root
    let timer: number | undefined
    let disconnected = false
    function queueRefresh() {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => notify(), 180)
    }
    const stop = watchTengriEvents(() => '/api/tengri/files/events?' + new URLSearchParams({ agentId, path: folder }), {
      onOpen: () => {
        if (disconnected) queueRefresh()
        disconnected = false
      },
      onError: () => {
        disconnected = true
      },
      onMessage: ({ data }) => {
        try {
          const event = JSON.parse(data)
          if (event.kind === 'reset' || event.path === path || event.previousPath === path) queueRefresh()
        } catch {
          queueRefresh()
        }
      },
    })
    return () => {
      stop()
      window.clearTimeout(timer)
    }
  }, [agentId, path, active, diff, media])
  const pinLabel = pinned ? 'Unpin' : 'Pin'
  return (
    <>
      {header(
        <>
          {markdown && !diff && (
            <button
              type="button"
              aria-label={source ? 'Preview Markdown' : 'Show source'}
              title={source ? 'Preview Markdown' : 'Show source'}
              onClick={() => setSource(!source)}
            >
              {source ? <Eye aria-hidden /> : <CodeXml aria-hidden />}
            </button>
          )}
          {onOpenCode && !diff && result?.kind === 'file' && (
            <button type="button" aria-label="Open in VS Code" title="Open in VS Code" onClick={() => onOpenCode(path)}>
              <SquarePen aria-hidden />
              <span>Open</span>
            </button>
          )}
          {content !== undefined && (
            <button
              type="button"
              aria-label="Copy contents"
              title="Copy contents"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(content)
                  setCopy('ok')
                } catch {
                  setCopy('error')
                }
              }}
            >
              {copy === 'ok' ? <Check aria-hidden /> : <Copy aria-hidden />}
            </button>
          )}
          {downloadable && (
            <a
              href={artifactURL(agentId, path)}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={'Download ' + name}
              title={'Download ' + name}
            >
              <Download aria-hidden />
            </a>
          )}
          <button
            type="button"
            aria-label={pinLabel + ' ' + path}
            aria-pressed={pinned}
            disabled={!pinned && pins.length >= MAX_WORKSPACE_RESOURCES}
            title={
              !pinned && pins.length >= MAX_WORKSPACE_RESOURCES ? 'Unpin a resource to add another' : pinLabel + ' file'
            }
            onClick={() => togglePin(file)}
          >
            {pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />}
          </button>
          <button
            type="button"
            aria-label="Refresh files"
            title="Refresh files"
            onClick={() => {
              refreshTree()
              refresh()
              setFailed(false)
            }}
          >
            <RefreshCw aria-hidden />
          </button>
        </>,
      )}
      <section className={styles.document} aria-label={diff ? 'Changes in this chat' : 'File preview'}>
        {copy && (
          <p role="status" className={styles.copy}>
            {copy === 'ok' ? 'Copied' : 'Couldn’t copy. Select the text to copy it.'}
          </p>
        )}
        {diff && <p className={styles.note}>Latest change in this chat</p>}
        {content !== undefined ? (
          !content ? (
            <div className={styles.empty}>Empty file</div>
          ) : !diff && markdown && !source ? (
            <div className={styles.markdown}>
              {content.length > 200000 && (
                <button className={styles.note} type="button" onClick={() => setSource(true)}>
                  Preview shortened. Show full source
                </button>
              )}
              <WorkspaceMarkdown content={content.slice(0, 200000)} file={file} />
            </div>
          ) : (
            <WorkspaceSource content={content} language={lang} line={diff ? undefined : file.line} />
          )
        ) : media ? (
          <div className={styles.media}>
            {failed ? (
              <p role="alert">Preview unavailable. Try downloading this file.</p>
            ) : (
              active &&
              (media.startsWith('video/') ? (
                <video
                  controls
                  playsInline
                  preload="metadata"
                  aria-label={name}
                  src={artifactURL(agentId, path, true)}
                  onError={() => setFailed(true)}
                />
              ) : (
                <audio
                  controls
                  preload="metadata"
                  aria-label={name}
                  src={artifactURL(agentId, path, true)}
                  onError={() => setFailed(true)}
                />
              ))
            )}
          </div>
        ) : result?.kind === 'image' ? (
          <div className={styles.media}>
            <WorkspaceImage src={path} alt={name} />
          </div>
        ) : result?.kind === 'directory' ? (
          <div className={styles.empty}>
            <button type="button" onClick={() => onFolder(path)}>
              Show folder in tree
            </button>
          </div>
        ) : error ? (
          <div className={styles.empty} role="alert">
            <p>{error}</p>
            <button type="button" onClick={refresh}>
              Retry file preview
            </button>
          </div>
        ) : (
          <div className={styles.empty} role="status">
            Loading file…
          </div>
        )}
      </section>
    </>
  )
}
