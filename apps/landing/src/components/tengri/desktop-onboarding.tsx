'use client'

import { AppPublishing } from './app-publishing'

import { zodResolver } from '@hookform/resolvers/zod'
import { Bot, CircleAlert, CircleUserRound, Cloud, LoaderCircle, Play, RotateCw, Trash2 } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import type { ReactNode } from 'react'
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { preload } from 'react-dom'
import { useForm } from 'react-hook-form'

import { startSignIn } from '@/lib/platform/auth-client'
import {
  applyAuthorizedReadyAgent,
  desktopRefreshDelay,
  resolveDesktopGate,
  type DesktopGateState,
  type ExpectedReadyAgent,
} from '@/lib/tengri/desktop-gate'
import type { TengriAgent, TengriDesktopSnapshot } from '@/lib/tengri/types'
import { createAgentFormSchema, type CreateAgentFormValues } from '@/schemas/tengri-agent'
import { getDesktopSnapshot, PendingWorkspaceDeletion, runTengriAction } from './client'
import { CodeDraftRecoveryNotice } from './code-draft-recovery-notice'
import { ConfirmationDialog } from './confirmation-dialog'
import {
  clearDeletedDesktopState,
  publishDeletedDesktopState,
  subscribeDeletedDesktopState,
} from './desktop-session-storage'
import { useModalFocus } from './modal-focus'
import { ReadyDesktop } from './ready-desktop'
import { TengriMark } from './tengri-mark'
import { useDesktopReducedMotion } from './use-desktop-reduced-motion'
import { WindowControls } from './window-controls'

const RecoveryOwnerContext = createContext<string | undefined>(undefined)

export default function DesktopOnboarding() {
  preload('/tengri/wallpaper.webp', { as: 'image', type: 'image/webp' })
  const mounted = useRef(false)
  const requestSequence = useRef(0)
  const snapshotRef = useRef<TengriDesktopSnapshot | null>(null)
  const [snapshot, setSnapshot] = useState<TengriDesktopSnapshot | null>(null)
  const [recoveryOwnerId, setRecoveryOwnerId] = useState<string | undefined>()
  const [snapshotError, setSnapshotError] = useState('')
  const [pendingDeletion, setPendingDeletion] = useState<{ agentId: string; createdAt: string } | null>(null)

  const refresh = useCallback(async () => {
    const sequence = ++requestSequence.current
    try {
      const next = await getDesktopSnapshot()
      if (!mounted.current || sequence !== requestSequence.current) return
      snapshotRef.current = next
      setSnapshot(next)
      if (next.authenticated && next.user) setRecoveryOwnerId(next.user.id)
      setPendingDeletion((pending) => {
        if (!pending) return null
        const observed = next.agents.find((agent) => agent.id === pending.agentId)
        return observed?.createdAt === pending.createdAt ? pending : null
      })
      setSnapshotError('')
    } catch (cause) {
      if (!mounted.current || sequence !== requestSequence.current) return
      setSnapshotError(cause instanceof Error ? cause.message : 'Tengri could not be reached')
    }
  }, [])

  const applyReadyAgent = useCallback(
    async (agent: TengriAgent, expected: ExpectedReadyAgent) => {
      const next = applyAuthorizedReadyAgent(snapshotRef.current, agent, expected)
      if (!next) {
        await refresh()
        return
      }
      // Invalidate any stale in-flight snapshot fetch, enter the ready desktop immediately,
      // and refresh full inventory off the critical path.
      requestSequence.current += 1
      snapshotRef.current = next
      setSnapshot(next)
      setSnapshotError('')
      void refresh()
    },
    [refresh],
  )

  useEffect(() => {
    mounted.current = true
    void refresh()
    return () => {
      mounted.current = false
      requestSequence.current += 1
    }
  }, [refresh])

  const snapshotGate = resolveDesktopGate(snapshot, snapshotError)
  const currentAgent = snapshot?.agents[0]
  const pendingDeletionAgent = pendingDeletion
    ? snapshot?.agents.find(
        (agent) => agent.id === pendingDeletion.agentId && agent.createdAt === pendingDeletion.createdAt,
      )
    : undefined
  const currentAgentId = currentAgent?.id
  const currentAgentCreatedAt = currentAgent?.createdAt
  const pendingDeletionAgentId = pendingDeletionAgent?.id
  const pendingDeletionAgentCreatedAt = pendingDeletionAgent?.createdAt
  const gate: DesktopGateState = pendingDeletionAgent
    ? {
        kind: 'transitioning',
        agent: { ...pendingDeletionAgent, phase: 'terminating', message: 'Waiting for controller state' },
      }
    : snapshotGate

  const beginAgentDeletion = useCallback((agent: TengriAgent) => {
    clearDeletedDesktopState(agent.id)
    setPendingDeletion({ agentId: agent.id, createdAt: agent.createdAt })
  }, [])

  useEffect(() => {
    if (!currentAgentId || !currentAgentCreatedAt || snapshotGate.kind === 'ready') return
    return subscribeDeletedDesktopState(currentAgentId, () => {
      clearDeletedDesktopState(currentAgentId)
      setPendingDeletion({ agentId: currentAgentId, createdAt: currentAgentCreatedAt })
    })
  }, [currentAgentCreatedAt, currentAgentId, snapshotGate.kind])
  useEffect(() => {
    if (!pendingDeletionAgentId || !pendingDeletionAgentCreatedAt) return
    let cancelled = false
    let timer: number | undefined

    const pollUntilDeleted = async () => {
      await refresh()
      if (!cancelled) timer = window.setTimeout(() => void pollUntilDeleted(), 2_000)
    }
    void pollUntilDeleted()

    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [pendingDeletionAgentCreatedAt, pendingDeletionAgentId, refresh])
  useEffect(() => {
    if (pendingDeletionAgentId) return
    const nextRefreshDelay = () => (snapshotError ? 30_000 : desktopRefreshDelay(gate))
    const refreshDelay = nextRefreshDelay()
    if (refreshDelay === null) return
    let cancelled = false
    let timer: number
    const poll = async () => {
      await refresh()
      if (!cancelled) {
        timer = window.setTimeout(() => void poll(), nextRefreshDelay() ?? refreshDelay)
      }
    }
    timer = window.setTimeout(() => void poll(), refreshDelay)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [gate, pendingDeletionAgentId, refresh, snapshotError])

  if (gate.kind === 'ready' && snapshot?.user) {
    return (
      <>
        <CodeDraftRecoveryNotice ownerId={snapshot.user.id} />
        <ReadyDesktop
          agent={gate.agent}
          connectionWarning={snapshotError}
          onChanged={refresh}
          previewGatewayOrigin={snapshot.previewGatewayOrigin}
          user={snapshot.user}
        />
      </>
    )
  }

  return (
    <RecoveryOwnerContext value={recoveryOwnerId}>
      <main
        data-tengri-gate
        className="font-geist relative min-h-[100svh] overflow-hidden bg-[#161827] text-white selection:bg-[#6da8ff]/35"
        style={gate.kind === 'loading' ? { fontFamily: 'system-ui, sans-serif' } : undefined}
      >
        <div aria-hidden="true" className="absolute inset-0 tengri-wallpaper bg-cover bg-center" />
        <div aria-hidden="true" className="absolute inset-0 bg-black/10" />
        <header className="absolute inset-x-0 top-0 z-20 flex h-8 items-center justify-between border-b border-white/10 bg-white/[0.055] px-4 text-[12px] text-white/72 backdrop-blur-2xl">
          <div className="flex items-center gap-2 font-semibold text-white/90">
            <TengriMark />
            Tengri
          </div>
          {snapshot?.authenticated ? <span>{snapshot.user?.name || 'GitHub user'}</span> : null}
        </header>
        <div className="relative z-10 grid min-h-[100svh] place-items-center px-5 pt-12 pb-8">
          <AnimatePresence mode="wait">
            <DesktopGate
              key={`${snapshot?.user?.id}/${gate.kind}`}
              gate={gate}
              principalId={snapshot?.user?.id}
              onAgentDeleted={beginAgentDeletion}
              onAgentReady={applyReadyAgent}
              onRefresh={refresh}
            />
          </AnimatePresence>
        </div>
      </main>
    </RecoveryOwnerContext>
  )
}

function DesktopGate({
  gate,
  principalId,
  onAgentDeleted,
  onAgentReady,
  onRefresh,
}: {
  gate: DesktopGateState
  principalId?: string
  onAgentDeleted: (agent: TengriAgent) => void
  onAgentReady: (agent: TengriAgent, expected: ExpectedReadyAgent) => Promise<void>
  onRefresh: () => Promise<void>
}) {
  if (gate.kind === 'loading') {
    return (
      <StatusWindow
        icon={<LoaderCircle className="h-7 w-7 animate-spin" />}
        title="Tengri"
        detail="Loading your workspace…"
        progress
      />
    )
  }
  if (gate.kind === 'error') {
    return (
      <ActionWindow
        icon={<CircleAlert className="h-7 w-7 text-red-200" />}
        title="Tengri is unavailable"
        detail={gate.detail}
        actionLabel="Try Again"
        onAction={() => void onRefresh()}
      />
    )
  }
  if (gate.kind === 'auth-unconfigured') {
    return (
      <StatusWindow
        icon={<CircleAlert className="h-7 w-7 text-amber-200" />}
        title="Sign-in is unavailable"
        detail="Try again shortly."
      />
    )
  }
  if (gate.kind === 'sign-in') return <SignInWindow />
  if (gate.kind === 'control-plane-unconfigured') {
    return (
      <StatusWindow
        icon={<Cloud className="h-7 w-7 text-amber-200" />}
        title="Control plane is not configured"
        detail="Authentication is ready, but the internal Tengri gRPC endpoint and request-signing secret are unavailable."
      />
    )
  }
  if (gate.kind === 'create') return <CreateAgentWindow principalId={principalId} onCreated={onAgentReady} />
  if (gate.kind === 'ready') {
    return (
      <ActionWindow
        icon={<CircleAlert className="h-7 w-7 text-red-200" />}
        title="Session identity is unavailable"
        detail="Tengri received an agent without an authenticated user. Refresh the session before continuing."
        actionLabel="Refresh"
        onAction={() => void onRefresh()}
      />
    )
  }
  if (gate.kind === 'paused') {
    return (
      <ActionWindow
        icon={<Cloud className="h-7 w-7 text-zinc-300" />}
        title={`${gate.agent.displayName} is temporarily paused`}
        detail="Your workspace is saved. Tengri will reconnect automatically."
        actionLabel="Try Again"
        onAction={() => void onRefresh()}
      />
    )
  }
  if (gate.kind === 'opening') {
    return (
      <OpeningWorkspace
        key={`${gate.agent.uid}/${gate.agent.runtimeEpoch}`}
        principalId={principalId}
        agent={gate.agent}
        onReady={onAgentReady}
        onDeleted={onAgentDeleted}
        onRefresh={onRefresh}
      />
    )
  }
  if (gate.kind === 'failed') {
    return (
      <AgentRecoveryWindow
        principalId={principalId}
        agent={gate.agent}
        onChanged={onRefresh}
        onDeleted={onAgentDeleted}
      />
    )
  }
  if (gate.kind === 'unknown') {
    return (
      <ActionWindow
        icon={<CircleAlert className="h-7 w-7 text-amber-200" />}
        title="Agent state is unavailable"
        detail={gate.agent.message || 'Tengri returned an unknown agent phase.'}
        actionLabel="Refresh"
        onAction={() => void onRefresh()}
      />
    )
  }
  return (
    <StatusWindow
      icon={<LoaderCircle className="h-7 w-7 animate-spin text-[#8abfff]" />}
      title={gate.agent.phase === 'terminating' ? 'Deleting agent' : 'Booting your microVM'}
      detail={gate.agent.message || 'Waiting for the private Firecracker guest and Nanoagent to become ready.'}
      progress
    />
  )
}

function SignInWindow() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  function signIn() {
    setBusy(true)
    setError('')
    void startSignIn().catch((cause: unknown) => {
      setError(cause instanceof Error ? cause.message : 'Tengri could not start GitHub sign-in')
      setBusy(false)
    })
  }

  return (
    <ActionWindow
      icon={busy ? <LoaderCircle className="h-7 w-7 animate-spin" /> : <CircleUserRound className="h-7 w-7" />}
      title="Sign in to Tengri"
      detail="First sign in with GitHub. Then use your saved passkey, or create one if this is your first sign-in."
      error={error}
      actionIcon={<CircleUserRound aria-hidden="true" className="h-4 w-4" />}
      actionBusy={busy}
      actionLabel="Continue with GitHub"
      onAction={signIn}
    />
  )
}

function CreateAgentWindow({
  principalId,
  onCreated,
}: {
  principalId?: string
  onCreated: (agent: TengriAgent, expected: ExpectedReadyAgent) => Promise<void>
}) {
  const {
    formState: { errors, isSubmitting },
    handleSubmit,
    register,
    setError,
  } = useForm<CreateAgentFormValues>({
    defaultValues: { displayName: 'Tengri' },
    mode: 'onChange',
    resolver: zodResolver(createAgentFormSchema),
  })

  const createAgent = handleSubmit(async ({ displayName }) => {
    try {
      const created = await runTengriAction<TengriAgent>({ action: 'create-agent', displayName }, { principalId })
      await onCreated(created, { principalId })
    } catch (cause) {
      setError('root.server', { message: cause instanceof Error ? cause.message : 'Agent could not be created' })
    }
  })

  return (
    <LifecycleWindow title="Create your agent" interactive>
      <form noValidate onSubmit={createAgent}>
        <WindowHero
          icon={<Bot className="h-7 w-7" />}
          title="Create your agent"
          detail="One isolated Firecracker microVM with a persistent workspace."
        />
        <label className="mt-6 block text-xs font-medium text-white/62">
          Agent name
          <input
            autoFocus
            aria-describedby={errors.displayName ? 'create-agent-name-error' : undefined}
            aria-invalid={Boolean(errors.displayName)}
            maxLength={64}
            required
            {...register('displayName')}
            className="mt-2 block w-full rounded-xl border border-white/14 bg-black/20 px-3 py-2.5 text-sm text-white outline-none transition focus:border-[#79b8ff]/65 focus:ring-2 focus:ring-[#2574e8]/25"
          />
        </label>
        {errors.displayName ? (
          <p id="create-agent-name-error" role="alert" className="mt-2 text-xs text-red-200">
            {errors.displayName.message}
          </p>
        ) : null}
        <dl className="mt-5 grid grid-cols-3 gap-px overflow-hidden rounded-xl border border-white/10 bg-white/10 text-center">
          <Resource label="CPU" value="4 cores" />
          <Resource label="Memory" value="8 GiB" />
          <Resource label="Workspace" value="32 GiB" />
        </dl>
        {errors.root?.server ? (
          <p
            role="alert"
            className="mt-4 rounded-xl border border-red-300/12 bg-red-500/8 px-3 py-2 text-xs text-red-100"
          >
            {errors.root.server.message}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={isSubmitting}
          className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-[#1769d2] px-4 py-2.5 text-sm font-semibold text-white outline-none transition hover:bg-[#1d6fd8] focus-visible:ring-2 focus-visible:ring-[#9bc8ff] disabled:opacity-40"
        >
          {isSubmitting ? (
            <LoaderCircle aria-hidden="true" className="h-4 w-4 animate-spin" />
          ) : (
            <Play aria-hidden="true" className="h-4 w-4 fill-current" />
          )}
          Create Agent
        </button>
      </form>
    </LifecycleWindow>
  )
}

function OpeningWorkspace({
  principalId,
  agent,
  onReady,
  onDeleted,
  onRefresh,
}: {
  principalId?: string
  agent: TengriAgent
  onReady: (agent: TengriAgent, expected: ExpectedReadyAgent) => Promise<void>
  onDeleted: (agent: TengriAgent) => void
  onRefresh: () => Promise<void>
}) {
  const { id, uid, policyVersion } = agent
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState<Error | null>(null)
  const opening = useRef<Promise<TengriAgent> | null>(null)

  useEffect(() => {
    let current = true
    // Share one request across snapshot refreshes and React's effect replay.
    opening.current ??= runTengriAction<TengriAgent>(
      { action: 'start-agent', agentId: id, workspaceUid: uid },
      { principalId },
    )
    void opening.current
      .then((ready) => {
        if (current) return onReady(ready, { principalId, id, uid, minPolicyVersion: policyVersion })
      })
      .catch((cause: unknown) => {
        if (current) setError(cause instanceof Error ? cause : new Error('Please try again.'))
      })
    return () => {
      current = false
    }
  }, [attempt, id, onReady, policyVersion, principalId, uid])

  if (!error) {
    return (
      <StatusWindow
        icon={<LoaderCircle className="h-7 w-7 animate-spin text-[#8abfff]" />}
        title="Opening your workspace"
        detail="Connecting to your files and chats."
        progress
      />
    )
  }
  if (error instanceof PendingWorkspaceDeletion) {
    return (
      <AgentRecoveryWindow
        agent={agent}
        principalId={principalId}
        onChanged={onRefresh}
        onDeleted={onDeleted}
        pendingDeletion={error}
      />
    )
  }
  return (
    <ActionWindow
      icon={<CircleAlert className="h-7 w-7 text-amber-200" />}
      title="Couldn’t open your workspace"
      detail={error.message}
      secondaryAction={<AppPublishing key={uid} agentId={id} principalId={principalId} />}
      actionLabel="Try again"
      onAction={() => {
        opening.current = null
        setError(null)
        setAttempt((value) => value + 1)
      }}
    />
  )
}

function AgentRecoveryWindow({
  agent,
  pendingDeletion,
  principalId,
  onChanged,
  onDeleted,
}: {
  agent: TengriAgent
  principalId?: string
  onChanged: () => Promise<void>
  onDeleted: (agent: TengriAgent) => void
  pendingDeletion?: PendingWorkspaceDeletion
}) {
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmOpen, setConfirmOpen] = useState(false)

  async function deleteAgent() {
    setDeleteBusy(true)
    setError('')
    try {
      await runTengriAction<null>(
        { action: 'delete-agent', agentId: agent.id, workspaceUid: agent.uid },
        { principalId },
      )
      onDeleted(agent)
      publishDeletedDesktopState(agent.id)
      setConfirmOpen(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Couldn’t delete this workspace.')
    } finally {
      setDeleteBusy(false)
    }
  }

  return (
    <>
      <div aria-hidden={confirmOpen || undefined} inert={confirmOpen || undefined}>
        <ActionWindow
          icon={<CircleAlert className="h-7 w-7 text-red-200" />}
          title={pendingDeletion ? 'Deletion pending' : 'Agent could not start'}
          detail={
            pendingDeletion?.message ||
            agent.message ||
            agent.conditions.at(-1)?.message ||
            'Tengri reported a guest startup failure.'
          }
          error={error}
          actionBusy={deleteBusy}
          actionLabel="Refresh Status"
          onAction={() => void onChanged()}
          secondaryAction={
            <button
              type="button"
              disabled={deleteBusy}
              onClick={() => setConfirmOpen(true)}
              className="inline-flex items-center gap-2 rounded-xl bg-red-700 px-4 py-2.5 text-sm font-semibold text-white outline-none transition hover:bg-red-600 focus-visible:ring-2 focus-visible:ring-red-200 disabled:opacity-40"
            >
              <Trash2 aria-hidden="true" className="h-4 w-4" />
              {pendingDeletion ? 'Retry deletion' : 'Delete Failed Agent'}
            </button>
          }
        />
      </div>
      <ConfirmationDialog
        busy={deleteBusy}
        description="This permanently deletes the workspace, including its files, chats and published apps. This cannot be undone."
        error={error}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => void deleteAgent()}
        open={confirmOpen}
        title={`Delete “${agent.displayName}”?`}
      />
    </>
  )
}

function StatusWindow({ icon, title, detail, progress = false }: WindowMessageProps & { progress?: boolean }) {
  return (
    <LifecycleWindow title={title}>
      <WindowHero icon={icon} title={title} detail={detail} />
      {progress ? <ProgressBar /> : null}
    </LifecycleWindow>
  )
}

function ActionWindow({
  actionBusy = false,
  actionIcon,
  actionLabel,
  danger = false,
  detail,
  error = '',
  icon,
  onAction,
  secondaryAction,
  title,
}: WindowMessageProps & {
  actionBusy?: boolean
  actionIcon?: ReactNode
  actionLabel: string
  danger?: boolean
  error?: string
  onAction: () => void
  secondaryAction?: ReactNode
}) {
  return (
    <LifecycleWindow title={title} interactive>
      <WindowHero icon={icon} title={title} detail={detail} />
      {error ? <InlineError message={error} /> : null}
      <div className="mt-6 flex flex-wrap gap-3">
        <button
          type="button"
          aria-busy={actionBusy}
          disabled={actionBusy}
          onClick={onAction}
          className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold text-white outline-none transition focus-visible:ring-2 disabled:opacity-40 ${danger ? 'bg-red-700 hover:bg-red-600 focus-visible:ring-red-200' : 'bg-[#1769d2] hover:bg-[#1d6fd8] focus-visible:ring-[#9bc8ff]'}`}
        >
          {actionBusy ? (
            <LoaderCircle aria-hidden="true" className="h-4 w-4 animate-spin" />
          ) : (
            actionIcon || <RotateCw aria-hidden="true" className="h-4 w-4" />
          )}
          {actionLabel}
        </button>
        {secondaryAction}
      </div>
    </LifecycleWindow>
  )
}

function LifecycleWindow({
  children,
  interactive = false,
  title,
}: {
  children: ReactNode
  interactive?: boolean
  title: string
}) {
  const recoveryOwnerId = useContext(RecoveryOwnerContext)
  const modalFocus = useModalFocus<HTMLElement>(interactive)
  const reducedMotion = useDesktopReducedMotion()
  return (
    <motion.section
      ref={modalFocus.ref}
      role={interactive ? 'dialog' : 'status'}
      aria-modal={interactive ? 'true' : undefined}
      data-tengri-modal={interactive ? 'true' : undefined}
      aria-label={title}
      tabIndex={interactive ? -1 : undefined}
      className="w-full max-w-lg overflow-hidden rounded-[22px] border border-white/18 bg-zinc-800/85 text-white shadow-[0_48px_140px_rgba(0,0,0,0.58),inset_0_1px_0_rgba(255,255,255,0.17)] backdrop-blur-3xl backdrop-saturate-150 [@media(prefers-reduced-transparency:reduce)]:bg-zinc-800"
      initial={reducedMotion ? false : { opacity: 0, scale: 0.97, y: 14 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={reducedMotion ? undefined : { opacity: 0, scale: 0.985, y: -6 }}
      transition={{ duration: reducedMotion ? 0 : 0.2, ease: [0.22, 1, 0.36, 1] }}
      onKeyDown={interactive ? modalFocus.onKeyDown : undefined}
    >
      <div className="relative flex h-11 items-center border-b border-white/9 bg-white/[0.035] px-2.5">
        <WindowControls active title={title} />
        <span className="pointer-events-none absolute inset-x-24 truncate text-center text-xs font-semibold text-white/54">
          {title}
        </span>
      </div>
      <div className="p-5 sm:p-7">{children}</div>
      <CodeDraftRecoveryNotice ownerId={recoveryOwnerId} placement="inline" />
    </motion.section>
  )
}

function WindowHero({ detail, icon, title }: WindowMessageProps) {
  return (
    <div>
      <div
        aria-hidden="true"
        className="grid h-14 w-14 place-items-center rounded-2xl border border-white/12 bg-white/8 shadow-inner"
      >
        {icon}
      </div>
      <h1 className="mt-5 text-2xl font-semibold tracking-[-0.025em] text-white/95">{title}</h1>
      <p className="mt-2 max-w-md text-sm leading-6 text-white/52">{detail}</p>
    </div>
  )
}

function Resource({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-black/20 px-2 py-3">
      <dt className="text-[10px] uppercase tracking-[0.12em] text-white/52">{label}</dt>
      <dd className="mt-1 text-xs font-medium text-white/76">{value}</dd>
    </div>
  )
}

function InlineError({ message }: { message: string }) {
  return (
    <p role="alert" className="mt-4 rounded-xl border border-red-300/12 bg-red-500/8 px-3 py-2 text-xs text-red-100">
      {message}
    </p>
  )
}

function ProgressBar() {
  const reducedMotion = useDesktopReducedMotion()
  return (
    <div className="mt-6 h-1 overflow-hidden rounded-full bg-white/8">
      <motion.div
        className={`h-full rounded-full bg-[#79b8ff] ${reducedMotion ? 'w-full' : 'w-1/3'}`}
        animate={reducedMotion ? undefined : { x: ['-100%', '300%'] }}
        transition={reducedMotion ? undefined : { repeat: Number.POSITIVE_INFINITY, duration: 1.2, ease: 'easeInOut' }}
      />
    </div>
  )
}

type WindowMessageProps = { detail: string; icon: ReactNode; title: string }
