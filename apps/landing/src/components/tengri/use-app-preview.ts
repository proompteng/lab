'use client'

import { useCallback, useEffect, useEffectEvent, useRef, useState, type RefObject } from 'react'
import { appPreviewPath, appPreviewPort, type AppPreviewTarget } from '@/lib/tengri/app-preview'
import { runTengriAction } from './client'
import type { WorkspaceTab } from './workspace-tools-model'

type PreviewMode = 'closed' | 'chat' | 'split' | 'expanded'

export function useAppPreview() {
  const [tab, setTab] = useState<WorkspaceTab>('start')
  const [mode, setMode] = useState<PreviewMode>('closed')
  const [target, setTarget] = useState<AppPreviewTarget | null>(null)
  const [compact, setCompact] = useState(false)
  const [revision, setRevision] = useState(0)
  const lastEvent = useRef({ sequence: 0, itemId: '' })
  const visible = mode === 'split' || mode === 'expanded'
  const expanded = mode === 'expanded'
  const split = visible && !compact && !expanded

  const change = useCallback((next: AppPreviewTarget) => {
    setTab('app')
    setTarget(next)
    setRevision((value) => value + 1)
  }, [])
  const open = useCallback(
    (next: AppPreviewTarget) => {
      if (!target || target.port !== next.port || target.path !== next.path || target.fragment !== next.fragment)
        change(next)
      else if (target.registration !== next.registration) setTarget(next)
      setTab('app')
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
    setTab('start')
    setMode('closed')
    setTarget(null)
    lastEvent.current = { sequence: 0, itemId: '' }
  }

  useEffect(() => {
    if (compact && expanded) setMode('split')
  }, [compact, expanded])

  return {
    tab,
    setTab,
    clear: () => setTarget(null),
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

type DiscoveryProps = {
  active: boolean
  agentId: string
  registrationId: string
  launch?: string
  preview: ReturnType<typeof useAppPreview>
  address: RefObject<HTMLInputElement | null>
}

// Keep app discovery independent from the signed preview lease. Do not start
// an iframe (or interrupt typing) until the guest confirms a single HTML app.
export function useAppDiscovery({ active, agentId, registrationId, launch, preview, address }: DiscoveryProps) {
  const [apps, setApps] = useState<AppPreviewTarget[]>([])
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [request, setRequest] = useState(0)
  const dismissed = useRef(false)
  const seen = useRef({ launch: '', request: 0 })
  const ready = useEffectEvent((found: AppPreviewTarget[]) => {
    if (preview.target || preview.tab !== 'start' || preview.mode === 'chat' || dismissed.current) return
    setApps(found)
    if (address.current?.value) return
    if (found.length === 1) preview.open(found[0])
    else if (found.length > 1) preview.setMode('split')
  })

  useEffect(() => {
    seen.current = { launch: '', request: 0 }
    dismissed.current = false
    setApps([])
    setError('')
    setRequest(0)
  }, [registrationId, agentId])

  const enabled = active && !preview.target && preview.tab === 'start' && preview.mode !== 'chat'
  useEffect(() => {
    if (!enabled) return
    const manual = request > seen.current.request
    const starting = Boolean(launch && seen.current.launch !== launch)
    if (starting) dismissed.current = false
    if (dismissed.current || (!manual && !registrationId)) return
    const controller = new AbortController()
    let timer: number
    const check = async (attempt: number) => {
      setPending(true)
      setError('')
      try {
        const result = await discover(agentId, registrationId, manual || starting, controller.signal)
        if (controller.signal.aborted) return
        if (starting && result.length === 0 && attempt < 3) {
          timer = window.setTimeout(() => void check(attempt + 1), 800 * 2 ** attempt)
          return
        }
        seen.current = { launch: launch || seen.current.launch, request }
        setPending(false)
        ready(result)
      } catch {
        if (controller.signal.aborted) return
        setPending(false)
        setError('Couldn’t check for running apps.')
      }
    }
    timer = window.setTimeout(() => void check(0), starting ? 450 : 0)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      setPending(false)
    }
  }, [agentId, registrationId, launch, enabled, request])
  return {
    registrationId,
    apps,
    error,
    pending,
    search() {
      dismissed.current = false
      setRequest((value) => value + 1)
    },
    dismiss() {
      dismissed.current = true
    },
    async registered(port: number, signal: AbortSignal) {
      if (!registrationId) return
      const targets = await discover(agentId, registrationId, false, signal)
      return targets.find((target) => target.port === port)
    },
  }
}

async function discover(agentId: string, registrationId: string, includeDevServers: boolean, signal: AbortSignal) {
  const result = await runTengriAction<{ ports: number[]; snapshot: string; path?: string }>(
    {
      action: 'find-preview-apps',
      agentId,
      registrationId: registrationId || undefined,
      includeDevServers,
    },
    signal,
  )
  const livePath = result.path || '/'
  if (
    livePath.length > 4096 ||
    livePath.includes('?') ||
    !appPreviewPath(livePath) ||
    livePath.startsWith('/.tengri-previews/')
  )
    return []
  const path =
    result.ports.length === 1 && /^[0-9a-f]{64}$/.test(result.snapshot)
      ? '/.tengri-previews/' + result.snapshot + '.html'
      : livePath
  return result.ports.filter(appPreviewPort).map((port) => ({ port, path, fragment: '' }))
}
