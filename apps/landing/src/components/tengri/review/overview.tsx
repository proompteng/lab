'use client'

import {
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock3,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  ListFilter,
  MessageCircle,
  Plus,
  Search,
  ThumbsDown,
  ThumbsUp,
  X,
  XCircle,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { ReviewComment } from '@/lib/tengri/review-api'
import { githubPullUrl } from '@/lib/tengri/review-target'
import { type Check as ReviewCheck, type CommentThread } from './client'
import {
  checkState,
  cleanMarkdown,
  discussion,
  displayName,
  isBot,
  pullState,
  reviewers,
  timeline,
  type Entry,
  type Reviewer,
} from './model'
import {
  Age,
  Avatar,
  Button,
  commentActions,
  CommentBox,
  External,
  Markdown,
  Menu,
  Reactions,
  Section,
  useReview,
} from './ui'
import { ReviewLinkContext } from './navigation'
import { useContext } from 'react'
import s from './review.module.css'

function Description() {
  const {
    overview: { pull, reactions },
  } = useReview()
  const [more, setMore] = useState(false)
  const [clipped, setClipped] = useState(false)
  const content = useRef<HTMLDivElement>(null)
  const body = cleanMarkdown(pull.body).replace(/^#{1,3}\s+summary\s*\n/i, '')
  useEffect(() => {
    const el = content.current
    if (!el) return
    const observer = new ResizeObserver(() => setClipped(el.scrollHeight > 172))
    observer.observe(el)
    return () => observer.disconnect()
  }, [body])
  return (
    <Section name="Description">
      {body ? (
        <>
          <div className={s.description} data-clipped={(clipped && !more) || undefined} ref={content}>
            <Markdown text={body} />
          </div>
          {clipped && (
            <Button
              label={more ? 'View less' : 'View more'}
              className={s.more}
              onClick={() => setMore(!more)}
              aria-expanded={more}
            >
              {more ? 'View less' : 'View more'}
              <ChevronDown aria-hidden />
            </Button>
          )}
        </>
      ) : (
        <p className={s.dim}>No description provided.</p>
      )}
      <Reactions counts={reactions} target="issue" />
    </Section>
  )
}

function Note({ note }: { note: ReviewComment }) {
  const { pr, notice } = useReview()
  return (
    <div className={s.note}>
      <div className={s.byline}>
        <Avatar user={note.user} />
        <strong>{displayName(note.user)}</strong>
        <Age value={note.created_at} />
        <Menu label="Comment options" items={commentActions(pr, 'discussion_r' + note.id, note.body, notice)} />
      </div>
      <Markdown text={cleanMarkdown(note.body)} />
      <Reactions counts={note.reactions} id={note.id} target="inline" />
    </div>
  )
}

function EarlierCode({ hunk }: { hunk: string }) {
  // GitHub includes the hunk from its beginning up to the commented
  // line, which can mean hundreds of lines for a newly added file.
  const rows = hunk.replace(/\n$/, '').split('\n')
  const earlier = rows.slice(0, -6)
  return (
    <div className={s.earlierCode}>
      {earlier.length > 0 && (
        <details>
          <summary>Show earlier context</summary>
          <pre className={s.oldDiff}>{earlier.join('\n')}</pre>
        </details>
      )}
      <pre className={s.oldDiff}>
        {rows.slice(-6).map((line, index) => (
          <span key={index} data-prefix={line[0]}>
            {line}
            {index < Math.min(rows.length, 6) - 1 ? '\n' : ''}
          </span>
        ))}
      </pre>
    </div>
  )
}

export function Thread({ thread, inDiff = false }: { thread: CommentThread; inDiff?: boolean }) {
  const [reply, setReply] = useState(false)
  const { submit, showDiff, draft, pr } = useReview()
  const { note, replies } = thread
  const label = note.path + (note.line || note.original_line ? ':' + (note.line ?? note.original_line) : '')
  return (
    <article className={s.comment} data-note={note.id}>
      {!inDiff && (
        <div className={s.noteLink}>
          <button
            type="button"
            onClick={() =>
              showDiff({ path: note.path, line: note.line ?? undefined, side: note.side ?? 'RIGHT', note: note.id })
            }
          >
            {label}
            <ChevronRight aria-hidden />
          </button>
          {!note.line && <small>Earlier revision</small>}
        </div>
      )}
      {!note.line && note.diff_hunk && <EarlierCode hunk={note.diff_hunk} />}
      <Note note={note} />
      {replies.map((item) => (
        <Note key={item.id} note={item} />
      ))}
      {reply ? (
        <CommentBox
          draftKey={'reply:' + note.id}
          placeholder="Reply to this thread"
          focus
          close={() => setReply(false)}
          send={(body) => submit({ kind: 'reply', id: note.in_reply_to_id ?? note.id, body })}
        />
      ) : (
        <div className={s.discuss}>
          <Button label="Reply" onClick={() => setReply(true)}>
            Reply
          </Button>
          <Button
            label="Discuss thread in chat"
            onClick={() =>
              draft(
                'Investigate the review thread at ' +
                  note.path +
                  ' on ' +
                  githubPullUrl(pr) +
                  '#discussion_r' +
                  note.id +
                  '. Verify the concern against the current code.',
              )
            }
          >
            Ask Codex
          </Button>
        </div>
      )}
    </article>
  )
}

function EventIcon({ item }: { item: Entry }) {
  const { event, kind, key } = item
  if (key === 'merged') return <GitMerge className={s.purple} aria-hidden />
  if (kind === 'commit') return <GitCommitHorizontal aria-hidden />
  if (kind === 'review' && event?.state?.toLowerCase() === 'approved')
    return <ThumbsUp className={s.green} fill="currentColor" aria-hidden />
  if (kind === 'review' && event?.state?.toLowerCase() === 'changes_requested')
    return <ThumbsDown className={s.red} aria-hidden />
  if (key === 'opened') return <GitPullRequest aria-hidden />
  if (event?.event === 'closed') return <GitPullRequestClosed className={s.red} aria-hidden />
  return <Circle aria-hidden />
}

function ActivityEntry({ item, expand }: { item: Entry; expand: boolean }) {
  const { pr, account, notice } = useReview()
  const [opened, setOpened] = useState(false)
  const { event, person, body, date, action } = item
  const name = String(person?.id) === account.userId ? 'You' : displayName(person)
  const bot = isBot(person)
  const review = item.kind === 'review'
  if (item.thread) return <Thread thread={item.thread} />
  const comment =
    body && event?.id ? (
      <article className={s.comment}>
        <div className={s.note}>
          <div className={s.byline}>
            <Avatar user={person} />
            <strong>{displayName(person)}</strong>
            <Age value={date} />
            <Menu
              label="Comment options"
              items={commentActions(pr, (review ? 'pullrequestreview-' : 'issuecomment-') + event.id, body, notice)}
            />
          </div>
          <Markdown text={body} />
          {!review && <Reactions counts={event.reactions} id={event.id} target="comment" />}
        </div>
      </article>
    ) : null
  const isCommit = item.kind === 'commit'
  return (
    <>
      {bot && comment && !expand ? (
        <button type="button" className={s.event} onClick={() => setOpened(!opened)} aria-expanded={opened}>
          <Bot aria-hidden />
          <span>
            <b>{name}</b> left a bot comment
          </span>
          <Age value={date} />
          <ChevronRight aria-hidden />
        </button>
      ) : null}
      {(!bot || opened || expand) && comment}
      {(!comment || review) && (
        <div className={s.event}>
          <EventIcon item={item} />
          {isCommit ? (
            <External href={githubPullUrl(pr) + '/commits/' + event?.sha}>{action}</External>
          ) : (
            <span>
              <b>{name}</b> {action}
            </span>
          )}
          <Age value={date} />
        </div>
      )}
    </>
  )
}

const filterNames = ['All activity', 'Comments', 'Reviews', 'Commits'] as const
type Filter = (typeof filterNames)[number]
function ActivityList({ commentsOnly, reviewId }: { commentsOnly: boolean; reviewId?: number }) {
  const { overview, submit } = useReview()
  const entries = useMemo(() => timeline(overview), [overview])
  const [filter, setFilter] = useState<Filter>('All activity')
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState(false)
  const q = query.trim().toLowerCase()
  const filtered = entries.filter((e) => {
    if (commentsOnly && !discussion(e)) return false
    if (!commentsOnly && filter === 'Comments' && !discussion(e)) return false
    if (!commentsOnly && filter === 'Reviews' && e.kind !== 'review') return false
    if (!commentsOnly && filter === 'Commits' && e.kind !== 'commit') return false
    if (!q) return true
    return [
      e.person?.login,
      e.action,
      e.body,
      ...(e.thread?.replies ?? []).flatMap((r) => [r.body, r.user?.login]),
    ].some((t) => t?.toLowerCase().includes(q))
  })
  return (
    <Section
      name={commentsOnly ? 'Comments' : 'Activity'}
      actions={
        <div className={s.actions}>
          <Button
            label="Search activity"
            icon={Search}
            aria-pressed={search}
            onClick={() => {
              setQuery('')
              setSearch(!search)
            }}
          />
          {!commentsOnly && (
            <Menu
              label="Filter activity"
              icon={ListFilter}
              active={filter !== 'All activity'}
              items={filterNames.map((name) => ({
                label: name,
                checked: filter === name,
                select: () => setFilter(name),
              }))}
            />
          )}
        </div>
      }
    >
      {search && (
        <div className={s.find}>
          <Search aria-hidden />
          <input
            type="search"
            aria-label="Search review activity"
            placeholder="Search activity"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setSearch(false)
                setQuery('')
              }
            }}
          />
          <Button
            label="Close activity search"
            icon={X}
            onClick={() => {
              setQuery('')
              setSearch(false)
            }}
          />
        </div>
      )}
      <CommentBox placeholder="Leave a comment" send={(body) => submit({ kind: 'comment', body })} />
      <div className={s.timeline}>
        {filtered.map((item) => (
          <div
            key={item.key}
            data-comment={item.kind === 'comment' ? item.event?.id : undefined}
            data-review={item.kind === 'review' ? item.event?.id : undefined}
            data-thread-review={item.thread?.note.pull_request_review_id}
          >
            <ActivityEntry
              item={item}
              expand={
                !!q ||
                commentsOnly ||
                filter === 'Comments' ||
                (reviewId !== undefined && item.kind === 'review' && item.event?.id === reviewId)
              }
            />
          </div>
        ))}
        {!filtered.length && (
          <p className={s.dim}>
            {q ? 'No matching activity.' : commentsOnly ? 'No comments yet.' : 'Nothing to show.'}
          </p>
        )}
      </div>
    </Section>
  )
}

function ReviewGroup({ label, group }: { label: string; group: Reviewer[] }) {
  const {
    overview: { pull },
  } = useReview()
  const teams = label === 'Team' ? pull.requested_teams : []
  if (!group.length && !teams.length) return null
  const changes = group.some((r) => r.decision === 'Changes requested')
  const approved =
    group.some((r) => r.decision === 'Approved') &&
    !changes &&
    !teams.length &&
    !group.some((r) => r.decision === 'Requested')
  return (
    <div className={s.group}>
      <div className={s.metaRow}>
        {approved ? (
          <ThumbsUp fill="currentColor" className={s.green} />
        ) : changes ? (
          <ThumbsDown className={s.red} />
        ) : (
          <Circle />
        )}
        <span>{label}</span>
        <small>{changes ? 'Changes requested' : approved ? 'Approved' : ''}</small>
      </div>
      {group.map(({ user, decision, comments }) => (
        <div className={s.reviewer} key={user.id}>
          <Avatar user={user} size={18} />
          <span title={user.login}>{displayName(user)}</span>
          {decision === 'Approved' ? (
            <ThumbsUp aria-label={decision} fill="currentColor" className={s.green} />
          ) : decision === 'Changes requested' ? (
            <ThumbsDown aria-label={decision} className={s.red} />
          ) : decision === 'Commented' ? (
            <small>
              {comments}
              <MessageCircle aria-label="comments" />
            </small>
          ) : (
            <small>{decision}</small>
          )}
        </div>
      ))}
      {teams.map((team) => (
        <div key={team.name} className={s.reviewer}>
          <span>{team.name}</span>
          <small>Requested</small>
        </div>
      ))}
    </div>
  )
}

export function Checks({
  checks,
  error,
  expanded,
  onToggle,
}: {
  checks?: ReviewCheck[]
  error: string
  expanded: boolean
  onToggle: () => void
}) {
  const {
    draft,
    overview: { pull },
  } = useReview()
  const sorted = useMemo(() => [...(checks ?? [])].sort((a, b) => checkState(a).localeCompare(checkState(b))), [checks])
  const failed = sorted.filter((c) => checkState(c) === 'failed')
  const pending = sorted.filter((c) => checkState(c) === 'pending').length
  const summary = failed.length
    ? failed.length + ' failed'
    : pending
      ? pending + ' pending'
      : sorted.length + ' completed'
  return (
    <section data-review-checks>
      <h2>Checks</h2>
      {error ? (
        <p role="alert">{error}</p>
      ) : !checks ? (
        <p className={s.dim}>Loading checks…</p>
      ) : !checks.length ? (
        <p className={s.dim}>No checks reported</p>
      ) : (
        <>
          <button type="button" aria-expanded={expanded} className={s.metaRow} onClick={onToggle}>
            {failed.length ? (
              <XCircle className={s.red} />
            ) : pending ? (
              <Clock3 className={s.amber} />
            ) : (
              <CheckCircle2 className={s.green} />
            )}
            <span>{summary}</span>
            <ChevronDown />
          </button>
          {failed.length > 0 && pull.state === 'open' && (
            <Button
              className={s.pill}
              label="Fix failed checks in chat"
              onClick={() =>
                draft(
                  'Investigate the failing checks on this commit. Explain the cause and suggest a focused fix. Check names: ' +
                    JSON.stringify(failed.slice(0, 12).map((c) => c.name)),
                )
              }
            >
              Fix in chat
            </Button>
          )}
          {expanded && (
            <ul className={s.checks}>
              {sorted.map((c) => (
                <li key={c.key}>
                  <External href={c.url}>
                    <span data-result={checkState(c)} />
                    <span>{c.name}</span>
                    <small>{c.state.replaceAll('_', ' ')}</small>
                  </External>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  )
}

function Labels() {
  const {
    client,
    overview: { pull },
    submit,
    submitting,
  } = useReview()
  const [open, setOpen] = useState(false)
  const [all, setAll] = useState<typeof pull.labels>()
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setError('')
    void client
      .labels(controller.signal)
      .then((d) => {
        if (!controller.signal.aborted) setAll(d)
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) setError(e.message)
      })
    return () => controller.abort()
  }, [client, open])
  return (
    <section>
      <div className={s.metaRow}>
        <h2>{pull.labels.length ? 'Labels' : 'No labels'}</h2>
        <Button icon={Plus} label="Manage labels" onClick={() => setOpen(!open)} aria-expanded={open} />
      </div>
      <div className={s.labels}>
        {pull.labels.map((label) => (
          <span key={label.name}>
            <i style={{ background: '#' + label.color }} />
            {label.name}
          </span>
        ))}
      </div>
      {open && (
        <div className={s.labelList}>
          {error ? (
            <p role="alert">{error}</p>
          ) : !all ? (
            'Loading labels…'
          ) : !all.length ? (
            'No repository labels'
          ) : (
            all.map((l) => {
              const present = pull.labels.some((existing) => existing.name === l.name)
              return (
                <button
                  type="button"
                  key={l.name}
                  aria-pressed={present}
                  disabled={submitting}
                  onClick={() => void submit({ kind: 'label', label: l.name, remove: present })}
                >
                  <i style={{ background: '#' + l.color }} />
                  {l.name}
                  {present && <Check />}
                </button>
              )
            })
          )}
        </div>
      )}
    </section>
  )
}

function Related() {
  const {
    overview: { pull },
    client,
    pr: current,
  } = useReview()
  const open = useContext(ReviewLinkContext)
  const [related, setRelated] = useState<Awaited<ReturnType<typeof client.stack>>>()
  const [error, setError] = useState('')
  useEffect(() => {
    setRelated(undefined)
    setError('')
    if (pull.state !== 'open') return
    const controller = new AbortController()
    void client
      .stack(pull, controller.signal)
      .then((rows) => {
        if (!controller.signal.aborted) setRelated(rows)
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) setError(e.message)
      })
    return () => controller.abort()
  }, [client, pull])
  if (error) return <p role="alert">Stack unavailable. {error}</p>
  if (!related?.length || !open) return null
  return (
    <section>
      <h2>Stack</h2>
      {related.map((pr) => (
        <button
          key={pr.number}
          type="button"
          className={s.metaRow}
          onClick={() => {
            open({ ...current, number: pr.number })
          }}
        >
          <GitPullRequest />#{pr.number} {pr.title}
        </button>
      ))}
    </section>
  )
}

export function ReviewOverview({
  activityLink,
  checks,
  error,
  commentsOnly,
  checksOpen,
  toggleChecks,
  container,
}: {
  activityLink: { key: number; reviewId?: number }
  checks?: ReviewCheck[]
  error: string
  commentsOnly: boolean
  checksOpen: boolean
  toggleChecks: () => void
  container: RefObject<HTMLDivElement | null>
}) {
  const { pr, overview } = useReview()
  const { pull } = overview
  const people = reviewers(overview)
  const state = pullState(pull)
  const head =
    pull.head.repo?.full_name !== pull.base.repo?.full_name && pull.head.repo
      ? pull.head.repo.full_name.split('/')[0] + ':' + pull.head.ref
      : pull.head.ref
  return (
    <div className={s.overviewScroller} ref={container}>
      <div className={s.overview}>
        <div className={s.details}>
          <h1>{pull.title}</h1>
          <div className={s.author}>
            <Avatar user={pull.user} size={24} />
            {displayName(pull.user)}
            <span>·</span>
            <span className={s.branch} title={head}>
              {head.length > 22 ? (
                <>
                  <span>{head.slice(0, -6)}</span>
                  <span>{head.slice(-6)}</span>
                </>
              ) : (
                <span>{head}</span>
              )}
            </span>
            <span aria-hidden>→</span>
            <span className={s.base} title={pr.owner + '/' + pr.repo}>
              {pull.base.ref} ({pr.repo})
            </span>
            <span>·</span>
            <Age value={pull.created_at} />
          </div>
          {overview.warnings.map((w) => (
            <p role="alert" key={w}>
              {w}
            </p>
          ))}
          {!commentsOnly && <Description />}
          <ActivityList key={activityLink.key} commentsOnly={commentsOnly} reviewId={activityLink.reviewId} />
        </div>
        <aside aria-label="Pull request details">
          <section>
            <h2>Status</h2>
            <div className={s.metaRow}>
              {state === 'Merged' ? (
                <GitMerge className={s.purple} />
              ) : state === 'Closed' ? (
                <GitPullRequestClosed className={s.red} />
              ) : (
                <GitPullRequest className={state === 'Open' ? s.green : undefined} />
              )}
              {state}
            </div>
            <External href={githubPullUrl(pr)} className={s.metaRow} label="Open pull request on GitHub">
              <svg viewBox="0 0 16 16" aria-hidden fill="currentColor">
                <path d="M8 0a8 8 0 0 0-2.53 15.59c.4.07.55-.17.55-.39v-1.52c-2.23.49-2.7-1.07-2.7-1.07-.36-.92-.89-1.16-.89-1.16-.73-.5.05-.49.05-.49.81.06 1.23.83 1.23.83.72 1.23 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.65-.89-3.65-3.96 0-.88.31-1.59.83-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.22 2.2.82a7.64 7.64 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.52.56.82 1.27.82 2.15 0 3.08-1.87 3.75-3.66 3.95.29.25.54.74.54 1.49v2.34c0 .22.14.47.55.39A8 8 0 0 0 8 0Z" />
              </svg>
              #{pr.number}
            </External>
          </section>
          <section>
            <h2>Reviews</h2>
            {!people.length && !pull.requested_teams.length && <p className={s.dim}>No reviews yet</p>}
            <ReviewGroup label="Team" group={people.filter((r) => !isBot(r.user))} />
            <ReviewGroup label="Agents" group={people.filter((r) => isBot(r.user))} />
          </section>
          <Checks checks={checks} error={error} expanded={checksOpen} onToggle={toggleChecks} />
          <Labels />
          <Related />
        </aside>
      </div>
    </div>
  )
}
