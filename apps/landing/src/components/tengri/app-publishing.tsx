'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, Check, ChevronDown, Copy, Globe, LoaderCircle, RefreshCw, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { AppPublication, AppPublications, PreparedApp } from '@/lib/tengri/types'
import { runTengriAction, TengriRequestError } from './client'
import styles from './app-publishing.module.css'

type Props = {
  agentId: string
  principalId?: string
  disabled?: boolean
  preview?: {
    port: number
    registrationId: string
    visible: boolean
    onPrepare: (text: string) => Promise<void>
  }
}

function displayName(name: string) {
  return /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(name)
    ? name
        .split(/[-_]/)
        .map((part) => part[0].toUpperCase() + part.slice(1))
        .join(' ')
    : name
}

export function AppPublishing({ agentId, principalId, disabled, preview }: Props) {
  const [open, setOpen] = useState(false)
  const [apps, setApps] = useState<AppPublications | null>(null)
  const [retry, setRetry] = useState(0)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [removing, setRemoving] = useState('')
  const lock = useRef(false)
  const port = preview?.port
  const registrationId = preview?.registrationId
  const active = preview ? preview.visible : open
  const prepared = apps?.prepared
  const current = prepared ? apps?.published.find((site) => site.appKey === prepared.appKey) : undefined
  const live = Boolean(current && current.revision === prepared?.revision)
  const canPublish = prepared && !live && !loading && !error
  const featured = current && live && !loading && !error ? current : null
  const title = live ? 'Live' : current ? 'Update' : 'Publish'

  useEffect(() => {
    if (!active) {
      setOpen(false)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void runTengriAction<AppPublications>(
      {
        action: 'get-app-publications',
        agentId,
        preview: port && registrationId ? { port, registrationId } : undefined,
      },
      { signal: controller.signal, principalId },
    )
      .then((result) => {
        if (!controller.signal.aborted) setApps(result)
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        setApps(null)
        setError(
          cause instanceof TengriRequestError && cause.status === 403
            ? 'Only the workspace owner can manage public apps.'
            : 'Couldn’t check published apps. Try again.',
        )
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [active, agentId, port, registrationId, principalId, retry])

  function changeOpen(next: boolean) {
    if (lock.current) return
    setOpen(next)
    if (!next) {
      setRemoving('')
      setMessage('')
    }
  }

  async function perform(operation: () => Promise<void>) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setMessage('')
    setError('')
    try {
      await operation()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The request failed. Refresh to check the live version.')
      setOpen(true)
    } finally {
      lock.current = false
      setBusy(false)
      setRemoving('')
    }
  }

  function publish() {
    if (!preview || !prepared || !canPublish || !apps) return
    void perform(async () => {
      const site = await runTengriAction<AppPublication>(
        {
          action: 'publish-app',
          agentId,
          port: preview.port,
          registrationId: preview.registrationId,
          revision: prepared.revision,
          expectedVersion: current?.version ?? '',
        },
        { principalId },
      )
      setApps({ prepared, published: [site, ...apps.published.filter((item) => item.appKey !== site.appKey)] })
      setMessage(current ? 'Changes are live at the same address.' : 'Your app is live.')
      setOpen(true)
    })
  }

  function unpublish(site: AppPublication) {
    if (!apps) return
    void perform(async () => {
      await runTengriAction(
        { action: 'unpublish-app', agentId, appKey: site.appKey, expectedVersion: site.version },
        { principalId },
      )
      setApps({ ...apps, published: apps.published.filter((item) => item.appKey !== site.appKey) })
      setMessage(displayName(site.name) + ' is no longer public.')
    })
  }

  function prepare() {
    if (!preview) return
    void perform(async () => {
      await preview.onPrepare(
        'Prepare the app on localhost:' +
          preview.port +
          ' for one-click publishing. Build a static version with public assets only, verify it locally, and call tengri_preview.show_app with its snapshot or buildDir. Keep it private so I can publish it from the preview.',
      )
      setOpen(false)
    })
  }

  const trigger = preview ? (
    <div className={styles.split} data-live={live || undefined} data-ready={Boolean(canPublish) || undefined}>
      <button
        type="button"
        className={styles.primary}
        disabled={busy || loading}
        title={
          canPublish
            ? 'Make ' + displayName(prepared.name) + ' public on its own subdomain'
            : live
              ? 'View public link'
              : 'View publishing options'
        }
        aria-label={live ? 'View published app' : current ? 'Update published app' : 'Publish app'}
        onClick={() => (canPublish ? publish() : changeOpen(true))}
      >
        {busy || loading ? (
          <LoaderCircle className="motion-safe:animate-spin" />
        ) : live ? (
          <span className={styles.dot} />
        ) : (
          <Globe />
        )}
        {title}
      </button>
      <Dialog.Trigger asChild>
        <button
          type="button"
          aria-label="Publishing options"
          title="Publishing options"
          disabled={busy}
          className={styles.more}
        >
          <ChevronDown />
        </button>
      </Dialog.Trigger>
    </div>
  ) : (
    <Dialog.Trigger asChild>
      <button type="button" disabled={disabled} className={styles.manage}>
        <Globe />
        Published apps
      </button>
    </Dialog.Trigger>
  )

  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      {trigger}
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          className={'font-geist ' + styles.panel}
          onKeyDown={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div className={styles.header}>
            <Dialog.Title>
              {featured ? displayName(featured.name) : preview ? 'Publish app' : 'Published apps'}
            </Dialog.Title>
            {featured && (
              <span className={styles.live}>
                <span className={styles.dot} />
                Live
              </span>
            )}
            <Dialog.Close asChild>
              <button type="button" className={styles.icon} aria-label="Close publishing" disabled={busy}>
                <X />
              </button>
            </Dialog.Close>
          </div>
          <Dialog.Description>
            {featured ? (
              <>Public build · {buildSize(featured.fileCount, featured.sizeBytes)}</>
            ) : (
              'Anyone with the link can open a published app, even while your workspace sleeps.'
            )}
          </Dialog.Description>
          {loading && (
            <p role="status" className={styles.notice}>
              Checking published apps…
            </p>
          )}
          {message && (
            <p role="status" className={featured ? 'sr-only' : styles.notice}>
              <Check aria-hidden />
              {message}
            </p>
          )}
          {error && (
            <div role="alert" className={styles.warning}>
              {error}
              <button
                type="button"
                onClick={() => {
                  setMessage('')
                  setRetry((n) => n + 1)
                }}
              >
                <RefreshCw />
                Refresh
              </button>
            </div>
          )}
          {!loading && !error && apps && (
            <>
              {preview && !prepared && (
                <div className={styles.block}>
                  <h3>Prepare a static build</h3>
                  <p>
                    Ask Codex to package the app on port {preview.port}. Leave out secrets and private files. You’ll
                    choose when to publish.
                  </p>
                  <button className={styles.commit} type="button" disabled={busy} onClick={prepare}>
                    Ask Codex to prepare
                  </button>
                </div>
              )}
              {prepared && !live && (
                <div className={styles.block}>
                  <BuildDetails build={prepared} />
                  <button className={styles.commit} type="button" disabled={busy} onClick={publish}>
                    {busy ? <LoaderCircle className="motion-safe:animate-spin" /> : <Globe />}
                    {current ? 'Publish changes' : 'Publish publicly'}
                  </button>
                </div>
              )}
              {current && (
                <Publication
                  key={current.appKey}
                  site={current}
                  featured={Boolean(featured)}
                  busy={busy}
                  removing={removing === current.appKey}
                  onRemove={unpublish}
                  onConfirm={setRemoving}
                />
              )}
              {apps.published.length > (current ? 1 : 0) && preview && (
                <h3 className={styles.subheading}>Other published apps</h3>
              )}
              {!preview && !apps.published.length && !message && (
                <p className={styles.notice}>No apps published yet.</p>
              )}
              {apps.published
                .filter((site) => site.appKey !== current?.appKey)
                .map((site) => (
                  <Publication
                    key={site.appKey}
                    site={site}
                    busy={busy}
                    removing={removing === site.appKey}
                    onRemove={unpublish}
                    onConfirm={setRemoving}
                  />
                ))}
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function buildSize(count: number, bytes: number) {
  const size =
    bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + ' MB' : Math.ceil(bytes / 1024).toLocaleString() + ' KB'
  return count + (count === 1 ? ' file · ' : ' files · ') + size
}

function BuildDetails({ build }: { build: PreparedApp }) {
  return (
    <>
      <h3>{displayName(build.name)}</h3>
      <details>
        <summary>{buildSize(build.files.length, build.sizeBytes)}</summary>
        <ul>
          {build.files.map((path) => (
            <li key={path}>{path}</li>
          ))}
        </ul>
      </details>
      <p>Only these files go public. Your workspace and conversation stay private.</p>
    </>
  )
}

function Publication({
  site,
  featured = false,
  busy,
  removing,
  onRemove,
  onConfirm,
}: {
  site: AppPublication
  featured?: boolean
  busy: boolean
  removing: boolean
  onRemove: (site: AppPublication) => void
  onConfirm: (key: string) => void
}) {
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState(false)
  const host = new URL(site.url).host
  const domain = host.indexOf('.')
  const removeButton = useRef<HTMLButtonElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const previous = useRef(false)
  useEffect(() => {
    if (removing) cancelButton.current?.focus()
    else if (previous.current) removeButton.current?.focus()
    previous.current = removing
  }, [removing])
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 2000)
    return () => window.clearTimeout(timer)
  }, [copied])
  async function copy() {
    try {
      await navigator.clipboard.writeText(site.url)
      setCopied(true)
      setCopyError(false)
    } catch {
      setCopyError(true)
    }
  }
  return (
    <section aria-label={displayName(site.name)} className={styles.site} data-featured={featured || undefined}>
      {!featured && (
        <h3>
          <span className={styles.dot} />
          {displayName(site.name)}
        </h3>
      )}
      <a
        href={site.url}
        title={site.url}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={host}
        className={styles.link}
      >
        <span className={styles.host}>
          <span>{host.slice(0, domain)}</span>
          <span>{host.slice(domain)}</span>
        </span>
        <ArrowUpRight aria-hidden />
      </a>
      {copyError && (
        <div role="alert">
          <p>Clipboard unavailable. Select and copy the full link.</p>
          <input aria-label="Public URL" readOnly value={site.url} onFocus={(event) => event.currentTarget.select()} />
        </div>
      )}
      {removing ? (
        <>
          <p>Take {displayName(site.name)} offline? The link will stop working. Your local files will stay in place.</p>
          <div className={styles.actions}>
            <button ref={cancelButton} type="button" disabled={busy} onClick={() => onConfirm('')}>
              Keep live
            </button>
            <button type="button" disabled={busy} className={styles.danger} onClick={() => onRemove(site)}>
              {busy ? 'Removing…' : 'Confirm unpublish'}
            </button>
          </div>
        </>
      ) : (
        <>
          {featured && <p>Anyone with the link can open this build, even while your workspace sleeps.</p>}
          <div className={styles.actions}>
            <button
              type="button"
              aria-label={copied ? 'Link copied' : 'Copy public link'}
              className={styles.commit}
              onClick={() => void copy()}
            >
              {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
              <span aria-live="polite">{copied ? 'Copied' : 'Copy link'}</span>
            </button>
            <button
              ref={removeButton}
              type="button"
              disabled={busy}
              className={styles.remove}
              onClick={() => onConfirm(site.appKey)}
            >
              Unpublish
            </button>
          </div>
        </>
      )}
    </section>
  )
}
