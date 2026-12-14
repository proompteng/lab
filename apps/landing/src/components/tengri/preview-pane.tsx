'use client'

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

const initialWidth = 62
const minimumChatWidth = 350
const minimumAppWidth = 340

// Keep pointer updates local to the pane. Neither the chat transcript nor
// the running app needs to re-render on each move of the divider.
export function PreviewPane({
  id,
  visible,
  split,
  inert,
  children,
}: {
  id: string
  visible: boolean
  split: boolean
  inert: boolean
  children: ReactNode
}) {
  const pane = useRef<HTMLElement>(null)
  const [width, setWidth] = useState(initialWidth)
  const [available, setAvailable] = useState(0)
  const drag = useRef<number | null>(null)
  useLayoutEffect(() => {
    const parent = pane.current?.parentElement
    if (!split || !parent) return
    const measure = () => setAvailable(parent.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(parent)
    return () => {
      observer.disconnect()
      drag.current = null
    }
  }, [split])
  const min = available ? Math.max(25, Math.round((minimumAppWidth / available) * 100)) : 25
  const max = available ? Math.min(75, 100 - Math.round((minimumChatWidth / available) * 100)) : 75
  const clamp = (percent: number) => Math.max(min, Math.min(max, Math.round(percent)))
  const value = clamp(width)
  const update = (percent: number) => setWidth(clamp(percent))
  return (
    <>
      {split && (
        <div
          role="separator"
          tabIndex={0}
          aria-label="Resize preview"
          aria-orientation="vertical"
          aria-controls={id}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuenow={value}
          className="relative z-10 -mx-1.5 w-3 shrink-0 cursor-col-resize touch-none outline-none after:absolute after:inset-y-0 after:left-1/2 after:w-0.5 hover:after:bg-blue-400 focus-visible:after:bg-blue-400 active:after:bg-blue-400"
          onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary || drag.current !== null) return
            event.preventDefault()
            event.currentTarget.setPointerCapture(event.pointerId)
            drag.current = event.pointerId
          }}
          onPointerMove={(event) => {
            if (drag.current !== event.pointerId) return
            const bounds = event.currentTarget.parentElement?.getBoundingClientRect()
            if (bounds) update((100 * (bounds.right - event.clientX)) / bounds.width)
          }}
          onLostPointerCapture={() => {
            drag.current = null
          }}
          onDoubleClick={() => setWidth(initialWidth)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft') update(value + 5)
            else if (event.key === 'ArrowRight') update(value - 5)
            else if (event.key === 'Home') update(max)
            else if (event.key === 'End') update(min)
            else return
            event.preventDefault()
          }}
        />
      )}
      <section
        ref={pane}
        id={id}
        data-app-preview={visible}
        aria-label="App preview"
        tabIndex={-1}
        inert={inert || undefined}
        className={cn(
          '@container/preview relative min-h-0 min-w-0 flex-col bg-zinc-950',
          visible ? 'flex' : 'hidden',
          split ? 'shrink-0 border-l border-white/10' : 'w-full',
        )}
        style={split ? { width: value + '%' } : undefined}
      >
        {children}
      </section>
    </>
  )
}
