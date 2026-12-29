'use client'

import {
  ArrowLeft,
  Boxes,
  CircleUserRound,
  GitPullRequest,
  Keyboard,
  LayoutGrid,
  Search,
  Settings2,
  Settings,
  type LucideIcon,
} from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { AppPreviewTarget } from '@/lib/tengri/app-preview'
import type { TengriCodexAccount, TengriUser } from '@/lib/tengri/types'
import { AppLibrary } from './app-library-view'
import { hasDesignSamples } from './design-samples'
import { useModalFocus } from './modal-focus'
import type { RecoveredChat } from './recovery-check'
import { WorkspaceVersions, type LocalWork } from './workspace-versions'
import { storageKey, usePreference as useReviewPreference } from './review/storage'
import styles from './tengri-settings.module.css'

type Section = 'account' | 'general' | 'apps' | 'keys' | 'review' | 'versions'
export type OpenSettings = (section: Section) => void

const sections: { key: Section; group: string; title: string; description: string; terms: string; Icon: LucideIcon }[] =
  [
    {
      key: 'account',
      group: 'Profile',
      title: 'Account',
      description: 'The accounts you use in this workspace.',
      terms: 'name email plan login codex',
      Icon: CircleUserRound,
    },
    {
      key: 'general',
      group: 'Tengri',
      title: 'General',
      description: 'Chat preferences for this browser.',
      terms: 'chat message send enter token context usage',
      Icon: Settings2,
    },
    {
      key: 'keys',
      group: 'Tengri',
      title: 'Keyboard shortcuts',
      description: 'Use these shortcuts in a Tengri chat.',
      terms: 'keys keyboard controls',
      Icon: Keyboard,
    },
    {
      key: 'review',
      group: 'Workspace',
      title: 'Code review',
      description: 'Set the instructions Codex uses when reviewing pull requests.',
      terms: 'github pull requests review instructions diffs',
      Icon: GitPullRequest,
    },
    {
      key: 'apps',
      group: 'Workspace',
      title: 'Apps',
      description: 'Manage builds and public links across all chats.',
      terms: 'builds published delete preview links sites running saved deployments',
      Icon: LayoutGrid,
    },
    {
      key: 'versions',
      group: 'Workspace',
      title: 'Versions',
      description: 'Compare this workspace with the current desktop build and the image for new workspaces.',
      terms: 'deployment update build health diagnostics controller desktop guest release version recovery home',
      Icon: Boxes,
    },
  ]

type Props = {
  user: TengriUser
  account: TengriCodexAccount | null
  agentId: string
  workspaceName: string
  workspaceUid: string
  localWork: LocalWork
  recoveredChat: RecoveredChat | null
  onDraft: (text: string) => void
  active: boolean
  onPreview: (target: AppPreviewTarget) => void
}

function subscribe(notify: () => void) {
  window.addEventListener('storage', notify)
  window.addEventListener('tengri-preferences', notify)
  return () => {
    window.removeEventListener('storage', notify)
    window.removeEventListener('tengri-preferences', notify)
  }
}

function usePreference(key: string) {
  const checked = useSyncExternalStore(
    subscribe,
    () => {
      try {
        return localStorage.getItem(key) !== 'false'
      } catch {
        return true
      }
    },
    () => true,
  )
  return { checked, key }
}

export function useTengriSettings(props: Props) {
  const { active, user, account, onPreview } = props
  const [page, setPage] = useState<Section | null>(() =>
    process.env.NODE_ENV === 'development' && active && hasDesignSamples(props.agentId) && location.hash === '#versions'
      ? 'versions'
      : null,
  )
  const opener = useRef<HTMLElement | null>(null)
  const enter = usePreference('tengri.' + user.id + '.enter')
  const usage = usePreference('tengri.' + user.id + '.usage')
  const open = useCallback((next: Section) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setPage(next)
  }, [])
  function close() {
    setPage(null)
    const button = opener.current
    requestAnimationFrame(() => button?.focus({ preventScroll: true }))
  }

  useEffect(() => {
    if (!active || !account || page) return
    function shortcut(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.shiftKey || !(e.metaKey || e.ctrlKey) || e.key !== ',')
        return
      if (document.querySelector('[aria-modal=true]')) return
      e.preventDefault()
      open('general')
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [active, account, open, page])

  return {
    open,
    sendOnEnter: enter.checked,
    showUsage: usage.checked,
    panel:
      page && account ? (
        <Preferences
          {...props}
          account={account}
          page={page}
          enter={enter}
          usage={usage}
          setPage={setPage}
          onClose={close}
          onDraft={(text) => {
            setPage(null)
            props.onDraft(text)
          }}
          onPreview={(target) => {
            setPage(null)
            onPreview(target)
          }}
        />
      ) : null,
  }
}

export function SettingsButtons({ open, openReview }: { open: OpenSettings; openReview?: () => void }) {
  return (
    <div className={styles.footer}>
      <button type="button" onClick={() => open('apps')}>
        <LayoutGrid aria-hidden />
        Apps
      </button>
      {openReview && (
        <button
          type="button"
          aria-label="Code review"
          title="Code review"
          className={styles.review}
          onClick={openReview}
        >
          <GitPullRequest aria-hidden />
        </button>
      )}
      <button type="button" aria-label="Tengri settings" title="Tengri settings" onClick={() => open('account')}>
        <Settings aria-hidden />
        Settings
      </button>
    </div>
  )
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className={styles.row}>
      <div>
        <div>{label}</div>
        {hint && <p>{hint}</p>}
      </div>
      <div dir="auto">{children}</div>
    </div>
  )
}

type Preference = ReturnType<typeof usePreference>
function Toggle({ option, label, hint }: { option: Preference; label: string; hint: string }) {
  const [error, setError] = useState(false)
  return (
    <>
      <Row label={label} hint={hint}>
        <input
          type="checkbox"
          role="switch"
          className={styles.toggle}
          aria-label={label}
          checked={option.checked}
          onChange={(event) => {
            try {
              localStorage.setItem(option.key, String(event.target.checked))
              window.dispatchEvent(new Event('tengri-preferences'))
              setError(false)
            } catch {
              setError(true)
            }
          }}
        />
      </Row>
      {error && <p role="alert">This browser couldn’t save your preference. Check site storage and try again.</p>}
    </>
  )
}

function ReviewPreferences({ user, agentId }: Pick<Props, 'user' | 'agentId'>) {
  const guidelineId = useId()
  const field = useRef<HTMLTextAreaElement>(null)
  const [instructions, save, error] = useReviewPreference(storageKey({ userId: user.id, agentId }, 'instructions'))
  const [draft, setDraft] = useState<string>()
  const text = draft ?? instructions
  return (
    <form
      className={styles.review}
      onSubmit={(e) => {
        e.preventDefault()
        save(text.trim())
        setDraft(undefined)
        // The save button becomes disabled. Keep keyboard focus inside the dialog.
        field.current?.focus()
      }}
    >
      <label htmlFor={guidelineId}>Review instructions</label>
      <p>
        These instructions apply to reviews you start with Review with Codex in this workspace on this device. They stay
        private until you send the draft in chat.
      </p>
      <textarea
        id={guidelineId}
        ref={field}
        rows={7}
        maxLength={4096}
        placeholder="Focus on behavior changes, edge cases and missing tests…"
        value={text}
        onChange={(e) => setDraft(e.target.value)}
      />
      <div>
        <button
          type="button"
          disabled={!text}
          onClick={() => {
            setDraft('')
            field.current?.focus()
          }}
        >
          Clear
        </button>
        <button type="submit" disabled={!error && text === instructions}>
          Save instructions
        </button>
      </div>
      {error && <p role="alert">This browser couldn’t save your instructions. Check site storage and try again.</p>}
      <h3>GitHub access</h3>
      <p>
        Open Code review in chat to connect your workspace GitHub CLI account. You choose which comments and reviews to
        submit to GitHub.
      </p>
    </form>
  )
}

function Preferences({
  agentId,
  user,
  workspaceName,
  workspaceUid,
  localWork,
  recoveredChat,
  onDraft,
  account,
  page,
  setPage,
  onClose,
  onPreview,
  enter,
  usage,
}: Props & {
  account: TengriCodexAccount
  page: Section
  setPage: OpenSettings
  onClose: () => void
  enter: Preference
  usage: Preference
}) {
  const focus = useModalFocus<HTMLDivElement>()
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const search = useRef<HTMLInputElement>(null)
  const selected = sections.find((item) => item.key === page)!
  const matches = sections.filter(({ group, title, terms }) =>
    (group + ' ' + title + ' ' + terms).toLowerCase().includes(query.trim().toLowerCase()),
  )
  return (
    <div
      ref={focus.ref}
      role="dialog"
      aria-label="Tengri settings"
      data-chat-layout="settings"
      className={styles.sheet}
      tabIndex={-1}
      onKeyDown={(e) => {
        focus.onKeyDown(e)
        if (e.key !== 'Escape' || e.defaultPrevented || e.nativeEvent.isComposing) return
        e.preventDefault()
        e.stopPropagation()
        if (query) {
          setQuery('')
          search.current?.focus()
        } else if (!busy) onClose()
      }}
    >
      <nav aria-label="Tengri preferences" className={'tengri-rail ' + styles.nav} data-window-drag-region>
        <button type="button" className={styles.back} onClick={onClose} disabled={busy}>
          <ArrowLeft aria-hidden />
          Back to app
        </button>
        <label className={styles.search}>
          <Search aria-hidden />
          <input
            ref={search}
            type="search"
            value={query}
            placeholder="Search"
            aria-label="Search settings"
            autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && matches.length && !busy) {
                setPage(matches[0].key)
                setQuery('')
              }
            }}
          />
        </label>
        <div className={'tengri-chat-scrollbar ' + styles.links}>
          {matches.map(({ key, title, Icon, group }, i) => (
            <div key={key}>
              {matches[i - 1]?.group !== group && <div className={styles.group}>{group}</div>}
              <button
                type="button"
                aria-current={page === key ? 'page' : undefined}
                aria-label={title}
                disabled={busy}
                onClick={() => {
                  setPage(key)
                  setQuery('')
                }}
              >
                <Icon aria-hidden />
                {key === 'keys' ? (
                  <span>
                    <span className={styles.long}>Keyboard </span>shortcuts
                  </span>
                ) : (
                  title
                )}
              </button>
            </div>
          ))}
          {!matches.length && <p role="status">No matching settings</p>}
        </div>
      </nav>
      <div key={page} className={'tengri-chat-scrollbar ' + styles.content}>
        <div className={styles.body}>
          <header data-window-drag-region>
            <h2>{selected.title}</h2>
            <p>{selected.description}</p>
          </header>
          {page === 'account' && (
            <>
              <h3>Profile</h3>
              <Row label="Name">{user.name || '—'}</Row>
              <Row label="Email">{user.email || '—'}</Row>
              <Row label="Workspace">{workspaceName}</Row>
              <h3>Codex</h3>
              <Row label="Connection">{account.authenticated ? 'Connected' : 'Signed out'}</Row>
              {account.authenticated && account.email && <Row label="Account">{account.email}</Row>}
              {account.authenticated && account.plan && <Row label="Plan">{account.plan}</Row>}
            </>
          )}
          {page === 'general' && (
            <>
              <h3>Composer</h3>
              <Toggle option={enter} label="Send with Enter" hint="When off, use ⌘ Enter or Ctrl Enter to send." />
              <Toggle option={usage} label="Show context usage" hint="Show a ring when Codex reports token usage." />
            </>
          )}
          {page === 'keys' && (
            <>
              <h3>Messaging</h3>
              <Row label="Send message">
                <kbd>{enter.checked ? 'Enter' : '⌘ Enter / Ctrl Enter'}</kbd>
              </Row>
              <Row label="New line">
                <kbd>Shift Enter</kbd>
              </Row>
              <h3>Navigation</h3>
              <Row label="Tengri settings">
                <kbd>⌘ , / Ctrl ,</kbd>
              </Row>
              <Row label="Back to app">
                <kbd>Esc</kbd>
              </Row>
            </>
          )}
          {page === 'review' && <ReviewPreferences user={user} agentId={agentId} />}
          {page === 'versions' && (
            <WorkspaceVersions
              key={JSON.stringify([user.id, workspaceUid])}
              ownerId={user.id}
              recoveredChat={recoveredChat}
              agentId={agentId}
              workspaceUid={workspaceUid}
              localWork={localWork}
              onDraft={account.authenticated ? onDraft : undefined}
            />
          )}
          {page === 'apps' && (
            <AppLibrary
              agentId={agentId}
              principalId={user.id}
              onOpen={account.authenticated ? onPreview : undefined}
              onBusy={setBusy}
            />
          )}
        </div>
      </div>
    </div>
  )
}
