'use client'

import { ArrowUp, Ellipsis, LoaderCircle, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react'
import type { AppPreviewTarget } from '@/lib/tengri/app-preview'
import {
  commentContext,
  markedArea,
  readPick,
  selectedLabel,
  type Point,
  type PreviewComment,
  type Rect,
} from './preview-feedback'
import styles from './preview-comments.module.css'

type Props = {
  frame: RefObject<HTMLIFrameElement | null>
  session: { id: string; previewOrigin: string }
  app: AppPreviewTarget
  onCancel: () => void
  onSend: (text: string) => Promise<void>
}

type Geometry = Rect & { sx: number; sy: number; hostHeight: number }
function clamp(value: number, max: number) {
  return Math.max(0, Math.min(max, Math.round(value)))
}

// The pick surface and editor both live outside the app. An iframe can
// describe a hit, but it cannot position, open or submit the comment form.
export function PreviewComments({ frame, session, app, onCancel, onSend }: Props) {
  const root = useRef<HTMLDivElement>(null)
  const surface = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const [geometry, setGeometry] = useState<Geometry>()
  const [note, setNote] = useState<PreviewComment>()
  const [hover, setHover] = useState<Rect>()
  const [cursor, setCursor] = useState<Point>()
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [showDetails, setShowDetails] = useState(false)
  const request = useRef<{ nonce: string; details: boolean } | undefined>(undefined)
  const drag = useRef<{ start: Point; id: number } | undefined>(undefined)
  const editor = useRef<HTMLFormElement>(null)
  const [height, setHeight] = useState(92)
  useLayoutEffect(() => {
    const host = root.current,
      child = frame.current
    if (!host || !child) return
    const measure = () => {
      const rect = child.getBoundingClientRect(),
        parent = host.getBoundingClientRect()
      if (!rect.width || !rect.height || !child.clientWidth || !child.clientHeight) return
      setGeometry({
        hostHeight: parent.height,
        x: rect.left - parent.left,
        y: rect.top - parent.top,
        width: rect.width,
        height: rect.height,
        sx: rect.width / child.clientWidth,
        sy: rect.height / child.clientHeight,
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    observer.observe(child)
    return () => observer.disconnect()
  }, [frame])
  const editing = Boolean(note)
  useLayoutEffect(() => {
    if (!geometry) return
    if (editing) input.current?.focus({ preventScroll: true })
    else surface.current?.focus({ preventScroll: true })
    const el = editor.current
    if (!el) return
    const observer = new ResizeObserver(() => setHeight(el.offsetHeight))
    observer.observe(el)
    return () => observer.disconnect()
  }, [editing, geometry])

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const msg = event.data
      const current = request.current
      if (
        !current ||
        event.origin !== session.previewOrigin ||
        event.source !== frame.current?.contentWindow ||
        msg?.channel !== 'tengri-preview-v1' ||
        msg.sessionId !== session.id ||
        msg.type !== 'location' ||
        msg.nonce !== current.nonce
      )
        return
      request.current = undefined
      const pick = readPick(msg)
      if (current.details) setNote((previous) => previous && { ...previous, pick })
      else setHover(pick.bounds)
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [frame, session])

  function locate(at: Point, details: boolean) {
    const nonce = crypto.randomUUID()
    request.current = { nonce, details }
    frame.current?.contentWindow?.postMessage(
      { channel: 'tengri-preview-v1', sessionId: session.id, type: 'locate', nonce, details, ...at },
      session.previewOrigin,
    )
  }
  function at(event: PointerEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    return {
      x: clamp((event.clientX - rect.left) / (geometry?.sx || 1), (frame.current?.clientWidth || 1) - 1),
      y: clamp((event.clientY - rect.top) / (geometry?.sy || 1), (frame.current?.clientHeight || 1) - 1),
    }
  }
  function place(end: Point, area?: Rect) {
    const child = frame.current
    if (!child || note) return
    const point = area ? { x: Math.round(area.x + area.width / 2), y: Math.round(area.y + area.height / 2) } : end
    setNote({ point, app, width: child.clientWidth, height: child.clientHeight, area })
    setHover(undefined)
    setCursor(undefined)
    locate(point, true)
  }
  async function send() {
    if (!note || sending || !text.trim()) return
    setSending(true)
    setError('')
    try {
      await onSend(text.trim() + '\n\n' + commentContext(note))
      onCancel()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Couldn’t send your comment. Try again.')
      setSending(false)
      requestAnimationFrame(() => input.current?.focus())
    }
  }
  const g = geometry
  const outline = note ? note.area || note.pick?.bounds : hover
  const marker = note?.point || cursor
  const left = (g?.x ?? 0) + (marker?.x ?? 0) * (g?.sx ?? 1)
  const top = (g?.y ?? 0) + (marker?.y ?? 0) * (g?.sy ?? 1)
  return (
    <div
      className={styles.layer}
      ref={root}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault()
          event.stopPropagation()
          if (!sending) onCancel()
        }
      }}
    >
      {g && (
        <>
          {!note && (
            <button
              type="button"
              ref={surface}
              className={styles.surface}
              style={{ left: g.x, top: g.y, width: g.width, height: g.height }}
              aria-label="Choose a point or drag to mark an area"
              onKeyDown={(event) => {
                const child = frame.current
                if (!child) return
                const width = child.clientWidth,
                  height = child.clientHeight
                const p = cursor || { x: Math.floor(width / 2), y: Math.floor(height / 2) }
                const delta = event.shiftKey ? 1 : 12
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  place(p)
                  return
                }
                if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
                event.preventDefault()
                const next = {
                  x: clamp(
                    p.x + delta * (Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft')),
                    width - 1,
                  ),
                  y: clamp(
                    p.y + delta * (Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp')),
                    height - 1,
                  ),
                }
                setCursor(next)
                locate(next, false)
              }}
              onPointerDown={(event) => {
                if (event.button !== 0 || !event.isPrimary) return
                event.currentTarget.setPointerCapture(event.pointerId)
                setCursor(undefined)
                drag.current = { start: at(event), id: event.pointerId }
              }}
              onPointerMove={(event) => {
                if (!event.isPrimary) return
                const p = at(event)
                setCursor(undefined)
                const area = drag.current && markedArea(drag.current.start, p)
                if (area) {
                  request.current = undefined
                  setHover(area)
                } else locate(p, false)
              }}
              onPointerLeave={() => {
                if (!drag.current) {
                  request.current = undefined
                  setHover(undefined)
                }
              }}
              onLostPointerCapture={() => {
                drag.current = undefined
              }}
              onPointerUp={(event) => {
                if (drag.current?.id !== event.pointerId) return
                const p = at(event),
                  area = markedArea(drag.current.start, p)
                drag.current = undefined
                place(p, area)
              }}
            />
          )}
          {outline && (
            <div
              aria-hidden
              className={styles.outline}
              style={{
                left: g.x + outline.x * g.sx,
                top: g.y + outline.y * g.sy,
                width: outline.width * g.sx,
                height: outline.height * g.sy,
              }}
            />
          )}
          {marker && <span className={styles.pin} aria-hidden style={{ left, top }} />}
          {!note ? (
            <p role="status" className={styles.tip}>
              Click to comment or drag to mark an area
            </p>
          ) : (
            <form
              ref={editor}
              className={styles.editor}
              aria-label="Preview comment"
              style={{
                left: 'clamp(10px, ' + (left + 14) + 'px, 100% - min(336px, 100% - 20px) - 10px)',
                top:
                  'clamp(10px, ' +
                  (top + height + 32 > g.hostHeight ? top - height - 18 : top + 16) +
                  'px, 100% - ' +
                  (height + 10) +
                  'px)',
              }}
              onSubmit={(event) => {
                event.preventDefault()
                void send()
              }}
            >
              <div className={styles.title}>
                <span className="min-w-0 flex-1 truncate" title={selectedLabel(note)}>
                  {selectedLabel(note)}
                </span>
                <button
                  type="button"
                  aria-label="Selection details"
                  aria-expanded={showDetails}
                  onClick={() => setShowDetails(!showDetails)}
                >
                  <Ellipsis />
                </button>
                <button type="button" aria-label="Cancel comment" onClick={onCancel} disabled={sending}>
                  <X />
                </button>
              </div>
              {showDetails && <p className={styles.details}>{commentContext(note)}</p>}
              <div className={styles.row}>
                <textarea
                  aria-label="Add a comment"
                  placeholder="Add a comment…"
                  ref={input}
                  value={text}
                  maxLength={4000}
                  rows={1}
                  disabled={sending}
                  onChange={(event) => {
                    setText(event.target.value)
                    setError('')
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      void send()
                    }
                  }}
                />
                <button type="submit" aria-label="Send comment" disabled={!text.trim() || sending}>
                  {sending ? <LoaderCircle className="motion-safe:animate-spin" /> : <ArrowUp />}
                </button>
              </div>
              {error && (
                <p className={styles.details} role="alert">
                  {error}
                </p>
              )}
            </form>
          )}
        </>
      )}
    </div>
  )
}
