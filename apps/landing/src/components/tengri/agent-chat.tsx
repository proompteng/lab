'use client'

import { watchTengriEvents } from './event-stream'

import { reportBrowserFailure } from '@/lib/observability/client'
import { CodexHistoryInterruptedError } from '@/lib/tengri/codex-history'
import { TENGRI_UNARY_TIMEOUT_MS } from '@/lib/tengri/limits'

import { Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Skeleton } from '@proompteng/design/ui'
import {
  ArrowDown,
  ArrowUpRight,
  Blocks,
  Bug,
  FolderSearch,
  GitPullRequest,
  ChevronDown,
  Command,
  ExternalLink,
  LoaderCircle,
  PanelLeft,
  PanelLeftClose,
  PanelRight,
  PanelsTopLeft,
  Plus,
  Square,
  TerminalSquare,
  X,
} from 'lucide-react'
import { ComposerInput, ComposerSubmit, createComposerText, WithDraft } from './composer-input'
import { CodexModelPicker, composerSelectMenuClass, composerSelectItemClass } from './composer-model'
import { ReplyDraft } from './replies/context'
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useId,
  type ReactNode,
} from 'react'
import {
  codexOptionsForSelection,
  isSelectableModel,
  codexSelectionSchema,
  defaultCodexSelection,
  type TengriCodexModel,
  type TengriCodexModelPage,
  type TengriCodexOptions,
  type TengriCodexSelection,
} from '@/lib/tengri/codex-models'
import type {
  TengriUser,
  TengriCodexAccount,
  TengriCodexEvent,
  TengriCodexLogin,
  TengriCodexThread,
  TengriCodexTurn,
} from '@/lib/tengri/types'
import {
  CODEX_IMAGE_MEDIA_TYPES,
  MAX_CODEX_IMAGES,
  MAX_CODEX_TOTAL_IMAGE_BYTES,
  codexImageUrl,
  readCodexImage,
  type TengriCodexImage,
} from '@/lib/tengri/codex-images'
import { cn } from '@/lib/utils'
import { AppPreview, AppPreviewLink, describeElement, PreviewAttachment, type PreviewElement } from './app-preview'
import { useAppDiscovery, useAppPreview } from './use-app-preview'
import { PreviewPane } from './preview-pane'
import { latestChanges } from './workspace-change-model'
import { WorkspaceTools } from './workspace-tools'
import { ReviewLinkContext } from './review/navigation'
import { AgentSessionList, ChatAccessNotice } from './agent-session-list'
import { CodexQuestionCard } from './codex-question-card'
import { codexQuestionRequest } from './codex-question-model'
import type { QuestionRequest } from './codex-question-model'
import {
  codexAnsweredAsyncQuestions,
  codexAsyncQuestionReply,
  codexEventAsyncQuestionRequest,
} from './codex-async-questions'
import { CodexEventCard } from './codex-event-card'
import { SubagentGroup, subagentNames } from './subagent-group'
import { groupCodexActivity } from './codex-activity'
import { automaticApprovalDecision, readApprovalMode, writeApprovalMode, type ApprovalMode } from './approval-mode'
import { useWorkspaceResources } from './workspace-file-context'
import { WorkspaceFileLinkProvider, WorkspaceFileTabs, WorkspacePinnedResources } from './workspace-file-link'
import { CodexCopyButton } from './codex-copy-button'
import {
  appendCodexEvent,
  appendCodexEventAfterRestore,
  codexAccountRefreshIsCurrent,
  codexThreadTurnState,
  codexEventClientTurnIds,
  codexApprovalDecisions,
  codexApprovalTitle,
  codexEventConfirmsRuntimeReady,
  codexEventDisplayText,
  codexEventActivityTitle,
  codexEventSubagent,
  codexEventAppPreview,
  codexEventFileChanges,
  codexEventStartsApp,
  codexEventOpensApp,
  codexEventImageGeneration,
  codexEventWithThread,
  threadContextUsage,
  codexEventIsReplayOmission,
  codexEventIsRuntimeError,
  codexEventIsIndependentOfThreadSnapshot,
  codexEventKey,
  codexEventMatchesThread,
  codexEventShouldRender,
  codexEventSupersedesRestoredItem,
  codexLoginCompletionError,
  codexLoginCompletionIsUncorrelated,
  codexLoginCompletionMatches,
  codexReconciledActiveTurnId,
  codexResolvedApprovalId,
  codexResumeCommitIsCurrent,
  codexTranscriptFromThread,
  parseCodexEvent,
  reconcileCodexEventsWithRestoredHistory,
  reconcileSubmittedPrompts,
  retainSubmittedPromptImages,
  retireCodexAsyncQuestions,
  type CodexApprovalDecision,
  type CodexBufferedEvent,
  type CodexTranscriptItem,
  type SubmittedPrompt,
} from './codex-events'
import { runTengriAction, TengriRequestError } from './client'
import { completeCodexOperation, prepareCodexOperation } from '@/lib/tengri/codex-operation'
import { codexRunCanStop, codexRunIsTerminal, recoveredCodexRun, type TengriCodexRun } from '@/lib/tengri/codex-run'
import { SettingsButtons, useTengriSettings } from './tengri-settings'
import { useModalFocus } from './modal-focus'

type EventStreamState = 'connected' | 'connecting' | 'reconnecting'

type DraftImage = { id: string; name: string; size: number; input: TengriCodexImage | null }
type ChatDraft = { text: string; images: DraftImage[]; element?: PreviewElement }

function nearConversationEnd(element: HTMLElement) {
  return element.scrollHeight - element.scrollTop - element.clientHeight < 64
}

function hasDraft(draft: ChatDraft | undefined): draft is ChatDraft {
  return Boolean(draft?.text || draft?.images.length || draft?.element)
}

class AgentConnectionError extends Error {}

class ApprovalDeliveryError extends Error {
  constructor(
    readonly approvalId: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : 'Approval could not be resolved', { cause })
  }
}

function runRecoveryError(cause: unknown, fallback: string): Error {
  if (retryableReadFailure(cause)) {
    return new AgentConnectionError('Reconnecting to your agent…', { cause })
  }
  return cause instanceof Error ? cause : new Error(fallback)
}

function codexRunStatus(phase: TengriCodexRun['state']['phase']): string | null {
  switch (phase) {
    case 'waiting_for_guest':
      return 'Connecting'
    case 'recovering':
      return 'Reconnecting'
    case 'cancelling':
      return 'Stopping'
    case 'authorization_required':
      return 'Reconnect to continue'
    case 'needs_reconciliation':
    case 'accepted':
    case 'running':
    case 'waiting_for_approval':
    case 'succeeded':
    case 'failed':
    case 'unconfirmed':
    case 'cancelled':
    case 'rejected':
      return null
  }
}

async function waitForRunCompletion(agentId: string, runId: string, threadId: string) {
  const signal = AbortSignal.timeout(10_000)
  while (true) {
    const current = await runTengriAction<TengriCodexRun>({ action: 'codex-run', agentId, runId }, signal)
    if (current.agentId !== agentId || current.runId !== runId || current.threadId !== threadId)
      throw new Error('Run completion returned a different conversation')
    if (codexRunIsTerminal(current)) return current
    if (current.state.phase === 'authorization_required') throw new Error('Reconnect before sending your message.')
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

type AgentChatProps = {
  user: TengriUser
  workspaceName: string
  workspaceUid: string
  runtimeEpoch: string
  dirtyEditor?: boolean
  operationActive?: boolean
  desktopId: string
  side?: boolean
  onOpenCode?: (path: string) => void
  onPreview?: ReturnType<typeof useAppPreview>['open']
  active: boolean
  agentId: string
  previewGatewayOrigin: string
  windowId: string
  onFocus: (id: string) => void
}

export function AgentChat(props: AgentChatProps) {
  return (
    <WorkspaceFileLinkProvider key={props.agentId} agentId={props.agentId} rememberTabs={!props.side}>
      <AgentChatView {...props} />
    </WorkspaceFileLinkProvider>
  )
}

function AgentChatView({
  user,
  workspaceName,
  workspaceUid,
  runtimeEpoch,
  dirtyEditor = false,
  operationActive = false,
  active,
  agentId,
  desktopId,
  side = false,
  onOpenCode,
  onPreview,
  previewGatewayOrigin,
  windowId,
  onFocus,
}: AgentChatProps) {
  const conversationKey = side ? agentId + ':side' : agentId
  const launcherRef = useRef<HTMLInputElement>(null)
  const { showChat } = useWorkspaceResources()
  const preview = useAppPreview()
  const previewToggle = useRef<HTMLButtonElement>(null)
  const previewAddress = useRef<HTMLInputElement>(null)
  const previewId = useId()
  const [account, setAccount] = useState<TengriCodexAccount | null>(null)
  const [login, setLogin] = useState<TengriCodexLogin | null>(null)
  const [models, setModels] = useState<TengriCodexModel[] | null>(null)
  const [modelError, setModelError] = useState('')
  const [modelReload, setModelReload] = useState(0)
  const [selection, setSelection] = useState<TengriCodexSelection>(() => readStoredSelection(agentId))
  const [selectionWarning, setSelectionWarning] = useState('')
  // AgentChat keys this subtree by workspace. Restore once per mount so Fast Refresh
  // can re-run effects without discarding a draft or switching conversations.
  const [threadId, setThreadId] = useState(() => readStoredThread(conversationKey))
  const [threadReady, setThreadReady] = useState(false)
  const [activeTurnId, setActiveTurnId] = useState('')
  const [runId, setRunId] = useState('')
  const [runRecovered, setRunRecovered] = useState(false)
  const recoverInitialRun = useRef(!side)
  const [workspaceRuns, setWorkspaceRuns] = useState<TengriCodexRun[]>([])
  const backgroundRunObservers = useRef(new Map<string, { stop: () => void }>())
  const [runRecoveryRevision, setRunRecoveryRevision] = useState(0)
  const [run, setRun] = useState<TengriCodexRun | null>(null)
  const recoveredRunRef = useRef<TengriCodexRun | undefined>(undefined)
  const activeRunsRecoveryFailure = useRef<Error | undefined>(undefined)
  const runRecoveryFailure = useRef<Error | undefined>(undefined)
  const [historyItems, setHistoryItems] = useState<CodexTranscriptItem[]>([])
  const [olderCursor, setOlderCursor] = useState<string>()
  const [olderState, setOlderState] = useState<'idle' | 'loading' | 'failed'>('idle')
  const olderRequest = useRef<AbortController | null>(null)
  const olderCursors = useRef(new Set<string>())
  const distanceFromBottom = useRef<number | null>(null)
  const [restoredHistorySequence, setRestoredHistorySequence] = useState(0)
  const [events, setEvents] = useState<CodexBufferedEvent[]>([])
  const retainedEvents = useRef<CodexBufferedEvent[]>([])
  const [submittedPrompts, setSubmittedPrompts] = useState<SubmittedPrompt[]>([])
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(() => readApprovalMode(agentId))
  const autoApprovalAttempts = useRef(new Set<string>())
  const resolvedApprovals = useRef(new Set<string>())
  const [resolvedAsyncQuestions, setResolvedAsyncQuestions] = useState<ReadonlyMap<string, ReadonlySet<string>>>(
    new Map(),
  )
  const [composer] = useState(createComposerText)
  const { set: setPrompt } = composer
  const [pageDraft, setPageDraft] = useState<boolean>()
  const [images, setImages] = useState<DraftImage[]>([])
  const imagesRef = useRef<DraftImage[]>([])
  const [selectedElement, setSelectedElement] = useState<PreviewElement>()
  const elementRef = useRef<PreviewElement | undefined>(undefined)
  const draftsRef = useRef(new Map<string, ChatDraft>())
  const creatingDraftRef = useRef<{
    selection: number
    draft?: ChatDraft
  } | null>(null)
  const [recoverableDrafts, setRecoverableDrafts] = useState<(ChatDraft & { id: string })[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [replayRecovering, setReplayRecovering] = useState(false)
  const [threadResumeRevision, setThreadResumeRevision] = useState(0)
  const [historyFailure, setHistoryFailure] = useState<'denied' | 'other' | null>(null)
  const historyDenied = historyFailure === 'denied'
  const [interrupting, setInterrupting] = useState(false)
  const [loginBusy, setLoginBusy] = useState(false)
  const [slowLoginCheck, setSlowLoginCheck] = useState(false)
  const [resolvingApprovals, setResolvingApprovals] = useState<Set<string>>(() => new Set())
  const [error, setError] = useState<string | Error>('')
  const [connectionNotice, setConnectionNotice] = useState(false)
  const errorMessage =
    error instanceof AgentConnectionError && !connectionNotice ? '' : error instanceof Error ? error.message : error
  const conversationMissing = error instanceof TengriRequestError && error.code === 'conversation_not_found'
  const [eventStreamState, setEventStreamState] = useState<EventStreamState>('connecting')
  const [followingConversation, setFollowingConversation] = useState(true)
  const [sessionRevision, setSessionRevision] = useState(0)
  const [archivedThread, setArchivedThread] = useState('')
  const [sidebarPinned, setSidebarPinned] = useState(true)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [wide, setWide] = useState(true)
  const sidebarWide = wide && !preview.visible && !side
  const sidebarOpen = sidebarWide ? sidebarPinned : drawerOpen
  const setSidebarOpen = sidebarWide ? setSidebarPinned : setDrawerOpen
  const sidebarId = useId()
  const sidebarToggleRef = useRef<HTMLButtonElement | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const conversationRef = useRef<HTMLDivElement | null>(null)
  const pinnedScrollTop = useRef(0)
  const conversationContentRef = useRef<HTMLDivElement | null>(null)
  const promptRef = useRef<HTMLTextAreaElement | null>(null)
  const appendSuggestion = useCallback(
    (text: string) => {
      setPrompt((current) => (current.trim() ? current.trimEnd() + '\n' + text : text))
      requestAnimationFrame(() => {
        const field = promptRef.current
        if (!field) return
        field.focus({ preventScroll: true })
        field.setSelectionRange(field.value.length, field.value.length)
      })
    },
    [setPrompt],
  )
  const imagePicker = useRef<HTMLInputElement | null>(null)
  const [draggingFiles, setDraggingFiles] = useState(false)
  const focusComposerRequested = useRef(false)
  const accountRefreshGeneration = useRef(0)
  const initialLoginCheck = useRef<AbortController | null>(null)
  const completedTurns = useRef(new Set<string>())
  const clientTurnIds = useRef(new Map<string, string>())
  const loginIdRef = useRef('')
  const threadIdRef = useRef(threadId)
  const activeTurnIdRef = useRef('')
  const lastEventSequence = useRef(0)
  const lastTurnLifecycleSequence = useRef(0)
  const restoredHistoryRef = useRef<ReadonlyMap<string, CodexTranscriptItem>>(new Map())
  const restoredItemSequencesRef = useRef<ReadonlyMap<string, number>>(new Map())
  const restoredHistorySequenceRef = useRef(0)
  const replayRecoveryRef = useRef(false)
  const omissionDuringResume = useRef(0)
  const threadResumeGeneration = useRef(0)
  const threadStartupController = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)
  const conversationSelection = useRef(0)
  const submission = useRef<{
    threadId: string
    operation: Awaited<ReturnType<typeof prepareCodexOperation>> | null
  } | null>(null)
  const submittingHere = submitting && submission.current?.threadId === threadId
  const submittedOperation = submission.current?.operation
  const submittedTurnId =
    submittedOperation && (submittedOperation.turnId || clientTurnIds.current.get(submittedOperation.id))
  const submittedTurnCompleted = Boolean(submittedTurnId && completedTurns.current.has(submittedTurnId))
  const connectionInterrupted = eventStreamState === 'reconnecting' || error instanceof AgentConnectionError
  const contextUsage = useMemo(() => threadContextUsage(events, threadId), [events, threadId])
  const selectedOptions = codexOptionsForSelection(selection, models ?? [])
  const runMatchesThread = Boolean(run && run.runId === runId && run.agentId === agentId && run.threadId === threadId)
  const selectedRunTerminal = Boolean(runMatchesThread && run && codexRunIsTerminal(run))
  const canStopRun = codexRunCanStop(run, { agentId, threadId, runId })
  recoveredRunRef.current = recoveredCodexRun(workspaceRuns, runRecovered, agentId, threadId, runId)
  const runCanAcceptApprovals =
    runMatchesThread &&
    (run?.state.phase === 'running' || run?.state.phase === 'waiting_for_approval' || run?.state.phase === 'recovering')
  const canStartTurn = (!threadId || runRecovered) && Boolean(selectedOptions) && (!run || codexRunIsTerminal(run))
  const optionsRef = useRef<TengriCodexOptions>({})
  optionsRef.current = selectedOptions ?? {}
  const accountChecked = account !== null
  const runTurnId =
    run && ('turnId' in run.state && run.state.turnId ? run.state.turnId : clientTurnIds.current.get(run.runId))
  const runPending = Boolean(
    runMatchesThread &&
    run &&
    !codexRunIsTerminal(run) &&
    (run.state.phase === 'cancelling' ||
      run.state.phase === 'needs_reconciliation' ||
      run.state.phase === 'authorization_required' ||
      !(runTurnId && completedTurns.current.has(runTurnId))),
  )
  const runPhase = runPending ? run?.state.phase : undefined
  const checkingReply = runPhase === 'needs_reconciliation'
  const sendBlocked = runPhase === 'authorization_required' || checkingReply || runPhase === 'cancelling'
  const runStatus = runPhase ? codexRunStatus(runPhase) : null
  const responsePending = Boolean(activeTurnId || (submittingHere && !submittedTurnCompleted) || runPending)
  const responseStarted = Boolean(activeTurnId || runPhase === 'running')
  const readingImages = images.some((image) => image.input === null)
  const canChangeConversation = !readingImages
  function draftInChat(text: string) {
    showChat()
    setDrawerOpen(false)
    if (preview.mode !== 'closed') preview.setMode(preview.compact ? 'chat' : 'split')
    appendSuggestion(text)
  }
  // A resumed chat from the previous runtime must never qualify as a fresh
  // recovery. Only use messages restored from history, never streamed drafts.
  const [openedEpoch] = useState(runtimeEpoch)
  const recoveredChat = useMemo(() => {
    if (
      !account?.authenticated ||
      !threadId ||
      !threadReady ||
      historyFailure ||
      replayRecovering ||
      runtimeEpoch !== openedEpoch
    )
      return null
    const messages = historyItems.flatMap((item) =>
      item.id && (item.kind === 'assistant-text' || item.kind === 'user-message') ? [item.id] : [],
    )
    return messages.length ? { runtimeEpoch, threadId, messages } : null
  }, [
    account?.authenticated,
    threadId,
    threadReady,
    historyFailure,
    replayRecovering,
    runtimeEpoch,
    openedEpoch,
    historyItems,
  ])
  const settings = useTengriSettings({
    recoveredChat,
    user,
    workspaceName,
    workspaceUid,
    account,
    agentId,
    active: active && !side,
    localWork: {
      dirtyEditor,
      operationActive,
      pageDraft,
      chatActive: responsePending || submitting || workspaceRuns.some((candidate) => !codexRunIsTerminal(candidate)),
      chatDraft: Boolean(
        composer.get() || images.length || selectedElement || recoverableDrafts.length || draftsRef.current.size,
      ),
    },
    onDraft: draftInChat,
    onPreview(target) {
      setDrawerOpen(false)
      preview.open(target)
      requestAnimationFrame(() => document.getElementById(previewId)?.focus({ preventScroll: true }))
    },
  })
  const compactDrawerOpen = !settings.panel && Boolean(account?.authenticated) && !sidebarWide && sidebarOpen
  const drawerFocus = useModalFocus<HTMLElement>(compactDrawerOpen)
  useEffect(() => {
    if (!archivedThread || readingImages) return
    if (threadIdRef.current === archivedThread) newConversation()
    setArchivedThread('')
  }, [archivedThread, readingImages])

  useEffect(() => {
    if (!connectionInterrupted) {
      setConnectionNotice(false)
      return
    }
    const timer = window.setTimeout(() => setConnectionNotice(true), 3_000)
    return () => window.clearTimeout(timer)
  }, [connectionInterrupted])

  const setCurrentActiveTurnId = useCallback((turnId: string) => {
    activeTurnIdRef.current = turnId
    setActiveTurnId(turnId)
  }, [])

  const retireApproval = useCallback((approvalId: string) => {
    resolvedApprovals.current.add(approvalId)
    retainedEvents.current = retainedEvents.current.filter((event) => event.approvalId !== approvalId)
    setEvents((current) => current.filter((event) => event.approvalId !== approvalId))
    setError((current) =>
      current instanceof ApprovalDeliveryError && current.approvalId === approvalId ? '' : current,
    )
  }, [])

  useEffect(() => {
    // Initial recovery selects the conversation and its run together. Keep that
    // matching snapshot if the run finishes before the next active-run poll.
    if (run?.agentId === agentId && run.threadId === threadId) return
    setRun(null)
    setRunId('')
  }, [agentId, threadId, run])

  useEffect(() => {
    if (!account?.authenticated) return
    // A new conversation has no existing run to recover. Initial discovery remains
    // available after a reload, but cannot prevent creating an independent draft.
    if (!threadId && !recoverInitialRun.current) {
      setRunRecovered(true)
      return
    }
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    setRunRecovered(false)
    async function recover() {
      try {
        const activeRuns = await runTengriAction<TengriCodexRun[]>(
          { action: 'active-codex-runs', agentId, ...(threadId ? { threadId } : {}) },
          controller.signal,
        )
        if (controller.signal.aborted) return
        if (activeRuns.some((run) => run.agentId !== agentId))
          throw new Error('Active run belongs to another workspace')
        const selectedRuns = threadId ? activeRuns.filter((candidate) => candidate.threadId === threadId) : activeRuns
        const active =
          selectedRuns.find((run) => run.threadId === threadId) ??
          (!threadId && recoverInitialRun.current ? selectedRuns[0] : undefined)
        const recoveredFailure = activeRunsRecoveryFailure.current
        activeRunsRecoveryFailure.current = undefined
        setError((current) => (current === recoveredFailure ? '' : current))
        setWorkspaceRuns((current) =>
          threadId
            ? [...current.filter((candidate) => candidate.threadId !== threadId), ...selectedRuns]
            : selectedRuns,
        )
        if (active && ((!threadId && recoverInitialRun.current) || active.threadId === threadId)) {
          if (!threadId) {
            resetTranscriptUi(active.threadId)
            writeStoredThread(conversationKey, active.threadId)
          }
          setRun(active)
          setRunId(active.runId)
        }
        recoverInitialRun.current = false
        setRunRecovered(true)
        if (selectedRuns.some((run) => !codexRunIsTerminal(run))) timer = setTimeout(() => void recover(), 2000)
      } catch (cause) {
        if (controller.signal.aborted) return
        activeRunsRecoveryFailure.current = runRecoveryError(cause, 'Active run recovery failed')
        setRunRecovered(false)
        setError(activeRunsRecoveryFailure.current)
        timer = setTimeout(() => void recover(), 3000)
      }
    }
    void recover()
    return () => {
      controller.abort()
      if (timer) clearTimeout(timer)
    }
  }, [account?.authenticated, agentId, conversationKey, threadId, activeTurnId, runRecoveryRevision])

  useEffect(() => {
    const observers = backgroundRunObservers.current
    const backgroundRuns = new Map(
      workspaceRuns
        .filter(
          (candidate) =>
            account?.authenticated &&
            candidate.agentId === agentId &&
            candidate.threadId !== threadId &&
            !codexRunIsTerminal(candidate),
        )
        .map((candidate) => [JSON.stringify([candidate.agentId, candidate.threadId, candidate.runId]), candidate]),
    )
    for (const [key, observer] of observers) {
      if (backgroundRuns.has(key)) continue
      observer.stop()
      observers.delete(key)
    }
    for (const [key, candidate] of backgroundRuns) {
      // Preserve in-flight reads and retry timers when the selected conversation polls.
      if (observers.has(key)) continue
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      const observer = {
        stop: () => {
          controller.abort()
          if (timer) clearTimeout(timer)
        },
      }
      observers.set(key, observer)
      let phase = candidate.state.phase
      const current = () =>
        !controller.signal.aborted && observers.get(key) === observer && threadIdRef.current !== candidate.threadId
      async function refresh() {
        try {
          const next = await runTengriAction<TengriCodexRun | null>(
            { action: 'codex-run', agentId: candidate.agentId, runId: candidate.runId },
            AbortSignal.any([controller.signal, AbortSignal.timeout(TENGRI_UNARY_TIMEOUT_MS)]),
          )
          if (!current()) return
          if (
            next?.agentId === candidate.agentId &&
            next.threadId === candidate.threadId &&
            next.runId === candidate.runId &&
            next.state.phase !== phase
          ) {
            phase = next.state.phase
            setWorkspaceRuns((runs) =>
              current()
                ? runs.flatMap((run) =>
                    run.agentId === candidate.agentId &&
                    run.threadId === candidate.threadId &&
                    run.runId === candidate.runId
                      ? codexRunIsTerminal(next)
                        ? []
                        : [next]
                      : [run],
                  )
                : runs,
            )
            if (codexRunIsTerminal(next)) return
          }
        } catch {
          // Keep the last confirmed busy state. A background outage must never
          // change recovery, admission, or errors in the selected conversation.
        }
        if (current()) timer = setTimeout(() => void refresh(), 5_000)
      }
      void refresh()
    }
  }, [account?.authenticated, agentId, threadId, workspaceRuns])

  useEffect(() => {
    const observers = backgroundRunObservers.current
    return () => {
      for (const observer of observers.values()) observer.stop()
      observers.clear()
    }
  }, [])

  useEffect(() => {
    if (!runMatchesThread || !run || !codexRunIsTerminal(run)) return
    // A claim can finish between active-run enumeration and snapshot readback.
    // Apply terminal bookkeeping regardless of which endpoint supplied the run.
    const recoveredFailure = runRecoveryFailure.current
    runRecoveryFailure.current = undefined
    if ('turnId' in run.state && run.state.turnId) completedTurns.current.add(run.state.turnId)
    setWorkspaceRuns((current) =>
      current.some((candidate) => candidate.runId === run.runId)
        ? current.filter((candidate) => candidate.runId !== run.runId)
        : current,
    )
    setCurrentActiveTurnId('')
    const reason = 'reason' in run.state && run.state.phase !== 'unconfirmed' ? run.state.reason : undefined
    setError((current) => reason ?? (current === recoveredFailure ? '' : current))
  }, [run, runMatchesThread, setCurrentActiveTurnId])

  useEffect(() => {
    if (!runId || !threadId || selectedRunTerminal) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function refresh() {
      try {
        // The workspace poll already fetched this exact snapshot. Only fetch separately
        // during recovery or when the run leaves the active set and needs its final result.
        const recovered = recoveredRunRef.current
        const next =
          recovered ??
          (await runTengriAction<TengriCodexRun>({ action: 'codex-run', agentId, runId }, controller.signal))
        if (controller.signal.aborted) return
        if (next.threadId !== threadId || next.agentId !== agentId || next.runId !== runId) {
          throw new Error('Agent run recovery returned a different conversation')
        }
        const recoveredFailure = runRecoveryFailure.current
        runRecoveryFailure.current = undefined
        setError((current) => (current === recoveredFailure ? '' : current))
        setRun(next)
        if (next.state.phase === 'waiting_for_approval' && !completedTurns.current.has(next.state.turnId)) {
          for (const approval of next.state.approvals) {
            const raw = approval.raw as { method?: string; params?: { turnId?: string; itemId?: string } }
            const event = parseCodexEvent(
              JSON.stringify({
                sequence: 0,
                kind: 'approval',
                method: raw.method,
                threadId,
                turnId: raw.params?.turnId || '',
                itemId: raw.params?.itemId || '',
                text: '',
                approvalId: approval.approvalId,
                rawJson: JSON.stringify(raw),
              }),
            )
            if (event && !resolvedApprovals.current.has(event.approvalId))
              setEvents((current) =>
                resolvedApprovals.current.has(event.approvalId) ||
                current.some((candidate) => candidate.approvalId === event.approvalId)
                  ? current
                  : [...current, event],
              )
          }
        }
        if (
          'turnId' in next.state &&
          next.state.turnId &&
          !completedTurns.current.has(next.state.turnId) &&
          !codexRunIsTerminal(next)
        ) {
          setCurrentActiveTurnId(next.state.turnId)
        }
        if (codexRunIsTerminal(next)) return
      } catch (cause) {
        if (controller.signal.aborted) return
        runRecoveryFailure.current = runRecoveryError(cause, 'Agent run could not be recovered')
        setError(runRecoveryFailure.current)
      }
      // Recheck the latest workspace snapshot locally. Keeping this effect stable
      // lets a slow final-status request finish while other conversations update.
      timer = setTimeout(() => void refresh(), 2000)
    }
    void refresh()
    return () => {
      controller.abort()
      if (timer) clearTimeout(timer)
    }
  }, [agentId, threadId, runId, runPending, selectedRunTerminal, setCurrentActiveTurnId])

  useEffect(() => {
    const prompt = promptRef.current
    if (
      !window.matchMedia('(pointer:coarse)').matches &&
      active &&
      prompt &&
      !prompt.disabled &&
      document.activeElement === prompt.closest('[data-window-id]')
    ) {
      prompt.focus({ preventScroll: true })
    }
  }, [account?.authenticated, active, replayRecovering, threadReady])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refreshAccount = useCallback(
    async (signal?: AbortSignal, clearError = true, expectedLoginId = '') => {
      if (expectedLoginId && loginIdRef.current !== expectedLoginId) return null
      const generation = ++accountRefreshGeneration.current
      try {
        const next = await runTengriAction<TengriCodexAccount>({ action: 'codex-account', agentId }, signal)
        if (
          signal?.aborted ||
          !mountedRef.current ||
          !codexAccountRefreshIsCurrent(
            generation,
            accountRefreshGeneration.current,
            expectedLoginId,
            loginIdRef.current,
          )
        ) {
          return null
        }
        setAccount(next)
        if (next.authenticated) {
          loginIdRef.current = ''
          setLogin(null)
        }
        if (clearError) setError('')
        return next
      } catch (cause) {
        if (
          signal?.aborted ||
          !mountedRef.current ||
          !codexAccountRefreshIsCurrent(
            generation,
            accountRefreshGeneration.current,
            expectedLoginId,
            loginIdRef.current,
          )
        ) {
          return null
        }
        setError(cause instanceof Error ? cause.message : 'Codex account unavailable')
        return null
      }
    },
    [agentId],
  )

  const recoverLogin = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await runTengriAction<TengriCodexLogin | null>({ action: 'codex-login-status', agentId }, signal)
        if (signal?.aborted || !mountedRef.current || loginIdRef.current) return
        if (!next) {
          await refreshAccount(signal, false)
          return
        }
        const expiresAt = Date.parse(next.expiresAt)
        if (!Number.isFinite(expiresAt)) {
          setError('Codex returned an invalid device-login deadline. Start a new login.')
          return
        }
        if (expiresAt <= Date.now()) {
          await refreshAccount(signal, false)
          return
        }
        loginIdRef.current = next.loginId
        setLogin(next)
        setError('')
      } catch (cause) {
        if (!signal?.aborted && mountedRef.current) {
          setError(cause instanceof Error ? cause.message : 'Codex device login state is unavailable')
        }
      }
    },
    [agentId, refreshAccount],
  )

  const refreshAccountAndRecoverLogin = useCallback(async () => {
    initialLoginCheck.current?.abort()
    const controller = new AbortController()
    initialLoginCheck.current = controller
    const { signal } = controller
    setError('')
    setSlowLoginCheck(false)
    const timer = window.setTimeout(() => {
      if (!signal.aborted) setSlowLoginCheck(true)
    }, 2_000)
    try {
      const next = await refreshAccount(signal)
      if (next && !next.authenticated && !signal.aborted) await recoverLogin(signal)
    } finally {
      window.clearTimeout(timer)
      if (initialLoginCheck.current === controller) initialLoginCheck.current = null
    }
  }, [recoverLogin, refreshAccount])

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const sync = () => {
      preview.setCompact(root.clientWidth < 780)
      setWide(root.clientWidth >= 560)
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(root)
    return () => observer.disconnect()
  }, [account?.authenticated, preview.setCompact])

  useLayoutEffect(() => {
    setDrawerOpen(false)
  }, [wide, preview.visible])

  useEffect(() => {
    if (!focusComposerRequested.current || !active || compactDrawerOpen || promptRef.current?.disabled) return
    focusComposerRequested.current = false
    requestAnimationFrame(() => promptRef.current?.focus({ preventScroll: true }))
  }, [active, compactDrawerOpen, replayRecovering, submitting, threadId, threadReady])

  useEffect(() => {
    void refreshAccountAndRecoverLogin()
    return () => initialLoginCheck.current?.abort()
  }, [refreshAccountAndRecoverLogin])

  useEffect(() => {
    if (!account?.authenticated) return
    const controller = new AbortController()
    let timer = 0
    let retryDelay = 1_000
    setModels(null)
    setModelError('')
    const load = async () => {
      try {
        const models = await loadCodexModels(agentId, controller.signal)
        if (!controller.signal.aborted) {
          setModels(models)
          setModelError('')
        }
      } catch (cause: unknown) {
        if (!controller.signal.aborted) {
          setModelError(cause instanceof Error ? cause.message : 'Codex models could not be loaded')
          if (retryableReadFailure(cause)) {
            timer = window.setTimeout(() => void load(), retryDelay)
            retryDelay = Math.min(retryDelay * 2, 30_000)
          }
        }
      }
    }
    void load()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [account?.authenticated, agentId, modelReload])

  useEffect(() => {
    if (!login || account?.authenticated) return
    const expiresAt = Date.parse(login.expiresAt)
    if (!Number.isFinite(expiresAt)) {
      loginIdRef.current = ''
      setLogin(null)
      setError('Codex returned an invalid device-login deadline. Start a new login.')
      return
    }
    let stopped = false
    let timer = 0
    const refresh = async () => {
      if (Date.now() >= expiresAt) {
        loginIdRef.current = ''
        setLogin(null)
        setError('The device code expired. Start a new Codex login.')
        return
      }
      await refreshAccount(undefined, false, login.loginId)
      if (!stopped) timer = window.setTimeout(() => void refresh(), 2_500)
    }
    timer = window.setTimeout(() => void refresh(), 2_500)
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [account?.authenticated, login, refreshAccount])

  const commitThreadState = useCallback(
    (thread: TengriCodexThread, commitActiveTurn = true) => {
      const restored = commitThread(conversationKey, thread, threadIdRef, setThreadId, setHistoryItems)
      olderRequest.current?.abort()
      olderRequest.current = null
      olderCursors.current.clear()
      setOlderCursor(thread.olderCursor)
      setOlderState('idle')
      setHistoryFailure(null)
      pinnedScrollTop.current = 0
      setFollowingConversation(true)
      const sequence = thread.eventSequence
      const restoredById = new Map(restored.historyItems.map((item) => [item.id, item]))
      const itemSequences = new Map(Object.entries(thread.itemEventSequences ?? {}))
      restoredHistoryRef.current = restoredById
      restoredItemSequencesRef.current = itemSequences
      restoredHistorySequenceRef.current = sequence
      setRestoredHistorySequence(sequence)
      retainedEvents.current = reconcileCodexEventsWithRestoredHistory(
        retainedEvents.current,
        restoredById,
        sequence,
        itemSequences,
      )
      setEvents((current) => reconcileCodexEventsWithRestoredHistory(current, restoredById, sequence, itemSequences))
      for (const [clientId, turnId] of restored.clientTurnIds) clientTurnIds.current.set(clientId, turnId)
      for (const turnId of restored.completedTurnIds) completedTurns.current.add(turnId)
      const activeTurnId = codexReconciledActiveTurnId(
        commitActiveTurn ? restored.activeTurnId : activeTurnIdRef.current,
        completedTurns.current,
      )
      setCurrentActiveTurnId(activeTurnId)
      return { ...restored, activeTurnId }
    },
    [conversationKey, setCurrentActiveTurnId],
  )

  useEffect(() => {
    if (!account?.authenticated || !threadId || threadReady) return
    const controller = new AbortController()
    threadStartupController.current = controller
    let timer = 0
    let retryDelay = 1_000
    controller.signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true })
    const generation = ++threadResumeGeneration.current
    const current = () =>
      !controller.signal.aborted &&
      codexResumeCommitIsCurrent(generation, threadResumeGeneration.current, threadId, threadIdRef.current)
    const resume = async () => {
      if (!current()) return
      setHistoryFailure(null)
      const resumeSequence = lastEventSequence.current
      omissionDuringResume.current = 0
      try {
        const thread = await runTengriAction<TengriCodexThread>(
          { action: 'resume-thread', agentId, threadId },
          controller.signal,
        )
        if (!current()) return
        // A gap can arrive after the server captured this snapshot. Coalesce
        // those events and keep the composer paused until history catches up.
        if (omissionDuringResume.current > thread.eventSequence) {
          setThreadResumeRevision((revision) => revision + 1)
          return
        }
        commitThreadState(thread, lastTurnLifecycleSequence.current <= resumeSequence)
        setThreadReady(true)
        replayRecoveryRef.current = false
        setReplayRecovering(false)
        setError('')
      } catch (cause: unknown) {
        if (current()) {
          const denied = cause instanceof TengriRequestError && cause.status === 403
          setHistoryFailure(denied ? 'denied' : 'other')
          if (denied) {
            setError((current) => (current instanceof AgentConnectionError ? '' : current))
          } else {
            setError(runRecoveryError(cause, 'This conversation could not be loaded.'))
          }
          if (retryableReadFailure(cause)) {
            timer = window.setTimeout(() => void resume(), retryDelay)
            retryDelay = Math.min(retryDelay * 2, 30_000)
          } else {
            replayRecoveryRef.current = false
            setReplayRecovering(false)
          }
        }
      }
    }
    void resume()
    return () => {
      controller.abort()
      if (threadStartupController.current === controller) threadStartupController.current = null
    }
  }, [account?.authenticated, agentId, commitThreadState, threadId, threadReady, threadResumeRevision])

  useEffect(() => () => olderRequest.current?.abort(), [])

  useLayoutEffect(() => {
    const conversation = conversationRef.current
    if (conversation && distanceFromBottom.current !== null) {
      conversation.scrollTop = conversation.scrollHeight - distanceFromBottom.current
      pinnedScrollTop.current = conversation.scrollTop
      distanceFromBottom.current = null
    }
  }, [historyItems])

  async function loadOlderMessages() {
    if (!threadReady || !threadId || !olderCursor || olderRequest.current) return
    const controller = new AbortController()
    olderRequest.current = controller
    setOlderState('loading')
    try {
      const page = await runTengriAction<TengriCodexThread>(
        { action: 'resume-thread', agentId, threadId, cursor: olderCursor },
        controller.signal,
      )
      if (controller.signal.aborted) return
      if (page.olderCursor === olderCursor || (page.olderCursor && olderCursors.current.has(page.olderCursor))) {
        throw new Error('Repeated conversation cursor')
      }
      const sequences = new Map(restoredItemSequencesRef.current)
      for (const [id, sequence] of Object.entries(page.itemEventSequences ?? {})) {
        if (sequences.has(id)) throw new Error('Overlapping conversation windows')
        sequences.set(id, sequence)
      }
      const earlier = codexTranscriptFromThread(page.rawJson, page.itemEventSequences)
      const restored = new Map(restoredHistoryRef.current)
      for (const item of earlier) restored.set(item.id, item)
      restoredHistoryRef.current = restored
      restoredItemSequencesRef.current = sequences
      olderCursors.current.add(olderCursor)
      const conversation = conversationRef.current
      if (conversation) distanceFromBottom.current = conversation.scrollHeight - conversation.scrollTop
      setFollowingConversation(false)
      setHistoryItems((current) => [...earlier, ...current])
      setOlderCursor(page.olderCursor)
      setOlderState('idle')
    } catch {
      if (!controller.signal.aborted) setOlderState('failed')
    } finally {
      if (olderRequest.current === controller) olderRequest.current = null
    }
  }

  const recoverThreadState = useCallback(() => {
    if (!threadIdRef.current || replayRecoveryRef.current) return
    threadStartupController.current?.abort()
    olderRequest.current?.abort()
    replayRecoveryRef.current = true
    setThreadReady(false)
    setReplayRecovering(true)
    setHistoryFailure(null)
    setError('')
    setThreadResumeRevision((revision) => revision + 1)
  }, [])

  // The sidebar and conversation share one recovery action. Never replay
  // a message or interrupt a healthy conversation to refresh the sidebar.
  const refreshChats = useCallback(() => {
    setSessionRevision((revision) => revision + 1)
    if (historyDenied) recoverThreadState()
  }, [historyDenied, recoverThreadState])

  useEffect(() => {
    if (!account?.authenticated) return
    window.addEventListener('focus', refreshChats)
    window.addEventListener('online', refreshChats)
    return () => {
      window.removeEventListener('focus', refreshChats)
      window.removeEventListener('online', refreshChats)
    }
  }, [account?.authenticated, refreshChats])

  useEffect(() => {
    if (!accountChecked) return
    setEventStreamState('connecting')
    let pending: TengriCodexEvent[] = []
    let frame = 0
    const flush = () => {
      cancelAnimationFrame(frame)
      frame = 0
      if (!pending.length) return
      const batch = pending
      pending = []
      const retainedKeys = new Set(retainedEvents.current.map(codexEventKey))
      setEvents((current) =>
        batch.reduce(
          (next, event) =>
            codexEventMatchesThread(event, threadIdRef.current) &&
            !(event.kind === 'approval' && resolvedApprovals.current.has(event.approvalId)) &&
            (!codexEventIsIndependentOfThreadSnapshot(event) || retainedKeys.has(codexEventKey(event)))
              ? appendCodexEventAfterRestore(
                  next,
                  event,
                  restoredHistoryRef.current,
                  restoredHistorySequenceRef.current,
                  restoredItemSequencesRef.current,
                )
              : next,
          current.filter(
            (event) =>
              (event.kind !== 'approval' && !codexEventIsRuntimeError(event)) || retainedKeys.has(codexEventKey(event)),
          ),
        ),
      )
    }
    const onMessage = (message: MessageEvent<string>) => {
      const parsed = parseCodexEvent(message.data)
      if (!parsed) {
        setError('Agent returned an invalid event')
        return
      }
      const currentThread = threadIdRef.current
      const event = codexEventWithThread(parsed, currentThread)
      lastEventSequence.current = Math.max(lastEventSequence.current, event.sequence)
      // A replay gap requests a fresh snapshot. Keep it out of retained chat history.
      if (event.method === 'tengri/replayWarning') {
        if (codexEventMatchesThread(event, currentThread)) recoverThreadState()
        return
      }
      if (codexEventIsReplayOmission(event)) {
        if (codexEventMatchesThread(event, currentThread) && event.sequence > restoredHistorySequenceRef.current) {
          if (replayRecoveryRef.current) {
            omissionDuringResume.current = Math.max(omissionDuringResume.current, event.sequence)
          } else {
            recoverThreadState()
          }
        }
        return
      }
      if (
        ['thread/started', 'thread/name/updated', 'thread/archived', 'thread/unarchived', 'turn/completed'].includes(
          event.method,
        )
      ) {
        setSessionRevision((current) => current + 1)
      }
      const resolvedApprovalId = codexResolvedApprovalId(event)
      if (resolvedApprovalId) retireApproval(resolvedApprovalId)
      if (event.kind === 'approval' && resolvedApprovals.current.has(event.approvalId)) return
      if (
        codexEventIsIndependentOfThreadSnapshot(event) ||
        codexResolvedApprovalId(event) ||
        codexEventConfirmsRuntimeReady(event) ||
        event.method === 'turn/completed'
      ) {
        retainedEvents.current = appendCodexEvent(retainedEvents.current, event).filter(
          codexEventIsIndependentOfThreadSnapshot,
        )
      }
      if (!codexEventMatchesThread(event, currentThread)) return
      for (const [clientId, turnId] of codexEventClientTurnIds(event)) clientTurnIds.current.set(clientId, turnId)
      const eventMethod = event.method.toLowerCase()
      if (eventMethod === 'account/login/completed') {
        const activeLoginId = loginIdRef.current
        if (codexLoginCompletionIsUncorrelated(event)) {
          void refreshAccount(undefined, false, activeLoginId)
          return
        }
        if (!codexLoginCompletionMatches(event, activeLoginId)) return
      }
      pending.push(event)
      if (pending.length >= 100) flush()
      else if (!frame) frame = requestAnimationFrame(flush)
      if (eventMethod === 'account/login/completed') {
        const completionError = codexLoginCompletionError(event)
        loginIdRef.current = ''
        setLogin(null)
        void refreshAccount(undefined, !completionError).then((next) => {
          if (!next || next.authenticated || !mountedRef.current) return
          setError(completionError || 'Codex device login did not complete. Start a new login.')
        })
      } else if (event.method === 'turn/started' && event.turnId && !completedTurns.current.has(event.turnId)) {
        lastTurnLifecycleSequence.current = Math.max(lastTurnLifecycleSequence.current, event.sequence)
        setCurrentActiveTurnId(event.turnId)
      } else if (event.method === 'turn/completed' && event.turnId) {
        lastTurnLifecycleSequence.current = Math.max(lastTurnLifecycleSequence.current, event.sequence)
        completedTurns.current.add(event.turnId)
        if (activeTurnIdRef.current === event.turnId) setCurrentActiveTurnId('')
      }
    }
    const stop = watchTengriEvents(
      () => `/api/tengri/events?agentId=${encodeURIComponent(agentId)}&after=${lastEventSequence.current}`,
      {
        onMessage,
        onOpen: () => setEventStreamState('connected'),
        onError: () => {
          reportBrowserFailure('codex.events.reconnect')
          setEventStreamState('reconnecting')
        },
      },
    )
    return () => {
      stop()
      flush()
    }
  }, [accountChecked, agentId, recoverThreadState, refreshAccount, retireApproval, setCurrentActiveTurnId])

  useLayoutEffect(() => {
    if (!active || !followingConversation || (threadId && !threadReady)) return
    const conversation = conversationRef.current
    const content = conversationContentRef.current
    if (!conversation || !content) return
    // Pin before paint. A second animation frame can outlive a scroll up
    // and pull the reader back to the end of a restored or expanding thread.
    const follow = () => {
      conversation.scrollTop = conversation.scrollHeight
      pinnedScrollTop.current = conversation.scrollTop
    }
    follow()
    const observer = new ResizeObserver(() => {
      // Scrolling up and receiving a new message can happen in the same frame,
      // before React disconnects this observer. Respect the reader's position.
      if (conversation.scrollTop < pinnedScrollTop.current && !nearConversationEnd(conversation)) return
      follow()
    })
    observer.observe(conversation)
    observer.observe(content)
    return () => observer.disconnect()
  }, [account?.authenticated, active, followingConversation, threadId, threadReady])

  const historyIds = useMemo(() => new Set(historyItems.map((item) => item.id)), [historyItems])
  const historyById = useMemo(() => new Map(historyItems.map((item) => [item.id, item])), [historyItems])
  const renderedEvents = useMemo(
    () =>
      events
        .filter((event) => codexEventShouldRender(event, threadId, historyIds, restoredHistorySequence))
        .map((event) => ({
          event,
          text: codexEventDisplayText(event),
          activityTitle: codexEventActivityTitle(event),
          subagent: codexEventSubagent(event),
          imageGeneration: codexEventImageGeneration(event),
          appPreview: codexEventAppPreview(event),
          fileChanges: codexEventFileChanges(event),
          questionRequest: codexEventAsyncQuestionRequest(event),
        }))
        .filter(
          ({ event, text, questionRequest, appPreview, subagent }) =>
            Boolean(subagent) ||
            Boolean(appPreview) ||
            Boolean(text) ||
            Boolean(questionRequest) ||
            event.kind === 'approval' ||
            event.kind === 'warning' ||
            event.kind === 'error',
        ),
    [events, historyIds, restoredHistorySequence, threadId],
  )
  const announcement = renderedEvents.findLast((entry) => entry.appPreview)
  const latest = announcement?.event.sequence ?? 0
  const trigger = useMemo(
    () =>
      events.findLast(
        (event) =>
          event.threadId === threadId &&
          event.sequence > Math.max(latest, restoredHistorySequence) &&
          (codexEventStartsApp(event) || codexEventOpensApp(event)),
      ),
    [events, threadId, latest, restoredHistorySequence],
  )
  const explicit = trigger && codexEventOpensApp(trigger)
  const suggested = useMemo(
    () => [...historyItems, ...renderedEvents].flatMap((entry) => (entry.appPreview ? [entry.appPreview] : [])),
    [historyItems, renderedEvents],
  )
  const restored = historyItems.findLast((item) => item.appPreview || item.previewCommand)?.appPreview
  useEffect(() => {
    if (!side && threadReady && announcement?.appPreview && announcement.event.threadId === threadId) {
      preview.announce(announcement.appPreview, announcement.event.sequence, announcement.event.itemId)
    }
  }, [side, threadId, threadReady, announcement, preview.announce])

  const selected = preview.target ?? announcement?.appPreview ?? restored
  const discovery = useAppDiscovery({
    active: !side && active && Boolean(account?.authenticated) && (!threadId || threadReady),
    agentId,
    threadId,
    registrationId: selected?.registration ?? (selected?.navigate ? '' : threadId),
    launch: explicit ? undefined : trigger?.itemId,
    command: explicit ? trigger.itemId : undefined,
    suggested,
    preview,
    address: launcherRef,
    appAddress: previewAddress,
  })

  const restoredItemUpdates = useMemo(
    () =>
      new Map(
        renderedEvents
          .filter(({ event }) =>
            codexEventSupersedesRestoredItem(event, historyById.get(event.itemId), restoredHistorySequence),
          )
          .map((update) => [update.event.itemId, update]),
      ),
    [historyById, renderedEvents, restoredHistorySequence],
  )

  const fileChanges = useMemo(() => latestChanges([...historyItems, ...renderedEvents]), [historyItems, renderedEvents])
  const questionItems = useMemo(
    () => [
      ...historyItems.map((item) => {
        const update = restoredItemUpdates.get(item.id)
        return update ? { kind: update.event.kind, text: update.text, questionRequest: update.questionRequest } : item
      }),
      ...renderedEvents
        .filter((update) => restoredItemUpdates.get(update.event.itemId) !== update)
        .map(({ event, text, questionRequest }) => ({ kind: event.kind, text, questionRequest })),
    ],
    [historyItems, renderedEvents, restoredItemUpdates],
  )
  const answeredAsyncQuestions = useMemo(
    () => new Set([...(resolvedAsyncQuestions.get(threadId) ?? []), ...codexAnsweredAsyncQuestions(questionItems)]),
    [resolvedAsyncQuestions, threadId, questionItems],
  )
  useEffect(() => {
    if (!answeredAsyncQuestions.size) return
    setEvents((current) => retireCodexAsyncQuestions(current, threadId, answeredAsyncQuestions))
    setResolvedAsyncQuestions((current) => {
      if ([...answeredAsyncQuestions].every((key) => current.get(threadId)?.has(key))) return current
      return new Map(current).set(threadId, new Set([...(current.get(threadId) ?? []), ...answeredAsyncQuestions]))
    })
  }, [answeredAsyncQuestions, threadId])
  const asyncInputPending = questionItems.some((item) =>
    item.questionRequest?.fields.some((field) => !answeredAsyncQuestions.has(field.key)),
  )

  const transcriptCards = [
    ...historyItems.map((item) => {
      const update = restoredItemUpdates.get(item.id)
      return {
        id: item.id,
        kind: item.kind,
        appPreview: update?.appPreview ?? item.appPreview,
        imageGeneration: update?.imageGeneration ?? item.imageGeneration,
        subagent: update?.subagent ?? item.subagent,
        text: update?.text ?? item.text,
        card: update ? (
          renderEvent(update)
        ) : item.questionRequest ? (
          renderAsyncQuestions(item.id, item.questionRequest, item.text)
        ) : (
          <CodexEventCard
            key={`wrap-${threadId}-${item.id}-${item.kind}`}
            agentId={agentId}
            activityTitle={item.activityTitle}
            imageGeneration={item.imageGeneration}
            kind={item.kind}
            text={item.text}
          />
        ),
      }
    }),
    ...renderedEvents
      .filter((update) => restoredItemUpdates.get(update.event.itemId) !== update)
      .map((update) => ({
        id: update.event.itemId || codexEventWrapperKey(update.event),
        kind: update.event.kind,
        appPreview: update.appPreview,
        imageGeneration: update.imageGeneration,
        subagent: update.subagent,
        text: update.text,
        card: renderEvent(update),
      })),
  ]
  const names = subagentNames(transcriptCards)
  const currentSubmissions = submittedPrompts.filter((prompt) => prompt.threadId === threadId)
  const { pending: pendingPrompts, matches: livePromptMatches } = reconcileSubmittedPrompts(
    transcriptCards,
    currentSubmissions,
  )
  // A live echo can be evicted or excluded by a later snapshot. Retire our accepted
  // copy only once authoritative history contains it, while suppressing live duplicates.
  const { acknowledged, matchedItemIds } = reconcileSubmittedPrompts(historyItems, currentSubmissions)
  useEffect(() => {
    if (acknowledged.size) {
      setSubmittedPrompts((current) =>
        current
          .filter((prompt) => !acknowledged.has(prompt.id))
          .map((prompt) =>
            prompt.threadId === threadId
              ? {
                  ...prompt,
                  previousItemIds: new Set([...prompt.previousItemIds, ...matchedItemIds]),
                }
              : prompt,
          ),
      )
    }
  }, [acknowledged, matchedItemIds, threadId])
  useEffect(() => {
    if (
      !currentSubmissions.some(
        (prompt) => retainSubmittedPromptImages(prompt, livePromptMatches.get(prompt.id)) !== prompt,
      )
    )
      return
    setSubmittedPrompts((current) =>
      current.map((prompt) =>
        prompt.threadId === threadId ? retainSubmittedPromptImages(prompt, livePromptMatches.get(prompt.id)) : prompt,
      ),
    )
  }, [currentSubmissions, livePromptMatches, threadId])
  useEffect(() => {
    if (approvalMode !== 'auto' || !runRecovered || !runCanAcceptApprovals) return
    for (const { event } of renderedEvents) {
      const decision = automaticApprovalDecision(event)
      if (
        !decision ||
        !event.approvalId ||
        autoApprovalAttempts.current.has(event.approvalId) ||
        resolvingApprovals.has(event.approvalId)
      )
        continue
      autoApprovalAttempts.current.add(event.approvalId)
      void resolveApproval(event, decision)
    }
  }, [approvalMode, renderedEvents, resolvingApprovals, resolveApproval, runRecovered, runId, runCanAcceptApprovals])
  for (const { prompt, beforeItemId } of pendingPrompts) {
    const index = transcriptCards.findIndex((item) => item.id === beforeItemId)
    transcriptCards.splice(index < 0 ? transcriptCards.length : index, 0, {
      id: prompt.id,
      kind: 'user-message',
      text: prompt.text,
      imageGeneration: undefined,
      subagent: undefined,
      appPreview: undefined,
      card: (
        <CodexEventCard
          key={prompt.id}
          agentId={agentId}
          kind="user-message"
          text={prompt.text}
          images={prompt.images}
        />
      ),
    })
  }

  function renderEvent({
    event,
    text,
    activityTitle,
    questionRequest,
    imageGeneration,
  }: (typeof renderedEvents)[number]) {
    if (questionRequest) return renderAsyncQuestions(event.itemId, questionRequest, text)
    const question = codexQuestionRequest(event)
    if (question)
      return (
        <CodexQuestionCard
          key={event.approvalId}
          agentId={agentId}
          runId={runMatchesThread ? runId : ''}
          approvalId={event.approvalId}
          request={question}
          onAnswered={() => retireApproval(event.approvalId)}
        />
      )
    if (
      approvalMode === 'auto' &&
      automaticApprovalDecision(event) &&
      (!autoApprovalAttempts.current.has(event.approvalId) || resolvingApprovals.has(event.approvalId))
    )
      return null
    return (
      <CodexEventCard
        key={codexEventWrapperKey(event)}
        agentId={agentId}
        activityTitle={activityTitle}
        imageGeneration={imageGeneration}
        approvalDecisions={event.kind === 'approval' ? codexApprovalDecisions(event) : undefined}
        approvalTitle={codexApprovalTitle(event)}
        approvalId={event.approvalId}
        kind={event.kind}
        onResolveApproval={event.kind === 'approval' ? (decision) => void resolveApproval(event, decision) : undefined}
        resolvingApproval={resolvingApprovals.has(event.approvalId)}
        text={text}
      />
    )
  }

  function renderAsyncQuestions(itemId: string, request: QuestionRequest, text: string) {
    const fields = request.fields.filter((field) => !answeredAsyncQuestions.has(field.key))
    if (!fields.length)
      return (
        <CodexEventCard
          key={`answered-${itemId}`}
          kind="assistant-text"
          agentId={agentId}
          text={text || request.fields.map((field) => field.title).join('\n\n')}
        />
      )
    const pending = { ...request, fields }
    return (
      <div key={`${threadId}:${itemId}:${fields.map((field) => field.key).join(',')}`} className="space-y-3">
        {text ? <CodexEventCard agentId={agentId} kind="assistant-text" text={text} /> : null}
        <CodexQuestionCard
          agentId={agentId}
          runId=""
          approvalId=""
          request={pending}
          disabled={submitting || !threadReady || replayRecovering || !runRecovered || (!activeTurnId && !canStartTurn)}
          onRespond={async (response) => {
            if ('answers' in response && Object.keys(response.answers).length === 0) return
            await send({ text: codexAsyncQuestionReply(pending, response) })
          }}
          onAnswered={() => retireAsyncQuestions(fields.map((field) => field.key))}
        />
      </div>
    )
  }

  function retireAsyncQuestions(keys: string[]) {
    setResolvedAsyncQuestions((current) =>
      new Map(current).set(threadId, new Set([...(current.get(threadId) ?? []), ...keys])),
    )
  }

  function commitImages(next: DraftImage[]) {
    imagesRef.current = next
    setImages(next)
  }

  async function attachImages(files: File[]) {
    if (!files.length || replayRecovering || (threadId && !threadReady)) return
    const pending = files.map((file) => ({
      id: crypto.randomUUID(),
      name: file.name || 'Pasted image',
      size: file.size,
      input: null,
    }))
    const next = [...imagesRef.current, ...pending]
    if (
      next.length > MAX_CODEX_IMAGES ||
      next.reduce((total, image) => total + image.size, 0) > MAX_CODEX_TOTAL_IMAGE_BYTES
    ) {
      setError('Attach at most 4 images and 8 MiB total.')
      return
    }
    setError('')
    commitImages(next)
    await Promise.all(
      files.map(async (file, index) => {
        const id = pending[index].id
        try {
          const input = await readCodexImage(file)
          if (mountedRef.current)
            commitImages(imagesRef.current.map((image) => (image.id === id ? { ...image, input } : image)))
        } catch (cause) {
          if (!mountedRef.current) return
          commitImages(imagesRef.current.filter((image) => image.id !== id))
          setError(cause instanceof Error ? cause.message : 'The image could not be read.')
        }
      }),
    )
  }

  function changePreview(next: Parameters<typeof preview.change>[0]) {
    document.getElementById(previewId)?.focus({ preventScroll: true })
    preview.change(next)
  }

  function closePreview() {
    discovery.dismiss()
    preview.reviews.clear()
    preview.setTab(preview.target ? 'app' : 'start')
    preview.setMode('closed')
    requestAnimationFrame(() => previewToggle.current?.focus())
  }

  function commitElement(element: PreviewElement | undefined) {
    elementRef.current = element
    setSelectedElement(element)
  }

  function currentDraft(): ChatDraft {
    return { text: composer.get(), images: imagesRef.current, element: elementRef.current }
  }

  function restoreComposer(draft?: ChatDraft) {
    setPrompt(draft?.text ?? '')
    commitImages(draft?.images ?? [])
    commitElement(draft?.element)
  }

  async function send(answer?: { text: string }) {
    const original: ChatDraft = answer ? { text: answer.text, images: [] } : currentDraft()
    const draftImages = original.images
    const inputImages = draftImages.flatMap((image) => (image.input ? [image.input] : []))
    if (
      (!original.text.trim() && !inputImages.length) ||
      sendBlocked ||
      inputImages.length !== draftImages.length ||
      (Boolean(threadId) && !runRecovered) ||
      submitting ||
      replayRecovering ||
      replayRecoveryRef.current ||
      (threadId && !threadReady) ||
      (!activeTurnIdRef.current &&
        !canStartTurn &&
        !(run && 'turnId' in run.state && run.state.turnId && completedTurns.current.has(run.state.turnId)))
    ) {
      if (answer) throw new Error('Wait for the conversation to be ready before sending your answer.')
      return
    }
    if (activeTurnIdRef.current && !runMatchesThread) {
      if (answer) throw new Error('The active run has not been recovered yet. Try your answer again shortly.')
      return
    }
    const text = [original.text.trim(), original.element && describeElement(original.element)]
      .filter(Boolean)
      .join('\n\n')
    const selectedConversation = conversationSelection.current
    if (!threadId) {
      // A late initial workspace discovery must not steal a newly submitted draft.
      recoverInitialRun.current = false
      creatingDraftRef.current = { selection: selectedConversation }
    }
    submission.current = { threadId, operation: null }
    let submittedThread = threadId
    setSubmitting(true)
    setFollowingConversation(true)
    setError('')
    const previousItemIds = new Set(transcriptCards.map((item) => item.id))
    const submissionId = crypto.randomUUID()
    setSubmittedPrompts((current) => [
      ...current,
      {
        id: submissionId,
        threadId: threadIdRef.current,
        text: [text, ...inputImages.map(() => '[Image]')].filter(Boolean).join('\n'),
        images: inputImages,
        previousItemIds,
      },
    ])
    if (!answer) {
      restoreComposer()
      draftsRef.current.delete(threadId)
    }
    let sentOperation: { key: string; id: string } | undefined
    try {
      if (!activeTurnIdRef.current && run && !codexRunIsTerminal(run)) {
        await waitForRunCompletion(agentId, run.runId, threadId)
      }
      const currentThread = await ensureThread(selectedConversation)
      submittedThread = currentThread.id
      submission.current = { threadId: currentThread.id, operation: null }
      const operationKey = `tengri-operation:${agentId}:${currentThread.id}`
      let operation = await prepareCodexOperation(
        operationKey,
        { threadId: currentThread.id, text, images: inputImages },
        currentThread.activeTurnId || '',
        optionsRef.current,
      )
      sentOperation = { key: operationKey, id: operation.id }
      submission.current = { threadId: currentThread.id, operation }
      if (!operation.turnId && JSON.stringify(operation.options) !== JSON.stringify(optionsRef.current)) {
        setSelectionWarning('This retry uses the original model, reasoning effort and speed.')
      }
      setSubmittedPrompts((current) =>
        current.map((submitted) =>
          submitted.id === submissionId ? { ...submitted, threadId: currentThread.id } : submitted,
        ),
      )
      if (operation.turnId) {
        try {
          await runTengriAction<TengriCodexTurn>({
            action: 'steer-turn',
            runId,
            agentId,
            operationId: operation.id,
            threadId: currentThread.id,
            turnId: operation.turnId,
            text,
            images: inputImages,
          })
        } catch (cause) {
          if (!(cause instanceof TengriRequestError) || cause.code !== 'control_not_dispatched') throw cause
          completeCodexOperation(operationKey, operation.id)
          submission.current = { threadId: currentThread.id, operation: null }
          await waitForRunCompletion(agentId, runId, currentThread.id)
          completedTurns.current.add(operation.turnId)
          if (threadIdRef.current === currentThread.id) setCurrentActiveTurnId('')
          operation = await prepareCodexOperation(
            operationKey,
            { threadId: currentThread.id, text, images: inputImages },
            '',
            operation.options,
          )
          sentOperation = { key: operationKey, id: operation.id }
          submission.current = { threadId: currentThread.id, operation }
        }
      }
      if (!operation.turnId) {
        let accepted: TengriCodexRun
        try {
          accepted = await runTengriAction<TengriCodexRun>({
            action: 'send-turn',
            agentId,
            operationId: operation.id,
            threadId: currentThread.id,
            text,
            images: inputImages,
            ...operation.options,
          })
        } catch (cause) {
          if (!retryableReadFailure(cause)) throw cause
          try {
            const recovered = await runTengriAction<TengriCodexRun | null>({
              action: 'codex-run',
              agentId,
              runId: operation.id,
            })
            if (!recovered) throw cause
            accepted = recovered
          } catch {
            throw cause
          }
        }
        if (accepted.agentId !== agentId || accepted.threadId !== currentThread.id || accepted.runId !== operation.id)
          throw new Error('Message confirmation returned a different conversation')
        if (accepted.state.phase === 'rejected') {
          completeCodexOperation(operationKey, operation.id)
          throw new Error(accepted.state.reason)
        }
        setWorkspaceRuns((current) => [...current.filter((run) => run.threadId !== accepted.threadId), accepted])
        // An idle workspace has no polling timer. A local acknowledgement is not
        // proof that its snapshot will be refreshed, especially before turn/start.
        setRunRecoveryRevision((current) => current + 1)
        if (threadIdRef.current === currentThread.id) {
          setRun(accepted)
          setRunId(accepted.runId)
          if (
            !codexRunIsTerminal(accepted) &&
            'turnId' in accepted.state &&
            accepted.state.turnId &&
            !completedTurns.current.has(accepted.state.turnId)
          ) {
            setCurrentActiveTurnId(accepted.state.turnId)
          }
        }
      }
      completeCodexOperation(operationKey, operation.id)
      if (!answer)
        retireAsyncQuestions(
          questionItems.flatMap((item) => item.questionRequest?.fields.map((field) => field.key) ?? []),
        )
      setSessionRevision((current) => current + 1)
    } catch (cause) {
      if (cause instanceof TengriRequestError && cause.code === 'control_not_dispatched' && sentOperation)
        completeCodexOperation(sentOperation.key, sentOperation.id)
      if (answer) {
        setSubmittedPrompts((current) => current.filter((submitted) => submitted.id !== submissionId))
        throw cause
      }
      const stillSelected =
        (submittedThread && threadIdRef.current === submittedThread) ||
        conversationSelection.current === selectedConversation
      if (!submittedThread && !stillSelected && creatingDraftRef.current?.selection === selectedConversation) {
        const nextDraft = creatingDraftRef.current.draft
        setRecoverableDrafts((current) => [
          ...current,
          { id: submissionId, ...original },
          ...(hasDraft(nextDraft) ? [{ id: `${submissionId}:next`, ...nextDraft }] : []),
        ])
        setSubmittedPrompts((current) => current.filter((submitted) => submitted.id !== submissionId))
        return
      }
      const draft = stillSelected ? currentDraft() : draftsRef.current.get(submittedThread)
      const restoreDraft = !hasDraft(draft)
      if (!submittedThread && !restoreDraft) {
        setRecoverableDrafts((current) => [...current, { id: submissionId, ...original }])
        setSubmittedPrompts((current) => current.filter((submitted) => submitted.id !== submissionId))
      }
      if (restoreDraft) {
        setSubmittedPrompts((current) => current.filter((submitted) => submitted.id !== submissionId))
        draftsRef.current.set(submittedThread, original)
      }
      if (stillSelected) {
        setError(cause instanceof Error ? cause.message : 'Message could not be sent')
        if (restoreDraft) restoreComposer(original)
      }
    } finally {
      if (creatingDraftRef.current?.selection === selectedConversation) creatingDraftRef.current = null
      setSubmitting(false)
      submission.current = null
    }
  }

  async function ensureThread(selectedConversation: number) {
    if (threadId && threadReady) {
      return { id: threadId, activeTurnId: activeTurnIdRef.current }
    }
    const resumeSequence = lastEventSequence.current
    const thread = threadId
      ? await runTengriAction<TengriCodexThread>({ action: 'resume-thread', agentId, threadId })
      : await runTengriAction<TengriCodexThread>({ action: 'create-thread', agentId, ...optionsRef.current })
    if (conversationSelection.current !== selectedConversation) {
      if (!threadId && creatingDraftRef.current?.selection === selectedConversation) {
        const draft = creatingDraftRef.current.draft
        if (draft) draftsRef.current.set(thread.id, draft)
        creatingDraftRef.current = null
      }
      return { id: thread.id, activeTurnId: codexThreadTurnState(thread.rawJson).activeTurnId }
    }
    if (!threadId) {
      creatingDraftRef.current = null
      draftsRef.current.delete('')
      const assignThread = (event: CodexBufferedEvent) => codexEventWithThread(event, thread.id)
      retainedEvents.current = retainedEvents.current.map(assignThread)
      const retained = retainedEvents.current.filter((event) => codexEventMatchesThread(event, thread.id))
      setEvents((current) => retained.reduce((next, event) => appendCodexEvent(next, event), current.map(assignThread)))
    }
    const state = commitThreadState(thread, lastTurnLifecycleSequence.current <= resumeSequence)
    setThreadReady(true)
    return { id: thread.id, activeTurnId: state.activeTurnId }
  }

  async function resolveApproval(event: TengriCodexEvent, decision: CodexApprovalDecision) {
    if (
      !event.approvalId ||
      resolvedApprovals.current.has(event.approvalId) ||
      resolvingApprovals.has(event.approvalId)
    )
      return
    const key = `tengri-control:${runId}:${event.approvalId}`
    let operationId: string | undefined
    setResolvingApprovals((current) => new Set(current).add(event.approvalId))
    setError('')
    try {
      if (!runMatchesThread)
        throw new Error('This approval has no durable run identity. Sleep the workspace before starting new work.')
      const op = await prepareCodexOperation(key, { decision }, '')
      operationId = op.id
      await runTengriAction({
        action: 'resolve-approval',
        agentId,
        runId,
        operationId: op.id,
        approvalId: event.approvalId,
        decision,
      })
      completeCodexOperation(key, op.id)
      retireApproval(event.approvalId)
    } catch (cause) {
      if (resolvedApprovals.current.has(event.approvalId)) {
        if (operationId) completeCodexOperation(key, operationId)
        return
      }
      if (cause instanceof TengriRequestError && cause.code === 'control_not_dispatched' && operationId) {
        completeCodexOperation(key, operationId)
        try {
          const current = await runTengriAction<TengriCodexRun>({ action: 'codex-run', agentId, runId })
          if (
            current.agentId === agentId &&
            current.runId === runId &&
            current.threadId === event.threadId &&
            codexRunIsTerminal(current)
          ) {
            retireApproval(event.approvalId)
            return
          }
        } catch {
          reportBrowserFailure('codex.approval.recovery')
        }
      }
      if (threadIdRef.current === event.threadId) setError(new ApprovalDeliveryError(event.approvalId, cause))
    } finally {
      setResolvingApprovals((current) => {
        const next = new Set(current)
        next.delete(event.approvalId)
        return next
      })
    }
  }

  async function startLogin() {
    initialLoginCheck.current?.abort()
    setLoginBusy(true)
    setError('')
    try {
      const next = await runTengriAction<TengriCodexLogin>({ action: 'codex-login', agentId })
      loginIdRef.current = next.loginId
      setLogin(next)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Codex device login could not be started')
    } finally {
      setLoginBusy(false)
    }
  }

  async function recoverRun() {
    if (!runMatchesThread || interrupting) return
    const recoveredThread = threadId
    setInterrupting(true)
    setError('')
    const key = `tengri-recover:${runId}`
    let operationId: string | undefined
    try {
      const op = await prepareCodexOperation(key, { runId }, '')
      operationId = op.id
      await runTengriAction({ action: 'recover-run', agentId, runId, operationId: op.id })
      completeCodexOperation(key, op.id)
      setRunRecoveryRevision((current) => current + 1)
    } catch (cause) {
      if (cause instanceof TengriRequestError && cause.code === 'control_not_dispatched' && operationId)
        completeCodexOperation(key, operationId)
      if (threadIdRef.current === recoveredThread)
        setError(cause instanceof Error ? cause.message : 'Run recovery could not be requested')
    } finally {
      setInterrupting(false)
    }
  }

  async function interruptTurn() {
    if (!canStopRun || interrupting) return
    const interruptedThread = threadId
    setInterrupting(true)
    setError('')
    try {
      const op = await prepareCodexOperation(`tengri-stop:${runId}`, { runId }, '')
      await runTengriAction({
        action: 'interrupt-turn',
        agentId,
        runId,
        operationId: op.id,
      })
      completeCodexOperation(`tengri-stop:${runId}`, op.id)
      setRunRecoveryRevision((current) => current + 1)
    } catch (cause) {
      if (threadIdRef.current === interruptedThread)
        setError(cause instanceof Error ? cause.message : 'Turn could not be interrupted')
    } finally {
      setInterrupting(false)
    }
  }

  function recoverDraft(id: string) {
    if (submitting || !canChangeConversation) return
    const recovered = recoverableDrafts.find((draft) => draft.id === id)
    if (!recovered) return
    const displaced = threadIdRef.current ? draftsRef.current.get('') : currentDraft()
    setRecoverableDrafts((current) => [
      ...current.filter((draft) => draft.id !== id),
      ...(hasDraft(displaced) ? [{ id: crypto.randomUUID(), ...displaced }] : []),
    ])
    showChat()
    removeStoredThread(conversationKey)
    resetTranscriptUi('')
    draftsRef.current.delete('')
    restoreComposer(recovered)
    focusComposerAfterConversationChange()
  }

  function resetTranscriptUi(nextThreadId: string) {
    preview.reset()
    const creatingDraft = creatingDraftRef.current
    const leavingCreation = !threadIdRef.current && creatingDraft?.selection === conversationSelection.current
    if (leavingCreation) creatingDraft.draft = currentDraft()
    conversationSelection.current += 1
    recoverInitialRun.current = false
    if (!nextThreadId)
      retainedEvents.current = retainedEvents.current.filter(
        (event) => event.threadId || codexEventIsRuntimeError(event),
      )
    if (leavingCreation || (!threadIdRef.current && !nextThreadId)) {
      draftsRef.current.delete('')
    } else {
      draftsRef.current.set(threadIdRef.current, currentDraft())
    }
    restoreComposer(draftsRef.current.get(nextThreadId))
    threadIdRef.current = nextThreadId
    if (!nextThreadId) setSubmittedPrompts((current) => current.filter((submitted) => submitted.threadId))
    restoredHistoryRef.current = new Map()
    restoredItemSequencesRef.current = new Map()
    restoredHistorySequenceRef.current = 0
    pinnedScrollTop.current = 0
    threadResumeGeneration.current += 1
    setThreadId(nextThreadId)
    activeRunsRecoveryFailure.current = undefined
    runRecoveryFailure.current = undefined
    setRunRecovered(!nextThreadId)
    setThreadReady(false)
    setCurrentActiveTurnId('')
    olderRequest.current?.abort()
    olderRequest.current = null
    distanceFromBottom.current = null
    setOlderCursor(undefined)
    setHistoryItems([])
    setRestoredHistorySequence(0)
    setEvents(retainedEvents.current.filter((event) => codexEventMatchesThread(event, nextThreadId)))
    setFollowingConversation(true)
    setReplayRecovering(false)
    setHistoryFailure(null)
    replayRecoveryRef.current = false
    setError('')
    completedTurns.current.clear()
    clientTurnIds.current.clear()
  }

  function focusComposerAfterConversationChange() {
    focusComposerRequested.current = true
    // Compact overlay unmounts on the next paint after sidebarOpen flips; wait for that
    // before focusing so keyboard input is not trapped behind the drawer backdrop.
    if (!sidebarWide && sidebarOpen) {
      setSidebarOpen(false)
      return
    }
    requestAnimationFrame(() => {
      if (promptRef.current?.disabled) return
      focusComposerRequested.current = false
      promptRef.current?.focus({ preventScroll: true })
    })
  }

  function newConversation() {
    if (!canChangeConversation) return
    showChat()
    removeStoredThread(conversationKey)
    resetTranscriptUi('')
    focusComposerAfterConversationChange()
  }

  function switchConversation(nextThreadId: string) {
    if (!canChangeConversation) return
    showChat()
    if (nextThreadId !== threadIdRef.current) {
      writeStoredThread(conversationKey, nextThreadId)
      resetTranscriptUi(nextThreadId)
    }
    if (window.matchMedia('(pointer:coarse)').matches) {
      focusComposerRequested.current = false
      setSidebarOpen(false)
    } else focusComposerAfterConversationChange()
  }

  function dismissDrawer() {
    setSidebarOpen(false)
    requestAnimationFrame(() => sidebarToggleRef.current?.focus({ preventScroll: true }))
  }

  function selectOptions(next: TengriCodexSelection) {
    setSelection(next)
    const persisted = writeStoredSelection(agentId, next)
    setSelectionWarning(persisted ? '' : 'Browser storage is unavailable. This selection lasts until the tab closes.')
  }

  const loginLayout = sidebarWide && !settings.panel ? 'login' : undefined
  if (!account) {
    return (
      <div ref={rootRef} data-chat-layout={loginLayout} className="grid h-full place-items-center bg-zinc-950 p-8">
        <div className="max-w-sm text-center">
          {error ? (
            <p className="text-copy-14 text-red-200" role="alert">
              {errorMessage}
            </p>
          ) : (
            <div className="flex items-center gap-2 text-label-14 text-zinc-400" role="status">
              <LoaderCircle className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> Checking
              Codex login…
            </div>
          )}
          {error || slowLoginCheck ? (
            <button
              type="button"
              className="mt-4 rounded-xl bg-white/9 px-4 py-2 text-label-12 text-white/76 outline-none transition-colors hover:bg-white/13 focus-visible:ring-2 focus-visible:ring-blue-400 motion-reduce:transition-none"
              onClick={() => void refreshAccountAndRecoverLogin()}
            >
              Retry
            </button>
          ) : null}
        </div>
      </div>
    )
  }

  if (!account.authenticated) {
    return (
      <>
        {settings.panel}
        <div
          ref={rootRef}
          data-chat-layout={loginLayout}
          className="flex h-full flex-col bg-zinc-950 text-zinc-100"
          hidden={!!settings.panel}
          inert={!!settings.panel}
        >
          <CodexLogin
            busy={loginBusy}
            error={errorMessage}
            login={login}
            onRefresh={() => {
              initialLoginCheck.current?.abort()
              void refreshAccount()
            }}
            onStart={() => void startLogin()}
          />
          {!side && <SettingsButtons open={settings.open} />}
        </div>
      </>
    )
  }

  const approvalPending = renderedEvents.some(
    ({ event }) =>
      event.kind === 'approval' &&
      event.approvalId &&
      !(
        approvalMode === 'auto' &&
        automaticApprovalDecision(event) &&
        (!autoApprovalAttempts.current.has(event.approvalId) || resolvingApprovals.has(event.approvalId))
      ),
  )
  const conversationLoading = Boolean(
    threadId && !threadReady && (!historyFailure || error instanceof AgentConnectionError),
  )
  const runObservationUnavailable = Boolean(activeRunsRecoveryFailure.current || runRecoveryFailure.current)
  const showRecoveryStop = canStopRun && Boolean(runStatus || checkingReply || runObservationUnavailable)
  const threadPhases = new Map(
    workspaceRuns
      .filter((candidate) => !codexRunIsTerminal(candidate))
      .map((candidate) => [candidate.threadId, candidate.state.phase]),
  )
  if (runPending && runPhase) threadPhases.set(threadId, runPhase)
  else if (activeTurnId || submittingHere) threadPhases.set(threadId, 'running')
  const agentStatus = runObservationUnavailable
    ? 'Status unavailable'
    : connectionNotice
      ? 'Reconnecting'
      : replayRecovering
        ? 'Recovering'
        : asyncInputPending || renderedEvents.some(({ event }) => codexQuestionRequest(event))
          ? 'Input requested'
          : approvalPending
            ? 'Approval needed'
            : checkingReply
              ? null
              : (runStatus ??
                (responsePending
                  ? responseStarted
                    ? 'Working'
                    : 'Sending'
                  : eventStreamState !== 'connected'
                    ? 'Connecting'
                    : historyFailure
                      ? null
                      : 'Ready'))
  const chat = (
    <div
      ref={rootRef}
      inert={!!settings.panel}
      style={settings.panel ? { visibility: 'hidden' } : undefined}
      data-chat-layout={!settings.panel && sidebarWide ? (sidebarPinned ? 'sidebar' : 'collapsed') : undefined}
      className="@container/agent relative isolate flex h-full min-h-0 text-zinc-100"
    >
      {compactDrawerOpen ? (
        <div
          aria-hidden="true"
          className="absolute inset-0 z-20 bg-black/40"
          onClick={dismissDrawer}
          role="presentation"
        />
      ) : null}
      <aside
        id={sidebarId}
        ref={drawerFocus.ref}
        data-testid="agent-conversation-sidebar"
        role={compactDrawerOpen ? 'dialog' : undefined}
        aria-modal={compactDrawerOpen || undefined}
        aria-label="Conversations"
        tabIndex={compactDrawerOpen ? -1 : undefined}
        onKeyDown={
          compactDrawerOpen
            ? (event) => {
                drawerFocus.onKeyDown(event)
                if (event.key === 'Escape') {
                  event.preventDefault()
                  dismissDrawer()
                }
              }
            : undefined
        }
        className={cn(
          '@container/sidebar z-30 min-h-0 w-[240px] max-w-full flex-col tengri-rail border-r @[720px]/agent:w-[260px]',
          sidebarOpen ? 'flex' : 'hidden',
          sidebarWide ? 'relative shrink-0' : 'absolute inset-y-0 left-0 shadow-xl shadow-black/25',
        )}
      >
        <div className="flex shrink-0 items-center gap-1 px-2.5 py-1.5">
          {compactDrawerOpen ? (
            <button
              type="button"
              aria-label="Hide conversations"
              onClick={dismissDrawer}
              className="grid size-8 shrink-0 place-items-center rounded-lg text-zinc-400 outline-none hover:bg-white/5 hover:text-zinc-100 focus-visible:ring-1 focus-visible:ring-blue-400 active:bg-white/10 [@media(pointer:coarse)]:size-11"
            >
              <PanelLeftClose className="size-4" aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            disabled={!canChangeConversation}
            onClick={newConversation}
            className="inline-flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-label-14 text-zinc-100 outline-none transition-colors duration-100 hover:bg-white/5 focus-visible:ring-2 focus-visible:ring-blue-400 active:bg-white/[0.12] disabled:opacity-35 motion-reduce:transition-none [@media(pointer:coarse)]:min-h-11"
            aria-label="New conversation"
          >
            <Plus className="size-4 text-blue-300" aria-hidden="true" />
            New chat
          </button>
        </div>
        <WorkspacePinnedResources
          userId={user.id}
          onOpen={() => {
            if (!sidebarWide) setSidebarOpen(false)
          }}
        />
        <AgentSessionList
          key={agentId}
          agentId={agentId}
          enabled={account.authenticated}
          selected={threadId ? { id: threadId, unavailable: conversationMissing } : null}
          threadPhases={threadPhases}
          canSelect={canChangeConversation}
          historyDenied={historyDenied}
          revision={sessionRevision}
          onSelect={switchConversation}
          onArchived={setArchivedThread}
        />
        {!side && (
          <SettingsButtons
            open={settings.open}
            openReview={() => {
              setDrawerOpen(false)
              preview.openReview()
            }}
          />
        )}
      </aside>

      <div
        className={cn(
          'tengri-chat-sheet min-h-0 min-w-0 flex-1 flex-col',
          preview.visible && !preview.split ? 'hidden' : 'flex',
          preview.split && '@container/agent',
        )}
        inert={compactDrawerOpen || undefined}
      >
        <div
          data-window-drag-region={!side || undefined}
          className="tengri-chat-toolbar flex h-12 shrink-0 touch-none select-none items-center gap-2 px-3 @max-[23rem]/agent:gap-1 @max-[23rem]/agent:px-2"
        >
          <button
            ref={sidebarToggleRef}
            type="button"
            aria-expanded={sidebarOpen}
            aria-controls={sidebarId}
            aria-label={sidebarOpen ? 'Hide conversations' : 'Show conversations'}
            onClick={() => setSidebarOpen((open) => !open)}
            className="tengri-capsule relative inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-zinc-400 outline-none hover:bg-white/5 hover:text-zinc-200 focus-visible:ring-1 focus-visible:ring-blue-400 active:bg-white/10 [@media(pointer:coarse)]:size-11"
          >
            <PanelLeft className="size-3.5" aria-hidden="true" />
          </button>
          <span className="text-heading-14 text-zinc-100">Codex</span>
          {agentStatus ? (
            <span className="min-w-0 truncate text-label-12 text-zinc-400" aria-label="Agent status" role="status">
              {agentStatus}
            </span>
          ) : null}
          {runPhase === 'authorization_required' ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 shrink-0 px-2"
              disabled={interrupting}
              onClick={() => void recoverRun()}
            >
              Reconnect
            </Button>
          ) : null}
          {showRecoveryStop ? (
            <WithDraft composer={composer} hasImages={images.length > 0}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-7 shrink-0"
                aria-label="Stop response"
                disabled={interrupting}
                onClick={() => void interruptTurn()}
              >
                <Square className="size-3 fill-current" aria-hidden="true" />
              </Button>
            </WithDraft>
          ) : null}
          {!sidebarOpen ? (
            <button
              type="button"
              disabled={!canChangeConversation}
              onClick={newConversation}
              aria-label="New conversation"
              className="tengri-capsule ml-auto inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-label-12 text-zinc-400 outline-none transition-colors hover:bg-white/[0.04] hover:text-zinc-200 focus-visible:ring-1 focus-visible:ring-blue-400 disabled:opacity-35 motion-reduce:transition-none"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              <span className="hidden @[420px]/agent:inline" aria-hidden="true">
                New
              </span>
            </button>
          ) : (
            <span className="ml-auto" />
          )}
          {!side && (
            <button
              ref={previewToggle}
              type="button"
              className="tengri-capsule inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-label-12 text-zinc-400 outline-none hover:bg-white/5 hover:text-zinc-100 focus-visible:ring-1 focus-visible:ring-blue-400 transition-[scale,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 aria-expanded:bg-white/8 aria-expanded:text-zinc-100 [@media(pointer:coarse)]:min-h-10"
              aria-label={preview.visible ? 'Hide app preview' : 'Show app preview'}
              aria-controls={preview.mode === 'closed' ? undefined : previewId}
              aria-expanded={preview.visible}
              title={preview.visible ? 'Hide app preview' : 'Show app preview'}
              onClick={(event) => {
                if (!preview.visible) {
                  const target = preview.target ?? historyItems.findLast((item) => item.appPreview)?.appPreview
                  if (!preview.target && target) preview.change(target)
                  if (!target) discovery.search()
                  // Keep typing uninterrupted when the agent opens a preview.
                  // Touch users can read the empty state before summoning a keyboard.
                  if (event.detail === 0 || (!target && matchMedia('(pointer: fine)').matches)) {
                    requestAnimationFrame(() =>
                      (target ? previewAddress : launcherRef).current?.focus({ preventScroll: true }),
                    )
                  }
                }
                preview.setMode(preview.visible ? 'chat' : 'split')
              }}
            >
              <PanelRight className="size-4" aria-hidden />
              {!preview.visible && <span className="hidden @[22rem]/agent:inline">Preview</span>}
            </button>
          )}
        </div>

        <WorkspaceFileTabs>
          <div className="relative min-h-0 flex-1">
            <div
              ref={conversationRef}
              data-testid="agent-conversation-scroll"
              className="tengri-transcript tengri-chat-scrollbar h-full overflow-auto scroll-pt-6 px-4 pt-5 pb-10 [scrollbar-gutter:stable] scroll-pb-8 @[540px]/agent:px-6"
              onScroll={(event) => {
                const conversation = event.currentTarget
                if (threadId && !threadReady) {
                  pinnedScrollTop.current = conversation.scrollTop
                  return
                }
                if (nearConversationEnd(conversation)) {
                  pinnedScrollTop.current = conversation.scrollTop
                  setFollowingConversation(true)
                } else if (conversation.scrollTop < pinnedScrollTop.current) {
                  setFollowingConversation(false)
                }
              }}
            >
              {conversationLoading ? <ConversationSkeleton /> : null}
              {conversationMissing ? (
                <div
                  role="status"
                  aria-label="Conversation unavailable"
                  className="flex h-full flex-col items-center justify-center gap-3 pb-16 text-center"
                >
                  <p className="text-copy-14 text-zinc-400">This conversation is unavailable.</p>
                  <button
                    type="button"
                    className="rounded-md px-2.5 py-1.5 text-label-13 text-zinc-300 outline-none hover:bg-white/[0.04] focus-visible:ring-1 focus-visible:ring-blue-400"
                    onClick={() => recoverThreadState()}
                  >
                    Retry
                  </button>
                </div>
              ) : null}
              {threadReady && olderCursor ? (
                <div className="mb-4 flex justify-center">
                  <button
                    type="button"
                    disabled={olderState === 'loading'}
                    className="rounded-md px-3 py-2 text-label-13 text-zinc-300 hover:bg-white/[0.06] focus-visible:ring-1 focus-visible:ring-blue-400"
                    onClick={() => void loadOlderMessages()}
                  >
                    {olderState === 'loading'
                      ? 'Loading earlier messages…'
                      : olderState === 'failed'
                        ? 'Couldn’t load earlier messages. Retry'
                        : 'Load earlier messages'}
                  </button>
                </div>
              ) : null}
              {(!threadId || threadReady) && !olderCursor && transcriptCards.length === 0 && !responsePending ? (
                <EmptyConversation onSelectPrompt={appendSuggestion} />
              ) : null}
              <div
                key={threadId}
                ref={conversationContentRef}
                className="mx-auto w-full max-w-3xl space-y-6"
                role="log"
                aria-label="Conversation"
                aria-busy={conversationLoading || replayRecovering}
                aria-live="polite"
                aria-relevant="additions text"
              >
                <ReplyDraft.Provider value={appendSuggestion}>
                  {groupCodexActivity(transcriptCards).map((group) =>
                    group.subagents ? (
                      <SubagentGroup key={`agents-${threadId}-${group.id}`} events={group.subagents} names={names} />
                    ) : group.activity ? (
                      <ToolActivityGroup key={`activity-${group.items[0].rowKey}`}>
                        {group.items.map((item) => (
                          <Fragment key={item.rowKey}>{item.card}</Fragment>
                        ))}
                      </ToolActivityGroup>
                    ) : group.items[0].appPreview ? (
                      <AppPreviewLink
                        key={group.id}
                        target={group.items[0].appPreview}
                        onOpen={onPreview ?? preview.open}
                      />
                    ) : (
                      group.items[0].card
                    ),
                  )}
                </ReplyDraft.Provider>
                {runMatchesThread && run?.state.phase === 'unconfirmed' ? (
                  <p className="text-copy-14 text-zinc-400" role="status">
                    <span className="font-medium text-zinc-300">Response interrupted.</span> {run.state.reason}
                  </p>
                ) : null}
                {agentStatus === 'Sending' || agentStatus === 'Working' ? (
                  <div className="text-copy-14 text-zinc-400" role="status" aria-label="Agent activity">
                    <span className="tengri-thinking-shimmer inline-block">Thinking</span>
                  </div>
                ) : null}
              </div>
            </div>
            {!followingConversation ? (
              <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
                <button
                  type="button"
                  aria-label="Jump to latest"
                  className="group pointer-events-auto inline-flex size-8 items-center justify-center rounded-full border border-white/[0.08] bg-zinc-950/95 text-zinc-400 outline-none transition-colors hover:bg-zinc-900 hover:text-zinc-200 focus-visible:ring-1 focus-visible:ring-blue-400 motion-reduce:transition-none"
                  onClick={() => setFollowingConversation(true)}
                >
                  <span
                    aria-hidden="true"
                    data-testid="jump-to-latest-dots"
                    className="inline-flex items-center gap-1 group-hover:hidden group-focus-visible:hidden"
                  >
                    {[0, 1, 2].map((index) => (
                      <span
                        key={index}
                        className="size-1 rounded-full bg-current motion-safe:animate-bounce"
                        style={{ animationDelay: `${index * 150}ms` }}
                      />
                    ))}
                  </span>
                  <ArrowDown
                    aria-hidden="true"
                    data-testid="jump-to-latest-arrow"
                    className="hidden size-3.5 group-hover:block group-focus-visible:block"
                  />
                </button>
              </div>
            ) : null}
          </div>

          <div hidden={conversationMissing} className="shrink-0 px-3 pt-2 pb-3 @[540px]/agent:px-6">
            <div className="mx-auto w-full max-w-3xl">
              {selectionWarning ? (
                <p role="status" className="mb-2 text-label-12 text-amber-200/80">
                  {selectionWarning}
                </p>
              ) : null}
              <StreamStatus
                error={errorMessage}
                state={eventStreamState}
                reconnecting={connectionNotice && !errorMessage}
              />
              {recoverableDrafts.map((draft, index) => (
                <button
                  key={draft.id}
                  type="button"
                  disabled={submitting || !canChangeConversation}
                  className="mb-2 rounded px-1 text-label-12 text-zinc-400 hover:text-zinc-200"
                  onClick={() => recoverDraft(draft.id)}
                >
                  Recover unsent draft {index + 1}
                </button>
              ))}
              {historyDenied ? (
                <div className="mb-1">
                  <ChatAccessNotice onReload={refreshChats} />
                </div>
              ) : threadId && !threadReady && historyFailure && !(error instanceof AgentConnectionError) ? (
                <button
                  type="button"
                  className="mb-2 rounded px-1 text-label-12 text-zinc-400 outline-none hover:text-zinc-200 focus-visible:ring-1 focus-visible:ring-blue-400"
                  onClick={() => recoverThreadState()}
                >
                  Retry
                </button>
              ) : null}
              {checkingReply && !error ? (
                <WithDraft composer={composer} hasImages={images.length > 0}>
                  <p role="status" className="mb-2 px-2 text-copy-13 text-zinc-400">
                    You can send this message once Tengri finishes checking the last reply.
                  </p>
                </WithDraft>
              ) : null}
              <form
                aria-label="Message composer"
                aria-busy={submittingHere || replayRecovering}
                className="@container/composer tengri-composer w-full rounded-[25px] transition-colors data-[dragging=true]:ring-2 data-[dragging=true]:ring-blue-400 motion-reduce:transition-none"
                data-dragging={draggingFiles}
                onDragOver={(event) => {
                  if (!event.dataTransfer.types.includes('Files')) return
                  event.preventDefault()
                  setDraggingFiles(true)
                }}
                onDragLeave={(event) => {
                  if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)))
                    setDraggingFiles(false)
                }}
                onDrop={(event) => {
                  setDraggingFiles(false)
                  if (!event.dataTransfer.files.length) return
                  event.preventDefault()
                  void attachImages(Array.from(event.dataTransfer.files))
                }}
                onSubmit={(event) => {
                  event.preventDefault()
                  promptRef.current?.focus({ preventScroll: true })
                  void send()
                }}
              >
                <div className="px-4 pt-2.5 pb-1">
                  {selectedElement && (
                    <PreviewAttachment
                      key={selectedElement.selector}
                      element={selectedElement}
                      onRemove={() => {
                        commitElement(undefined)
                        promptRef.current?.focus({ preventScroll: true })
                      }}
                    />
                  )}
                  <ComposerInput
                    composer={composer}
                    promptRef={promptRef}
                    data-window-default-focus
                    aria-label={activeTurnId ? 'Steer the current turn' : 'Message your agent'}
                    disabled={replayRecovering || Boolean(threadId && !threadReady)}
                    onPaste={(event) => {
                      const files = Array.from(event.clipboardData.items)
                        .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
                        .flatMap((item) => {
                          const file = item.getAsFile()
                          return file ? [file] : []
                        })
                      if (!files.length) return
                      event.preventDefault()
                      const text = event.clipboardData.getData('text/plain')
                      if (text) {
                        const start = event.currentTarget.selectionStart
                        const end = event.currentTarget.selectionEnd
                        setPrompt((current) => current.slice(0, start) + text + current.slice(end))
                      }
                      void attachImages(files)
                    }}
                    onKeyDown={(event) => {
                      if (
                        event.key === 'Enter' &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing &&
                        (settings.sendOnEnter || event.metaKey || event.ctrlKey)
                      ) {
                        event.preventDefault()
                        void send()
                      }
                    }}
                    rows={1}
                    placeholder={
                      replayRecovering
                        ? 'Recovering conversation…'
                        : selectedElement
                          ? 'Describe the change…'
                          : activeTurnId
                            ? 'Steer the current turn…'
                            : 'Message your agent…'
                    }
                    className="block field-sizing-content placeholder-shown:field-sizing-fixed max-h-40 min-h-12 w-full min-w-0 resize-none bg-transparent py-1 text-copy-14 text-zinc-100 outline-none placeholder:text-zinc-400 disabled:opacity-60"
                  />
                  {images.length ? (
                    <ul aria-label="Image attachments" className="flex flex-wrap gap-2 pt-2 pb-1">
                      {images.map((image) => (
                        <li
                          key={image.id}
                          className="relative flex h-20 w-24 items-center justify-center overflow-hidden rounded-lg bg-white/[0.03] ring-1 ring-white/[0.08]"
                        >
                          {image.input ? (
                            <img
                              alt={image.name}
                              src={codexImageUrl(image.input)}
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <LoaderCircle
                              aria-label={`Reading ${image.name}`}
                              className="size-4 animate-spin text-zinc-500 motion-reduce:animate-none"
                            />
                          )}
                          <button
                            type="button"
                            aria-label={`Remove image ${image.name}`}
                            onClick={() =>
                              commitImages(imagesRef.current.filter((candidate) => candidate.id !== image.id))
                            }
                            className="absolute top-1 right-1 grid size-6 place-items-center rounded-full bg-zinc-950/90 text-zinc-200 outline-none ring-1 ring-white/[0.08] transition-colors hover:bg-zinc-800 focus-visible:ring-1 focus-visible:ring-blue-400 motion-reduce:transition-none"
                          >
                            <X className="size-3" aria-hidden="true" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
                <div className="flex items-end gap-1 px-2 pt-1 pb-2 @max-[22rem]/composer:gap-0.5">
                  <input
                    ref={imagePicker}
                    hidden
                    multiple
                    type="file"
                    aria-label="Choose images"
                    accept={CODEX_IMAGE_MEDIA_TYPES.join(',')}
                    onChange={(event) => {
                      const files = Array.from(event.currentTarget.files ?? [])
                      event.currentTarget.value = ''
                      void attachImages(files)
                    }}
                  />
                  <button
                    type="button"
                    aria-label="Attach images"
                    title="Attach images"
                    disabled={
                      replayRecovering || Boolean(threadId && !threadReady) || images.length >= MAX_CODEX_IMAGES
                    }
                    onClick={() => imagePicker.current?.click()}
                    className="mb-0.5 grid size-8 shrink-0 place-items-center rounded-full text-zinc-300 outline-none transition-[background-color,scale] duration-150 hover:bg-white/8 focus-visible:ring-2 focus-visible:ring-blue-400 disabled:opacity-40 motion-safe:enabled:active:scale-95 motion-reduce:transition-none"
                  >
                    <Plus className="size-[18px]" aria-hidden />
                  </button>
                  <Select
                    value={approvalMode}
                    onValueChange={(value) => {
                      const next = value === 'auto' ? 'auto' : 'ask'
                      autoApprovalAttempts.current.clear()
                      setApprovalMode(next)
                      if (!writeApprovalMode(agentId, next))
                        setSelectionWarning(
                          'Browser storage is unavailable. Approval mode lasts until this tab closes.',
                        )
                    }}
                  >
                    <SelectTrigger
                      aria-label="Approvals"
                      title="Automatically approve command, file and connected-app actions while this chat is open. Questions still need your answer."
                      className={cn(composerSelectTriggerClass, 'mb-0.5 shrink-0 @max-[23rem]/composer:[&_svg]:hidden')}
                    >
                      <SelectValue>
                        <span className="@max-[23rem]/composer:sr-only">
                          {approvalMode === 'auto' ? 'Auto approve' : 'Ask first'}
                        </span>
                        <span className="hidden @max-[23rem]/composer:inline" aria-hidden="true">
                          {approvalMode === 'auto' ? 'Auto' : 'Ask'}
                        </span>
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent
                      side="top"
                      align="start"
                      sideOffset={8}
                      alignItemWithTrigger={false}
                      className={cn(composerSelectMenuClass, 'w-48')}
                    >
                      <SelectItem value="ask" className={composerSelectItemClass}>
                        Ask first
                      </SelectItem>
                      <SelectItem value="auto" className={composerSelectItemClass}>
                        Auto approve
                      </SelectItem>
                    </SelectContent>
                  </Select>
                  <CodexModelPicker
                    usage={settings.showUsage ? contextUsage : undefined}
                    disabled={submitting || replayRecovering}
                    running={Boolean(activeTurnId)}
                    error={modelError}
                    models={models}
                    onChange={selectOptions}
                    onRetry={() => setModelReload((version) => version + 1)}
                    selection={selection}
                  />
                  <ComposerSubmit
                    composer={composer}
                    hasImages={images.length > 0}
                    steering={Boolean(activeTurnId)}
                    canStop={canStopRun}
                    interrupting={interrupting}
                    sendBlocked={
                      sendBlocked ||
                      (Boolean(activeTurnId) && !runMatchesThread) ||
                      readingImages ||
                      (Boolean(threadId) && !runRecovered) ||
                      submitting ||
                      interrupting ||
                      replayRecovering ||
                      (!activeTurnId && !canStartTurn) ||
                      Boolean(threadId && !threadReady)
                    }
                    onStop={() => void interruptTurn()}
                  />
                </div>
              </form>
            </div>
          </div>
        </WorkspaceFileTabs>
      </div>
      {!side && preview.mode !== 'closed' && (
        <PreviewPane id={previewId} inert={compactDrawerOpen} visible={preview.visible} split={preview.split}>
          <WorkspaceTools
            user={user}
            onDraftReview={draftInChat}
            onPageDirty={setPageDraft}
            onSettings={settings.open}
            changes={fileChanges}
            onOpenCode={onOpenCode}
            active={active}
            agentId={agentId}
            desktopId={desktopId}
            windowId={windowId}
            previewGatewayOrigin={previewGatewayOrigin}
            preview={preview}
            discovery={discovery}
            addressRef={launcherRef}
            onFocus={() => onFocus(windowId)}
            onChat={() => {
              preview.setMode('chat')
              requestAnimationFrame(() => previewToggle.current?.focus())
            }}
            onClose={closePreview}
            onApp={changePreview}
            sideChat={(focused) => (
              <AgentChat
                user={user}
                workspaceName={workspaceName}
                workspaceUid={workspaceUid}
                runtimeEpoch={runtimeEpoch}
                side
                onPreview={preview.open}
                active={focused}
                agentId={agentId}
                desktopId={desktopId}
                previewGatewayOrigin={previewGatewayOrigin}
                windowId={windowId}
                onFocus={onFocus}
              />
            )}
          >
            {(browse) =>
              preview.target && (
                <AppPreview
                  onBrowse={browse}
                  key={preview.revision}
                  agentId={agentId}
                  addressRef={previewAddress}
                  discovery={discovery}
                  previewGatewayOrigin={previewGatewayOrigin}
                  target={preview.target}
                  onFocus={() => onFocus(windowId)}
                  visible={preview.visible && preview.tab === 'app'}
                  onChange={changePreview}
                  onClose={closePreview}
                  onComment={async (text) => {
                    if (asyncInputPending || approvalPending)
                      throw new Error('Respond to the pending request in chat first.')
                    await send({ text })
                  }}
                  onSelect={(element) => {
                    showChat()
                    preview.setMode(preview.compact ? 'chat' : 'split')
                    commitElement(element)
                    requestAnimationFrame(() => promptRef.current?.focus({ preventScroll: true }))
                  }}
                />
              )
            }
          </WorkspaceTools>
          {preview.visible && !preview.split && (asyncInputPending || approvalPending) && (
            <button
              type="button"
              className="absolute right-4 bottom-4 rounded-full bg-zinc-100 px-4 py-2 text-label-14 text-zinc-950 shadow-lg focus-visible:outline-2 focus-visible:outline-blue-400"
              onClick={() => {
                showChat()
                preview.setMode(preview.compact ? 'chat' : 'split')
              }}
            >
              {approvalPending ? 'Review approval' : 'Answer in chat'}
            </button>
          )}
        </PreviewPane>
      )}
    </div>
  )
  return (
    <>
      {settings.panel}
      <ReviewLinkContext.Provider value={side ? null : preview.openReview}>{chat}</ReviewLinkContext.Provider>
    </>
  )
}

export function CodexLogin({
  busy,
  error,
  login,
  onRefresh,
  onStart,
}: {
  busy: boolean
  error: string
  login: TengriCodexLogin | null
  onRefresh: () => void
  onStart: () => void
}) {
  const verificationUrl = safeVerificationUrl(login?.verificationUrl || '')
  return (
    <div className="grid h-full overflow-auto bg-zinc-950 px-6 py-8">
      <div className="m-auto w-full max-w-sm">
        <div className="mb-5 inline-flex size-9 items-center justify-center rounded-lg border border-white/[0.08] bg-zinc-900/60">
          <Command className="size-4 text-zinc-300" aria-hidden="true" />
        </div>
        <h2 className="text-heading-20 text-zinc-100">Connect Codex</h2>
        <p className="mt-2 text-copy-14 text-zinc-400">
          Sign in with your ChatGPT account. Your login stays in this workspace.
        </p>
        {login ? (
          <div className="mt-6 space-y-4">
            <p className="text-label-12 text-zinc-400 uppercase">1. Copy your device code</p>
            <div className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.08] bg-zinc-950 px-3.5 py-2.5">
              <code className="font-mono text-lg tracking-widest text-zinc-100">{login.userCode}</code>
              <CodexCopyButton key={login.loginId} label="Copy code" value={login.userCode} />
            </div>
            <p className="pt-1 text-label-12 text-zinc-400 uppercase">2. Authorize Codex in your browser</p>
            {verificationUrl ? (
              <a
                className="inline-flex min-h-9 items-center gap-2 rounded-lg bg-blue-600 px-3.5 text-button-14 text-white outline-none transition-colors hover:bg-blue-500 focus-visible:ring-1 focus-visible:ring-blue-400 motion-reduce:transition-none"
                href={verificationUrl}
                target="_blank"
                rel="noreferrer noopener"
              >
                Open verification <ExternalLink className="size-3.5" aria-hidden="true" />
              </a>
            ) : (
              <p role="alert" className="text-label-12 text-amber-200">
                The verification link is unavailable. Restart device login to try again.
              </p>
            )}
            <p className="flex items-center gap-2 text-label-12 text-zinc-400" role="status">
              <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              Waiting for device authorization…
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={onStart}
              className="inline-flex min-h-7 items-center gap-1.5 rounded-md text-label-12 text-zinc-400 outline-none hover:text-zinc-200 focus-visible:ring-1 focus-visible:ring-blue-400 disabled:opacity-40"
            >
              {busy ? (
                <LoaderCircle className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : null}
              Restart device login
            </button>
          </div>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={onStart}
            className="mt-6 inline-flex min-h-9 items-center gap-2 rounded-lg bg-blue-600 px-4 text-button-14 text-white outline-none transition-colors hover:bg-blue-500 focus-visible:ring-1 focus-visible:ring-blue-400 disabled:opacity-45 motion-reduce:transition-none"
          >
            {busy ? (
              <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : null}
            Start device login
          </button>
        )}
        <button
          type="button"
          onClick={onRefresh}
          disabled={busy}
          className="mt-3 block min-h-7 rounded-md text-label-12 text-zinc-400 outline-none hover:text-zinc-200 focus-visible:ring-1 focus-visible:ring-blue-400 disabled:opacity-40"
        >
          I’ve completed login
        </button>
        {error ? (
          <p
            role="alert"
            className="mt-3 rounded-lg border border-red-400/20 bg-red-500/10 px-3 py-2 text-label-12 text-red-200"
          >
            {error}
          </p>
        ) : null}
      </div>
    </div>
  )
}

function ConversationSkeleton() {
  return (
    <div className="mx-auto w-full max-w-3xl space-y-8" role="status" aria-label="Loading conversation">
      <span className="sr-only">Loading conversation…</span>
      <div aria-hidden="true" className="space-y-8">
        <div className="ml-auto w-2/3 space-y-2 rounded-2xl bg-zinc-900/60 p-4">
          <Skeleton className="h-3 w-full bg-zinc-800 motion-reduce:animate-none" />
          <Skeleton className="h-3 w-2/3 bg-zinc-800 motion-reduce:animate-none" />
        </div>
        <div className="space-y-3 py-2">
          {['w-5/6', 'w-full', 'w-4/5', 'w-1/2'].map((width) => (
            <Skeleton key={width} className={cn('h-3 bg-zinc-900 motion-reduce:animate-none', width)} />
          ))}
        </div>
      </div>
    </div>
  )
}

function EmptyConversation({ onSelectPrompt }: { onSelectPrompt: (text: string) => void }) {
  const suggestions = [
    { label: 'Build a web app', icon: PanelsTopLeft, text: 'Build a web app with a live preview for ' },
    {
      label: 'Explore the project',
      icon: FolderSearch,
      text: 'Explore this workspace and explain how the project is organized.',
    },
    {
      label: 'Build a feature',
      icon: Blocks,
      text: 'Help me build a feature in this workspace. Start by understanding the project.',
    },
    {
      label: 'Review recent changes',
      icon: GitPullRequest,
      text: 'Review the recent changes in this workspace for bugs and regressions.',
    },
    {
      label: 'Fix a failing test',
      icon: Bug,
      text: 'Find a failing test in this workspace, explain the failure, and propose a focused fix.',
    },
  ]
  return (
    <div className="mx-auto flex min-h-full w-full max-w-[18rem] flex-col justify-center py-4">
      <h3 className="px-3 text-[22px] font-semibold tracking-[-0.035em] text-zinc-100 @max-[22rem]/agent:text-xl">
        What should we build?
      </h3>
      <ul className="mt-4 space-y-0.5">
        {suggestions.map(({ label, icon: Icon, text }) => (
          <li key={label}>
            <button
              type="button"
              onClick={() => onSelectPrompt(text)}
              className="group flex min-h-10 w-full items-center gap-3 rounded-xl px-3 text-left text-copy-14 text-zinc-300 outline-none transition-[background-color,scale] duration-150 hover:bg-white/[0.06] hover:text-zinc-100 focus-visible:bg-white/[0.06] focus-visible:ring-2 focus-visible:ring-blue-400 motion-safe:active:scale-[0.985] motion-reduce:transition-none [@media(pointer:coarse)]:min-h-11"
            >
              <Icon aria-hidden className="size-4 shrink-0 text-zinc-400 group-hover:text-zinc-200" strokeWidth={1.7} />
              {label}
              <ArrowUpRight
                aria-hidden
                className="ml-auto size-3.5 shrink-0 text-zinc-400 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none [@media(pointer:coarse)]:opacity-100"
              />
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

const composerSelectTriggerClass =
  'min-w-0 max-w-full gap-1 rounded-lg border-transparent bg-transparent px-2 text-button-12 text-zinc-300 @max-[24rem]/composer:px-1.5 @max-[21rem]/composer:px-1 @max-[21rem]/composer:[&_svg]:hidden data-[size=default]:h-8 hover:bg-white/5 hover:text-zinc-200 dark:bg-transparent dark:hover:bg-white/5 focus-visible:border-transparent focus-visible:ring-white/15 data-popup-open:bg-white/5 data-popup-open:text-zinc-200 disabled:opacity-100 disabled:hover:bg-transparent disabled:hover:text-zinc-400 [&_svg]:text-current motion-reduce:transition-none'

async function loadCodexModels(agentId: string, signal: AbortSignal): Promise<TengriCodexModel[]> {
  const models: TengriCodexModel[] = []
  const cursors = new Set<string>()
  let cursor: string | undefined
  for (let pageIndex = 0; pageIndex < 8; pageIndex += 1) {
    const page = await runTengriAction<TengriCodexModelPage>({ action: 'codex-models', agentId, cursor }, signal)
    models.push(...page.models.filter((model) => isSelectableModel(model.model)))
    if (!page.nextCursor) {
      if (new Set(models.map((model) => model.model)).size !== models.length) {
        throw new Error('The guest returned duplicate Codex models')
      }
      if (!models.length) throw new Error('No Codex models are available for this account.')
      return models
    }
    if (cursors.has(page.nextCursor)) throw new Error('The guest repeated a Codex model page')
    cursors.add(page.nextCursor)
    cursor = page.nextCursor
  }
  throw new Error('The Codex model catalog exceeded its page limit')
}

function readStoredSelection(agentId: string): TengriCodexSelection {
  try {
    const value = localStorage.getItem(`tengri-codex-options:${agentId}`)
    if (value) return codexSelectionSchema.parse(JSON.parse(value))
  } catch {
    return defaultCodexSelection()
  }
  return defaultCodexSelection()
}

function writeStoredSelection(agentId: string, selection: TengriCodexSelection): boolean {
  try {
    localStorage.setItem(`tengri-codex-options:${agentId}`, JSON.stringify(selection))
    return true
  } catch {
    return false
  }
}

function StreamStatus({
  error,
  state,
  reconnecting,
}: {
  error: string
  state: EventStreamState
  reconnecting: boolean
}) {
  return (
    <>
      <span aria-live="polite" className="sr-only" data-state={state} data-testid="agent-event-stream">
        {state === 'connected'
          ? 'Agent event stream connected'
          : state === 'connecting'
            ? 'Agent event stream connecting'
            : 'Agent event stream reconnecting'}
      </span>
      {reconnecting ? (
        <p role="status" className="mx-auto mb-2 w-full text-label-12 text-amber-200/80">
          Reconnecting to your agent…
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mx-auto mb-2 w-full text-label-12 text-amber-200/80">
          {error}
        </p>
      ) : null}
    </>
  )
}

function commitThread(
  agentId: string,
  thread: TengriCodexThread,
  threadRef: { current: string },
  setThreadId: (threadId: string) => void,
  setHistoryItems: (items: CodexTranscriptItem[]) => void,
) {
  threadRef.current = thread.id
  setThreadId(thread.id)
  writeStoredThread(agentId, thread.id)
  const historyItems = codexTranscriptFromThread(thread.rawJson, thread.itemEventSequences)
  setHistoryItems(historyItems)
  return { ...codexThreadTurnState(thread.rawJson), historyItems }
}

function storageKey(agentId: string) {
  return `tengri-thread:${agentId}`
}

function readStoredThread(agentId: string) {
  try {
    return localStorage.getItem(storageKey(agentId)) || ''
  } catch {
    return ''
  }
}

function writeStoredThread(agentId: string, threadId: string) {
  try {
    localStorage.setItem(storageKey(agentId), threadId)
  } catch {
    // Thread resume still works for the current browser lifetime when storage is unavailable.
  }
}

function removeStoredThread(agentId: string) {
  try {
    localStorage.removeItem(storageKey(agentId))
  } catch {
    // A new in-memory conversation can still be created when storage is unavailable.
  }
}

function codexEventWrapperKey(event: TengriCodexEvent) {
  if (event.approvalId) return `wrap-approval-${event.approvalId}`
  if (event.itemId) return `wrap-${event.threadId}-${event.itemId}-${event.kind}`
  return `wrap-${event.sequence}-${event.method}`
}

function retryableReadFailure(cause: unknown) {
  return (
    cause instanceof CodexHistoryInterruptedError ||
    cause instanceof TypeError ||
    (cause instanceof DOMException && cause.name === 'AbortError') ||
    (cause instanceof TengriRequestError &&
      cause.code !== 'model_catalog_invalid' &&
      cause.code !== 'conversation_history_invalid' &&
      (cause.status === 408 || cause.status === 429 || cause.status >= 500))
  )
}

function safeVerificationUrl(value: string) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' ? url.toString() : ''
  } catch {
    return ''
  }
}

function ToolActivityGroup({ children }: { children: ReactNode }) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  return (
    <div className="group/commands py-1">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded((value) => !value)}
        className="flex min-h-6 items-center gap-2 rounded px-1 py-0.5 text-label-14 text-zinc-400 outline-none hover:text-zinc-200 focus-visible:ring-1 focus-visible:ring-blue-400"
      >
        <TerminalSquare className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
        Ran commands
        <ChevronDown
          className={cn(
            'size-3.5 transition-[opacity,transform] group-hover/commands:opacity-100 group-focus-within/commands:opacity-100 motion-reduce:transition-none',
            !expanded && '-rotate-90 opacity-0',
          )}
          aria-hidden="true"
        />
      </button>
      <div id={id} hidden={!expanded} className="mt-2 ml-2 space-y-1 border-l border-zinc-800 pl-3">
        {children}
      </div>
    </div>
  )
}
