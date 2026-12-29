'use client'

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
    return 'Wait for the controller to confirm the guest and its home volume.'
  if (check.homeBindingSha256 !== saved.home)
    return 'The home volume changed. Pause work and ask the operator to verify the original volume.'
  if (check.defaultGuestSha256 !== saved.target)
    return 'The release target changed. Confirm the planned image with the operator.'
  if (check.assignedGuestSha256 === saved.before)
    return 'Still on the previous guest. Coordinate the restart with your operator, then reopen this chat here.'
  if (check.assignedGuestSha256 !== saved.target)
    return 'The running image differs from the saved target. Ask the operator to verify the release.'
  if (!versionSummary(check).match || !check.runtimeEpoch)
    return 'Wait for the desktop and controller to match and check again.'
  if (!current) return 'Open the same saved conversation in the new session. Load earlier messages if needed.'
  if (current.session === saved.session)
    return 'The original session is still open. Save your work and reload after the update.'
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
    if (failed || raw === undefined) return 'This browser could not access the recovery check.'
    if (invalid) return 'The saved check could not be read. Clear it to start again.'
    if (checking) return 'Checking the saved conversation…'
    if (saved)
      return (
        mismatch ??
        'The planned guest is running on the same home volume. This session restored the saved chat message.'
      )
    if (!ready) return 'Wait for a confirmed guest and matching desktop and controller builds.'
    if (hasWork) return 'Finish active work and save your drafts before recording a comparison.'
    if (!current) return 'Reopen a conversation with saved messages to verify it after a guest update.'
    return 'Remember this home volume and conversation in this browser. Saving does not start an update.'
  }

  const verdict = saved && !checking && !failed ? (mismatch ? 'Recovery unconfirmed' : 'Recovery check passed') : null
  return (
    <section className={styles.recovery} aria-label="Guest recovery">
      <div aria-live="polite">
        <h3>
          {verdict ? <span className={mismatch ? styles.alert : styles.match}>{verdict}</span> : 'Recovery check'}
          {saved && <code title={'sha256:' + saved.target}> · {saved.target.slice(0, 10)}</code>}
        </h3>
        <p className={styles.hint}>{description()}</p>
      </div>
      {raw !== undefined && (
        <button type="button" onClick={change} disabled={raw === null && (!current || !ready || hasWork)}>
          {raw === null ? 'Save recovery check' : 'Clear check'}
        </button>
      )}
    </section>
  )
}
