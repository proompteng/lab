'use client'

import { ChevronRight } from 'lucide-react'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { z } from 'zod'
import { sha256Hex } from './client'
import { type LocalWork, type VersionCheck, versionSummary, workWarnings } from './version-report'
import styles from './workspace-versions.module.css'

export type RecoveredChat = { runtimeEpoch: string; threadId: string; messages: string[] }

const digest = z.string().regex(/^[0-9a-f]{64}$/)
const record = z.strictObject({
  before: digest,
  target: digest,
  home: digest,
  session: digest,
  message: digest,
})
type Saved = z.infer<typeof record>
type Markers = Pick<Saved, 'session' | 'message'>

function subscribe(listener: () => void) {
  window.addEventListener('storage', listener)
  window.addEventListener('tengri-recovery', listener)
  return () => {
    window.removeEventListener('storage', listener)
    window.removeEventListener('tengri-recovery', listener)
  }
}

function read(key: string) {
  try {
    return localStorage.getItem(key)
  } catch {
    return undefined
  }
}

function decode(raw: string | null | undefined) {
  if (!raw || raw.length > 512) return null
  try {
    return record.safeParse(JSON.parse(raw)).data ?? null
  } catch {
    return null
  }
}

// Hash only opaque IDs. A later page of history may move the saved message
// away from the end, so look for it among the restored messages.
async function markers(chat: RecoveredChat, saved: Saved | null, signal: AbortSignal) {
  const session = await sha256Hex(chat.runtimeEpoch)
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    if (signal.aborted) return null
    const message = await sha256Hex(JSON.stringify([chat.threadId, chat.messages[i]]))
    if (!saved || saved.message === message) return { session, message }
  }
  return null
}

function compare(saved: Saved, check: VersionCheck, current: Markers | null) {
  if (!check.homeBindingSha256 || !check.guestReady || !check.assignedGuestSha256)
    return 'Waiting for workspace and storage details.'
  if (check.homeBindingSha256 !== saved.home) return 'Storage changed. Pause work and contact your administrator.'
  if (check.defaultGuestSha256 !== saved.target) return 'The planned update changed. Check with your administrator.'
  if (check.assignedGuestSha256 === saved.before) return 'Waiting for the workspace update.'
  if (check.assignedGuestSha256 !== saved.target) return 'Unexpected workspace version. Contact your administrator.'
  if (!versionSummary(check).match || !check.runtimeEpoch) return 'Check again when the desktop and server match.'
  if (!current) return 'Reopen the saved chat and load earlier messages.'
  if (current.session === saved.session) return 'Save your work and reload this tab.'
  return null
}

export function RecoveryCheck({
  storageKey,
  check,
  chat,
  work,
}: {
  storageKey: string
  check: VersionCheck
  chat: RecoveredChat | null
  work: LocalWork
}) {
  const raw = useSyncExternalStore(
    subscribe,
    () => read(storageKey),
    () => null,
  )
  const saved = useMemo(() => decode(raw), [raw])
  const summary = versionSummary(check)
  const relevant = raw != null || (summary.guest === 'different' && Boolean(check.homeBindingSha256))
  const currentChat = chat?.runtimeEpoch === check.runtimeEpoch ? chat : null
  const [failed, setFailed] = useState(false)
  const [lookup, setLookup] = useState<{ chat: RecoveredChat; saved: Saved | null; value: Markers | null }>()

  useEffect(() => {
    if (!relevant || !currentChat) return
    const controller = new AbortController()
    markers(currentChat, saved, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setLookup({ chat: currentChat, saved, value })
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [relevant, currentChat, saved])

  if (!relevant) return null
  const current = lookup && lookup.chat === currentChat && lookup.saved === saved ? lookup.value : undefined
  const checking = currentChat && current === undefined && !failed
  const invalid = raw !== null && !saved
  const hasWork = Boolean(workWarnings(check, work).length)
  const ready =
    summary.controller === 'match' &&
    summary.tab === 'match' &&
    check.guestReady &&
    check.runtimeEpoch &&
    check.activeRunPin !== null
  const mismatch = saved && compare(saved, check, current ?? null)

  function change() {
    try {
      if (raw !== read(storageKey)) {
        window.dispatchEvent(new Event('tengri-recovery'))
        return
      }
      if (raw !== null) {
        localStorage.removeItem(storageKey)
      } else if (ready && !hasWork && current) {
        const next = record.parse({
          before: check.assignedGuestSha256,
          target: check.defaultGuestSha256,
          home: check.homeBindingSha256,
          ...current,
        })
        localStorage.setItem(storageKey, JSON.stringify(next))
      }
      setFailed(false)
      window.dispatchEvent(new Event('tengri-recovery'))
    } catch {
      setFailed(true)
    }
  }

  function description() {
    if (failed || raw === undefined) return 'Browser storage is unavailable.'
    if (invalid) return 'Can’t read this check. Clear it and try again.'
    if (checking) return 'Checking chat…'
    if (saved) return mismatch ?? 'Same storage. Saved message found.'
    if (!ready) return 'Wait for the workspace to be ready.'
    if (hasWork) return 'Finish tasks and save your work first.'
    if (!current) return 'Open a saved chat first.'
    return 'Save a check here to verify this chat after an update.'
  }

  const passed = saved && !checking && !failed && raw !== undefined && !mismatch
  return (
    <details className={styles.recovery} open={raw !== null || failed}>
      <summary>
        <ChevronRight aria-hidden />
        Chat recovery
        {passed && <span className={styles.match}>Verified</span>}
      </summary>
      <div>
        <p className={styles.hint} role="status">
          {description()}
        </p>
        {raw !== undefined && (
          <button type="button" onClick={change} disabled={raw === null && (!current || !ready || hasWork)}>
            {raw === null ? 'Save check' : 'Clear check'}
          </button>
        )}
      </div>
    </details>
  )
}
