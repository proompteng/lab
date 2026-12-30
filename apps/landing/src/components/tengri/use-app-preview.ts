'use client'

import { useCallback, useEffect, useEffectEvent, useRef, useState, type RefObject } from 'react'
import { appPreviewPath, appPreviewPort, type AppPreviewTarget } from '@/lib/tengri/app-preview'
import { runTengriAction } from './client'
import type { WorkspaceTab } from './workspace-tools-model'
import { useReviewTabs } from './review/navigation'
import type { PullRequest } from '@/lib/tengri/review-target'

type PreviewMode = 'closed' | 'chat' | 'split' | 'expanded'

export function useAppPreview() {
  const [tab, setTab] = useState<WorkspaceTab>('start')
  const [mode, setMode] = useState<PreviewMode>('closed')
  const reviews = useReviewTabs()
  const openReview = useCallback(
    (pr?: PullRequest) => {
      reviews.open(pr)
      setTab('review')
      setMode((current) => (current === 'expanded' ? 'expanded' : 'split'))
    },
    [reviews.open],
  )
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
    (next: AppPreviewTarget, navigate = true) => {
      if (
        navigate ||
        !target ||
        target.port !== next.port ||
        target.path !== next.path ||
        target.fragment !== next.fragment
      )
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
      open(next, Boolean(next.navigate))
    },
    [open],
  )
  function reset() {
    reviews.clear()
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
    reviews,
    openReview,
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
  threadId: string
  registrationId: string
  launch?: string
  command?: string
  suggested: AppPreviewTarget[]
  preview: ReturnType<typeof useAppPreview>
  address: RefObject<HTMLInputElement | null>
  appAddress: RefObject<HTMLInputElement | null>
}

// Keep app discovery independent from the signed preview lease. A fresh
// launch checks the workspace even if a different app is already showing.
// Ordinary thread restores only consult their own signed-in registration.
export function useAppDiscovery({
  active,
  agentId,
  threadId,
  registrationId,
  launch,
  command,
  suggested,
  preview,
  address,
  appAddress,
}: DiscoveryProps) {
  const [apps, setApps] = useState<AppPreviewTarget[]>([])
  const [recent, setRecent] = useState<AppPreviewTarget[]>([])
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [request, setRequest] = useState(0)
  const dismissed = useRef(false)
  const seen = useRef({ launch: '', command: '', request: 0 })
  const choices = new Map<number, AppPreviewTarget>()
  for (const target of [...apps, ...suggested, ...recent]) choices.set(target.port, target)
  if (preview.target) choices.set(preview.target.port, preview.target)
  const remember = useCallback((target: AppPreviewTarget) => {
    // Avoid retaining credentials or an in-app URL supplied by the iframe.
    const safe = target.path.includes('?') || target.fragment ? { ...target, path: '/', fragment: '' } : target
    setRecent((previous) => [...previous.filter((app) => app.port !== safe.port), safe])
  }, [])

  const hasNewApp = useEffectEvent((found: AppPreviewTarget[]) => found.some((app) => !choices.has(app.port)))
  const ready = useEffectEvent((found: AppPreviewTarget[], explicit: boolean, port?: number) => {
    if (dismissed.current) return
    setApps(found)
    if (address.current?.value || (appAddress.current && document.activeElement === appAddress.current)) return
    if (explicit) {
      if (found.length === 1) preview.open(found[0])
      return
    }
    if (preview.mode === 'chat') return
    if (port) {
      if (!preview.visible || preview.tab !== 'app' || preview.target?.port !== port) return
      // Leave ambiguous launches in the switcher. A restart must never
      // select a previously known app just because its port differs.
      const fresh = found.filter((app) => !choices.has(app.port))
      if (fresh.length === 1) preview.open(fresh[0])
      return
    }
    if (preview.target || preview.tab !== 'start') return
    if (found.length === 1) preview.open(found[0])
    else if (found.length > 1) preview.setMode('split')
  })

  useEffect(() => {
    seen.current = { launch: '', command: '', request: 0 }
    dismissed.current = false
    setApps([])
    setRecent([])
    setError('')
    setRequest(0)
  }, [threadId, agentId])

  const empty = !preview.target && preview.tab === 'start' && preview.mode !== 'chat'
  const port = preview.target?.port
  const revision = preview.revision
  useEffect(() => {
    if (!active) return
    const manual = request > seen.current.request
    const explicit = Boolean(command && seen.current.command !== command)
    const starting = Boolean(launch && seen.current.launch !== launch)
    if (explicit || starting) dismissed.current = false
    if (dismissed.current || (!starting && !explicit && (!empty || (!manual && !registrationId)))) return
    const controller = new AbortController()
    let timer: number
    const check = async (attempt: number) => {
      setPending(true)
      setError('')
      try {
        // Skip the old app's registration on launch. Otherwise the first
        // healthy app would win every subsequent dev-server lookup.
        const key = explicit ? threadId : starting ? '' : registrationId
        const result = await discover(agentId, key, !explicit && (manual || starting), controller.signal)
        if (controller.signal.aborted || dismissed.current) return
        if (starting && (port ? !hasNewApp(result) : !result.length) && attempt < 4) {
          timer = window.setTimeout(() => void check(attempt + 1), 650 * 2 ** attempt)
          return
        }
        // Losing focus cancels a request and any retry timer. Only consume a
        // launch once discovery finishes, so refocusing can resume the check.
        seen.current = { launch: launch || seen.current.launch, command: command || seen.current.command, request }
        setPending(false)
        ready(result, explicit, port)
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
  }, [active, agentId, threadId, registrationId, launch, command, empty, port, revision, request])
  return {
    registrationId,
    apps,
    choices: Array.from(choices.values()),
    remember,
    error,
    pending,
    search() {
      dismissed.current = false
      setRequest((value) => value + 1)
    },
    dismiss() {
      dismissed.current = true
      seen.current = { launch: launch || seen.current.launch, command: command || seen.current.command, request }
      setPending(false)
    },
    async registered(port: number, signal: AbortSignal) {
      if (!registrationId) return
      const targets = await discover(agentId, registrationId, false, signal)
      return targets.find((target) => target.port === port)
    },
  }
}

export async function discover(
  agentId: string,
  registrationId: string,
  includeDevServers: boolean,
  signal: AbortSignal,
) {
  const result = await runTengriAction<{ ports: number[]; snapshot: string; path?: string; registrationId?: string }>(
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
  return result.ports.filter(appPreviewPort).map((port) => {
    const saved = result.registrationId
    const registration =
      saved && /^[a-f0-9]{64}-[0-9]{4,5}$/.test(saved) && saved.endsWith('-' + port)
        ? saved
        : includeDevServers
          ? ''
          : registrationId
    return { port, path, fragment: '', registration }
  })
}
