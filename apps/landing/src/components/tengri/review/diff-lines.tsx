'use client'
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, MessageSquarePlus } from 'lucide-react'
import { memo, useMemo, useState, type ReactNode } from 'react'
import type { ReviewFile } from '@/lib/tengri/review-api'
import { tokens } from '../replies/highlight'
import type { CommentThread } from './client'
import { Thread } from './overview'
import { contextRows, type Gap, type Line, type Pair, type Side } from './patch'
import { Button, CommentBox, type Location, useReview } from './ui'
import s from './diff.module.css'

function language(path: string) {
  const ext = path.split('.').at(-1)?.toLowerCase() ?? ''
  return ext === 'mjs' || ext === 'cjs' ? 'js' : ext === 'mts' || ext === 'cts' ? 'ts' : ext
}
function highlightTokens(text: string, lang: string) {
  if ((lang === 'yml' || lang === 'yaml') && text.length <= 24000) {
    const field = /^(\s*(?:-\s+)?)([\w.-]+)(:)(\s+|$)(.*)$/.exec(text)
    if (field) {
      const [, prefix, key, colon, space, value] = field
      const comment = /(?:^|\s)#/.exec(value)
      const end = comment?.index ?? value.length
      const literal = value.slice(0, end)
      return [
        { kind: 'plain', text: prefix },
        { kind: 'key', text: key },
        { kind: 'plain', text: colon + space },
        { kind: /^(true|false|null|[+-]?\d+(?:\.\d+)?)$/.test(literal) ? 'number' : 'string', text: literal },
        { kind: 'comment', text: value.slice(end) },
      ]
    }
  }
  return tokens(text, lang)
}
function Highlight({ line, lang, query }: { line: Line; lang: string; query: string }) {
  const code = useMemo(() => highlightTokens(line.text, lang), [line.text, lang])
  const hit = query ? line.text.toLowerCase().indexOf(query) : -1
  const [start, end] = line.changed ?? [-1, -1]
  let offset = 0
  const nodes: ReactNode[] = []
  for (const part of code) {
    const limit = offset + part.text.length
    while (offset < limit) {
      const to = Math.min(
        limit,
        ...[start, end, hit, hit + query.length].filter((i) => i > offset && (hit >= 0 || i === start || i === end)),
      )
      const text = line.text.slice(offset, to)
      const match = hit >= 0 && offset >= hit && offset < hit + query.length
      const changed = offset >= start && offset < end
      nodes.push(
        <span key={offset} data-color={part.kind} data-mark={match ? 'match' : changed ? 'change' : undefined}>
          {text}
        </span>,
      )
      offset = to
    }
  }
  return (
    <>
      {nodes}
      {line.noNewline && <span className={s.noNewline}> No newline at end of file</span>}
    </>
  )
}

type Selection = { side: Side; line: number }
// Only the active comment needs review actions. Subscribing every row group
// would rebuild thousands of unchanged lines when chat or review state updates.
function LineComment({
  file,
  selected,
  select,
}: {
  file: ReviewFile
  selected: Selection
  select: (selection?: Selection) => void
}) {
  const {
    submit,
    overview: { pull },
  } = useReview()
  return (
    <CommentBox
      key={selected.side}
      draftKey={JSON.stringify([pull.head.sha, file.filename, selected.side, selected.line])}
      focus
      placeholder={`Comment on line ${selected.line}`}
      close={() => select()}
      send={(body) => submit({ kind: 'inline', body, path: file.filename, side: selected.side, line: selected.line })}
    />
  )
}

export const Rows = memo(function Rows({
  pairs,
  file,
  split,
  query,
  notes,
  focus,
  select,
  selected,
  context = false,
}: {
  pairs: Pair[]
  file: ReviewFile
  split: boolean
  query: string
  notes?: Map<string, CommentThread[]>
  focus?: Location
  select?: (selection?: Selection) => void
  selected?: Selection
  context?: boolean
}) {
  const lang = language(file.filename)
  return (
    <>
      {pairs.map((pair) => {
        const change = pair.kind === 'change'
        const key = 'L' + (pair.left?.number ?? '') + 'R' + (pair.right?.number ?? '')
        const asking = selected && (selected.side === 'LEFT' ? pair.left : pair.right)?.number === selected.line
        const located = focus?.line && (focus.side === 'LEFT' ? pair.left : pair.right)?.number === focus.line
        const threads = [
          ...((pair.left && notes?.get('LEFT' + pair.left.number)) || []),
          ...((pair.right && notes?.get('RIGHT' + pair.right.number)) || []),
        ]
        function cell(line: Line | undefined, side: Side) {
          const left = side === 'LEFT'
          if (!line) return <div className={s.void} aria-hidden />
          const target = !change ? 'RIGHT' : side
          const number = target === 'RIGHT' ? pair.right!.number : line.number
          const action = select && !context && (!split || !left || change)
          return (
            <div className={s.cell} data-op={change ? (left ? 'remove' : 'add') : undefined}>
              <div className={s.gutter} aria-hidden={!action || undefined}>
                {split ? (
                  <span>{line.number}</span>
                ) : (
                  <>
                    <span>{pair.left?.number}</span>
                    <span>{pair.right?.number}</span>
                  </>
                )}
                {action && (
                  <button
                    type="button"
                    title="Comment on this line"
                    aria-label={`Comment on ${file.filename} ${target === 'LEFT' ? 'old' : 'new'} line ${number}`}
                    onClick={() => select({ side: target, line: number })}
                  >
                    <MessageSquarePlus aria-hidden />
                  </button>
                )}
              </div>
              <code>
                <Highlight line={line} lang={lang} query={query} />
              </code>
            </div>
          )
        }
        return (
          <div key={key} data-row={key}>
            <div
              className={s.pair}
              data-target={located || asking || undefined}
              data-old={pair.left?.number}
              data-new={pair.right?.number}
            >
              {split ? (
                <>
                  {cell(pair.left, 'LEFT')}
                  {cell(pair.right, 'RIGHT')}
                </>
              ) : pair.right ? (
                cell(pair.right, 'RIGHT')
              ) : (
                cell(pair.left, 'LEFT')
              )}
            </div>
            {threads.map((thread) => (
              <div className={s.thread} key={thread.note.id}>
                <Thread thread={thread} inDiff />
              </div>
            ))}
            {asking && selected && select && (
              <div className={s.thread}>
                <LineComment file={file} selected={selected} select={select} />
              </div>
            )}
          </div>
        )
      })}
    </>
  )
})

export function ContextGap({
  gap,
  file,
  source,
  load,
  loading,
  split,
  query,
}: {
  gap: Gap
  file: ReviewFile
  source?: string[]
  load: () => Promise<string[] | undefined>
  loading: boolean
  split: boolean
  query: string
}) {
  const [above, setAbove] = useState(0)
  const [below, setBelow] = useState(0)
  const count = gap.count ?? (source ? Math.max(0, source.length - gap.right + 1) : undefined)
  const remaining = count === undefined ? undefined : count - above - below
  const first = gap.right === 1
  const more = async (top: boolean) => {
    const lines = source ?? (await load())
    if (!lines) return
    const available = (gap.count ?? Math.max(0, lines.length - gap.right + 1)) - above - below
    const step = Math.min(available, 30)
    if (top) setAbove(above + step)
    else setBelow(below + step)
  }
  if (source && count !== undefined && count > 0 && gap.right + count - 1 > source.length)
    return <p role="alert">Source context differs from the displayed patch.</p>
  function rows(from: number, to: number) {
    return source && to > from ? (
      <Rows pairs={contextRows(gap, source, from, to)} file={file} split={split} query={query} context />
    ) : null
  }
  const caption =
    loading && !source
      ? 'Loading source…'
      : remaining === undefined
        ? 'More unchanged context may be available'
        : remaining + ' unmodified ' + (remaining === 1 ? 'line' : 'lines')
  return (
    <>
      {rows(0, above)}
      {remaining !== 0 && (
        <div className={s.gap}>
          <span>
            {!first && (
              <Button
                label="Expand context below"
                icon={gap.count === undefined ? ChevronDown : ArrowDown}
                onClick={() => void more(true)}
                disabled={loading}
              />
            )}
            {gap.count !== undefined && (
              <Button
                label="Expand context above"
                icon={first ? ChevronUp : ArrowUp}
                onClick={() => void more(false)}
                disabled={loading}
              />
            )}
          </span>
          <button type="button" disabled={loading} onClick={() => void more(!first)}>
            {caption}
          </button>
        </div>
      )}
      {count !== undefined && rows(count - below, count)}
    </>
  )
}

export type { Selection }
