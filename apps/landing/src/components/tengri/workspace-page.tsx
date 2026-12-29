'use client'

import { Check, Eye, FilePlus2, PenLine, Save } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { runTengriAction } from './client'
import { pagePath } from './workspace-tools-model'
import styles from './workspace-tools.module.css'

type PageDraft = { title: string; content: string; path: string; revision: string }
const blank: PageDraft = { title: '', content: '', path: '', revision: 'missing' }

function readDraft(key: string): PageDraft {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? 'null')
    if (
      value &&
      typeof value.title === 'string' &&
      typeof value.content === 'string' &&
      typeof value.path === 'string' &&
      typeof value.revision === 'string'
    )
      return value
  } catch {
    // The editor can still save to the workspace with tab storage disabled.
  }
  return blank
}

function pageDraftKey(agentId: string) {
  return 'tengri:page-draft:' + agentId
}

export function hasStoredPageDraft(agentId: string) {
  try {
    return Boolean(sessionStorage.getItem(pageDraftKey(agentId)))
  } catch {
    return false
  }
}

export function WorkspacePage({ agentId, onDirty }: { agentId: string; onDirty: (dirty: boolean) => void }) {
  const key = pageDraftKey(agentId)
  const [draft, setDraft] = useState(() => readDraft(key))
  const [view, setView] = useState(false)
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [localError, setLocalError] = useState(false)
  const title = useRef<HTMLInputElement>(null)
  const path = pagePath(draft.title)
  useEffect(() => {
    onDirty(!saved && Boolean(draft.content || draft.title))
    try {
      if (saved || (!draft.content && !draft.title)) sessionStorage.removeItem(key)
      else sessionStorage.setItem(key, JSON.stringify(draft))
      setLocalError(false)
    } catch {
      setLocalError(true)
    }
  }, [key, draft, saved, onDirty])
  function update(next: PageDraft) {
    setError('')
    setSaved(false)
    setDraft(next)
  }
  async function save() {
    if (saving || saved) return
    if (!path) {
      setError('Enter a page name without slashes or a leading dot.')
      title.current?.focus()
      return
    }
    setSaving(true)
    setError('')
    try {
      const result = await runTengriAction<{ revision: string }>({
        action: 'write-file',
        agentId,
        path,
        content: draft.content,
        expectedRevision: draft.path === path ? draft.revision : 'missing',
      })
      setDraft({ ...draft, path, revision: result.revision })
      setSaved(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Couldn’t save the page. Try again.')
    } finally {
      setSaving(false)
    }
  }
  return (
    <div
      className={styles.page}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
          event.preventDefault()
          event.stopPropagation()
          void save()
        }
      }}
    >
      <div className={styles.pageBar}>
        <input
          ref={title}
          aria-label="Page name"
          placeholder="Untitled page"
          autoComplete="off"
          disabled={saving}
          value={draft.title}
          onChange={(e) => update({ ...draft, title: e.target.value })}
        />
        {saved && (
          <button
            type="button"
            className={styles.icon}
            title="New page"
            aria-label="New page"
            onClick={() => {
              update(blank)
              setView(false)
              title.current?.focus()
            }}
          >
            <FilePlus2 aria-hidden />
          </button>
        )}
        <button
          type="button"
          className={styles.icon}
          aria-label={view ? 'Edit Markdown' : 'Preview Markdown'}
          title={view ? 'Edit Markdown' : 'Preview Markdown'}
          onClick={() => setView(!view)}
        >
          {view ? <PenLine aria-hidden /> : <Eye aria-hidden />}
        </button>
        <button type="button" className={styles.save} onClick={() => void save()} disabled={saving || saved}>
          {saved ? <Check aria-hidden /> : <Save aria-hidden />}
          {saving ? 'Saving…' : saved ? 'Saved' : 'Save'}
        </button>
      </div>
      {view ? (
        <div className={styles.reading}>
          <Markdown
            remarkPlugins={[remarkGfm]}
            components={{
              img: ({ alt }) => <span>{alt ?? 'Image'}</span>,
              a: ({ children }) => <span>{children}</span>,
            }}
          >
            {draft.content || 'Nothing to preview yet.'}
          </Markdown>
        </div>
      ) : (
        <textarea
          aria-label="Page content"
          placeholder="Write a note in Markdown…"
          disabled={saving}
          value={draft.content}
          onChange={(e) => update({ ...draft, content: e.target.value })}
        />
      )}
      <div className={styles.pageStatus}>
        {error ? (
          <span role="alert">{error}</span>
        ) : (
          <span role="status">
            {saved
              ? 'Saved to ' + draft.path
              : localError
                ? 'Save before closing. Draft storage is unavailable.'
                : path
                  ? 'Save to ' + path
                  : 'Markdown · /workspace'}
          </span>
        )}
        {!saved && draft.path && path !== draft.path && <span>Saving as a new file</span>}
      </div>
    </div>
  )
}
