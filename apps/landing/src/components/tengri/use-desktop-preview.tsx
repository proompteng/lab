'use client'

import { useEffect, useRef, useState, type RefObject } from 'react'
import type { AppPreviewTarget } from '@/lib/tengri/app-preview'
import type { TengriPreviewSession } from '@/lib/tengri/types'
import { reportBrowserFailure } from '@/lib/observability/client'
import { runTengriAction, TengriRequestError } from './client'
import { safePreviewLaunchUrl, safePreviewSessionOrigin } from './preview-session'

const ACTIVITY_INTERVAL_MS = 30_000

export function useDesktopPreview({
  action,
  target,
  agentId,
  frame,
  previewGatewayOrigin,
  windowId,
}: {
  agentId: string
  frame: RefObject<HTMLIFrameElement | null>
  previewGatewayOrigin: string
  windowId: string
} & (
  | { action: 'editor-session' | 'browser-session'; target?: never }
  | { action: 'preview-session'; target: AppPreviewTarget }
)) {
  const [session, setSession] = useState<TengriPreviewSession | null>(null)
  const [error, setError] = useState('')
  const [connectionGeneration, setConnectionGeneration] = useState(0)
  useEffect(() => {
    if (error) reportBrowserFailure('preview.lease')
  }, [error])
  const [renewal, setRenewal] = useState<{ launchUrl: string; nonce: string } | null>(null)
  const renewalFrame = useRef<HTMLIFrameElement>(null)
  const retry = useRef(() => {})
  const recordActivity = useRef(() => {})
  const navigateWhenReady = useRef((navigate: () => void) => navigate())

  useEffect(() => {
    const controller = new AbortController()
    let disposed = false
    let current: TengriPreviewSession | null = null
    let issued: TengriPreviewSession | null = null
    let confirmed: TengriPreviewSession | null = null
    let pendingNonce: string | null = null
    let inFlight = false
    let failures = 0
    let timer: number | undefined
    let acknowledged = false
    let leaseId: string | null = null
    let issuedAt = 0
    let lastActivity = 0
    let queuedInteraction = false
    let pendingNavigation: (() => void) | null = null
    let expiresAtMs = 0
    let renewAtMs = 0
    let reconnect = false
    const revoke = (value: TengriPreviewSession) =>
      runTengriAction(
        {
          action: 'revoke-preview-session',
          agentId,
          sessionId: value.id,
          revocationToken: new URL(value.launchUrl).hash.slice(1),
        },
        { keepalive: true },
      ).catch(() => undefined)
    const schedule = (delay: number) => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        void start()
      }, delay)
    }
    const fail = (cause: unknown) => {
      if (disposed || controller.signal.aborted) return
      window.clearTimeout(timer)
      pendingNonce = null
      if (issued && issued !== confirmed) {
        void revoke(issued)
        issued = confirmed
      }
      setRenewal(null)
      const transient =
        cause instanceof TypeError ||
        (cause instanceof TengriRequestError && (cause.status === 408 || cause.status === 429 || cause.status >= 500))
      if (transient) {
        schedule(Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5)))
        if (failures < 3) return
      }
      pendingNavigation = null
      setError(cause instanceof Error ? cause.message : 'Workspace connection failed')
    }
    async function start({
      interaction = false,
      forceReconnect = false,
    }: {
      interaction?: boolean
      forceReconnect?: boolean
    } = {}) {
      if (disposed || inFlight || pendingNonce) return
      window.clearTimeout(timer)
      setError('')
      inFlight = true
      try {
        issuedAt = performance.now()
        const params = { agentId, windowId, renewal: acknowledged && !interaction && !queuedInteraction }
        if (!params.renewal) {
          queuedInteraction = false
          lastActivity = issuedAt
        }
        const value = await runTengriAction<TengriPreviewSession>(
          action === 'preview-session'
            ? { action, ...params, port: target.port, path: target.path, fragment: target.fragment }
            : { action, ...params },
          controller.signal,
        )
        issued = value
        if (disposed) {
          void revoke(value)
          return
        }
        const launchUrl = safePreviewLaunchUrl(value.launchUrl, previewGatewayOrigin)
        const previewOrigin = safePreviewSessionOrigin(value.previewOrigin, value.id)
        if (
          !launchUrl ||
          !previewOrigin ||
          (current && (current.id !== value.id || current.previewOrigin !== previewOrigin))
        )
          throw new Error('Tengri returned an invalid workspace session')
        if (!current || !acknowledged) {
          current = { ...value, launchUrl, previewOrigin }
          setSession(current)
        } else {
          reconnect = forceReconnect
          pendingNonce = crypto.randomUUID()
          const url = new URL(launchUrl)
          url.searchParams.set('__tengri_renew', pendingNonce)
          setRenewal({ launchUrl: url.href, nonce: pendingNonce })
        }
        timer = window.setTimeout(() => fail(new TypeError('Workspace authorization renewal timed out')), 30_000)
      } catch (cause) {
        fail(cause)
      } finally {
        inFlight = false
      }
    }
    const receive = (event: MessageEvent<unknown>) => {
      if (!current || event.origin !== current.previewOrigin || typeof event.data !== 'object' || event.data === null)
        return
      const message = event.data
      if (
        !('channel' in message) ||
        message.channel !== 'tengri-preview-lease-v1' ||
        !('sessionId' in message) ||
        message.sessionId !== current.id ||
        !('nonce' in message) ||
        (pendingNonce
          ? event.source !== renewalFrame.current?.contentWindow || message.nonce !== pendingNonce
          : acknowledged || event.source !== frame.current?.contentWindow || message.nonce !== '')
      )
        return
      if (!('type' in message)) return
      if (message.type === 'error') {
        fail(new Error('Workspace authorization was rejected'))
        return
      }
      if (
        message.type !== 'renewed' ||
        !('expiresInMs' in message) ||
        typeof message.expiresInMs !== 'number' ||
        !Number.isFinite(message.expiresInMs) ||
        message.expiresInMs <= 0 ||
        message.expiresInMs > 30 * 60_000 ||
        !('leaseId' in message) ||
        typeof message.leaseId !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(message.leaseId)
      )
        return
      const remaining = message.expiresInMs - (performance.now() - issuedAt)
      if (remaining <= 0) return
      const now = Date.now()
      const renewalDelay = Math.max(1000, remaining / 2)
      expiresAtMs = now + remaining
      renewAtMs = now + renewalDelay
      // An explicit navigation already replaces the frame.
      if (acknowledged && !pendingNavigation && (reconnect || leaseId !== message.leaseId))
        setConnectionGeneration((value) => value + 1)
      leaseId = message.leaseId
      reconnect = false
      pendingNonce = null
      acknowledged = true
      confirmed = issued
      failures = 0
      setError('')
      setRenewal(null)
      if (queuedInteraction) void start({ interaction: true })
      else {
        schedule(renewalDelay)
        const navigate = pendingNavigation
        pendingNavigation = null
        navigate?.()
      }
    }
    const catchUp = () => {
      if (disposed || !acknowledged || inFlight || pendingNonce || expiresAtMs === 0) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const now = Date.now()
      if (now >= expiresAtMs) {
        failures = 0
        void start({ forceReconnect: true })
      } else if (now >= renewAtMs) {
        void start()
      }
    }
    retry.current = () => {
      failures = 0
      void start({ interaction: true, forceReconnect: true })
    }
    navigateWhenReady.current = (navigate) => {
      if (disposed) return
      // The previous cookie can expire before the hidden frame installs the new one.
      // Keep the live app visible and open only the last requested address.
      if (inFlight || pendingNonce || failures) pendingNavigation = navigate
      else navigate()
    }
    recordActivity.current = () => {
      if (action !== 'preview-session' || !acknowledged || performance.now() - lastActivity < ACTIVITY_INTERVAL_MS)
        return
      // Never race a passive rotation. Coalesce input while it is in flight
      // and send it once the gateway acknowledges the new lease.
      if (inFlight || pendingNonce) {
        queuedInteraction = true
        return
      }
      // Reauthorize as an interaction using the hidden frame. Preserve the live app.
      void start({ interaction: true })
    }
    setSession(null)
    setRenewal(null)
    setConnectionGeneration(0)
    setError('')
    window.addEventListener('message', receive)
    document.addEventListener('visibilitychange', catchUp)
    window.addEventListener('pageshow', catchUp)
    window.addEventListener('online', catchUp)
    void start()
    return () => {
      disposed = true
      pendingNavigation = null
      controller.abort()
      window.clearTimeout(timer)
      window.removeEventListener('message', receive)
      document.removeEventListener('visibilitychange', catchUp)
      window.removeEventListener('pageshow', catchUp)
      window.removeEventListener('online', catchUp)
      if (issued) void revoke(issued)
      if (confirmed && confirmed !== issued) void revoke(confirmed)
    }
  }, [action, agentId, frame, previewGatewayOrigin, target, windowId])

  return {
    session,
    error,
    retry: () => retry.current(),
    recordActivity: () => recordActivity.current(),
    navigateWhenReady: (navigate: () => void) => navigateWhenReady.current(navigate),
    connectionGeneration,
    renewalFrame: renewal ? (
      <iframe
        key={renewal.nonce}
        ref={renewalFrame}
        src={renewal.launchUrl}
        title="Renew workspace connection"
        hidden
        aria-hidden="true"
        tabIndex={-1}
        sandbox="allow-scripts allow-same-origin"
        referrerPolicy="no-referrer"
      />
    ) : null,
  }
}
