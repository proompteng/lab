'use client'

import {
  ArrowLeft,
  ArrowUpRight,
  ChevronRight,
  Globe,
  LoaderCircle,
  PanelsTopLeft,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { appAddress, type AppPreviewTarget } from '@/lib/tengri/app-preview'
import type { AppPublications, SavedApp } from '@/lib/tengri/types'
import { runTengriAction, TengriRequestError } from './client'
import {
  buildSize,
  loadLibrary,
  projects,
  publishBuild,
  removeBuilds,
  savedTarget,
  unpublishSite,
  watchApps,
  type Project,
} from './app-library'
import { Publication } from './app-publishing'
import { discover } from './use-app-preview'
import styles from './app-library.module.css'

type Props = {
  agentId: string
  principalId: string
  onOpen?: (target: AppPreviewTarget) => void
  onBusy: (active: boolean) => void
}
const filters = ['All', 'Published', 'Saved', 'Running'] as const
type Filter = (typeof filters)[number]
type Collection = { items: Project[]; warning?: string }
type Operation = () => Promise<string>
function when(date: string) {
  const parsed = new Date(date)
  if (!Number.isFinite(parsed.getTime())) return ''
  return parsed.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

async function collect(agentId: string, signal: AbortSignal): Promise<Collection> {
  try {
    const { entries, published, unavailable } = await loadLibrary(agentId, signal)
    return {
      items: projects(published, entries),
      warning: unavailable
        ? unavailable + (unavailable === 1 ? ' saved build is unavailable.' : ' saved builds are unavailable.')
        : undefined,
    }
  } catch (cause) {
    signal.throwIfAborted()
    if (cause instanceof TengriRequestError && cause.status === 403) throw cause
    // Public links live independently of the guest and can still be managed if it disconnects.
    const { published } = await runTengriAction<AppPublications>({ action: 'get-app-publications', agentId }, signal)
    return { items: projects(published, []), warning: 'Couldn’t read saved builds. Showing public links only.' }
  }
}

export function AppLibrary({ agentId, principalId, onOpen, onBusy }: Props) {
  const [list, setList] = useState<Collection | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [filter, setFilter] = useState<Filter>('All')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)

  useEffect(
    () =>
      watchApps(agentId, () => {
        if (!lock.current) setRefresh((value) => value + 1)
      }),
    [agentId],
  )
  useEffect(() => {
    const controller = new AbortController()
    setList(null)
    void collect(agentId, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return
        setList(result)
        setSelected((key) => (result.items.some((item) => item.key === key) ? key : ''))
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        setList({
          items: [],
          warning:
            cause instanceof TengriRequestError && cause.status === 403
              ? 'Only the workspace owner can manage apps.'
              : 'Couldn’t load apps. Check your connection and refresh.',
        })
      })
    return () => controller.abort()
  }, [agentId, refresh])

  function clearNotice() {
    setStatus('')
    setError('')
  }
  async function perform(action: Operation) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    onBusy(true)
    clearNotice()
    try {
      setStatus(await action())
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'The request failed. Review the refreshed list before trying again.',
      )
    } finally {
      lock.current = false
      setBusy(false)
      onBusy(false)
      setList(null)
      setRefresh((value) => value + 1)
    }
  }

  const project = list?.items.find((item) => item.key === selected)
  const term = query.trim().toLowerCase()
  const matches = list?.items.filter(
    (item) =>
      (filter !== 'Published' || item.site) &&
      (filter !== 'Saved' || item.versions.length > 0) &&
      (!term || item.name.toLowerCase().includes(term) || item.site?.url.toLowerCase().includes(term)),
  )
  return (
    <div className={styles.library}>
      <div className={styles.tools}>
        {project ? (
          <button
            type="button"
            className={styles.action}
            disabled={busy}
            onClick={() => {
              setSelected('')
              clearNotice()
            }}
          >
            <ArrowLeft aria-hidden />
            All apps
          </button>
        ) : (
          <label className={styles.search}>
            <Search aria-hidden />
            <input
              type="search"
              placeholder="Search apps"
              aria-label="Search apps"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoComplete="off"
            />
          </label>
        )}
        <button
          type="button"
          className={styles.icon}
          aria-label="Refresh apps"
          title="Refresh apps"
          disabled={!list || busy}
          onClick={() => {
            clearNotice()
            setRefresh((value) => value + 1)
          }}
        >
          {!list || busy ? (
            <LoaderCircle className="motion-safe:animate-spin" aria-hidden />
          ) : (
            <RefreshCw aria-hidden />
          )}
        </button>
      </div>
      {status && (
        <p role="status" className={styles.notice}>
          {status}
        </p>
      )}
      {error && (
        <p role="alert" className={styles.warning}>
          {error}
        </p>
      )}
      {list?.warning && (
        <p role="alert" className={styles.warning}>
          {list.warning}
        </p>
      )}
      {project ? (
        <AppDetails {...{ project, agentId, principalId, onOpen, busy, perform }} key={project.key} />
      ) : (
        <>
          <div className={styles.filters} role="group" aria-label="App status">
            {filters.map((value) => (
              <button type="button" key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>
                {value}
              </button>
            ))}
          </div>
          {filter === 'Running' ? (
            <RunningApps key={refresh} agentId={agentId} term={term} onOpen={onOpen} />
          ) : matches ? (
            <>
              {matches.map((item) => {
                const latest = item.versions[0]
                const changed = item.site && latest && latest.build.revision !== item.site.revision
                const info = item.site ? (changed ? 'Published · Different saved build' : 'Published') : 'Saved'
                return (
                  <button
                    type="button"
                    className={styles.project}
                    key={item.key}
                    aria-label={'Manage ' + item.name}
                    onClick={() => {
                      clearNotice()
                      setSelected(item.key)
                    }}
                  >
                    <AppIcon live={!!item.site} />
                    <span className={styles.name}>
                      <b dir="auto">{item.name}</b>
                      <small>{item.site ? new URL(item.site.url).host : when(latest.modifiedAt)}</small>
                    </span>
                    <span className={styles.badge} data-live={!!item.site}>
                      {info}
                    </span>
                    <ChevronRight aria-hidden />
                  </button>
                )
              })}
              {!matches.length && !list?.warning && (
                <p className={styles.empty} role="status">
                  {term
                    ? 'No matching apps.'
                    : filter === 'Published'
                      ? 'No public apps yet.'
                      : filter === 'Saved'
                        ? 'No builds saved yet.'
                        : 'No apps yet. Save a build from Preview or check Running for a local server.'}
                </p>
              )}
            </>
          ) : (
            <p className={styles.empty} role="status">
              Loading apps…
            </p>
          )}
        </>
      )}
    </div>
  )
}

function AppIcon({ live }: { live?: boolean }) {
  return (
    <span className={styles.tile} data-live={live}>
      {live ? <Globe aria-hidden /> : <PanelsTopLeft aria-hidden />}
    </span>
  )
}

function RunningApps({ agentId, term, onOpen }: Pick<Props, 'agentId' | 'onOpen'> & { term: string }) {
  const [targets, setTargets] = useState<AppPreviewTarget[] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    void discover(agentId, '', true, controller.signal)
      .then((found) => {
        if (!controller.signal.aborted) setTargets(found)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [agentId])
  if (failed)
    return (
      <p className={styles.warning} role="alert">
        Couldn’t check local servers. Refresh to try again.
      </p>
    )
  if (!targets)
    return (
      <p className={styles.empty} role="status">
        Checking local servers…
      </p>
    )
  const matches = targets.filter((target) => appAddress(target).toLowerCase().includes(term))
  return (
    <>
      {!matches.length && (
        <p className={styles.empty} role="status">
          {term ? 'No matching servers.' : 'No servers found on common preview ports.'}
        </p>
      )}
      {matches.map((target) => (
        <button
          type="button"
          key={target.port}
          className={styles.project}
          disabled={!onOpen}
          onClick={() => onOpen?.(target)}
        >
          <AppIcon />
          <span className={styles.name}>
            <b>{appAddress(target)}</b>
            <small>Local server</small>
          </span>
          <ArrowUpRight aria-hidden />
        </button>
      ))}
      <p className={styles.hint}>
        {onOpen ? 'Open another address from a new tab in Preview.' : 'Connect Codex to open a preview.'}
      </p>
    </>
  )
}

type Choice = 'publish' | 'unpublish' | 'version' | 'project' | ''
function AppDetails({
  project,
  agentId,
  principalId,
  onOpen,
  busy,
  perform,
}: Omit<Props, 'onBusy'> & {
  project: Project
  busy: boolean
  perform: (operation: Operation) => Promise<void>
}) {
  const [choice, setChoice] = useState<Choice>('')
  const [version, setVersion] = useState(0)
  const title = useRef<HTMLHeadingElement>(null)
  const { site, versions, name } = project
  const saved = versions[version]
  const target = saved && savedTarget(saved)
  const live = site?.revision === saved?.build.revision
  useEffect(() => {
    title.current?.focus({ preventScroll: true })
  }, [])
  function remove(records: SavedApp[]) {
    void perform(async () => {
      await removeBuilds(agentId, records)
      return records.length === versions.length ? name + ' was removed from saved apps.' : 'Saved build deleted.'
    })
  }
  return (
    <div
      className={styles.detail}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && choice) {
          e.stopPropagation()
          e.preventDefault()
          if (!busy) setChoice('')
        }
      }}
    >
      <h3 tabIndex={-1} ref={title}>
        <AppIcon live={!!site} />
        {name}
      </h3>
      {site && (
        <>
          <h4>Published</h4>
          <p>
            {when(site.publishedAt)} · {buildSize(site.fileCount, site.sizeBytes)}
          </p>
          <Publication
            site={site}
            featured
            busy={busy || (!!choice && choice !== 'unpublish')}
            removing={choice === 'unpublish'}
            onConfirm={(key) => setChoice(key ? 'unpublish' : '')}
            onRemove={(current) =>
              void perform(async () => {
                await unpublishSite(agentId, current, principalId)
                return name + ' is no longer public.'
              })
            }
          />
        </>
      )}
      {saved && (
        <>
          <h4>Saved build</h4>
          {versions.length > 1 && (
            <select
              aria-label="Saved build"
              disabled={!!choice || busy}
              value={version}
              onChange={(e) => setVersion(Number(e.target.value))}
            >
              {versions.map((build, i) => (
                <option key={build.registrationId} value={i}>
                  {when(build.modifiedAt)} · {build.build.revision.slice(0, 8)} · {build.port}
                  {site?.revision === build.build.revision ? ' · Live' : ''}
                </option>
              ))}
            </select>
          )}
          <p>
            {versions.length === 1 && when(saved.modifiedAt) + ' · '}
            {live ? 'Same as public version' : site ? 'Different from public version' : 'Private'}
          </p>
          <details>
            <summary>{buildSize(saved.build.files.length, saved.build.sizeBytes)}</summary>
            <ul>
              {saved.build.files.map((path) => (
                <li key={path}>{path}</li>
              ))}
            </ul>
          </details>
          <div className={styles.row}>
            {target && onOpen && (
              <button
                type="button"
                className={styles.action}
                disabled={busy || !!choice}
                onClick={() => onOpen(target)}
              >
                <PanelsTopLeft aria-hidden />
                Open preview
              </button>
            )}
            {!live && (
              <button
                type="button"
                className={styles.commit}
                disabled={busy || !!choice}
                onClick={() => setChoice('publish')}
              >
                {site ? 'Update site' : 'Publish'}
              </button>
            )}
          </div>
          {!target && (
            <p className={styles.hint}>
              This build has no portable preview. Check Running to open the development server.
            </p>
          )}
          {target && !onOpen && <p className={styles.hint}>Connect Codex to open a private preview.</p>}
          {choice === 'publish' && (
            <Confirm
              busy={busy}
              cancel={() => setChoice('')}
              label={site ? 'Confirm update' : 'Confirm publish'}
              onConfirm={() =>
                void perform(async () => {
                  await publishBuild(agentId, saved.port, saved.registrationId, saved.build.revision, site, principalId)
                  return site ? 'Changes are live at the same address.' : name + ' is live.'
                })
              }
            >
              {site ? 'Replace the current site at its public link?' : 'Publish ' + name + ' at a new public link?'}{' '}
              Anyone with the link can access the listed files.
            </Confirm>
          )}
          <h4>Delete</h4>
          {site && <p>Unpublish this app before deleting it from the library.</p>}
          <div className={styles.row}>
            {versions.length > 1 && !live && (
              <button
                type="button"
                className={styles.destructive}
                disabled={busy || !!choice}
                onClick={() => setChoice('version')}
              >
                <Trash2 aria-hidden />
                Delete saved build
              </button>
            )}
            {!site && (
              <button
                type="button"
                className={styles.destructive}
                disabled={busy || !!choice}
                onClick={() => setChoice('project')}
              >
                <Trash2 aria-hidden />
                Delete app
              </button>
            )}
          </div>
          {(choice === 'version' || choice === 'project') && (
            <Confirm
              busy={busy}
              cancel={() => setChoice('')}
              danger
              label="Confirm delete"
              onConfirm={() => remove(choice === 'version' ? [saved] : versions)}
            >
              {choice === 'version'
                ? 'Remove this build from saved apps?'
                : 'Remove ' +
                  name +
                  ' and all ' +
                  versions.length +
                  ' saved ' +
                  (versions.length === 1 ? 'build' : 'builds') +
                  ' from the library?'}{' '}
              Source files, chats, running servers and shared assets will stay in the workspace.
            </Confirm>
          )}
        </>
      )}
    </div>
  )
}

function Confirm({
  children,
  busy,
  label,
  cancel,
  onConfirm,
  danger,
}: {
  children: ReactNode
  busy: boolean
  label: string
  cancel: () => void
  onConfirm: () => void
  danger?: boolean
}) {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [])
  return (
    <div className={styles.confirm}>
      <p>{children}</p>
      <div className={styles.row}>
        <button type="button" className={styles.action} disabled={busy} ref={ref} onClick={cancel}>
          Cancel
        </button>
        <button
          type="button"
          className={danger ? styles.destructive : styles.commit}
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? 'Working…' : label}
        </button>
      </div>
    </div>
  )
}
