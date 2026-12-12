'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { appAddress, type AppPreviewTarget } from '@/lib/tengri/app-preview'

type PreviewMode = 'closed' | 'chat' | 'split' | 'expanded'

export function useAppPreview() {
  const [mode, setMode] = useState<PreviewMode>('closed')
  const [target, setTarget] = useState<AppPreviewTarget | null>(null)
  const [compact, setCompact] = useState(false)
  const [revision, setRevision] = useState(0)
  const lastEvent = useRef({ sequence: 0, itemId: '' })
  const visible = mode === 'split' || mode === 'expanded'
  const expanded = mode === 'expanded'
  const split = visible && !compact && !expanded

  const change = useCallback((next: AppPreviewTarget) => {
    setTarget(next)
    setRevision((value) => value + 1)
  }, [])
  const open = useCallback(
    (next: AppPreviewTarget) => {
      if (!target || appAddress(next) !== appAddress(target)) change(next)
      setMode((previous) => (previous === 'expanded' ? previous : 'split'))
    },
    [target, change],
  )
  // A stream reconnect can replay a completed tool call after the user hid
  // the pane. Only a new call should bring it back.
  const announce = useCallback(
    (next: AppPreviewTarget, sequence: number, itemId: string) => {
      if (sequence <= lastEvent.current.sequence || (itemId && itemId === lastEvent.current.itemId)) return
      lastEvent.current = { sequence, itemId }
      open(next)
    },
    [open],
  )
  function reset() {
    setMode('closed')
    setTarget(null)
    lastEvent.current = { sequence: 0, itemId: '' }
  }

  useEffect(() => {
    if (compact && expanded) setMode('split')
  }, [compact, expanded])

  return {
    target,
    mode,
    setMode,
    visible,
    expanded,
    compact,
    setCompact,
    split,
    revision,
    change,
    reset,
    announce,
    open,
  }
}
