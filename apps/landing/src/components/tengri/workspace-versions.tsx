'use client'

import {
  AlertCircle,
  Box,
  Check,
  CheckCircle2,
  Copy,
  MessageSquarePlus,
  Monitor,
  RefreshCw,
  Server,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { sourceRevision, workspaceVersionsSchema } from '@/lib/tengri/workspace-versions'
import { runTengriAction, TengriRequestError } from './client'
import { RecoveryCheck, type RecoveredChat } from './recovery-check'
import { hasStoredPageDraft } from './workspace-page'
import { hasDesignSamples } from './design-samples'
import {
  type LocalWork,
  type VersionCheck,
  versionDraft,
  versionReport,
  versionSummary,
  workWarnings,
} from './version-report'
import styles from './workspace-versions.module.css'

export type { LocalWork } from './version-report'

type Props = {
  agentId: string
  workspaceUid: string
  ownerId: string
  recoveredChat: RecoveredChat | null
  localWork: LocalWork
  onDraft?: (text: string) => void
}

type Result = { check: VersionCheck } | { error: string }

export function WorkspaceVersions({ agentId, workspaceUid, ownerId, recoveredChat, localWork, onDraft }: Props) {
  const [storedPageDraft] = useState(() => hasStoredPageDraft(agentId))
  const work = { ...localWork, pageDraft: localWork.pageDraft ?? storedPageDraft }
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<Result>()
  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      controller.abort()
      setResult({ error: 'The version check timed out. Try again.' })
    }, 8000)
    runTengriAction({ action: 'workspace-versions', agentId, workspaceUid }, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return
        const versions = workspaceVersionsSchema.parse(value)
        const meta = document.querySelector<HTMLMetaElement>('meta[name="tengri-desktop-revision"]')
        setResult({
          check: {
            ...versions,
            tabRevision: sourceRevision(meta?.content),
            checkedAt: new Date().toISOString(),
            sample: process.env.NODE_ENV === 'development' && hasDesignSamples(agentId),
          },
        })
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        const status = cause instanceof TengriRequestError ? cause.status : 0
        setResult({
          error:
            status === 409
              ? 'This workspace changed. Save your drafts and reopen the desktop.'
              : status === 401 || status === 403
                ? 'Check that you’re signed in and have access to this workspace.'
                : 'Couldn’t read workspace versions. Try again.',
        })
      })
      .finally(() => window.clearTimeout(timer))
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [agentId, workspaceUid, attempt])

  const check = result && 'check' in result ? result.check : undefined
  const summary = check && versionSummary(check)
  const error = result && 'error' in result ? result.error : undefined
  const Icon = !result ? RefreshCw : summary?.match ? CheckCircle2 : AlertCircle
  return (
    <section aria-label="Workspace versions" className={styles.versions}>
      <div className={styles.status}>
        <div role="status">
          <Icon aria-hidden className={!result ? styles.loading : summary?.match ? styles.match : styles.alert} />
          <div>
            <h3>{error ?? summary?.title ?? 'Checking versions…'}</h3>
            {check && (
              <p>
                {check.sample && 'Local example · '}Checked{' '}
                <time dateTime={check.checkedAt}>{new Date(check.checkedAt).toLocaleTimeString()}</time>
              </p>
            )}
          </div>
        </div>
        <button
          type="button"
          aria-label={error ? 'Retry' : 'Check again'}
          title={error ? 'Retry' : 'Check again'}
          disabled={!result}
          onClick={() => {
            setResult(undefined)
            setAttempt((n) => n + 1)
          }}
        >
          <RefreshCw aria-hidden />
          <span>{error ? 'Retry' : 'Check again'}</span>
        </button>
      </div>
      {check && summary && (
        <>
          <table aria-label="Build comparison">
            <thead>
              <tr>
                <th scope="col">Component</th>
                <th scope="col">Workspace</th>
                <th scope="col">Release</th>
              </tr>
            </thead>
            <tbody>
              <VersionRow
                icon={Monitor}
                name="Desktop"
                value={check.tabRevision}
                target={check.desktopRevision}
                state={summary.tab}
              />
              <VersionRow
                icon={Server}
                name="Controller"
                value={check.controllerRevision}
                target={check.desktopRevision}
                state={summary.controller}
              />
              <VersionRow
                icon={Box}
                name={check.guestReady ? 'Guest' : 'Assigned guest'}
                value={check.assignedGuestSha256}
                target={check.defaultGuestSha256}
                state={summary.guest}
              />
            </tbody>
          </table>
          {summary.notes.map((note) => (
            <p key={note} className={styles.note}>
              {note}
            </p>
          ))}
          <WorkStatus check={check} work={work} />
          <RecoveryCheck
            storageKey={'tengri-recovery-v1:' + JSON.stringify([ownerId, workspaceUid, check.sample])}
            check={check}
            chat={recoveredChat}
            work={work}
          />
          <ReportActions check={check} work={work} onDraft={onDraft} />
        </>
      )}
    </section>
  )
}

function VersionRow({
  icon: Icon,
  name,
  value,
  target,
  state,
}: {
  icon: LucideIcon
  name: string
  value: string | null
  target: string | null
  state: 'match' | 'different' | 'unknown'
}) {
  return (
    <tr>
      <th scope="row">
        <span>
          <Icon aria-hidden />
          {name}
        </span>
      </th>
      <td>
        <code title={value || undefined}>{value?.slice(0, 10) || 'Unknown'}</code>
        {state === 'different' && <span className={styles.difference}>Differs</span>}
      </td>
      <td>
        <code title={target || undefined}>{target?.slice(0, 10) || 'Unknown'}</code>
      </td>
    </tr>
  )
}

function WorkStatus({ check, work }: { check: VersionCheck; work: LocalWork }) {
  const warnings = workWarnings(check, work)
  return (
    <div className={styles.work}>
      <h3>Before a restart</h3>
      {warnings.map((warning) => (
        <p key={warning}>{warning}</p>
      ))}
      <p className={styles.hint}>
        Check other sessions and save any remaining work. This check leaves the workspace running.
      </p>
    </div>
  )
}

function ReportActions({
  check,
  work,
  onDraft,
}: {
  check: VersionCheck
  work: LocalWork
  onDraft?: (text: string) => void
}) {
  const [copy, setCopy] = useState<'pending' | 'copied' | 'failed'>()
  useEffect(() => {
    if (copy !== 'copied') return
    const timer = window.setTimeout(() => setCopy(undefined), 2000)
    return () => window.clearTimeout(timer)
  }, [copy])
  async function copyReport() {
    setCopy('pending')
    try {
      await navigator.clipboard.writeText(versionReport(check, work))
      setCopy('copied')
    } catch {
      setCopy('failed')
    }
  }
  return (
    <div className={styles.actions}>
      <button type="button" disabled={copy === 'pending'} onClick={copyReport} aria-live="polite">
        {copy === 'copied' ? <Check aria-hidden /> : <Copy aria-hidden />}
        {copy === 'copied' ? 'Copied' : 'Copy report'}
      </button>
      {onDraft && (
        <button type="button" className={styles.primary} onClick={() => onDraft(versionDraft(check, work))}>
          <MessageSquarePlus aria-hidden />
          Draft in chat
        </button>
      )}
      {copy === 'failed' && (
        <div role="alert">
          <p>Copy the report below. Clipboard access is unavailable.</p>
          <textarea
            readOnly
            aria-label="Version report"
            rows={7}
            onFocus={(event) => event.target.select()}
            value={versionReport(check, work)}
          />
        </div>
      )}
      <p className={styles.hint}>Reports include build IDs and work status. Chat drafts stay unsent.</p>
    </div>
  )
}
