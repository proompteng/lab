'use client'

import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

export function WindowControls({
  active,
  maximized = false,
  onClose,
  onMinimize,
  onToggleMaximize,
  title,
}: {
  active: boolean
  maximized?: boolean
  onClose?: () => void
  onMinimize?: () => void
  onToggleMaximize?: () => void
  title: string
}) {
  return (
    <div
      role="group"
      aria-label="Window controls"
      className="tengri-window-controls pointer-events-auto relative z-30 flex translate-x-px items-center"
      data-active={active}
    >
      <WindowControlButton kind="close" label={`Close ${title}`} onClick={onClose}>
        <path d="M4.5 4.5l5 5m0-5-5 5" />
      </WindowControlButton>
      <WindowControlButton kind="minimize" label={`Minimize ${title}`} onClick={onMinimize}>
        <path d="M3.75 7h6.5" />
      </WindowControlButton>
      <WindowControlButton
        kind="maximize"
        label={`${maximized ? 'Restore' : 'Maximize'} ${title}`}
        onClick={onToggleMaximize}
      >
        <path
          fill="currentColor"
          stroke="none"
          d={
            maximized
              ? 'M6.25 2.75v3.5h-3.5zM7.75 11.25v-3.5h3.5z'
              : 'M4 9V4.75Q4 4 4.75 4H9zM10 5v4.25q0 .75-.75.75H5z'
          }
        />
      </WindowControlButton>
    </div>
  )
}

// The lights sit 23px apart inside non-overlapping 24px buttons.
const lightPosition = {
  close: 'translate-x-0.5',
  minimize: 'translate-x-px',
  maximize: '',
}

function WindowControlButton({
  children,
  kind,
  label,
  onClick,
}: {
  children: ReactNode
  kind: keyof typeof lightPosition
  label: string
  onClick: (() => void) | undefined
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={!onClick}
      data-control={kind}
      className="grid size-6 shrink-0 cursor-default place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-white/70"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={onClick}
    >
      <span aria-hidden="true" className={cn('size-3.5 rounded-full', lightPosition[kind])}>
        {onClick ? (
          <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round">
            {children}
          </svg>
        ) : null}
      </span>
    </button>
  )
}
