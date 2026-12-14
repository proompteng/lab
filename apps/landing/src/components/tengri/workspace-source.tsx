'use client'

import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { syntax, tokens } from './replies/highlight'
import styles from './workspace-reader.module.css'

// Keep large or minified files readable without mounting millions of nodes.
// Split at line boundaries where possible and never split a surrogate pair.
export function sourcePages(content: string) {
  const pages: { offset: number; line: number }[] = [{ offset: 0, line: 1 }]
  let line = 1
  for (let i = 0; i < content.length; i++) {
    const newline = content[i] === '\n'
    if (newline) line++
    const page = pages[pages.length - 1]
    if (
      i + 1 < content.length &&
      (line - page.line >= 500 ||
        (newline && i - page.offset > 65536) ||
        (i - page.offset >= 131071 && !(content.charCodeAt(i) >= 0xd800 && content.charCodeAt(i) <= 0xdbff)))
    ) {
      pages.push({ offset: i + 1, line })
    }
  }
  return pages
}

function colorLines(source: string, lang: string) {
  const lines = source.split('\n')
  const result: ReturnType<typeof tokens>[] = []
  for (let first = 0; first < lines.length; ) {
    let end = first + 1,
      length = lines[first].length
    while (end < lines.length && length + lines[end].length < 9000 && end - first < 120) {
      length += lines[end].length + 1
      end++
    }
    let row: ReturnType<typeof tokens> = []
    for (const token of tokens(lines.slice(first, end).join('\n'), lang)) {
      const parts = token.text.split('\n')
      for (let i = 0; i < parts.length; i++) {
        if (i) {
          result.push(row)
          row = []
        }
        if (parts[i]) row.push({ kind: token.kind, text: parts[i] })
      }
    }
    result.push(row)
    first = end
  }
  return result
}

export function WorkspaceSource({ content, language, line }: { content: string; language: string; line?: number }) {
  const pages = useMemo(() => sourcePages(content), [content])
  const [index, setIndex] = useState(() =>
    Math.max(
      0,
      pages.findLastIndex((entry) => entry.line <= (line ?? 1)),
    ),
  )
  const page = Math.min(index, pages.length - 1)
  const { offset, line: first } = pages[page]
  const next = pages[page + 1]
  const text = content.slice(offset, next?.offset)
  const rows = useMemo(() => colorLines(text.endsWith('\n') ? text.slice(0, -1) : text, language), [text, language])
  const selected = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    selected.current?.scrollIntoView({ block: 'center', inline: 'nearest' })
  }, [page, line])
  return (
    <>
      {pages.length > 1 && (
        <div className={styles.pagination}>
          <button
            type="button"
            title="Previous page"
            aria-label="Previous page"
            disabled={!page}
            onClick={() => setIndex(page - 1)}
          >
            <ChevronLeft aria-hidden />
          </button>
          <span>
            Page {page + 1} of {pages.length}
          </span>
          <button
            type="button"
            title="Next page"
            aria-label="Next page"
            disabled={!next}
            onClick={() => setIndex(page + 1)}
          >
            <ChevronRight aria-hidden />
          </button>
        </div>
      )}
      <pre className={styles.source} key={page} aria-label={syntax(language)[0] + ' source'} tabIndex={0}>
        <code>
          {rows.map((tokens, i) => {
            const current = first + i
            const kind = language === 'diff' ? tokens[0]?.kind : null
            return (
              <span
                key={current}
                className={styles.line}
                data-line={current}
                data-kind={kind}
                ref={line === current ? selected : null}
                data-selected={line === current || undefined}
              >
                <span aria-hidden className={styles.gutter}>
                  {current}
                </span>
                <span>
                  {tokens.map(({ kind, text }, j) =>
                    kind === 'plain' ? (
                      text
                    ) : (
                      <span key={j} data-kind={kind}>
                        {text}
                      </span>
                    ),
                  )}
                  {i < rows.length - 1 || text.endsWith('\n') ? '\n' : null}
                </span>
              </span>
            )
          })}
        </code>
      </pre>
    </>
  )
}
