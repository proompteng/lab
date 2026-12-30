'use client'

import { AppPublishing } from './app-publishing'

import { Tooltip, TooltipContent, TooltipTrigger } from '@proompteng/design/ui'
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  LoaderCircle,
  MessageSquarePlus,
  Monitor,
  MousePointer2,
  PanelsTopLeft,
  RefreshCw,
  Smartphone,
  Tablet,
  Unplug,
  X,
  type LucideIcon,
} from 'lucide-react'
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { appAddress, isSavedPreview, parseAppAddress, type AppPreviewTarget } from '@/lib/tengri/app-preview'
import { cn } from '@/lib/utils'
import { useDesktopPreview } from './use-desktop-preview'
import { PreviewComments } from './preview-comments'
import { validSelector } from './preview-feedback'
import { workspaceDestination } from './workspace-tools-model'
import styles from './app-preview.module.css'

const devices = [
  { label: 'Desktop', width: 1280, height: 800, Icon: Monitor },
  { label: 'Tablet', width: 768, height: 1024, Icon: Tablet },
  { label: 'Phone', width: 390, height: 844, Icon: Smartphone },
] as const
type Device = (typeof devices)[number]

export type PreviewElement = { selector: string; port: number; width: number }

export function describeElement({ selector, port, width }: PreviewElement) {
  return 'Selected `' + selector + '` in the preview on localhost:' + port + ' at ' + width + 'px wide.'
}

export function PreviewAttachment({ element, onRemove }: { element: PreviewElement; onRemove: () => void }) {
  const tag = element.selector.split(' > ').at(-1)?.split(':')[0] ?? ''
  const name = /^h[1-6]$/.test(tag) ? 'Heading ' + tag[1] : '<' + tag + '>'
  return (
    <div className="mb-2 flex max-w-full items-start gap-1 text-label-12 text-blue-200">
      <details className="group min-w-0 rounded-lg bg-blue-400/10 ring-1 ring-inset ring-blue-400/20">
        <summary
          className="flex min-h-7 cursor-default list-none items-center gap-1.5 rounded-lg px-2.5 hover:bg-blue-400/10 focus-visible:outline-2 focus-visible:outline-blue-400 [@media(pointer:coarse)]:min-h-10"
          title="Review selected element"
        >
          <MousePointer2 className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">{name}</span>
          <span className="shrink-0 text-blue-200/75">· {element.width}px</span>
          <ChevronDown className="size-3 shrink-0 group-open:rotate-180 motion-safe:transition-transform" aria-hidden />
        </summary>
        <p className="px-2.5 pb-2 text-copy-12 wrap-anywhere text-zinc-300">{describeElement(element)}</p>
      </details>
      <button
        type="button"
        aria-label="Remove selected element"
        className="grid size-7 shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-white/10 hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400 motion-safe:active:scale-95 [@media(pointer:coarse)]:size-10"
        onClick={onRemove}
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </div>
  )
}

type PreviewProps = {
  discovery: ReturnType<typeof import('./use-app-preview').useAppDiscovery>
  agentId: string
  addressRef: RefObject<HTMLInputElement | null>
  previewGatewayOrigin: string
  target: AppPreviewTarget
  visible: boolean
  onChange: (target: AppPreviewTarget) => void
  onBrowse: (url: string) => void
  onClose: () => void
  onSelect: (element: PreviewElement) => void
  onComment: (text: string) => Promise<void>
  onFocus: () => void
}

export function AppPreviewLink({
  target,
  onOpen,
}: {
  target: AppPreviewTarget
  onOpen: (target: AppPreviewTarget) => void
}) {
  const address = appAddress(target)
  return (
    <button
      type="button"
      title={address}
      onClick={() => onOpen(target)}
      className="group inline-flex min-h-9 max-w-full items-center gap-2.5 rounded-xl border border-white/10 bg-white/[.035] px-3 py-2 text-label-12 text-zinc-300 transition-[background-color,scale] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-white/[.07] focus-visible:outline-2 focus-visible:outline-blue-400 motion-safe:active:scale-[0.98] [@media(pointer:coarse)]:min-h-11"
    >
      <PanelsTopLeft className="size-4 shrink-0" aria-hidden />
      <span>Preview</span>
      <span className="min-w-0 truncate text-zinc-400">{address}</span>
      <ArrowRight className="size-3.5 shrink-0 text-zinc-500 group-hover:text-zinc-200" aria-hidden />
    </button>
  )
}

function Toolbar({ children }: { children: ReactNode }) {
  return (
    <Tooltip disableHoverablePopup>
      {({ payload }) => (
        <>
          <div className={styles.toolbar}>{children}</div>
          <TooltipContent
            role="tooltip"
            side="bottom"
            sideOffset={8}
            className="pointer-events-none bg-zinc-800 text-white shadow-lg [&>div]:bg-zinc-800 data-[instant]:animate-none motion-reduce:animate-none [@media(hover:none)]:hidden"
          >
            {typeof payload === 'string' ? payload : null}
          </TooltipContent>
        </>
      )}
    </Tooltip>
  )
}

function Control({
  icon: Icon,
  label,
  caption,
  hint = label,
  pressed,
  disabled,
  onClick,
  className,
}: {
  icon: LucideIcon
  label: string
  caption?: string
  hint?: string
  pressed?: boolean
  disabled?: boolean
  onClick: () => void
  className?: string
}) {
  return (
    <TooltipTrigger
      payload={hint}
      delay={380}
      disabled={disabled}
      render={<button type="button" disabled={disabled} />}
      className={cn(styles.control, className)}
      aria-label={label}
      aria-description={hint === label ? undefined : hint}
      aria-pressed={pressed}
      onClick={onClick}
    >
      <Icon aria-hidden />
      {caption && <span aria-hidden>{caption}</span>}
    </TooltipTrigger>
  )
}

function AddressForm({
  port,
  choices,
  value,
  onBrowse,
  onSubmit,
  inputRef,
  ready,
  onReload,
}: {
  port: number
  choices: AppPreviewTarget[]
  value: string
  onSubmit: (target: AppPreviewTarget) => void
  inputRef: RefObject<HTMLInputElement | null>
  ready: boolean
  onBrowse: (url: string) => void
  onReload: () => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const [invalid, setInvalid] = useState(false)
  const messageId = useId()
  function reset() {
    setDraft(null)
    setInvalid(false)
  }
  return (
    <form
      className={styles.address}
      aria-label="Open an app or website"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) reset()
      }}
      onSubmit={(event) => {
        event.preventDefault()
        const destination = workspaceDestination(draft ?? value)
        if (destination.kind !== 'app' && destination.kind !== 'browser') {
          setInvalid(true)
          return
        }
        reset()
        if (destination.kind === 'browser') onBrowse(destination.url)
        else onSubmit(destination.target)
      }}
    >
      {choices.length > 1 ? (
        <label title="Switch app" className={cn(styles.control, styles.switcher)}>
          <ChevronDown aria-hidden />
          <select
            aria-label="Switch app"
            className="absolute inset-0 w-full cursor-default opacity-0"
            value={port}
            onChange={(event) => {
              const app = choices.find((entry) => entry.port === Number(event.target.value))
              reset()
              if (app) onSubmit(app)
            }}
          >
            {choices.map((app) => (
              <option key={app.port} value={app.port}>
                localhost:{app.port}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <span
          aria-hidden
          className={cn(
            'ml-3 size-1.5 shrink-0 rounded-full',
            draft !== null ? 'bg-blue-400' : ready ? 'bg-emerald-400' : 'bg-zinc-500',
          )}
        />
      )}
      <input
        ref={inputRef}
        type="text"
        spellCheck={false}
        autoComplete="off"
        data-1p-ignore
        data-lpignore="true"
        data-bwignore
        autoCapitalize="off"
        enterKeyHint="go"
        aria-label="App address"
        aria-invalid={invalid}
        aria-describedby={invalid ? messageId : undefined}
        placeholder="localhost:5173"
        className="text-label-12 text-zinc-200 placeholder:text-zinc-500"
        value={draft ?? value}
        onFocus={(event) => event.currentTarget.select()}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            reset()
            event.currentTarget.blur()
          }
        }}
        onChange={(event) => {
          setInvalid(false)
          setDraft(event.target.value)
        }}
      />
      {draft === null ? (
        <Control label="Reload preview" icon={RefreshCw} disabled={!ready} onClick={onReload} />
      ) : (
        <button
          type="submit"
          onMouseDown={(event) => event.preventDefault()}
          className={styles.control}
          data-selected="true"
          aria-label="Open app"
        >
          <ArrowRight aria-hidden />
        </button>
      )}
      {invalid && (
        <p role="alert" id={messageId} className={cn(styles.error, 'text-left text-copy-12 text-red-200')}>
          Enter a workspace port like 5173 or a web address. System ports are reserved.
        </p>
      )}
    </form>
  )
}

function DevicePicker({ device, onChange }: { device: Device | null; onChange: (device: Device | null) => void }) {
  const ActiveIcon = device?.Icon ?? Monitor
  return (
    <>
      <div role="group" aria-label="Preview size" className={styles.sizes}>
        {devices.map((item) => (
          <Control
            key={item.label}
            label={item.label}
            icon={item.Icon}
            pressed={item === device}
            hint={item === device ? 'Fit to pane' : item.label + ' · ' + item.width + ' × ' + item.height}
            onClick={() => onChange(item === device ? null : item)}
          />
        ))}
      </div>
      <label className={cn(styles.control, styles.sizeMenu)} data-selected={Boolean(device)} title="Preview size">
        <ActiveIcon aria-hidden />
        <select
          aria-label="Preview size"
          className="absolute inset-0 w-full cursor-default opacity-0"
          value={device?.label ?? ''}
          onChange={(event) => onChange(devices.find((item) => item.label === event.target.value) ?? null)}
        >
          <option value="">Fit to pane</option>
          {devices.map(({ label, width, height }) => (
            <option key={label} value={label}>
              {label} · {width} × {height}
            </option>
          ))}
        </select>
      </label>
    </>
  )
}

export function AppPreview({
  discovery,
  agentId,
  addressRef,
  previewGatewayOrigin,
  target,
  visible,
  onChange,
  onBrowse,
  onClose,
  onSelect,
  onComment,
  onFocus,
}: PreviewProps) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [windowId] = useState(() => crypto.randomUUID())
  // A new address gets its own keyed pane. Preparing a build for the
  // current app must leave its in-page state and lease intact.
  const [initial] = useState(target)
  const preview = useDesktopPreview({
    action: 'preview-session',
    agentId,
    frame,
    previewGatewayOrigin,
    target: initial,
    windowId,
  })
  const { session, connectionGeneration } = preview
  const [current, setCurrent] = useState(target)
  const [device, setDevice] = useState<Device | null>(null)
  const [inspect, setInspect] = useState('')
  const [commenting, setCommenting] = useState(false)
  const [missingAsset, setMissingAsset] = useState(false)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'unavailable' | 'timeout'>('loading')
  const [history, setHistory] = useState({ back: false, forward: false })
  const [navigation, setNavigation] = useState<{ id: number; destination: string } | null>(null)
  const ready = phase === 'ready' && !preview.error

  const { remember } = discovery
  useEffect(() => {
    if (ready) remember(target)
  }, [ready, remember, target])

  const saved = isSavedPreview(current.path)
  const [recheck, setRecheck] = useState(0)
  const [checking, setChecking] = useState(false)
  const [unreachable, setUnreachable] = useState(false)
  const restore = useEffectEvent(async (signal: AbortSignal) => {
    setChecking(true)
    setUnreachable(false)
    try {
      const found = await discovery.registered(current.port, signal)
      if (signal.aborted) return
      if (found && saved !== isSavedPreview(found.path)) onChange(found)
      else setUnreachable(true)
    } catch {
      if (!signal.aborted) setUnreachable(true)
    } finally {
      if (!signal.aborted) setChecking(false)
    }
  })
  useEffect(() => {
    if (!visible || !(saved ? recheck > 0 : phase === 'unavailable')) return
    const controller = new AbortController()
    void restore(controller.signal)
    return () => controller.abort()
  }, [visible, phase, saved, recheck])

  // A dev server can be briefly unavailable during a rebuild. Retry only
  // when the gateway confirms that the app is offline, never on slow loads.
  const retries = useRef(0)
  const retryApp = useEffectEvent(() => navigate(current))
  useEffect(() => {
    if (phase === 'ready') retries.current = 0
    if (!visible || saved || preview.error || phase !== 'unavailable' || retries.current >= 3) return
    const timer = window.setTimeout(
      () => {
        retries.current++
        retryApp()
      },
      1_500 * 2 ** retries.current,
    )
    return () => window.clearTimeout(timer)
  }, [visible, phase, saved, preview.error])

  function traverse(step: -1 | 1) {
    if (!session || !ready) return
    frame.current?.contentWindow?.postMessage(
      { channel: 'tengri-preview-v1', sessionId: session.id, type: 'traverse', step },
      session.previewOrigin,
    )
  }
  function navigate(next: AppPreviewTarget) {
    if (next.port !== target.port || !session || preview.error || phase === 'loading') {
      onChange(next)
      return
    }
    preview.navigateWhenReady(() => {
      setCurrent(next)
      setNavigation((last) => ({ id: (last?.id ?? 0) + 1, destination: next.path + next.fragment }))
    })
  }

  // Keep client-side routing separate from the iframe's src. A pushState
  // notification should update the address without navigating a second time.
  const reconnect = useEffectEvent(() => {
    setNavigation((last) => ({ id: (last?.id ?? 0) + 1, destination: current.path + current.fragment }))
  })
  useLayoutEffect(() => {
    if (connectionGeneration) reconnect()
  }, [connectionGeneration])
  useLayoutEffect(() => {
    setPhase('loading')
    setMissingAsset(false)
    setInspect('')
    setCommenting(false)
  }, [session, navigation])
  useEffect(() => {
    if (!session || phase !== 'loading') return
    const timer = window.setTimeout(() => setPhase('timeout'), 15_000)
    return () => window.clearTimeout(timer)
  }, [session, phase, navigation])

  useEffect(() => {
    if (!session || !inspect) return
    if (!visible || !ready) {
      setInspect('')
      return
    }
    // Only contact the app after its bridge is ready. The iframe starts on
    // the desktop origin and visits the gateway before loading the app.
    const app = frame.current?.contentWindow
    const select = (nonce: string) =>
      app?.postMessage(
        { channel: 'tengri-preview-v1', sessionId: session.id, type: 'inspect', nonce },
        session.previewOrigin,
      )
    select(inspect)
    const cancel = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setInspect('')
      }
    }
    window.addEventListener('keydown', cancel)
    return () => {
      window.removeEventListener('keydown', cancel)
      select('')
    }
  }, [session, ready, visible, inspect])

  const receive = useEffectEvent((event: MessageEvent<unknown>) => {
    if (!session || event.source !== frame.current?.contentWindow || event.origin !== session.previewOrigin) return
    const msg = event.data
    if (
      !msg ||
      typeof msg !== 'object' ||
      !('channel' in msg) ||
      msg.channel !== 'tengri-preview-v1' ||
      !('sessionId' in msg) ||
      msg.sessionId !== session.id ||
      !('type' in msg)
    )
      return
    if (msg.type === 'unavailable') {
      setPhase('unavailable')
    } else if (msg.type === 'missing-asset') {
      setMissingAsset(true)
    } else if (msg.type === 'navigation' && 'url' in msg && typeof msg.url === 'string') {
      const url = URL.parse(msg.url)
      if (!url || url.origin !== session.previewOrigin || url.username || url.password) return
      const next = parseAppAddress(`${target.port}${url.pathname}${url.search}${url.hash}`)
      if (!next) return
      setPhase('ready')
      setHistory({
        back: 'canGoBack' in msg && msg.canGoBack === true,
        forward: 'canGoForward' in msg && msg.canGoForward === true,
      })
      setCurrent(next)
      if ('mode' in msg && msg.mode === 'load') {
        setInspect('')
        setMissingAsset('missingAsset' in msg && msg.missingAsset === true)
      }
    } else if (!visible || !ready) return
    else if (msg.type === 'focus') onFocus()
    else if (msg.type === 'activity') {
      // App scripts can post bridge messages too. Require browser-confirmed input in the visible frame.
      if (
        document.visibilityState === 'visible' &&
        document.activeElement === frame.current &&
        navigator.userActivation?.isActive
      )
        preview.recordActivity()
    } else if (msg.type === 'shortcut' && 'key' in msg) {
      if (msg.key === 'l') addressRef.current?.focus()
      if (msg.key === 'r') navigate(current)
      if (msg.key === 'w') onClose()
    } else if (msg.type === 'selection' && inspect && 'nonce' in msg && msg.nonce === inspect) {
      setInspect('')
      if (frame.current && 'selector' in msg && typeof msg.selector === 'string' && validSelector(msg.selector)) {
        onSelect({ selector: msg.selector, port: target.port, width: frame.current.clientWidth })
      }
    }
  })
  useEffect(() => {
    const listener = (event: MessageEvent<unknown>) => receive(event)
    window.addEventListener('message', listener)
    return () => window.removeEventListener('message', listener)
  }, [])

  const error =
    preview.error ||
    (phase === 'timeout'
      ? `Waiting for the page on port ${target.port} to respond.`
      : phase === 'unavailable'
        ? `Check that the app is running on port ${target.port}, then try again.`
        : '')
  const src = session && (navigation ? session.previewOrigin + navigation.destination : session.launchUrl)

  return (
    <>
      <Toolbar>
        {(history.back || history.forward) && (
          <div className="flex items-center" role="group" aria-label="Preview history">
            <Control
              label="Go back"
              icon={ChevronLeft}
              disabled={!ready || !history.back}
              onClick={() => traverse(-1)}
            />
            <Control
              label="Go forward"
              icon={ChevronRight}
              disabled={!ready || !history.forward}
              onClick={() => traverse(1)}
            />
          </div>
        )}
        <AddressForm
          port={target.port}
          choices={discovery.choices}
          inputRef={addressRef}
          value={appAddress(current)}
          ready={ready}
          onReload={() => navigate(current)}
          onBrowse={onBrowse}
          onSubmit={(next) => {
            discovery.dismiss()
            navigate(next)
          }}
        />
        <Control
          icon={MessageSquarePlus}
          label="Comment on preview"
          caption="Comment"
          className={styles.comment}
          disabled={!ready}
          pressed={commenting}
          hint={commenting ? 'Cancel comment · Esc' : 'Comment on an element or area'}
          onClick={() => {
            setInspect('')
            setCommenting(!commenting)
          }}
        />
        <Control
          icon={MousePointer2}
          label="Select element"
          className={styles.inspect}
          disabled={!ready || commenting}
          pressed={Boolean(inspect)}
          hint={inspect ? 'Cancel selection · Esc' : 'Select an element for chat'}
          onClick={() => setInspect(inspect ? '' : crypto.randomUUID())}
        />
        <DevicePicker device={device} onChange={setDevice} />
        <AppPublishing
          key={JSON.stringify([agentId, target.port, discovery.registrationId])}
          agentId={agentId}
          preview={{ port: target.port, registrationId: discovery.registrationId, visible, onPrepare: onComment }}
        />
      </Toolbar>
      {saved && (
        <div className="flex min-h-9 items-center justify-between gap-2 border-b border-white/10 px-3 text-label-12 text-zinc-300">
          <span role="status">{unreachable ? 'Saved preview · Server offline' : 'Saved preview'}</span>
          <button
            type="button"
            disabled={checking}
            className="rounded-md px-2 py-1 text-blue-300 hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-blue-400"
            onClick={() => setRecheck((n) => n + 1)}
          >
            {checking ? 'Checking…' : 'Check live app'}
          </button>
        </div>
      )}
      <div className="relative min-h-0 flex-1">
        <Viewport device={device}>
          {src && (
            <iframe
              key={navigation?.id ?? 0}
              ref={frame}
              title="Live app preview"
              src={src}
              referrerPolicy="no-referrer"
              sandbox="allow-same-origin allow-scripts allow-forms"
              className="block size-full border-0 bg-white"
            />
          )}
        </Viewport>
        {preview.renewalFrame}
        {missingAsset && ready && !commenting && !inspect && (
          <div className="absolute inset-x-3 bottom-3 mx-auto flex w-fit max-w-[94%] items-center gap-2 rounded-xl border border-white/10 bg-zinc-900/95 py-1 pr-1 pl-3 text-copy-12 text-zinc-100 shadow-lg backdrop-blur">
            <span role="status">Some app files didn’t load.</span>
            <button
              type="button"
              className="rounded-lg px-2 py-2 text-label-12 text-blue-300 hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-blue-400"
              onClick={() => navigate(current)}
            >
              Reload
            </button>
            <button
              type="button"
              aria-label="Dismiss loading warning"
              className="grid size-8 shrink-0 place-items-center rounded-lg text-zinc-300 hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-blue-400"
              onClick={() => setMissingAsset(false)}
            >
              <X aria-hidden className="size-4" />
            </button>
          </div>
        )}
        {session && ready && commenting && (
          <PreviewComments
            frame={frame}
            session={session}
            app={current}
            onCancel={() => setCommenting(false)}
            onSend={async (text) => {
              preview.recordActivity()
              await onComment(text)
            }}
          />
        )}
        {inspect && (
          <p
            role="status"
            className="pointer-events-none absolute bottom-4 left-1/2 w-max max-w-[90%] -translate-x-1/2 rounded-2xl border border-white/15 bg-zinc-950/95 px-3.5 py-2 text-center text-label-12 text-white shadow-lg"
          >
            Select an element to add it to chat
          </p>
        )}
        {!ready && (
          <div className="absolute inset-0 grid place-items-center overflow-auto bg-zinc-950 p-6 text-center text-copy-14 text-zinc-400">
            {error ? (
              <div className="flex max-w-xs flex-col items-center gap-2">
                <Unplug aria-hidden className="mb-2 size-6" />
                <h3 className="text-heading-16 text-zinc-100">
                  {phase === 'timeout' && !preview.error ? 'Still connecting' : 'Preview unavailable'}
                </h3>
                <p role="alert" className="max-w-full text-pretty wrap-anywhere">
                  {error}
                </p>
                <button
                  type="button"
                  className="mt-2 rounded-lg bg-white/10 px-3 py-2 text-label-14 text-zinc-200 hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-blue-400 motion-safe:active:scale-[.97]"
                  onClick={() => {
                    retries.current = 0
                    if (phase === 'unavailable' && !preview.error) navigate(current)
                    else {
                      setPhase('loading')
                      preview.retry()
                    }
                  }}
                >
                  Retry preview
                </button>
              </div>
            ) : (
              <p role="status" className="flex items-center gap-2">
                <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />
                Opening preview…
              </p>
            )}
          </div>
        )}
      </div>
    </>
  )
}

function Viewport({ device, children }: { device: Device | null; children: ReactNode }) {
  const canvas = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(1)
  useLayoutEffect(() => {
    const element = canvas.current
    if (!element || !device) return
    const resize = () =>
      setScale(
        Math.min(
          1,
          Math.max(0, element.clientWidth - 32) / device.width,
          Math.max(0, element.clientHeight - 32) / device.height,
        ),
      )
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(element)
    return () => observer.disconnect()
  }, [device])
  return (
    <div ref={canvas} className="absolute inset-0 overflow-hidden bg-zinc-900">
      <div
        className={
          device ? 'absolute top-1/2 left-1/2 overflow-hidden rounded-xl shadow-xl ring-1 ring-white/15' : 'size-full'
        }
        style={
          device
            ? { width: device.width, height: device.height, transform: `translate(-50%, -50%) scale(${scale})` }
            : undefined
        }
      >
        {children}
      </div>
    </div>
  )
}
