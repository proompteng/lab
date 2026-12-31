'use client'

import {
  ArrowLeft,
  Check,
  Copy,
  Ellipsis,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  MessageCircle,
  MessageSquareText,
  Pin,
  PinOff,
  RefreshCw,
  Settings2,
  Unplug,
  X,
  Zap,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { githubPullUrl, reviewKey, type PullRequest } from '@/lib/tengri/review-target'
import type { TengriUser } from '@/lib/tengri/types'
import {
  connectWorkspace,
  reviewClient,
  type Check as CheckItem,
  type Feedback,
  type Overview,
  type ReviewConnection,
} from './client'
import { Diff } from './diff'
import { InboxPanel } from './inbox'
import { discussion, pullState, reviewPrompt, timeline } from './model'
import type { ReviewTab } from './navigation'
import { ReviewOverview } from './overview'
import { storageKey, usePins, usePreference } from './storage'
import {
  Button,
  copyText,
  Counts,
  createCommentDrafts,
  Dialog,
  External,
  Failure,
  Loading,
  type Location,
  Menu,
  ReviewContext,
  useReview,
} from './ui'
import s from './review.module.css'

type PanelProps = {
  tab: ReviewTab
  selected: boolean
  agentId: string
  user: TengriUser
  connection?: ReviewConnection
  onConnect: (connection?: ReviewConnection) => void
  onOpen: (pr?: PullRequest) => void
  onDescribe: (id: string, title: string, status: string) => void
  onDraft: (text: string) => void
}
export function ReviewPanel(props: PanelProps) {
  const {
    agentId,
    user,
    tab: { pr },
    connection,
    onConnect,
    onOpen,
  } = props
  const account = { agentId, userId: user.id }
  const [dialog, setDialog] = useState<'connect' | 'instructions'>()
  const [instructions, save, unavailable] = usePreference(storageKey(account, 'instructions'))
  const [text, setText] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState('')
  const action = useRef<AbortController | null>(null)
  useEffect(() => () => action.current?.abort(), [])
  const edit = () => {
    setText(instructions)
    setDialog('instructions')
  }
  const connect = () => {
    setError('')
    setDialog('connect')
  }
  const close = () => {
    action.current?.abort()
    setConnecting(false)
    setDialog(undefined)
  }
  async function start() {
    if (connecting) return
    const controller = new AbortController()
    action.current = controller
    setError('')
    setConnecting(true)
    try {
      const result = await connectWorkspace(account, controller.signal)
      if (controller.signal.aborted) return
      onConnect(result)
      setDialog(undefined)
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Couldn’t connect to GitHub.')
    } finally {
      if (!controller.signal.aborted) setConnecting(false)
    }
  }
  return (
    <div className={s.panel}>
      {pr ? (
        <PullPanel {...props} pr={pr} connect={connect} edit={edit} instructions={instructions} />
      ) : (
        <InboxPanel
          account={account}
          connection={props.selected ? connection : undefined}
          connect={connect}
          disconnect={() => onConnect()}
          open={onOpen}
          instructions={edit}
        />
      )}
      {unavailable && <p role="alert">Instructions could not be saved to this device.</p>}
      {dialog === 'connect' && (
        <Dialog title="Connect to GitHub" close={close}>
          <p>See who’s asked for your review and open pull requests in private repositories.</p>
          <p>Use the same GitHub account in your workspace and in Tengri. Connecting won’t post anything.</p>
          <details className={s.connectionDetails}>
            <summary>How it works</summary>
            <p>
              Tengri uses a temporary terminal to contact GitHub. Your sign-in details stay in this workspace. You
              choose when to send comments and reviews.
            </p>
            <p>Close the review panel or disconnect from the inbox to end the connection.</p>
          </details>
          {error && <p role="alert">{error}</p>}
          <footer>
            <Button label="Cancel" onClick={close}>
              Cancel
            </Button>
            <Button
              label={connecting ? 'Connecting…' : 'Connect'}
              className={s.primary}
              disabled={connecting}
              onClick={() => void start()}
            >
              {connecting ? 'Connecting…' : 'Connect'}
            </Button>
          </footer>
        </Dialog>
      )}
      {dialog === 'instructions' && (
        <Dialog title="Review instructions" close={close}>
          <p>
            Customize the private draft prepared by Review with Codex. These instructions apply to your reviews in this
            workspace on this device.
          </p>
          <textarea
            rows={6}
            placeholder="Focus on behavior changes, edge cases and missing tests…"
            aria-label="Instructions for Codex"
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={4096}
          />
          <footer>
            <Button label="Cancel" onClick={close}>
              Cancel
            </Button>
            <Button
              label="Save instructions"
              className={s.primary}
              onClick={() => {
                save(text.trim())
                close()
              }}
            >
              Save
            </Button>
          </footer>
        </Dialog>
      )}
    </div>
  )
}

function SendReview({ close, error }: { close: () => void; error: string }) {
  const {
    overview: { pull },
    pr,
    account,
    submit,
    submitting,
    connection,
  } = useReview()
  const [decision, set] = useState<'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'>('COMMENT')
  const [body, update] = useState('')
  const self = String(pull.user?.id) === account.userId
  const actions = { COMMENT: 'Comment', APPROVE: 'Approve', REQUEST_CHANGES: 'Request changes' }
  return (
    <Dialog title="Submit review" close={close} busy={submitting}>
      <p>
        {reviewKey(pr)} · <code>{pull.head.sha.slice(0, 8)}</code>
      </p>
      <textarea
        aria-label="Review summary"
        value={body}
        rows={5}
        maxLength={16000}
        placeholder="Summarize your review…"
        onChange={(e) => update(e.target.value)}
      />
      <fieldset disabled={submitting}>
        {(['COMMENT', 'APPROVE', 'REQUEST_CHANGES'] as const).map((value) => (
          <label key={value}>
            <input
              type="radio"
              name="review-decision"
              disabled={value !== 'COMMENT' && (self || !!pull.draft)}
              checked={decision === value}
              onChange={() => set(value)}
            />
            {actions[value]}
          </label>
        ))}
      </fieldset>
      <p>
        {self ? 'You can only comment on your own pull request. ' : pull.draft ? 'This is a draft pull request. ' : ''}
        This sends your review to GitHub as @{connection?.login}.
      </p>
      {error && <p role="alert">{error}</p>}
      <footer>
        <Button label="Cancel" disabled={submitting} onClick={close}>
          Cancel
        </Button>
        <Button
          label={'Submit ' + actions[decision].toLowerCase() + ' on GitHub'}
          className={s.primary}
          disabled={submitting || (decision !== 'APPROVE' && !body.trim())}
          onClick={async () => {
            if (await submit({ kind: 'review', body: body.trim(), decision })) close()
          }}
        >
          {submitting ? 'Submitting…' : 'Submit review'}
        </Button>
      </footer>
    </Dialog>
  )
}

function PullPanel({
  pr,
  tab,
  selected,
  agentId,
  user,
  connection,
  onConnect,
  onOpen,
  onDescribe,
  onDraft,
  edit,
  connect,
  instructions,
}: PanelProps & {
  pr: PullRequest
  edit: () => void
  connect: () => void
  instructions: string
}) {
  const account = { agentId, userId: user.id }
  const client = useMemo(() => reviewClient(pr, connection), [pr, connection])
  const [revision, bump] = useState(0)
  const [data, setData] = useState<{
    overview: Overview
    client: ReturnType<typeof reviewClient>
    owner?: ReviewConnection
  }>()
  const [drafts] = useState(createCommentDrafts)
  const [activityLink, setActivityLink] = useState<{ key: number; reviewId?: number }>({ key: 0 })
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [message, notice] = useState('')
  const [posting, setPosting] = useState(false)
  const [postError, setPostError] = useState('')
  const [submitOpen, setSubmitOpen] = useState(false)
  const [checks, setChecks] = useState<CheckItem[]>()
  const [checksError, setChecksError] = useState('')
  const [checksOpen, setChecksOpen] = useState(false)
  const [section, setSection] = useState<'overview' | 'diff' | 'comments'>('overview')
  const [loadedDiff, setLoadedDiff] = useState(false)
  const [focus, setFocus] = useState<Location>()
  const overviewRef = useRef<HTMLDivElement>(null)
  const { pinned, toggle, error: pinError } = usePins(account)
  const [seen, markSeen] = usePreference(storageKey(account, 'seen:' + tab.id))
  // Keep public content and unsent drafts mounted during sign-in. Never
  // silently retry the user's attempted comment after connecting.
  const overview = data?.overview
  const ready = data?.owner === connection
  const load = selected || (!!data && ready)
  const submitting = useRef<AbortController | null>(null)
  // A tab can close while feedback is waiting behind another GitHub request.
  useEffect(() => () => submitting.current?.abort(), [connection])
  const refresh = useCallback(() => {
    setPostError('')
    bump((v) => v + 1)
  }, [])
  const showDiff = useCallback((target?: Location) => {
    setFocus(target)
    setLoadedDiff(true)
    setSection('diff')
  }, [])
  useEffect(() => {
    if (!message) return
    const timer = setTimeout(() => notice(''), 2500)
    return () => clearTimeout(timer)
  }, [message])
  useEffect(() => {
    if (!load) return
    const controller = new AbortController()
    const { signal } = controller
    setPending(true)
    setError('')
    void client
      .overview(signal)
      .then((current) => {
        if (signal.aborted) return
        setData({ overview: current, client, owner: connection })
        setPending(false)
        onDescribe(tab.id, current.pull.title, pullState(current.pull))
        setChecks(undefined)
        setChecksError('')
        void client
          .checks(current.pull.head.sha, signal)
          .then((rows) => {
            if (!signal.aborted) setChecks(rows)
          })
          .catch((e: Error) => {
            if (!signal.aborted) setChecksError(e.message)
          })
      })
      .catch((e: Error) => {
        if (!signal.aborted) {
          setError(e.message)
          setPending(false)
        }
      })
    return () => controller.abort()
  }, [client, revision, onDescribe, tab.id, connection, load])
  const lastJump = useRef<ReviewTab['jump']>(undefined)
  useEffect(() => {
    const jump = tab.jump
    if (!overview || !selected || !jump || jump === lastJump.current) return
    lastJump.current = jump
    if (jump.kind === 'diff') {
      showDiff(jump.hash ? { path: '', hash: jump.hash, side: jump.side, line: jump.line } : undefined)
      return
    }
    let selector: string
    if (jump.kind === 'checks') {
      setSection('overview')
      setChecksOpen(true)
      selector = '[data-review-checks]'
    } else {
      const note = jump.kind === 'thread' ? overview.notes.find((item) => item.id === jump.id) : null
      if (note?.line) {
        showDiff({ path: note.path, line: note.line, side: note.side ?? 'RIGHT', note: note.in_reply_to_id ?? note.id })
        return
      }
      // Linked approvals can have no text. Start with unfiltered activity
      // and open the linked review even if its author is a collapsed bot.
      const reviewId = jump.kind === 'review' ? jump.id : undefined
      setActivityLink((previous) => ({ key: previous.key + 1, reviewId }))
      setSection(reviewId !== undefined ? 'overview' : 'comments')
      if (reviewId !== undefined) selector = '[data-review="' + reviewId + '"]'
      else if (jump.kind === 'thread') selector = '[data-note="' + (note?.in_reply_to_id ?? jump.id) + '"]'
      else selector = '[data-comment="' + jump.id + '"]'
    }
    requestAnimationFrame(() => {
      const entry =
        overviewRef.current?.querySelector(selector) ??
        (jump.kind === 'review' && overviewRef.current?.querySelector('[data-thread-review="' + jump.id + '"]'))
      if (entry) entry.scrollIntoView({ block: 'center' })
      else notice('The linked activity isn’t in this review.')
    })
  }, [tab.jump, overview, selected, showDiff])
  const comments = useMemo(
    () =>
      overview
        ? timeline(overview).reduce((n, e) => n + (discussion(e) ? 1 + (e.thread?.replies.length ?? 0) : 0), 0)
        : 0,
    [overview],
  )
  if (!overview || !data)
    return (
      <div className={s.unloaded}>
        <div className={s.tools}>
          <Button label="Review inbox" icon={ArrowLeft} onClick={() => onOpen()}>
            Code review
          </Button>
          <External href={githubPullUrl(pr)}>
            {reviewKey(pr)} <ExternalLink aria-hidden />
          </External>
        </div>
        {error ? (
          <Failure message={error} retry={refresh}>
            {!connection && (
              <Button label="Connect to GitHub" className={s.primary} onClick={connect}>
                Connect to GitHub
              </Button>
            )}
            {connection && (
              <Button label="Disconnect from GitHub" onClick={() => onConnect()}>
                Disconnect
              </Button>
            )}
          </Failure>
        ) : (
          <Loading text="Opening pull request…" />
        )}
      </div>
    )
  const { pull } = overview
  const status = pullState(pull)
  const reviewable = pull.state === 'open'
  const submit = async (feedback: Feedback) => {
    if (!connection) {
      connect()
      return false
    }
    if (submitting.current || pending || !ready) return false
    const controller = new AbortController()
    submitting.current = controller
    setPosting(true)
    setPostError('')
    try {
      await client.submit(pull, feedback, AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]))
      if (controller.signal.aborted) return false
      notice('Posted to GitHub')
      refresh()
      return true
    } catch (e) {
      if (controller.signal.aborted) return false
      setPostError(
        e instanceof Error ? e.message : 'Couldn’t confirm this action. Check GitHub before sending it again.',
      )
      return false
    } finally {
      submitting.current = null
      setPosting(false)
    }
  }
  const draft = (focus?: string) => onDraft(reviewPrompt(pr, pull, instructions, focus))
  const view = (next: 'overview' | 'comments') => {
    setSection(next)
    if (next === 'comments') markSeen(pull.updated_at)
    overviewRef.current?.scrollTo(0, 0)
  }
  const submitReview = () => {
    if (!connection) {
      connect()
      return
    }
    setPostError('')
    setSubmitOpen(true)
  }
  return (
    <ReviewContext.Provider
      value={{
        account,
        connection,
        user,
        pr,
        client: data.client,
        overview,
        submit,
        submitting: posting || pending || !ready,
        drafts,
        draft,
        showDiff,
        notice,
      }}
    >
      <div className={s.tools}>
        <div className={s.tabs} role="group" aria-label="Pull request views">
          <Button label="Overview" aria-pressed={section !== 'diff'} onClick={() => view('overview')}>
            Overview
          </Button>
          <Button label="Diff" aria-pressed={section === 'diff'} onClick={() => showDiff()}>
            Diff <Counts {...pull} />
          </Button>
        </div>
        <div className={s.actions}>
          {reviewable && (
            <div className={s.codex}>
              <Button label="Review with Codex" icon={Zap} onClick={() => draft()}>
                Review with Codex
              </Button>
              <Button label="Review instructions" icon={Settings2} onClick={edit} />
            </div>
          )}
          <Button
            label={'Comments (' + comments + ')'}
            icon={MessageCircle}
            aria-pressed={section === 'comments'}
            className={s.pill}
            data-unread={(comments > 0 && seen !== pull.updated_at) || undefined}
            onClick={() => view(section === 'comments' ? 'overview' : 'comments')}
          >
            {comments}
          </Button>
          <Menu
            label="Pull request options"
            trigger={<Ellipsis aria-hidden />}
            items={[
              { label: 'Review inbox', icon: ArrowLeft, select: () => onOpen() },
              {
                label: pinned(pr) ? 'Unpin pull request' : 'Pin pull request',
                icon: pinned(pr) ? PinOff : Pin,
                select: () => toggle(pr),
              },
              { label: 'Copy pull request link', icon: Copy, select: () => copyText(githubPullUrl(pr), notice) },
              {
                label: 'Open on GitHub',
                icon: ExternalLink,
                select: () => window.open(githubPullUrl(pr), '_blank', 'noopener,noreferrer'),
              },
              { label: 'Refresh pull request', icon: RefreshCw, disabled: pending || posting, select: refresh },
              { label: 'Review with Codex', icon: Zap, select: () => draft() },
              { label: 'Review instructions', icon: Settings2, select: edit },
              ...(reviewable
                ? [
                    {
                      label: 'Submit review',
                      icon: Check,
                      disabled: pending || posting || !ready,
                      select: submitReview,
                    },
                  ]
                : []),
              {
                label: connection ? 'Disconnect @' + connection.login : 'Connect to GitHub',
                icon: connection ? Unplug : MessageSquareText,
                disabled: posting,
                select: () => (connection ? onConnect() : connect()),
              },
            ]}
          />
          {reviewable ? (
            <Button
              label="Submit review"
              className={s.pill + ' ' + s.submit}
              onClick={submitReview}
              disabled={posting || pending || !ready}
            >
              <GitPullRequest aria-hidden className={s.green} />
              <span>Submit review</span>
            </Button>
          ) : (
            <External href={githubPullUrl(pr)} className={s.pill + ' ' + s.status} label={status + ' on GitHub'}>
              {status === 'Merged' ? (
                <GitMerge className={s.purple} aria-hidden />
              ) : (
                <GitPullRequestClosed aria-hidden className={s.red} />
              )}
              <span>{status}</span>
            </External>
          )}
        </div>
      </div>
      {pending && <div className={s.reload} role="status" aria-label="Refreshing pull request" />}
      {(error || postError || pinError) && (
        <div className={s.alert} role="alert">
          {postError || error || 'Couldn’t save this pin to the browser.'}
          <Button label="Refresh pull request" icon={RefreshCw} onClick={refresh} disabled={posting || pending} />
          {postError && <Button label="Dismiss error" icon={X} onClick={() => setPostError('')} />}
        </div>
      )}
      <div className={s.body} hidden={section === 'diff'}>
        <ReviewOverview
          checks={checks}
          error={checksError}
          activityLink={activityLink}
          commentsOnly={section === 'comments'}
          checksOpen={checksOpen}
          toggleChecks={() => setChecksOpen(!checksOpen)}
          container={overviewRef}
        />
      </div>
      {loadedDiff && (
        <div className={s.body} hidden={section !== 'diff'}>
          <Diff key={pull.head.sha + pull.base.sha} focus={focus} visible={section === 'diff'} />
        </div>
      )}
      {message && (
        <div className={s.toast} role="status">
          {message}
        </div>
      )}
      {submitOpen && connection && reviewable && <SendReview error={postError} close={() => setSubmitOpen(false)} />}
    </ReviewContext.Provider>
  )
}
