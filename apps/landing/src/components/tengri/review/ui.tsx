'use client'

import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import {
  ArrowUp,
  Check,
  ChevronDown,
  Copy,
  Ellipsis,
  ExternalLink,
  LoaderCircle,
  SmilePlus,
  X,
  Eye,
  Frown,
  Heart,
  Laugh,
  PartyPopper,
  Rocket,
  ThumbsDown,
  ThumbsUp,
  type LucideIcon,
} from 'lucide-react'
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type ButtonHTMLAttributes,
} from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { reactions, type GitUser, type ReactionCounts, type Reaction } from '@/lib/tengri/review-api'
import { githubPullUrl, parseReviewLink, type PullRequest } from '@/lib/tengri/review-target'
import type { TengriUser } from '@/lib/tengri/types'
import type { Feedback, Overview, ReviewClient, ReviewConnection } from './client'
import { cleanMarkdown, displayName, timeAgo } from './model'
import { ReviewLinkContext } from './navigation'
import type { ReviewAccount } from './workspace-github'
import s from './review.module.css'

export type Location = { path: string; hash?: string; line?: number; side?: 'LEFT' | 'RIGHT'; note?: number }
type ReviewActions = {
  account: ReviewAccount
  connection?: ReviewConnection
  user: TengriUser
  pr: PullRequest
  overview: Overview
  client: ReviewClient
  drafts: ReturnType<typeof createCommentDrafts>
  submitting: boolean
  submit: (feedback: Feedback) => Promise<boolean>
  draft: (focus?: string) => void
  showDiff: (location?: Location) => void
  notice: (value: string) => void
}
export const ReviewContext = createContext<ReviewActions | null>(null)
export function useReview() {
  const review = useContext(ReviewContext)
  if (!review) throw new Error('A review provider is required.')
  return review
}
export function Button({
  label,
  icon: Icon,
  children,
  className = '',
  ...props
}: { label: string; icon?: LucideIcon } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" aria-label={label} title={label} className={s.button + ' ' + className} {...props}>
      {Icon && <Icon aria-hidden />}
      {children}
    </button>
  )
}
export function Loading({ text }: { text: string }) {
  return (
    <div className={s.empty} role="status">
      <LoaderCircle className="motion-safe:animate-spin" aria-hidden />
      {text}
    </div>
  )
}
export function Failure({ message, retry, children }: { message: string; retry?: () => void; children?: ReactNode }) {
  return (
    <div className={s.empty}>
      <p role="alert">{message}</p>
      <div className={s.actions}>
        {retry && (
          <Button label="Try again" onClick={retry} className={s.pill}>
            Try again
          </Button>
        )}
        {children}
      </div>
    </div>
  )
}
export type MenuItem = { label: string; icon?: LucideIcon; select: () => void; checked?: boolean; disabled?: boolean }
export function Menu({
  label,
  icon: Icon = Ellipsis,
  items,
  trigger,
  align = 'end',
  active = false,
}: {
  label: string
  icon?: LucideIcon
  items: MenuItem[]
  trigger?: ReactNode
  align?: 'start' | 'end'
  active?: boolean
}) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger
        type="button"
        className={s.button + (trigger ? ' ' + s.pill : '')}
        aria-label={label}
        title={label}
        data-selected={active || undefined}
      >
        {trigger ?? <Icon aria-hidden />}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className={s.menu} align={align} sideOffset={5} collisionPadding={10}>
          {items.map(({ label, icon: Icon, select, checked, disabled }) => (
            <DropdownMenu.Item key={label} onSelect={select} disabled={disabled}>
              {Icon && <Icon aria-hidden />}
              <span>{label}</span>
              {checked && <Check aria-hidden />}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}
export function Dialog({
  title,
  close,
  children,
  busy = false,
}: {
  title: string
  close: () => void
  children: ReactNode
  busy?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-label={title}
      className={s.dialog}
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) close()
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) close()
      }}
    >
      <div>
        <header>
          <h2>{title}</h2>
          <Button icon={X} label="Close dialog" onClick={close} disabled={busy} />
        </header>
        {children}
      </div>
    </dialog>
  )
}
export function Avatar({ user, size = 20 }: { user?: GitUser | null; size?: number }) {
  const [broken, setBroken] = useState(false)
  const url = URL.parse(user?.avatar_url ?? '')
  if (!broken && url?.origin === 'https://avatars.githubusercontent.com' && !url.username && !url.password) {
    url.searchParams.set('s', '80')
    return (
      <img
        alt=""
        src={url.href}
        width={size}
        height={size}
        className={s.avatar}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
      />
    )
  }
  return (
    <span style={{ width: size, height: size }} aria-hidden className={s.avatar}>
      {displayName(user)[0].toUpperCase()}
    </span>
  )
}
export function Age({ value }: { value: string }) {
  return (
    <time dateTime={value} title={new Date(value).toLocaleString()}>
      {timeAgo(value)}
    </time>
  )
}
export function Counts({
  additions,
  deletions,
  short = false,
}: {
  additions: number
  deletions: number
  short?: boolean
}) {
  return (
    <span className={s.counts}>
      {(!short || additions > 0) && <span className={s.green}>+{additions}</span>}
      {(!short || deletions > 0) && <span className={s.red}>−{deletions}</span>}
    </span>
  )
}
export function External({
  href,
  children,
  label,
  className,
}: {
  href?: string | null
  children: ReactNode
  label?: string
  className?: string
}) {
  const url = URL.parse(href ?? '')
  if (!url || url.protocol !== 'https:' || url.username || url.password)
    return <span className={className}>{children}</span>
  return (
    <a
      href={url.href}
      target="_blank"
      rel="noopener noreferrer"
      title={label ?? url.href}
      aria-label={label}
      className={className}
    >
      {children}
    </a>
  )
}
export function Markdown({ text }: { text: string }) {
  const { pr } = useReview()
  const open = useContext(ReviewLinkContext)
  return (
    <div className={s.markdown}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        components={{
          a: ({ node, href, children }) => {
            // A linked build badge already has a destination. Keep one
            // focus target instead of nesting a second attachment link.
            const badge = node?.children.length === 1 ? node.children[0] : null
            const label =
              badge?.type === 'element' && badge.tagName === 'img'
                ? String(badge.properties.alt || 'View attachment')
                : children
            const link = href ? URL.parse(href, githubPullUrl(pr))?.href : null
            const target = link ? parseReviewLink(link) : null
            if (target && open)
              return (
                <button type="button" onClick={() => open(target)}>
                  {label}
                </button>
              )
            return <External href={link}>{label}</External>
          },
          img: ({ src, alt }) => {
            const href = typeof src === 'string' ? src : ''
            // Show the review priority without fetching third-party badge images.
            const priority = /^https:\/\/img\.shields\.io\/badge\/(P[0-3])-/.exec(href)?.[1]
            if (priority && alt === priority + ' Badge')
              return (
                <span className={s.priority} data-priority={priority}>
                  {priority}
                </span>
              )
            return (
              <External href={href} className={s.attachment}>
                {alt || 'View attachment'} <ExternalLink size={12} />
              </External>
            )
          },
          input: ({ checked }) => (
            <input
              type="checkbox"
              readOnly
              disabled
              checked={!!checked}
              aria-label={checked ? 'Complete' : 'Incomplete'}
            />
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}

const reactionIcons: Record<Reaction, LucideIcon> = {
  '+1': ThumbsUp,
  '-1': ThumbsDown,
  laugh: Laugh,
  hooray: PartyPopper,
  confused: Frown,
  heart: Heart,
  rocket: Rocket,
  eyes: Eye,
}
function ReactionIcon({ kind }: { kind: Reaction }) {
  const Icon = reactionIcons[kind]
  const color = kind === 'heart' ? '#ff8080' : kind === 'eyes' || kind === 'rocket' ? '#a8c8fa' : '#ffca68'
  return (
    <Icon
      data-reaction
      aria-hidden
      style={{ color }}
      fill={kind === 'heart' || kind === '+1' || kind === '-1' ? 'currentColor' : 'none'}
    />
  )
}
export function Reactions({
  counts,
  target,
  id,
}: {
  counts?: ReactionCounts | null
  target: 'issue' | 'comment' | 'inline'
  id?: number
}) {
  const { submit, submitting } = useReview()
  const react = (reaction: Reaction) => void submit({ kind: 'reaction', reaction, target, id })
  return (
    <div className={s.reactions}>
      {reactions.map((kind) =>
        counts?.[kind] ? (
          <button
            type="button"
            key={kind}
            onClick={() => react(kind)}
            disabled={submitting}
            aria-label={`React ${kind}, ${counts[kind]} reactions`}
          >
            <ReactionIcon kind={kind} /> {counts[kind]}
          </button>
        ) : null,
      )}
      <DropdownMenu.Root modal={false}>
        <DropdownMenu.Trigger type="button" disabled={submitting} title="Add reaction" aria-label="Add reaction">
          <SmilePlus aria-hidden />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content className={s.menu + ' ' + s.emoji} align="start" collisionPadding={12} sideOffset={4}>
            {reactions.map((kind) => (
              <DropdownMenu.Item key={kind} onSelect={() => react(kind)} aria-label={'React ' + kind}>
                <ReactionIcon kind={kind} />
              </DropdownMenu.Item>
            ))}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  )
}
// One store per PR tab. Overview and Diff can each show the same reply.
// Notify the composers without rerendering the entire patch on every key.
export function createCommentDrafts() {
  const values = new Map<string, string>()
  const subscribers = new Set<() => void>()
  return {
    subscribe: (listener: () => void) => {
      subscribers.add(listener)
      return () => {
        subscribers.delete(listener)
      }
    },
    read(key: string) {
      return values.get(key) ?? ''
    },
    write(key: string, value: string) {
      if (value) values.set(key, value)
      else values.delete(key)
      for (const notify of subscribers) notify()
    },
  }
}

export function CommentBox({
  placeholder,
  send,
  close,
  focus = false,
  draftKey = 'comment',
}: {
  placeholder: string
  draftKey?: string
  send: (body: string) => Promise<boolean>
  close?: () => void
  focus?: boolean
}) {
  const { user, submitting, drafts } = useReview()
  const read = () => drafts.read(draftKey)
  const text = useSyncExternalStore(drafts.subscribe, read, read)
  const set = (value: string) => drafts.write(draftKey, value)
  const input = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (focus) input.current?.focus()
  }, [focus])
  const post = async () => {
    if (!text.trim() || submitting) return
    if (await send(text.trim())) {
      set('')
      close?.()
    }
  }
  return (
    <form
      className={s.commentBox}
      onSubmit={(event) => {
        event.preventDefault()
        void post()
      }}
    >
      <Avatar user={{ id: Number(user.id), login: user.name || 'You', avatar_url: user.image }} />
      <textarea
        ref={input}
        rows={1}
        maxLength={16000}
        aria-label={placeholder}
        placeholder={placeholder}
        value={text}
        onChange={(e) => set(e.target.value)}
        disabled={submitting}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            void post()
          }
          if (e.key === 'Escape' && close && !text) {
            e.stopPropagation()
            close()
          }
        }}
      />
      {close && (
        <Button
          icon={X}
          disabled={submitting}
          label="Cancel comment"
          onClick={() => {
            set('')
            close()
          }}
        />
      )}
      <Button
        icon={ArrowUp}
        type="submit"
        className={s.send}
        label="Post comment on GitHub"
        disabled={!text.trim() || submitting}
      />
    </form>
  )
}
export function Section({ name, children, actions }: { name: string; children: ReactNode; actions?: ReactNode }) {
  const [open, set] = useState(true)
  return (
    <section className={s.section}>
      <div className={s.sectionBar}>
        <button type="button" aria-expanded={open} onClick={() => set(!open)}>
          <ChevronDown aria-hidden />
          {name}
        </button>
        {actions}
      </div>
      <div hidden={!open}>{children}</div>
    </section>
  )
}
export function commentActions(
  pr: PullRequest,
  anchor: string,
  body: string,
  notice: (text: string) => void,
): MenuItem[] {
  return [
    { label: 'Copy comment', icon: Copy, select: () => copyText(cleanMarkdown(body), notice) },
    { label: 'Copy link', icon: ExternalLink, select: () => copyText(githubPullUrl(pr) + '#' + anchor, notice) },
  ]
}
export function copyText(value: string, notice: (text: string) => void) {
  if (!navigator.clipboard) return notice('Clipboard unavailable.')
  void navigator.clipboard.writeText(value).then(
    () => notice('Copied'),
    () => notice('Clipboard unavailable.'),
  )
}
