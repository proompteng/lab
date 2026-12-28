'use client'

import {
  ExternalLink,
  GitPullRequest,
  Inbox,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  Settings2,
  Unplug,
  UserRound,
  UsersRound,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { parseReviewLink, reviewKey, type PullRequest } from '@/lib/tengri/review-target'
import { searchReviews, type InboxFilter, type ReviewConnection, type ReviewListItem } from './client'
import { usePins } from './storage'
import { Age, Button, Failure, Loading } from './ui'
import type { ReviewAccount } from './workspace-github'
import s from './review.module.css'

const filters = [
  ['requested', 'Assigned to me', Inbox],
  ['team', 'Assigned to my team', UsersRound],
  ['authored', 'Authored by me', UserRound],
] as const
export function InboxPanel({
  account,
  connection,
  connect,
  disconnect,
  open,
  instructions,
}: {
  account: ReviewAccount
  connection?: ReviewConnection
  connect: () => void
  disconnect: () => void
  open: (pr: PullRequest) => void
  instructions: () => void
}) {
  const { pins, toggle, error: pinError } = usePins(account)
  const [filter, setFilter] = useState<InboxFilter>('requested')
  const [draft, setDraft] = useState('')
  const [invalid, setInvalid] = useState(false)
  const [revision, setRevision] = useState(0)
  const [page, setPage] = useState(1)
  const [results, setResults] = useState<{ items: ReviewListItem[]; more: boolean; incomplete: boolean }>()
  const [error, setError] = useState('')
  const refresh = () => setRevision((v) => v + 1)
  useEffect(() => {
    setResults(undefined)
    setError('')
    if (!connection) return
    const controller = new AbortController()
    void searchReviews(connection, filter, page, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setResults(result)
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) setError(e.message)
      })
    return () => controller.abort()
  }, [filter, page, connection, revision])

  return (
    <div className={s.inbox}>
      <div className={s.inboxTop}>
        <h1>Code review</h1>
        <Button icon={Settings2} label="Review instructions" onClick={instructions} />
        {connection && <Button icon={RefreshCw} label="Refresh inbox" onClick={refresh} />}
      </div>
      <form
        className={s.jump}
        onSubmit={(e) => {
          e.preventDefault()
          const pr = parseReviewLink(draft)
          if (pr) open(pr)
          else setInvalid(true)
        }}
      >
        <Search aria-hidden />
        <input
          type="text"
          aria-label="Open a pull request"
          placeholder="GitHub link or owner/repo#123"
          autoComplete="off"
          spellCheck={false}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value)
            setInvalid(false)
          }}
        />
        <Button type="submit" disabled={!draft.trim()} label="Open pull request">
          Open
        </Button>
      </form>
      {invalid && <p role="alert">Enter a GitHub pull request link or owner/repo#123.</p>}
      {pinError && <p role="alert">Couldn’t save pinned pull requests on this device.</p>}
      {pins.length > 0 && (
        <section>
          <h2>
            <Pin aria-hidden />
            Pinned
          </h2>
          {pins.map((pr) => (
            <div key={reviewKey(pr)} className={s.pin}>
              <button type="button" onClick={() => open(pr)}>
                <GitPullRequest aria-hidden />
                {reviewKey(pr)}
              </button>
              <Button icon={PinOff} label={'Unpin ' + reviewKey(pr)} onClick={() => toggle(pr)} />
            </div>
          ))}
        </section>
      )}
      <section>
        {connection ? (
          <div className={s.inboxTop}>
            <h2>Inbox</h2>
            <Button icon={Unplug} label="Disconnect workspace GitHub" onClick={disconnect}>
              @{connection.login}
            </Button>
          </div>
        ) : (
          <h2>Review inbox</h2>
        )}
        {connection ? (
          <>
            <div className={s.filters}>
              {filters.map(([key, label, Icon]) => (
                <Button
                  label={label}
                  key={key}
                  icon={Icon}
                  aria-pressed={filter === key}
                  onClick={() => {
                    setPage(1)
                    setFilter(key)
                  }}
                >
                  {label}
                </Button>
              ))}
            </div>
            {error ? (
              <Failure message={error} retry={refresh} />
            ) : !results ? (
              <Loading text="Loading pull requests…" />
            ) : (
              <>
                {results.incomplete && <p role="status">GitHub returned partial search results.</p>}
                {!results.items.length && <div className={s.empty}>No open pull requests here.</div>}
                {results.items.map((item) => (
                  <button className={s.inboxItem} type="button" key={reviewKey(item.pr)} onClick={() => open(item.pr)}>
                    <GitPullRequest aria-hidden className={item.state === 'Open' ? s.green : undefined} />
                    <span>
                      <strong>{item.title}</strong>
                      <small>
                        {reviewKey(item.pr)} · {item.state}
                      </small>
                    </span>
                    <Age value={item.updated} />
                  </button>
                ))}
                {(page > 1 || results.more) && (
                  <div className={s.actions}>
                    <Button label="Previous page" onClick={() => setPage(page - 1)} disabled={page === 1}>
                      Previous
                    </Button>
                    <span>{page}</span>
                    <Button label="Next page" onClick={() => setPage(page + 1)} disabled={!results.more}>
                      Next
                    </Button>
                  </div>
                )}
              </>
            )}
          </>
        ) : (
          <div className={s.connect}>
            <Inbox aria-hidden />
            <strong>Find your pull requests</strong>
            <p>
              See reviews requested from you or your team and follow changes you’ve opened. Public links work without
              connecting.
            </p>
            <Button label="Connect workspace GitHub" className={s.primary} icon={ExternalLink} onClick={connect}>
              Connect workspace GitHub
            </Button>
          </div>
        )}
      </section>
    </div>
  )
}
