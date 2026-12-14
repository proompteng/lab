'use client'

import { Children, Component, isValidElement, lazy, Suspense, useMemo, useState, type ReactNode } from 'react'
import type { Components, ExtraProps } from 'react-markdown'
import { Download, WrapText } from 'lucide-react'
import { ChatParagraph, ChatLink } from '../chat-artifacts'
import { CodexCopyButton } from '../codex-copy-button'
import { CodexMermaid } from '../codex-mermaid'
import { DataTable } from './data-table'
import { downloadText } from './data'
import { tokens, syntax } from './highlight'
import { Gallery } from './gallery'
import s from './markdown.module.css'

// A chat can outlive a deployment. A missing split bundle or a renderer error
// should leave the original response readable and the composer usable.
const loadViews = () => ({
  Equation: lazy(() => import('./equation')),
  InteractiveReply: lazy(() => import('./reply')),
})
const initialViews = loadViews()
class OptionalView extends Component<{
  fallback: ReactNode
  children: (views: typeof initialViews) => ReactNode
}> {
  state = { failed: false, views: initialViews }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    const { fallback, children } = this.props
    if (this.state.failed)
      return (
        <>
          <span className={s.retry}>
            View unavailable.{' '}
            <button type="button" onClick={() => this.setState({ failed: false, views: loadViews() })}>
              Retry view
            </button>
          </span>
          {fallback}
        </>
      )
    return <Suspense fallback={fallback}>{children(this.state.views)}</Suspense>
  }
}

function math(value: string, display: boolean) {
  return (
    <OptionalView key={value} fallback={<code>{value}</code>}>
      {({ Equation }) => <Equation formula={value} display={display} />}
    </OptionalView>
  )
}

function Code({ lang, source }: { lang: string; source: string }) {
  const [wrap, setWrap] = useState(false)
  const [name, ext] = syntax(lang)
  const parts = useMemo(() => tokens(source, lang), [lang, source])
  return (
    <div className={s.codeBlock}>
      <div className={s.toolbar}>
        <span>{name}</span>
        <button
          title="Wrap lines"
          type="button"
          aria-label="Wrap lines"
          aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}
        >
          <WrapText size={15} />
        </button>
        <button
          title="Download code"
          type="button"
          aria-label="Download code"
          onClick={() => downloadText(source, 'snippet.' + ext)}
        >
          <Download size={15} />
        </button>
        <CodexCopyButton label="Copy code block" value={source} />
      </div>
      <pre className={wrap ? s.wrap : undefined} tabIndex={0} aria-label={name + ' code'}>
        <code className={lang ? 'language-' + lang : undefined}>
          {parts.map(({ kind, text }, i) =>
            kind === 'plain' ? (
              text
            ) : (
              <span data-syntax={kind} key={i}>
                {text}
              </span>
            ),
          )}
        </code>
      </pre>
    </div>
  )
}

function Fenced({ node, children }: ExtraProps & { children?: ReactNode }) {
  const code = node?.children[0]
  if (!code || code.type !== 'element' || code.tagName !== 'code') return <pre>{children}</pre>
  const lang = String(code.properties.className ?? '')
    .replace(/^language-/, '')
    .toLowerCase()
  const source = code.children.map((t) => (t.type === 'text' ? t.value : '')).join('')
  const fallback = <Code lang={lang} source={source} />
  if (lang === 'mermaid') return <CodexMermaid source={source}>{fallback}</CodexMermaid>
  const view = code.properties['data-view'] ?? code.properties.dataView
  if (lang === 'math' && view === 'math') return math(source.trim(), true)
  if (lang === 'tengri') {
    const pending = (
      <details className={s.fallback}>
        <summary>View response data</summary>
        {fallback}
      </details>
    )
    if (view !== 'complete') return pending
    return (
      <OptionalView key={source} fallback={pending}>
        {({ InteractiveReply }) => <InteractiveReply source={source}>{fallback}</InteractiveReply>}
      </OptionalView>
    )
  }
  return fallback
}

function elements(children: ReactNode) {
  return Children.toArray(children).filter(isValidElement<{ children?: ReactNode; alt?: string }>)
}
function textOf(children: ReactNode): string {
  return Children.toArray(children)
    .map((v) =>
      isValidElement<{ children?: ReactNode; alt?: string }>(v)
        ? (v.props.alt ?? textOf(v.props.children))
        : typeof v === 'object'
          ? ''
          : String(v),
    )
    .join('')
}
function Table({ children }: { children?: ReactNode }) {
  const [header, ...body] = elements(children)
    .flatMap((group) => elements(group.props.children))
    .map((row) => elements(row.props.children).map((cell) => cell.props.children))
  const headings = header?.map(textOf)
  if (
    !headings?.length ||
    !body.length ||
    body.length > 500 ||
    headings.length > 32 ||
    body.some((row) => row.length !== headings.length)
  )
    return (
      <div className={s.plain}>
        <table>{children}</table>
      </div>
    )
  const rows = body.map((row) => ({ values: row.map(textOf), content: row }))
  return <DataTable title="Table" head={header} headings={headings} rows={rows} />
}

function InlineLink({ href, children }: { href?: string; children?: ReactNode }) {
  const label = textOf(children)
  if (href?.startsWith('https://') && /^(?:\[?\d{1,3}\]?|source(?: \d{1,3})?)$/i.test(label)) {
    try {
      const url = new URL(href)
      if (!url.username && !url.password)
        return (
          <a className={s.source} href={href} rel="noreferrer noopener" target="_blank" title={href}>
            {label} · {url.hostname.replace(/^www\./, '')}
          </a>
        )
    } catch {
      return <span>{children}</span>
    }
  }
  return <ChatLink href={href}>{children}</ChatLink>
}

function Task({ checked }: { checked: boolean }) {
  const [done, set] = useState(checked)
  return (
    <input
      type="checkbox"
      aria-label={done ? 'Completed task' : 'Incomplete task'}
      checked={done}
      onChange={() => set(!done)}
    />
  )
}

export const replyComponents: Components = {
  pre: Fenced,
  table: Table,
  a: InlineLink,
  li: ({ className, children }) => <li className={className === 'task-list-item' ? s.task : className}>{children}</li>,
  input: ({ type, checked }) => (type === 'checkbox' ? <Task key={String(checked)} checked={!!checked} /> : null),
  p: ({ node, children }) => {
    const content = node?.children.filter(
      (c) => !(c.type === 'text' && !c.value.trim()) && !(c.type === 'element' && c.tagName === 'br'),
    )
    if (content?.length && content.every((c) => c.type === 'element' && c.tagName === 'img')) {
      const items = content.flatMap((c) =>
        c.type === 'element' ? [{ src: String(c.properties.src ?? ''), alt: String(c.properties.alt ?? '') }] : [],
      )
      return <Gallery items={items} />
    }
    return <ChatParagraph node={node}>{children}</ChatParagraph>
  },
  code: ({ children, className }) =>
    className === 'reply-math-inline' || className === 'reply-math-block' ? (
      math(textOf(children), className === 'reply-math-block')
    ) : (
      <code className={className}>{children}</code>
    ),
}
