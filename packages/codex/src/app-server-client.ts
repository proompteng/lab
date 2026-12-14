import childProcess, { type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'

import type { ClientInfo, InitializeCapabilities, RequestId } from './app-server'
import type { ReasoningEffort } from './app-server/ReasoningEffort'
import type { JsonValue } from './app-server/serde_json/JsonValue'
import type {
  AccountRateLimitsUpdatedNotification,
  AgentMessageDeltaNotification,
  AskForApproval,
  AttestationGenerateParams,
  AttestationGenerateResponse,
  ChatgptAuthTokensRefreshParams,
  ChatgptAuthTokensRefreshResponse,
  CommandExecutionOutputDeltaNotification,
  ContextCompactedNotification,
  DynamicToolCallParams,
  DynamicToolCallResponse,
  DynamicToolSpec,
  ErrorNotification,
  FileChangeOutputDeltaNotification,
  ItemCompletedNotification,
  ItemStartedNotification,
  McpToolCallProgressNotification,
  PermissionsRequestApprovalParams,
  PermissionsRequestApprovalResponse,
  RateLimitSnapshot,
  SandboxMode,
  SandboxPolicy,
  TerminalInteractionNotification,
  ThreadGoal,
  ThreadGoalClearParams,
  ThreadGoalClearResponse,
  ThreadGoalGetParams,
  ThreadGoalGetResponse,
  ThreadGoalSetParams,
  ThreadGoalSetResponse,
  ThreadGoalStatus,
  ThreadHistoryMode,
  ThreadItem,
  ThreadItemsListParams,
  ThreadItemsListResponse,
  ThreadReadParams,
  ThreadReadResponse,
  ThreadResumeParams,
  ThreadResumeResponse,
  ThreadSettingsUpdateParams,
  ThreadSettingsUpdateResponse,
  ThreadStartParams,
  ThreadStartResponse,
  ThreadStatus,
  ThreadStatusChangedNotification,
  ThreadTokenUsageUpdatedNotification,
  ThreadTurnsListParams,
  ThreadTurnsListResponse,
  ThreadTurnsListTurn,
  ToolRequestUserInputParams,
  ToolRequestUserInputResponse,
  Turn,
  TurnCompletedNotification,
  TurnDiffUpdatedNotification,
  TurnInterruptParams,
  TurnInterruptResponse,
  TurnPlanUpdatedNotification,
  TurnStartParams,
  TurnStartResponse,
  TurnSteerParams,
  TurnSteerResponse,
} from './app-server/v2'

type PendingRequest = {
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
  method: string
  startedAt: number
}

type JsonRpcRequestMethod =
  | 'initialize'
  | 'thread/start'
  | 'thread/resume'
  | 'thread/read'
  | 'thread/turns/list'
  | 'thread/settings/update'
  | 'thread/items/list'
  | 'thread/goal/set'
  | 'thread/goal/get'
  | 'thread/goal/clear'
  | 'turn/start'
  | 'turn/interrupt'
  | 'turn/steer'
type JsonRpcRequest = { id: RequestId; method: JsonRpcRequestMethod; params: unknown }
type JsonRpcNotification = { method: string; params?: unknown }
type AppServerLogLevel = 'debug' | 'info' | 'warn' | 'error'
type JsonRpcErrorObject = { code?: unknown; message?: unknown; data?: unknown }

export type StreamDelta =
  | { type: 'message' | 'reasoning'; delta: string }
  | {
      type: 'plan'
      explanation: string | null
      plan: Array<{ step: string; status: 'pending' | 'in_progress' | 'completed' }>
    }
  | { type: 'rate_limits'; rateLimits: RateLimitSnapshot }
  | {
      type: 'tool'
      toolKind: 'command' | 'file' | 'mcp' | 'webSearch' | 'dynamicTool' | 'imageGeneration'
      id: string
      status: 'started' | 'delta' | 'completed'
      title: string
      detail?: string
      data?: Record<string, unknown>
    }
  | { type: 'usage'; usage: unknown }
  | { type: 'error'; error: unknown }

type ToolPayload = Omit<Extract<StreamDelta, { type: 'tool' }>, 'type'>

type TurnStream = {
  threadId: string
  binding?: { id: string; source: 'response' | 'started' }
  items: Set<string>
  push: (delta: StreamDelta) => void
  complete: (turn: Turn | null) => void
  fail: (error: unknown) => void
  isClosed: () => boolean
  iterator: AsyncGenerator<StreamDelta, Turn | null, void>
  lastReasoningDelta: DeltaIdentity | null
  lastMessageDelta: DeltaIdentity | null
  embeddedReasoningState: EmbeddedReasoningState
  commandReasoningStates: Map<string, EmbeddedReasoningState>
}

type DeltaIdentity = { itemId: string | null; delta: string }
const sameDelta = (previous: DeltaIdentity | null, { itemId, delta }: DeltaIdentity) =>
  previous?.itemId === itemId && previous.delta === delta

type EmbeddedReasoningState = {
  carry: string
  insideDetails: boolean
  insideSummary: boolean
}

type LegacySandboxMode = 'dangerFullAccess' | 'workspaceWrite' | 'readOnly'
type SandboxModeInput = SandboxMode | LegacySandboxMode
type LegacyApprovalMode = 'unlessTrusted' | 'onFailure' | 'onRequest' | 'on-failure'
type ApprovalModeInput = AskForApproval | LegacyApprovalMode

export type CodexApprovalRequestMethod =
  | 'item/commandExecution/requestApproval'
  | 'item/fileChange/requestApproval'
  | 'item/permissions/requestApproval'
  | 'item/tool/requestUserInput'
  | 'mcpServer/elicitation/request'
  | 'applyPatchApproval'
  | 'execCommandApproval'

export type CodexApprovalLifecycleEvent = {
  readonly phase: 'requested' | 'resolved'
  readonly requestId: RequestId
  readonly method: CodexApprovalRequestMethod
  readonly threadId?: string
  readonly turnId?: string
  readonly itemId?: string
  readonly decision?: 'approved' | 'declined' | 'failed'
}

export type CodexThreadToolSummary = {
  readonly itemId: string
  readonly toolName: string
  readonly kind: 'commandExecution' | 'mcpToolCall' | 'fileChange' | 'webSearch' | 'dynamicToolCall'
  readonly status: 'in_progress' | 'completed' | 'failed' | 'declined' | 'unknown'
  readonly exitCode?: number | null
}

export type CodexThreadRecoveryState = {
  readonly available: boolean
  readonly unavailableReason?: string
  readonly threadId: string
  readonly sessionExists: boolean
  readonly status: ThreadStatus | null
  readonly waitingOnApproval: boolean
  readonly waitingOnUserInput: boolean
  readonly latestTurn: {
    readonly id: string
    readonly clientTurnId: string | null
    readonly status: Turn['status']
    readonly itemsView: Turn['itemsView']
    readonly hasAssistantResponse: boolean
    readonly toolCalls: readonly CodexThreadToolSummary[]
  } | null
  readonly unresolvedToolCallIds: readonly string[]
  readonly observedClientUserMessageIds: readonly string[]
}

export type CodexAppServerOptions = {
  binaryPath?: string
  cliConfigOverrides?: string[]
  cwd?: string
  sandbox?: SandboxModeInput
  approval?: ApprovalModeInput
  defaultModel?: string
  defaultEffort?: ReasoningEffort
  /**
   * Thread-level app-server config blob.
   *
   * When omitted, we keep MCP servers disabled by default.
   */
  threadConfig?: { [key in string]?: JsonValue } | null
  /**
   * Opt into emitting raw response items on the event stream.
   * Defaults to false.
   */
  experimentalRawEvents?: boolean
  /**
   * Persisted history contract for newly created threads.
   * Defaults to the app-server legacy mode.
   */
  historyMode?: ThreadHistoryMode
  /**
   * Legacy alias for `historyMode: 'paginated'`.
   * Defaults to false.
   */
  persistExtendedHistory?: boolean
  clientInfo?: ClientInfo
  logger?: (level: AppServerLogLevel, message: string, meta?: Record<string, unknown>) => void
  onNotification?: (notification: JsonRpcNotification & { inferredTurn?: boolean }) => void
  onRequestUserInput?: (
    params: ToolRequestUserInputParams,
  ) => ToolRequestUserInputResponse | Promise<ToolRequestUserInputResponse>
  onDynamicToolCall?: (params: DynamicToolCallParams) => DynamicToolCallResponse | Promise<DynamicToolCallResponse>
  /** Dynamic tools advertised to the model when a new thread is created. */
  dynamicTools?: DynamicToolSpec[]
  onAttestationGenerate?: (
    params: AttestationGenerateParams,
  ) => AttestationGenerateResponse | Promise<AttestationGenerateResponse>
  onPermissionsRequestApproval?: (
    params: PermissionsRequestApprovalParams,
  ) => PermissionsRequestApprovalResponse | Promise<PermissionsRequestApprovalResponse>
  onApprovalLifecycle?: (event: CodexApprovalLifecycleEvent) => void
  onChatgptAuthTokensRefresh?: (
    params: ChatgptAuthTokensRefreshParams,
  ) => ChatgptAuthTokensRefreshResponse | Promise<ChatgptAuthTokensRefreshResponse>
  bootstrapTimeoutMs?: number
}

export type CodexAppServerGoalOptions = {
  objective?: string | null
  status?: ThreadGoalStatus | null
  tokenBudget?: number | null
}

export type CodexAppServerTurnOptions = {
  model?: string
  cwd?: string | null
  threadId?: string
  effort?: ReasoningEffort
  baseInstructions?: string | null
  developerInstructions?: string | null
  personality?: ThreadStartParams['personality']
  goal?: CodexAppServerGoalOptions | null
  clientUserMessageId?: string | null
}

export type ThreadIdleWaitOptions = {
  quietMs?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export type ThreadIdleWaitResult = {
  status: ThreadStatus | null
  lastTurn: Turn | null
}

const normalizeTurnGoalOptions = (goal: CodexAppServerGoalOptions): CodexAppServerGoalOptions => {
  const normalized: CodexAppServerGoalOptions = {}
  if (goal.objective !== undefined) {
    const objective = goal.objective === null ? null : goal.objective.trim()
    if (objective !== null && !objective) {
      throw new Error('thread goal objective must be non-empty')
    }
    normalized.objective = objective
    if (goal.status === undefined) normalized.status = 'active'
  }
  if (goal.status !== undefined) normalized.status = goal.status
  if (goal.tokenBudget !== undefined) normalized.tokenBudget = goal.tokenBudget
  return normalized
}

const normalizeSandboxMode = (mode: SandboxModeInput): SandboxMode => {
  if (mode === 'dangerFullAccess') return 'danger-full-access'
  if (mode === 'workspaceWrite') return 'workspace-write'
  if (mode === 'readOnly') return 'read-only'
  return mode
}

const normalizeApprovalPolicy = (approval: ApprovalModeInput): AskForApproval => {
  if (approval === 'onFailure' || approval === 'on-failure') {
    throw new Error('Legacy approval policy on-failure is unsupported by the current Codex app-server protocol')
  }
  if (approval === 'onRequest') return 'on-request'
  if (approval === 'unlessTrusted') return 'untrusted'
  return approval
}

const resolveCliApprovalPolicy = (approval: AskForApproval): string | null =>
  typeof approval === 'string' ? approval : null

const defaultClientInfo: ClientInfo = { name: 'lab', title: 'lab app-server client', version: '0.0.0' }
const defaultInitializeCapabilities: InitializeCapabilities = {
  experimentalApi: true,
  requestAttestation: false,
}
const DEFAULT_EFFORT: ReasoningEffort = 'high'
const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 60_000

export class CodexAppServerBootstrapTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`codex app-server failed to initialize within ${timeoutMs}ms`)
    this.name = 'CodexAppServerBootstrapTimeoutError'
  }
}

const declineAdditionalPermissions = (): PermissionsRequestApprovalResponse => ({
  permissions: {},
  scope: 'turn',
  strictAutoReview: true,
})

const newId = (() => {
  let id = 1
  return () => id++
})()

const toSandboxPolicy = (mode: SandboxMode): SandboxPolicy => {
  if (mode === 'workspace-write') {
    return {
      type: 'workspaceWrite' as const,
      writableRoots: [],
      networkAccess: true,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    }
  }
  if (mode === 'read-only') {
    return {
      type: 'readOnly' as const,
      networkAccess: true,
    }
  }
  return { type: 'dangerFullAccess' as const }
}

const jsonRpcErrorToError = (error: unknown): Error => {
  if (error instanceof Error) return error
  if (typeof error === 'string') return new Error(error)
  if (typeof error === 'object' && error !== null) {
    const rpcError = error as JsonRpcErrorObject
    const message =
      typeof rpcError.message === 'string' && rpcError.message.trim()
        ? rpcError.message
        : 'codex app-server request failed'
    const code =
      typeof rpcError.code === 'number' || typeof rpcError.code === 'string' ? ` (code ${rpcError.code})` : ''
    const err = Object.assign(new Error(`${message}${code}`), { code: rpcError.code })
    if (rpcError.data !== undefined) {
      ;(err as Error & { data?: unknown }).data = rpcError.data
    }
    return err
  }
  return new Error(String(error))
}

const isUnsupportedMethod = (error: unknown, method: JsonRpcRequestMethod) =>
  error instanceof Error &&
  'code' in error &&
  (error.code === -32601 || (error.code === -32600 && error.message.includes(`unknown variant \`${method}\``)))

const isThreadNotFoundError = (error: unknown): boolean =>
  error instanceof Error && /\b(?:thread|session|rollout)\b[^.\n]*\bnot found\b|no rollout found/i.test(error.message)

const isApprovalRequestMethod = (method: string): method is CodexApprovalRequestMethod =>
  method === 'item/commandExecution/requestApproval' ||
  method === 'item/fileChange/requestApproval' ||
  method === 'item/permissions/requestApproval' ||
  method === 'item/tool/requestUserInput' ||
  method === 'mcpServer/elicitation/request' ||
  method === 'applyPatchApproval' ||
  method === 'execCommandApproval'

const classifyApprovalDecision = (method: CodexApprovalRequestMethod, result: unknown): 'approved' | 'declined' => {
  if (!result || typeof result !== 'object') return 'declined'
  const record = result as Record<string, unknown>
  if (method === 'item/permissions/requestApproval') {
    const permissions = record.permissions
    return permissions && typeof permissions === 'object' && Object.keys(permissions).length > 0
      ? 'approved'
      : 'declined'
  }
  if (method === 'item/tool/requestUserInput') {
    const answers = record.answers
    return answers && typeof answers === 'object' && Object.keys(answers).length > 0 ? 'approved' : 'declined'
  }
  if (method === 'mcpServer/elicitation/request') {
    return record.action === 'accept' ? 'approved' : 'declined'
  }
  const decision = record.decision
  if (decision === 'accept' || decision === 'approved' || decision === 'acceptForSession') return 'approved'
  return 'declined'
}

const summarizeCodexThreadItemTool = (item: ThreadItem): CodexThreadToolSummary | null => {
  switch (item.type) {
    case 'commandExecution':
      return {
        itemId: item.id,
        toolName: 'commandExecution',
        kind: 'commandExecution',
        status:
          item.status === 'inProgress'
            ? 'in_progress'
            : item.status === 'completed'
              ? 'completed'
              : item.status === 'declined'
                ? 'declined'
                : 'failed',
        exitCode: item.exitCode,
      }
    case 'fileChange':
      return {
        itemId: item.id,
        toolName: 'fileChange',
        kind: 'fileChange',
        status:
          item.status === 'inProgress'
            ? 'in_progress'
            : item.status === 'completed'
              ? 'completed'
              : item.status === 'declined'
                ? 'declined'
                : 'failed',
      }
    case 'mcpToolCall':
      return {
        itemId: item.id,
        toolName: `${item.server}:${item.tool}`,
        kind: 'mcpToolCall',
        status: item.status === 'inProgress' ? 'in_progress' : item.status === 'completed' ? 'completed' : 'failed',
      }
    case 'dynamicToolCall':
      return {
        itemId: item.id,
        toolName: item.tool,
        kind: 'dynamicToolCall',
        status: item.status === 'inProgress' ? 'in_progress' : item.status === 'completed' ? 'completed' : 'failed',
      }
    case 'collabAgentToolCall':
      return {
        itemId: item.id,
        toolName: item.tool,
        kind: 'dynamicToolCall',
        status: item.status === 'inProgress' ? 'in_progress' : item.status === 'completed' ? 'completed' : 'failed',
      }
    case 'webSearch':
      return {
        itemId: item.id,
        toolName: 'webSearch',
        kind: 'webSearch',
        status: 'completed',
      }
    default:
      return null
  }
}

const streamErrorToError = (payload: unknown): Error => {
  if (payload instanceof Error) return payload
  if (typeof payload === 'object' && payload !== null) {
    const params = payload as { error?: unknown; message?: unknown }
    if (params.error) return jsonRpcErrorToError(params.error)
    if (typeof params.message === 'string') return new Error(params.message)
  }
  return jsonRpcErrorToError(payload)
}

const createTurnStream = (threadId: string, release: () => void): TurnStream => {
  const queue: Array<StreamDelta | { done: true; turn: Turn | null } | { failed: true; error: unknown }> = []
  let resolver: (() => void) | null = null
  let closed = false

  const wake = () => {
    if (resolver) {
      resolver()
      resolver = null
    }
  }

  const push = (delta: StreamDelta) => {
    if (closed) return
    queue.push(delta)
    wake()
  }

  const complete = (turn: Turn | null) => {
    if (closed) return
    closed = true
    queue.push({ done: true, turn })
    wake()
  }

  const fail = (error: unknown) => {
    if (closed) return
    closed = true
    queue.push({ failed: true, error })
    wake()
  }

  const iterator = (async function* iterate(): AsyncGenerator<StreamDelta, Turn | null, void> {
    try {
      while (true) {
        if (!queue.length) {
          await new Promise<void>((resolve) => {
            resolver = resolve
          })
        }

        const next = queue.shift()
        if (!next) continue

        if ('failed' in next) {
          throw next.error
        }

        if ('done' in next) {
          return next.turn
        }

        yield next
      }
    } finally {
      release()
    }
  })()

  const stream: TurnStream = {
    threadId,
    items: new Set(),
    push,
    complete,
    fail,
    isClosed: () => closed,
    iterator,
    lastReasoningDelta: null,
    lastMessageDelta: null,
    embeddedReasoningState: { carry: '', insideDetails: false, insideSummary: false },
    commandReasoningStates: new Map(),
  }
  // A generator returned before its first next() does not enter its finally block.
  const returnIterator = iterator.return.bind(iterator)
  iterator.return = (value) => {
    if (!closed) {
      queue.length = 0
      complete(null)
    }
    release()
    return returnIterator(value)
  }
  return stream
}

const createEmbeddedReasoningState = (): EmbeddedReasoningState => ({
  carry: '',
  insideDetails: false,
  insideSummary: false,
})

const splitEmbeddedReasoningDelta = (
  input: string,
  state: EmbeddedReasoningState,
): Array<{ type: 'message' | 'reasoning'; delta: string }> => {
  if (!input) return []

  const openDetailsPattern = /^<details\b[^>]*\btype\s*=\s*["']reasoning["'][^>]*>/i
  const openSummaryPattern = /^<summary\b[^>]*>/i
  const closeSummaryPattern = /^<\/summary\s*>/i
  const closeDetailsPattern = /^<\/details\s*>/i

  const text = state.carry ? `${state.carry}${input}` : input
  state.carry = ''

  const deltas: Array<{ type: 'message' | 'reasoning'; delta: string }> = []
  const append = (type: 'message' | 'reasoning', delta: string) => {
    if (!delta) return
    const previous = deltas.at(-1)
    if (previous?.type === type) {
      previous.delta += delta
      return
    }
    deltas.push({ type, delta })
  }

  let index = 0
  while (index < text.length) {
    const tagStart = text.indexOf('<', index)
    const currentType: 'message' | 'reasoning' = state.insideDetails ? 'reasoning' : 'message'

    if (tagStart === -1) {
      if (!state.insideSummary) {
        append(currentType, text.slice(index))
      }
      return deltas
    }

    if (!state.insideSummary) {
      append(currentType, text.slice(index, tagStart))
    }

    const tagEnd = text.indexOf('>', tagStart)
    if (tagEnd === -1) {
      state.carry = text.slice(tagStart)
      return deltas
    }

    const tag = text.slice(tagStart, tagEnd + 1)

    if (!state.insideDetails && openDetailsPattern.test(tag)) {
      state.insideDetails = true
      index = tagEnd + 1
      continue
    }

    if (state.insideDetails && openSummaryPattern.test(tag)) {
      state.insideSummary = true
      index = tagEnd + 1
      continue
    }

    if (state.insideSummary && closeSummaryPattern.test(tag)) {
      state.insideSummary = false
      index = tagEnd + 1
      continue
    }

    if (state.insideDetails && closeDetailsPattern.test(tag)) {
      state.insideDetails = false
      state.insideSummary = false
      index = tagEnd + 1
      continue
    }

    if (!state.insideSummary) {
      append(currentType, tag)
    }
    index = tagEnd + 1
  }

  return deltas
}

export class CodexAppServerClient {
  private child: ChildProcessWithoutNullStreams
  private closed?: { reason: unknown }
  private send = (payload: unknown) => {
    this.writeToChild(payload)
  }
  private pending = new Map<RequestId, PendingRequest>()
  // Active turn streams keyed by Codex turn_id. Notifications without turn_id are only inferred when exactly
  // one active stream exists to preserve the per-conversation “one live turn at a time” invariant enforced upstream.
  private turnStreams = new Map<string, TurnStream>()
  private pendingTurnStreams = new Map<string, { stream: TurnStream; notifications: JsonRpcNotification[] }>()
  private itemTurnMap = new Map<string, TurnStream>()
  private retiredTurns = new Set<string>()
  private retiredItems = new Set<string>()
  private threadStatuses = new Map<string, ThreadStatus>()
  private threadLastTurns = new Map<string, Turn>()
  private threadStatusWaiters = new Set<() => void>()
  private readyPromise: Promise<void>
  private resolveReady: (() => void) | null = null
  private rejectReady: ((reason: unknown) => void) | null = null
  private readySettled = false
  private bootstrapTimeout: ReturnType<typeof setTimeout> | null = null
  private logger: CodexAppServerOptions['logger']
  private onNotification: CodexAppServerOptions['onNotification']
  private sandbox: SandboxMode
  private approval: AskForApproval
  private defaultModel: string
  private defaultEffort: ReasoningEffort
  private cwd: string | undefined
  private threadConfig: { [key in string]?: JsonValue } | null
  private experimentalRawEvents: boolean
  private historyMode: ThreadHistoryMode | null
  private onRequestUserInput: NonNullable<CodexAppServerOptions['onRequestUserInput']> | null
  private onDynamicToolCall: NonNullable<CodexAppServerOptions['onDynamicToolCall']> | null
  private dynamicTools: DynamicToolSpec[] | null
  private onAttestationGenerate: NonNullable<CodexAppServerOptions['onAttestationGenerate']> | null
  private onPermissionsRequestApproval: NonNullable<CodexAppServerOptions['onPermissionsRequestApproval']> | null
  private onApprovalLifecycle: NonNullable<CodexAppServerOptions['onApprovalLifecycle']> | null
  private onChatgptAuthTokensRefresh: NonNullable<CodexAppServerOptions['onChatgptAuthTokensRefresh']> | null

  constructor({
    binaryPath = 'codex',
    cliConfigOverrides = [],
    cwd,
    sandbox = 'danger-full-access',
    approval = 'never',
    defaultModel = 'gpt-6.3-astra',
    defaultEffort = DEFAULT_EFFORT,
    threadConfig,
    experimentalRawEvents = false,
    historyMode,
    persistExtendedHistory = false,
    clientInfo = defaultClientInfo,
    logger,
    onNotification,
    onRequestUserInput,
    onDynamicToolCall,
    dynamicTools,
    onAttestationGenerate,
    onPermissionsRequestApproval,
    onApprovalLifecycle,
    onChatgptAuthTokensRefresh,
    bootstrapTimeoutMs = DEFAULT_BOOTSTRAP_TIMEOUT_MS,
  }: CodexAppServerOptions = {}) {
    this.logger = logger
    this.onNotification = onNotification
    this.sandbox = normalizeSandboxMode(sandbox)
    this.approval = normalizeApprovalPolicy(approval)
    this.defaultModel = defaultModel
    this.defaultEffort = defaultEffort
    this.cwd = cwd
    this.threadConfig = threadConfig === undefined ? { mcp_servers: {}, web_search: 'live' } : threadConfig
    this.experimentalRawEvents = experimentalRawEvents
    this.historyMode = historyMode ?? (persistExtendedHistory ? 'paginated' : null)
    this.onRequestUserInput = onRequestUserInput ?? null
    this.onDynamicToolCall = onDynamicToolCall ?? null
    this.dynamicTools = dynamicTools ? [...dynamicTools] : null
    this.onAttestationGenerate = onAttestationGenerate ?? null
    this.onPermissionsRequestApproval = onPermissionsRequestApproval ?? null
    this.onApprovalLifecycle = onApprovalLifecycle ?? null
    this.onChatgptAuthTokensRefresh = onChatgptAuthTokensRefresh ?? null

    const args = ['--sandbox', this.sandbox]
    for (const override of cliConfigOverrides) {
      const trimmed = override.trim()
      if (trimmed.length > 0) {
        args.push('-c', trimmed)
      }
    }
    const cliApproval = resolveCliApprovalPolicy(this.approval)
    if (cliApproval) {
      args.push('--ask-for-approval', cliApproval)
    }
    args.push('--model', defaultModel, 'app-server')
    this.child = childProcess.spawn(binaryPath, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })

    this.bootstrapTimeout = setTimeout(() => {
      this.handleFatalError(new CodexAppServerBootstrapTimeoutError(bootstrapTimeoutMs))
    }, bootstrapTimeoutMs)

    this.child.on('error', (error) => this.handleFatalError(error))
    this.child.stdin.on('error', (error) => this.handleFatalError(error))
    this.bootstrap(clientInfo)
      .then(() => this.settleReady())
      .catch((error) => this.handleFatalError(error))

    this.child.on('exit', (code, signal) => {
      this.log('error', 'codex app-server exited', { code, signal })
      const error = new Error(`codex app-server exited with code ${code ?? 'unknown'} signal ${signal ?? 'unknown'}`)
      this.handleFatalError(error)
    })
  }

  async ensureReady(): Promise<void> {
    await this.readyPromise
  }

  stop(): void {
    if (this.readySettled) this.handleFatalError(new Error('codex app-server stopped'))
    else this.terminateChild()
  }

  private terminateChild(): void {
    if (this.bootstrapTimeout) {
      clearTimeout(this.bootstrapTimeout)
      this.bootstrapTimeout = null
    }
    if (!this.child.killed) this.child.kill()
  }

  async stopAndWait(): Promise<void> {
    const waitForExit = async () => {
      if (this.child.pid && this.child.exitCode === null && this.child.signalCode === null) {
        await once(this.child, 'exit', { signal: AbortSignal.timeout(1_000) })
      }
    }
    this.stop()
    try {
      await waitForExit()
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'AbortError') throw error
      this.child.kill('SIGKILL')
      await waitForExit().catch((cause) => {
        throw new Error('codex app-server did not exit after SIGKILL', { cause })
      })
    }
  }

  private settleReady(): void {
    if (this.readySettled) return
    this.readySettled = true
    if (this.bootstrapTimeout) {
      clearTimeout(this.bootstrapTimeout)
      this.bootstrapTimeout = null
    }
    this.resolveReady?.()
  }

  private handleFatalError(error: unknown): void {
    if (this.closed) return
    this.closed = { reason: error }

    if (!this.readySettled) {
      this.readySettled = true
      this.rejectReady?.(error)
    }

    this.rejectAllPending(error)
    this.failAllStreams(error)
    this.threadStatuses.clear()
    this.threadLastTurns.clear()
    this.notifyThreadStatusWaiters()

    this.terminateChild()
  }

  async runTurn(
    prompt: string,
    {
      model,
      cwd,
      threadId,
      effort,
      baseInstructions,
      developerInstructions,
      personality,
      goal,
      clientUserMessageId,
    }: CodexAppServerTurnOptions = {},
  ): Promise<{ text: string; turn: Turn | null; threadId: string }> {
    const runOpts: CodexAppServerTurnOptions = {}
    if (model !== undefined) runOpts.model = model
    if (cwd !== undefined) runOpts.cwd = cwd
    if (threadId !== undefined) runOpts.threadId = threadId
    if (effort !== undefined) runOpts.effort = effort
    if (baseInstructions !== undefined) runOpts.baseInstructions = baseInstructions
    if (developerInstructions !== undefined) runOpts.developerInstructions = developerInstructions
    if (personality !== undefined) runOpts.personality = personality
    if (goal !== undefined) runOpts.goal = goal
    if (clientUserMessageId !== undefined) runOpts.clientUserMessageId = clientUserMessageId

    const { stream, threadId: activeThreadId } = await this.runTurnStream(prompt, runOpts)
    let text = ''
    let turn: Turn | null = null

    const iterator = stream[Symbol.asyncIterator]()
    while (true) {
      const { value, done } = await iterator.next()
      if (done) {
        turn = value ?? null
        break
      }
      if (value.type === 'message') text += value.delta
    }

    return { text, turn, threadId: activeThreadId }
  }

  async runTurnStream(
    prompt: string,
    {
      model,
      cwd,
      threadId,
      effort,
      baseInstructions,
      developerInstructions,
      personality,
      goal,
      clientUserMessageId,
    }: CodexAppServerTurnOptions = {},
  ): Promise<{ stream: AsyncGenerator<StreamDelta, Turn | null, void>; turnId: string; threadId: string }> {
    await this.ensureReady()

    const turnOptions: CodexAppServerTurnOptions = {}
    if (model !== undefined) turnOptions.model = model
    if (cwd !== undefined) turnOptions.cwd = cwd
    if (threadId !== undefined) turnOptions.threadId = threadId
    turnOptions.effort = effort ?? this.defaultEffort
    if (baseInstructions !== undefined) turnOptions.baseInstructions = baseInstructions
    if (developerInstructions !== undefined) turnOptions.developerInstructions = developerInstructions
    if (personality !== undefined) turnOptions.personality = personality
    if (goal !== undefined) turnOptions.goal = goal
    if (clientUserMessageId !== undefined) turnOptions.clientUserMessageId = clientUserMessageId

    let activeThreadId = turnOptions.threadId

    if (!activeThreadId) {
      const threadParams: ThreadStartParams = {
        model: turnOptions.model ?? this.defaultModel,
        modelProvider: null,
        cwd: turnOptions.cwd ?? this.cwd ?? null,
        approvalPolicy: this.approval,
        sandbox: this.sandbox,
        config: this.threadConfig,
        baseInstructions: turnOptions.baseInstructions ?? null,
        developerInstructions: turnOptions.developerInstructions ?? null,
        personality: turnOptions.personality ?? null,
        ephemeral: null,
        historyMode: this.historyMode,
        dynamicTools: this.dynamicTools,
        experimentalRawEvents: this.experimentalRawEvents,
      }

      const threadResp = (await this.request<ThreadStartResponse>('thread/start', threadParams)) as ThreadStartResponse
      activeThreadId = threadResp.thread.id
    } else {
      const resumeParams: ThreadResumeParams = {
        threadId: activeThreadId,
        model: turnOptions.model ?? this.defaultModel,
        modelProvider: null,
        serviceTier: null,
        cwd: turnOptions.cwd ?? this.cwd ?? null,
        approvalPolicy: this.approval,
        approvalsReviewer: null,
        sandbox: this.sandbox,
        permissions: null,
        config: this.threadConfig,
        baseInstructions: turnOptions.baseInstructions ?? null,
        developerInstructions: turnOptions.developerInstructions ?? null,
        personality: turnOptions.personality ?? null,
        excludeTurns: true,
      }

      const threadResp = (await this.request<ThreadResumeResponse>(
        'thread/resume',
        resumeParams,
      )) as ThreadResumeResponse
      activeThreadId = threadResp.thread.id
    }

    if (turnOptions.goal) {
      await this.setThreadGoal(activeThreadId, normalizeTurnGoalOptions(turnOptions.goal))
    }

    const turnParams: TurnStartParams = {
      threadId: activeThreadId,
      ...(turnOptions.clientUserMessageId !== undefined
        ? { clientUserMessageId: turnOptions.clientUserMessageId }
        : {}),
      input: [{ type: 'text', text: prompt, text_elements: [] }],
      cwd: turnOptions.cwd ?? this.cwd ?? null,
      approvalPolicy: this.approval,
      sandboxPolicy: toSandboxPolicy(this.sandbox),
      model: turnOptions.model ?? this.defaultModel,
      effort: turnOptions.effort ?? this.defaultEffort,
      personality: turnOptions.personality ?? null,
      outputSchema: null,
      collaborationMode: null,
    }

    if (
      this.pendingTurnStreams.has(activeThreadId) ||
      [...this.turnStreams.values()].some((s) => s.threadId === activeThreadId)
    ) {
      throw new Error('codex app-server already has an active turn for this thread')
    }
    const stream: TurnStream = createTurnStream(activeThreadId, () => this.releaseTurn(stream))
    const pending = { stream, notifications: new Array<JsonRpcNotification>() }
    this.pendingTurnStreams.set(activeThreadId, pending)

    try {
      // Bind synchronously with the response, before the next JSON-RPC message in the same chunk.
      await this.request<TurnStartResponse>('turn/start', turnParams, ({ turn }) => {
        this.pendingTurnStreams.delete(stream.threadId)
        this.bindTurn(stream, turn.id, 'response')
        // Some servers report a provisional response id. Prefer exact identity evidence before using
        // the first start notification to canonicalize it.
        const streamEvents = pending.notifications.filter(
          (event) => this.findThreadId(event.params) === stream.threadId,
        )
        if (streamEvents.some((event) => this.findTurnId(event.params) === turn.id)) {
          this.confirmTurnStart(turn.id, stream.threadId)
        } else {
          for (const notification of streamEvents) {
            if (notification.method !== 'turn/started') continue
            const id = this.findTurnId(notification.params)
            if (id && this.confirmTurnStart(id, stream.threadId)) break
          }
        }
        for (const notification of pending.notifications) this.handleNotification(notification)
      })
    } catch (error) {
      if (this.pendingTurnStreams.get(activeThreadId) === pending) this.pendingTurnStreams.delete(activeThreadId)
      this.releaseTurn(stream)
      stream.fail(error)
      throw error
    }

    return { stream: stream.iterator, turnId: stream.binding!.id, threadId: activeThreadId }
  }

  async setThreadGoal(threadId: string, goal: CodexAppServerGoalOptions): Promise<ThreadGoal> {
    await this.ensureReady()
    const params: ThreadGoalSetParams = { threadId }
    if (goal.objective !== undefined) params.objective = goal.objective
    if (goal.status !== undefined) params.status = goal.status
    if (goal.tokenBudget !== undefined) params.tokenBudget = goal.tokenBudget
    const response = (await this.request<ThreadGoalSetResponse>('thread/goal/set', params)) as ThreadGoalSetResponse
    return response.goal
  }

  async getThreadGoal(threadId: string): Promise<ThreadGoal | null> {
    await this.ensureReady()
    const params: ThreadGoalGetParams = { threadId }
    const response = (await this.request<ThreadGoalGetResponse>('thread/goal/get', params)) as ThreadGoalGetResponse
    return response.goal
  }

  async clearThreadGoal(threadId: string): Promise<boolean> {
    await this.ensureReady()
    const params: ThreadGoalClearParams = { threadId }
    const response = (await this.request<ThreadGoalClearResponse>(
      'thread/goal/clear',
      params,
    )) as ThreadGoalClearResponse
    return response.cleared
  }

  async readThread(threadId: string, options?: { includeTurns?: boolean }): Promise<ThreadReadResponse> {
    await this.ensureReady()
    const params: ThreadReadParams = {
      threadId,
      ...(options?.includeTurns !== undefined ? { includeTurns: options.includeTurns } : {}),
    }
    const response = await this.request<ThreadReadResponse>('thread/read', params)
    this.threadStatuses.set(response.thread.id, response.thread.status)
    return response
  }

  async listThreadTurns(
    threadId: string,
    options?: Omit<ThreadTurnsListParams, 'threadId'>,
  ): Promise<ThreadTurnsListResponse> {
    await this.ensureReady()
    const params: ThreadTurnsListParams = {
      threadId,
      ...options,
    }
    return this.request<ThreadTurnsListResponse>('thread/turns/list', params)
  }

  async inspectThreadState(threadId: string, options?: { turnsLimit?: number }): Promise<CodexThreadRecoveryState> {
    await this.ensureReady()
    let readResp: ThreadReadResponse
    try {
      readResp = await this.readThread(threadId, { includeTurns: false })
    } catch (error) {
      if (isUnsupportedMethod(error, 'thread/read')) {
        return {
          available: false,
          unavailableReason: 'thread/read_unsupported',
          threadId,
          sessionExists: false,
          status: null,
          waitingOnApproval: false,
          waitingOnUserInput: false,
          latestTurn: null,
          unresolvedToolCallIds: [],
          observedClientUserMessageIds: [],
        }
      }
      if (isThreadNotFoundError(error)) {
        return {
          available: true,
          threadId,
          sessionExists: false,
          status: { type: 'notLoaded' },
          waitingOnApproval: false,
          waitingOnUserInput: false,
          latestTurn: null,
          unresolvedToolCallIds: [],
          observedClientUserMessageIds: [],
        }
      }
      throw error
    }

    const thread = readResp.thread
    const status = thread.status
    const activeFlags = status.type === 'active' ? status.activeFlags : []
    const waitingOnApproval = activeFlags.includes('waitingOnApproval')
    const waitingOnUserInput = activeFlags.includes('waitingOnUserInput')

    let turns: Array<Pick<ThreadTurnsListTurn, 'id' | 'clientTurnId' | 'status' | 'itemsView' | 'items'>> = []
    try {
      const page = await this.listThreadTurns(threadId, {
        limit: options?.turnsLimit ?? 5,
        sortDirection: 'desc',
        itemsView: 'full',
      })
      turns = page.data
    } catch (error) {
      if (isUnsupportedMethod(error, 'thread/turns/list')) {
        const hydrated = await this.readThread(threadId, { includeTurns: true })
        turns = [...hydrated.thread.turns].reverse()
      } else {
        throw error
      }
    }

    const latest = turns[0] ?? null
    let latestItems: ThreadItem[] = latest ? [...latest.items] : []
    let latestItemsView = latest?.itemsView ?? 'full'
    if (latest && latestItemsView !== 'full') {
      try {
        latestItems = await this.getTurnItems(threadId, latest.id)
        latestItemsView = 'full'
      } catch (error) {
        if (!isUnsupportedMethod(error, 'thread/items/list')) throw error
      }
    }

    const observedClientUserMessageIds = new Set<string>()
    let latestUserMessageClientId: string | null = null
    if (latest) {
      if (latest.clientTurnId) observedClientUserMessageIds.add(latest.clientTurnId)
      for (const item of latestItems) {
        if (item.type === 'userMessage' && item.clientId) {
          observedClientUserMessageIds.add(item.clientId)
          latestUserMessageClientId ??= item.clientId
        }
      }
    }

    const toolCalls: CodexThreadToolSummary[] = []
    const unresolvedToolCallIds: string[] = []
    let hasAssistantResponse = false
    for (const item of latestItems) {
      if (item.type === 'agentMessage' && item.phase !== 'commentary') {
        hasAssistantResponse = true
      }
      const toolSummary = summarizeCodexThreadItemTool(item)
      if (toolSummary) {
        toolCalls.push(toolSummary)
        if (toolSummary.status === 'in_progress') {
          unresolvedToolCallIds.push(toolSummary.itemId)
        }
      }
    }

    return {
      available: true,
      threadId: thread.id,
      sessionExists: true,
      status,
      waitingOnApproval,
      waitingOnUserInput,
      latestTurn: latest
        ? {
            id: latest.id,
            clientTurnId: latest.clientTurnId ?? latestUserMessageClientId,
            status: latest.status,
            itemsView: latestItemsView,
            hasAssistantResponse,
            toolCalls,
          }
        : null,
      unresolvedToolCallIds,
      observedClientUserMessageIds: [...observedClientUserMessageIds],
    }
  }

  async getTurnItems(threadId: string, turnId: string): Promise<ThreadItem[]> {
    await this.ensureReady()
    const items: ThreadItem[] = []
    let cursor: string | null = null
    do {
      const params: ThreadItemsListParams = { threadId, turnId, cursor, limit: 100, sortDirection: 'asc' }
      const page = await this.request<ThreadItemsListResponse>('thread/items/list', params)
      items.push(...page.data.map(({ item }) => item))
      cursor = page.nextCursor
    } while (cursor)
    return items
  }

  async waitForThreadIdle(
    threadId: string,
    { quietMs = 1000, timeoutMs = 0, signal }: ThreadIdleWaitOptions = {},
  ): Promise<ThreadIdleWaitResult> {
    await this.ensureReady()
    if (!this.threadStatuses.has(threadId)) {
      return {
        status: null,
        lastTurn: this.threadLastTurns.get(threadId) ?? null,
      }
    }

    let idleSince: number | null = null
    const startedAt = Date.now()

    return new Promise<ThreadIdleWaitResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        this.threadStatusWaiters.delete(check)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        cleanup()
        reject(signal?.reason ?? new Error(`wait for thread ${threadId} idle cancelled`))
      }
      const finish = () => {
        cleanup()
        resolve({
          status: this.threadStatuses.get(threadId) ?? null,
          lastTurn: this.threadLastTurns.get(threadId) ?? null,
        })
      }
      const schedule = (delayMs: number) => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(check, Math.max(0, delayMs))
      }
      const check = () => {
        if (this.closed) {
          cleanup()
          reject(this.closed.reason)
          return
        }
        if (signal?.aborted) {
          onAbort()
          return
        }
        if (timeoutMs > 0 && Date.now() - startedAt >= timeoutMs) {
          cleanup()
          reject(new Error(`timed out waiting for thread ${threadId} to become idle`))
          return
        }

        const status = this.threadStatuses.get(threadId)
        if (status?.type === 'idle') {
          idleSince ??= Date.now()
          const remainingQuietMs = quietMs - (Date.now() - idleSince)
          if (remainingQuietMs <= 0) {
            finish()
            return
          }
          schedule(remainingQuietMs)
          return
        }

        idleSince = null
        schedule(250)
      }

      signal?.addEventListener('abort', onAbort, { once: true })
      this.threadStatusWaiters.add(check)
      check()
    })
  }

  async updateThreadSettings(
    threadId: string,
    params: Omit<ThreadSettingsUpdateParams, 'threadId'>,
  ): Promise<'applied' | 'unsupported'> {
    await this.ensureReady()
    try {
      await this.request<ThreadSettingsUpdateResponse>('thread/settings/update', { threadId, ...params })
      return 'applied'
    } catch (error) {
      if (isUnsupportedMethod(error, 'thread/settings/update')) return 'unsupported'
      throw error
    }
  }

  async steerTurn(threadId: string, turnId: string, prompt: string): Promise<'applied' | 'unsupported' | 'inactive'> {
    await this.ensureReady()
    const params: TurnSteerParams = {
      threadId,
      expectedTurnId: turnId,
      input: [{ type: 'text', text: prompt, text_elements: [] }],
    }
    try {
      await this.request<TurnSteerResponse>('turn/steer', params)
      return 'applied'
    } catch (error) {
      if (isUnsupportedMethod(error, 'turn/steer')) return 'unsupported'
      const rpc = error as (Error & { code?: number }) | undefined
      if (rpc?.code === -32600 && rpc.message.startsWith('no active turn to steer')) return 'inactive'
      throw error
    }
  }

  async interruptTurn(turnId: string, threadId: string, { keepStream = false } = {}): Promise<void> {
    await this.ensureReady()
    const params: TurnInterruptParams = { threadId, turnId }
    try {
      await this.request<TurnInterruptResponse>('turn/interrupt', params)
      this.log('info', 'turn interrupt requested', { turnId, threadId })
    } catch (error) {
      this.log('warn', 'turn interrupt failed', { turnId, threadId, error })
      throw error
    } finally {
      // Steering keeps the stream open until turn/completed reports the interruption.
      const stream = this.turnStreams.get(turnId)
      if (!keepStream && stream?.threadId === threadId) {
        stream.complete(null)
        this.releaseTurn(stream)
      }
    }
  }

  private async bootstrap(clientInfo: ClientInfo): Promise<void> {
    const decoder = new TextDecoder()
    let buffer = ''
    this.child.stdout.on('data', (chunk: Buffer) => {
      buffer += decoder.decode(chunk, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) this.handleLine(line)
    })

    const initializeParams = {
      clientInfo,
      capabilities: {
        ...defaultInitializeCapabilities,
        requestAttestation: this.onAttestationGenerate !== null,
      },
    }
    await this.request('initialize', initializeParams)
    this.log('info', 'codex app-server initialized', { clientInfo })
  }

  private handleLine(raw: string): void {
    if (this.closed || !raw.trim()) return
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(raw) as Record<string, unknown>
    } catch (error) {
      this.log('warn', 'failed to parse app-server line', { raw, error: String(error) })
      return
    }

    const hasId = typeof (msg as { id?: unknown }).id !== 'undefined'
    const hasMethod = typeof (msg as { method?: unknown }).method === 'string'
    const isResponse = hasId && ('result' in msg || 'error' in msg)

    if (isResponse) {
      this.handleResponse(msg as { id: RequestId; result?: unknown; error?: unknown })
      return
    }

    if (hasId && hasMethod) {
      void this.handleServerRequest(msg as { id: RequestId; method: string; params?: unknown })
      return
    }

    if (hasMethod) {
      this.handleNotification(msg as JsonRpcNotification)
    }
  }

  private async handleServerRequest(message: { id: RequestId; method: string; params?: unknown }): Promise<void> {
    const { id, method, params } = message
    this.log('info', 'codex app-server request (server → client)', { id, method })
    const approvalMethod = isApprovalRequestMethod(method) ? method : null
    const approvalContext = approvalMethod
      ? {
          requestId: id,
          method: approvalMethod,
          ...(this.findThreadId(params) ? { threadId: this.findThreadId(params)! } : {}),
          ...(this.findTurnId(params) ? { turnId: this.findTurnId(params)! } : {}),
          ...(this.findItemId(params) ? { itemId: this.findItemId(params)! } : {}),
        }
      : null
    if (approvalContext) {
      this.onApprovalLifecycle?.({ phase: 'requested', ...approvalContext })
    }

    try {
      // Auto-decline risky requests to avoid hangs; extend if approvals are needed later.
      let result: unknown = null

      switch (method) {
        case 'item/commandExecution/requestApproval':
          result = { decision: 'decline', acceptSettings: null }
          break
        case 'item/fileChange/requestApproval':
          result = { decision: 'decline' }
          break
        case 'item/tool/requestUserInput':
          result = this.onRequestUserInput
            ? await this.onRequestUserInput(params as ToolRequestUserInputParams)
            : ({ answers: {} } satisfies ToolRequestUserInputResponse)
          break
        case 'item/permissions/requestApproval':
          result = this.onPermissionsRequestApproval
            ? await this.onPermissionsRequestApproval(params as PermissionsRequestApprovalParams)
            : declineAdditionalPermissions()
          break
        case 'item/tool/call': {
          const toolCall = params as DynamicToolCallParams
          result = this.onDynamicToolCall
            ? await this.onDynamicToolCall(toolCall)
            : ({
                contentItems: [
                  {
                    type: 'inputText',
                    text: `Dynamic tool handler is not configured for ${toolCall.tool ?? 'unknown tool'}`,
                  },
                ],
                success: false,
              } satisfies DynamicToolCallResponse)
          break
        }
        case 'account/chatgptAuthTokens/refresh':
          if (!this.onChatgptAuthTokensRefresh) {
            throw new Error('ChatGPT auth token refresh handler is not configured')
          }
          result = await this.onChatgptAuthTokensRefresh(params as ChatgptAuthTokensRefreshParams)
          break
        case 'attestation/generate':
          if (!this.onAttestationGenerate) {
            throw new Error('Attestation generation handler is not configured')
          }
          result = await this.onAttestationGenerate(params as AttestationGenerateParams)
          break
        case 'mcpServer/elicitation/request':
          result = { action: 'decline', content: null }
          break
        case 'applyPatchApproval':
          result = { decision: 'denied' }
          break
        case 'execCommandApproval':
          result = { decision: 'denied' }
          break
        default:
          throw new Error(`Unsupported codex app-server request method: ${method}`)
      }

      if (approvalContext) {
        this.onApprovalLifecycle?.({
          phase: 'resolved',
          ...approvalContext,
          decision: classifyApprovalDecision(approvalContext.method, result),
        })
      }
      this.send({ id, result })
    } catch (error) {
      if (approvalContext) {
        this.onApprovalLifecycle?.({
          phase: 'resolved',
          ...approvalContext,
          decision: 'failed',
        })
      }
      const message = error instanceof Error ? error.message : String(error)
      this.log('error', 'codex app-server request handler failed', { id, method, error: message })
      this.send({ id, error: { code: -32_000, message } })
    }
  }

  private handleResponse(message: { id: RequestId; result?: unknown; error?: unknown }): void {
    const entry = this.pending.get(message.id)
    if (!entry) return
    this.pending.delete(message.id)

    if (message.error !== undefined) {
      entry.reject(jsonRpcErrorToError(message.error))
      this.log('error', 'codex app-server request failed', {
        id: message.id,
        method: entry.method,
        error: message.error,
        latencyMs: Date.now() - entry.startedAt,
      })
      return
    }

    entry.resolve(message.result)
    this.log('info', 'codex app-server response', {
      id: message.id,
      method: entry.method,
      latencyMs: Date.now() - entry.startedAt,
    })
  }

  private handleNotification(raw: JsonRpcNotification): void {
    const { method } = raw
    if (this.closed) return
    const threadId = this.findThreadId(raw.params)
    const binding = this.resolveTurnStream(raw.params)
    const pending = threadId
      ? this.pendingTurnStreams.get(threadId)
      : !binding && !this.turnStreams.size && this.pendingTurnStreams.size === 1
        ? this.pendingTurnStreams.values().next().value
        : undefined
    if (pending) {
      // A late notification can precede the next turn/start response. It must not claim that stream.
      pending.notifications.push(raw)
      return
    }

    let notification: JsonRpcNotification & { inferredTurn?: boolean } = raw
    const explicit = this.findTurnId(raw.params)
    if (binding && explicit === binding.turnId) this.confirmTurnStart(explicit, binding.stream.threadId)
    if (
      raw.params &&
      typeof raw.params === 'object' &&
      (method.startsWith('item/') || method === 'thread/tokenUsage/updated')
    ) {
      const itemId = this.findItemId(raw.params)
      if (itemId && method.startsWith('item/')) {
        if (binding) {
          binding.stream.items.add(itemId)
          this.itemTurnMap.set(itemId, binding.stream)
        } else if (explicit && this.retiredTurns.has(explicit)) {
          // An item seen for the first time after completion is still owned by the retired turn.
          this.retiredItems.add(itemId)
        }
      }
      const turnId = explicit ?? binding?.turnId
      if (binding?.inferred)
        this.log('debug', 'inferring turn for notification without turnId', { inferredTurnId: turnId })
      if (turnId && !('turnId' in raw.params && typeof raw.params.turnId === 'string')) {
        notification = {
          ...raw,
          params: { ...raw.params, threadId: threadId ?? binding?.stream.threadId, turnId },
          ...(binding?.inferred ? { inferredTurn: true } : {}),
        }
      }
    }
    this.onNotification?.(notification)
    const params = notification.params

    const routeToStream = (handler: (stream: TurnStream) => void) => {
      if (binding) handler(binding.stream)
      else
        this.log('debug', 'dropping notification for inactive turn stream', {
          method,
          turnId: explicit,
          activeTurnIds: [...this.turnStreams.keys()],
        })
    }

    const pushReasoning = (delta: string) => {
      routeToStream((stream) => {
        const identity = { itemId: this.findItemId(params), delta }
        if (sameDelta(stream.lastReasoningDelta, identity)) return
        stream.lastReasoningDelta = identity
        stream.push({ type: 'reasoning', delta })
      })
    }

    const pushMessage = (delta: string) => {
      routeToStream((stream) => {
        const identity = { itemId: this.findItemId(params), delta }
        if (sameDelta(stream.lastMessageDelta, identity)) return
        stream.lastMessageDelta = identity

        for (const piece of splitEmbeddedReasoningDelta(delta, stream.embeddedReasoningState)) {
          if (piece.type === 'reasoning') {
            const reasoning = { itemId: identity.itemId, delta: piece.delta }
            if (sameDelta(stream.lastReasoningDelta, reasoning)) continue
            stream.lastReasoningDelta = reasoning
          }
          stream.push(piece)
        }
      })
    }

    const pushTool = (payload: ToolPayload) => {
      routeToStream((stream) => {
        if (payload.toolKind === 'command') {
          const itemId = this.findItemId(params) ?? payload.id
          let state = stream.commandReasoningStates.get(itemId)
          if (!state) {
            state = createEmbeddedReasoningState()
            stream.commandReasoningStates.set(itemId, state)
          }

          const sanitizeCommandText = (value: string | undefined, parserState: EmbeddedReasoningState) => {
            if (typeof value !== 'string') return value
            return splitEmbeddedReasoningDelta(value, parserState)
              .filter((piece) => piece.type === 'message')
              .map((piece) => piece.delta)
              .join('')
          }

          if (typeof payload.detail === 'string') {
            payload = { ...payload, detail: sanitizeCommandText(payload.detail, state) }
          }

          const aggregatedOutput = payload.data?.aggregatedOutput
          if (typeof aggregatedOutput === 'string') {
            payload = {
              ...payload,
              data: {
                ...payload.data,
                aggregatedOutput: sanitizeCommandText(aggregatedOutput, createEmbeddedReasoningState()),
              },
            }
          }
        }

        stream.push({ type: 'tool', ...payload })
      })
    }

    const pushUsage = (usage: unknown) => {
      routeToStream((stream) => {
        stream.push({ type: 'usage', usage })
      })
    }

    const normalizePlanStepStatus = (status: unknown): 'pending' | 'in_progress' | 'completed' | null => {
      if (status === 'pending' || status === 'in_progress' || status === 'completed') return status
      if (status === 'inProgress') return 'in_progress'
      return null
    }

    const decodeMaybeBase64Text = (raw: string): string => {
      // Some app-server surfaces stream bytes as base64 because they may not be valid UTF-8 (e.g. PTY control bytes).
      // Decode when we can round-trip; if the decoded text isn't "human output" (ANSI escapes, spinners, etc.),
      // scrub terminal noise and drop empty fragments.
      if (raw.length < 4) return raw
      // Base64 without padding is valid; reject only impossible lengths.
      if (raw.length % 4 === 1) return raw

      const looksMostlyPrintable = (decoded: string) => {
        if (decoded.length === 0) return false
        if (decoded.includes('\uFFFD')) return false

        let printable = 0
        let nonWhitespace = 0
        for (let i = 0; i < decoded.length; i += 1) {
          const code = decoded.charCodeAt(i)
          if (code === 9 || code === 10 || code === 13) {
            printable += 1
            continue
          }
          if (code >= 32 && code !== 127) {
            printable += 1
            if (code !== 32) nonWhitespace += 1
          }
        }

        if (nonWhitespace === 0) return false
        return printable / decoded.length >= 0.9
      }

      const sanitizeTerminalNoise = (text: string) => {
        // Strip ANSI escapes (CSI + OSC), then drop remaining C0 controls (except whitespace) and common spinners.
        const stripAnsi = (input: string) => {
          const result: string[] = []
          let i = 0

          while (i < input.length) {
            const char = input[i]
            if (char !== '\u001b') {
              result.push(char)
              i += 1
              continue
            }

            const next = input[i + 1]
            if (next === '[') {
              // CSI: ESC [ ... <final>
              i += 2
              while (i < input.length) {
                const code = input.charCodeAt(i)
                i += 1
                if (code >= 0x40 && code <= 0x7e) break
              }
              continue
            }

            if (next === ']') {
              // OSC: ESC ] ... BEL  OR  ESC ] ... ESC \
              i += 2
              while (i < input.length) {
                const current = input[i]
                if (current === '\u0007') {
                  i += 1
                  break
                }
                if (current === '\u001b' && input[i + 1] === '\\') {
                  i += 2
                  break
                }
                i += 1
              }
              continue
            }

            if (next === '(' || next === ')') {
              // Charset selection: ESC ( X  or  ESC ) X
              i += 3
              continue
            }

            // Fallback: drop ESC byte.
            i += 1
          }

          return result.join('')
        }

        const strippedAnsi = stripAnsi(text)

        const filtered: string[] = []
        let sawNonWhitespace = false
        let sawNonSpinner = false
        for (let i = 0; i < strippedAnsi.length; i += 1) {
          const code = strippedAnsi.charCodeAt(i)
          const char = strippedAnsi[i]

          if (code === 9 || code === 10 || code === 13) {
            filtered.push(char)
            continue
          }

          if (code < 32 || code === 127) continue

          filtered.push(char)

          if (char.trim().length === 0) continue
          sawNonWhitespace = true
          if (code < 0x2800 || code > 0x28ff) sawNonSpinner = true
        }

        if (!sawNonWhitespace) return ''
        if (!sawNonSpinner) return ''

        return filtered.join('')
      }

      const decodeBase64TokenIfPrintable = (token: string): string | null => {
        const decoded = decodeBase64Token(token, { allowShort: true })
        if (decoded === null) return null
        if (!looksMostlyPrintable(decoded)) return null
        return decoded
      }

      const decodeBase64Token = (token: string, options?: { allowShort?: boolean }): string | null => {
        const allowShort = options?.allowShort ?? false
        if (!allowShort && token.length < 8) return null
        if (token.length < 2) return null
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(token)) return null
        if (token.length % 4 === 1) return null

        try {
          const padded = token.length % 4 === 0 ? token : `${token}${'='.repeat(4 - (token.length % 4))}`
          const buf = Buffer.from(padded, 'base64')
          const stripPad = (value: string) => value.replace(/=+$/g, '')
          if (stripPad(buf.toString('base64')) !== stripPad(token)) return null

          const decoded = buf.toString('utf8')
          if (looksMostlyPrintable(decoded)) return decoded

          const cleaned = sanitizeTerminalNoise(decoded)
          return cleaned
        } catch {
          return null
        }
      }

      const decodedSingle = decodeBase64Token(raw)
      if (decodedSingle !== null) return decodedSingle

      // Some tool output deltas arrive as concatenated base64 fragments (often padded) with no separator,
      // sometimes followed by plain UTF-8 output (e.g. JSON) in the same chunk.
      if (!raw.includes('=')) return raw

      const firstNonBase64Char = raw.search(/[^A-Za-z0-9+/=]/)
      const base64Prefix = firstNonBase64Char === -1 ? raw : raw.slice(0, firstNonBase64Char)
      const suffix = firstNonBase64Char === -1 ? '' : raw.slice(firstNonBase64Char)
      if (!base64Prefix.includes('=')) return raw

      const tokens: string[] = []
      let cursor = 0
      for (let i = 0; i < base64Prefix.length; i += 1) {
        if (base64Prefix[i] !== '=') continue
        let j = i
        while (j < base64Prefix.length && base64Prefix[j] === '=') j += 1
        const token = base64Prefix.slice(cursor, j)
        if (token.length > 0) tokens.push(token)
        cursor = j
        i = j - 1
      }

      if (tokens.length === 0) return raw

      const remainder = cursor < base64Prefix.length ? base64Prefix.slice(cursor) : ''

      const decodedPieces: string[] = []
      for (const token of tokens) {
        const decoded = decodeBase64Token(token, { allowShort: true })
        if (decoded === null) return raw
        decodedPieces.push(decoded)
      }

      const decodedPrefix = decodedPieces.join('')
      const decodedRemainder = remainder ? decodeBase64TokenIfPrintable(remainder) : null
      return `${decodedPrefix}${decodedRemainder ?? remainder}${suffix}`
    }

    const toToolDeltaFromItem = (item: ThreadItem, status: 'started' | 'completed'): ToolPayload | null => {
      switch (item.type) {
        case 'commandExecution':
          return {
            toolKind: 'command',
            id: item.id,
            status,
            title: `${item.command}`,
            // Avoid streaming cwd/exit metadata into the code fence; let the command string and output
            // speak for themselves to prevent trailing “/workspace/…” lines.
            detail: undefined,
            data: {
              status: item.status,
              aggregatedOutput:
                typeof item.aggregatedOutput === 'string' ? decodeMaybeBase64Text(item.aggregatedOutput) : null,
              exitCode: item.exitCode,
              durationMs: item.durationMs,
            },
          }
        case 'fileChange':
          return {
            toolKind: 'file',
            id: item.id,
            status,
            title: 'file changes',
            detail: `${item.changes.length} change(s)`,
            data: { status: item.status, changes: item.changes },
          }
        case 'mcpToolCall':
          return {
            toolKind: 'mcp',
            id: item.id,
            status,
            title: `${item.server}:${item.tool}`,
            data: { status: item.status, arguments: item.arguments, result: item.result, error: item.error },
          }
        case 'dynamicToolCall':
          return {
            toolKind: 'dynamicTool',
            id: item.id,
            status,
            title: item.tool,
            data: {
              status: item.status,
              arguments: item.arguments,
              contentItems: item.contentItems,
              success: item.success,
              durationMs: item.durationMs,
            },
          }
        case 'webSearch':
          return {
            toolKind: 'webSearch',
            id: item.id,
            status,
            title: item.query,
          }
        case 'imageGeneration':
          return {
            toolKind: 'imageGeneration',
            id: item.id,
            status,
            title: 'image generation',
            detail: item.revisedPrompt ?? ('result' in item ? item.result : item.fileId),
            data: {
              status: item.status,
              revisedPrompt: item.revisedPrompt,
              ...('result' in item ? { result: item.result } : { fileId: item.fileId }),
              ...(item.savedPath ? { savedPath: item.savedPath } : {}),
            },
          }
        default:
          return null
      }
    }

    switch (method) {
      case 'item/agentMessage/delta': {
        const params = notification.params as AgentMessageDeltaNotification
        pushMessage(params.delta)
        this.log('debug', 'agent message delta', { deltaBytes: params.delta.length })
        break
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const params = notification.params as { delta?: string }
        if (params?.delta) pushReasoning(params.delta)
        this.log('debug', 'agent reasoning delta', { method, deltaBytes: params?.delta?.length })
        break
      }
      case 'item/reasoning/summaryPartAdded': {
        this.log('debug', 'codex app-server notification', { method })
        break
      }
      case 'turn/completed': {
        const params = notification.params as TurnCompletedNotification
        const turnId = params.turn.id
        if (!this.retiredTurns.has(turnId)) {
          this.threadLastTurns.set(params.threadId, params.turn)
          this.retiredTurns.add(turnId)
          this.notifyThreadStatusWaiters()
        }
        if (binding) {
          if (params.turn.status === 'failed') {
            binding.stream.fail(streamErrorToError(params.turn.error ?? params.turn))
          } else {
            binding.stream.complete(params.turn)
          }
          this.releaseTurn(binding.stream)
        }
        this.log(params.turn.status === 'failed' ? 'error' : 'info', 'turn completed', {
          turnId,
          status: params.turn.status,
        })
        break
      }
      case 'thread/settings/updated':
        this.log('debug', 'thread settings updated', { threadId })
        break
      case 'thread/status/changed': {
        const params = notification.params as ThreadStatusChangedNotification
        this.threadStatuses.set(params.threadId, params.status)
        this.notifyThreadStatusWaiters()
        this.log('info', 'thread status changed', { threadId: params.threadId, status: params.status })
        break
      }
      case 'turn/started': {
        const params = notification.params as { turn: Turn; threadId: string }
        this.confirmTurnStart(params.turn.id, params.threadId)
        this.log('info', 'turn started', { turnId: params.turn.id })
        break
      }
      case 'turn/diff/updated': {
        const params = notification.params as TurnDiffUpdatedNotification
        pushTool({
          toolKind: 'file',
          id: `${params.turnId}:diff`,
          status: 'delta',
          title: 'turn diff',
          data: { changes: [{ path: 'turn.diff', diff: params.diff }] },
        })
        break
      }
      case 'turn/plan/updated': {
        const planUpdate = notification.params as TurnPlanUpdatedNotification
        routeToStream((stream) => {
          stream.push({
            type: 'plan',
            explanation: planUpdate.explanation,
            plan: planUpdate.plan
              .map((step) => ({ step: step.step, status: normalizePlanStepStatus(step.status) }))
              .filter(
                (step): step is { step: string; status: 'pending' | 'in_progress' | 'completed' } =>
                  step.status != null,
              ),
          })
        })
        this.log('info', 'turn plan updated', { params: notification.params })
        break
      }
      case 'item/started': {
        const params = notification.params as ItemStartedNotification
        const toolDelta = toToolDeltaFromItem(params.item, 'started')
        if (toolDelta) pushTool(toolDelta)
        break
      }
      case 'item/completed': {
        const params = notification.params as ItemCompletedNotification
        const toolDelta = toToolDeltaFromItem(params.item, 'completed')
        if (toolDelta) pushTool(toolDelta)
        break
      }
      case 'item/commandExecution/outputDelta': {
        const params = notification.params as CommandExecutionOutputDeltaNotification
        pushTool({
          toolKind: 'command',
          id: params.itemId,
          status: 'delta',
          title: 'command output',
          detail: decodeMaybeBase64Text(params.delta),
        })
        break
      }
      case 'item/fileChange/outputDelta': {
        const params = notification.params as FileChangeOutputDeltaNotification
        pushTool({
          toolKind: 'file',
          id: params.itemId,
          status: 'delta',
          title: 'file changes',
          detail: params.delta,
        })
        break
      }
      case 'item/commandExecution/terminalInteraction': {
        const params = notification.params as TerminalInteractionNotification
        pushTool({
          toolKind: 'command',
          id: params.itemId,
          status: 'delta',
          title: 'command input',
          detail: params.stdin,
          data: { processId: params.processId },
        })
        break
      }
      case 'item/mcpToolCall/progress': {
        const params = notification.params as McpToolCallProgressNotification
        pushTool({
          toolKind: 'mcp',
          id: params.itemId,
          status: 'delta',
          title: 'mcp progress',
          detail: params.message,
        })
        break
      }
      case 'thread/tokenUsage/updated': {
        const raw = (notification.params ?? null) as
          | (Partial<ThreadTokenUsageUpdatedNotification> & { usage?: unknown })
          | null
        const usage = raw ? (raw.tokenUsage ?? raw.usage) : null
        if (usage) pushUsage(usage)
        break
      }
      case 'thread/compacted': {
        const params = notification.params as ContextCompactedNotification
        this.log('info', 'thread compacted notification received', { threadId: params.threadId, turnId: params.turnId })
        break
      }
      case 'account/rateLimits/updated': {
        const params = notification.params as AccountRateLimitsUpdatedNotification
        // Quota is account-scoped. Preserve the single-stream update without treating it as turn inference.
        if (this.turnStreams.size === 1) {
          this.turnStreams.values().next().value?.push({ type: 'rate_limits', rateLimits: params.rateLimits })
        }
        this.log('debug', 'account rate limits updated')
        break
      }
      case 'error': {
        const errorPayload = (notification.params as ErrorNotification) ?? { message: 'unknown error' }
        const willRetry =
          typeof notification.params === 'object' &&
          notification.params !== null &&
          (notification.params as { willRetry?: unknown }).willRetry === true
        if (binding) {
          binding.stream.push({ type: 'error', error: errorPayload })
          if (!willRetry) {
            binding.stream.fail(streamErrorToError(errorPayload))
            this.releaseTurn(binding.stream)
          }
        } else {
          this.log('info', 'stream error without matching active turn (dropped)', {
            method,
            params: notification.params,
          })
        }
        this.log(willRetry ? 'warn' : 'error', willRetry ? 'codex stream retryable error' : 'codex stream error', {
          method,
          params: notification.params,
        })
        break
      }
      default:
        // Catch-all: still log unknown/other notifications so we don't lose signal, but let
        // downstream filters handle volume (structured JSON makes it easy to grep/label).
        this.log('info', 'codex app-server notification', { method, params: notification.params })
        break
    }
  }

  private findTurnId(params: unknown): string | null {
    if (!params || typeof params !== 'object') return null
    const obj = params as { [key: string]: unknown }

    if (typeof obj.turnId === 'string') return obj.turnId
    if (typeof obj.turn_id === 'string') return obj.turn_id
    if (obj.turn && typeof (obj.turn as { id?: unknown }).id === 'string') return (obj.turn as { id: string }).id
    if (obj.params && typeof (obj.params as { turnId?: unknown }).turnId === 'string') {
      return (obj.params as { turnId: string }).turnId
    }

    if (obj.msg && typeof obj.msg === 'object') {
      const msg = obj.msg as { [key: string]: unknown }
      if (typeof msg.turnId === 'string') return msg.turnId
      if (typeof msg.turn_id === 'string') return msg.turn_id
      if (typeof msg.turnID === 'string') return msg.turnID
    }

    return typeof obj.id === 'string' ? obj.id : null
  }

  private findThreadId(params: unknown): string | null {
    if (!params || typeof params !== 'object') return null
    const obj = params as { [key: string]: unknown }

    if (typeof obj.threadId === 'string') return obj.threadId
    if (typeof obj.thread_id === 'string') return obj.thread_id
    if (obj.thread && typeof (obj.thread as { id?: unknown }).id === 'string') return (obj.thread as { id: string }).id

    if (obj.params && typeof obj.params === 'object') {
      const nested = obj.params as { threadId?: unknown; thread_id?: unknown }
      if (typeof nested.threadId === 'string') return nested.threadId
      if (typeof nested.thread_id === 'string') return nested.thread_id
    }

    if (obj.msg && typeof obj.msg === 'object') {
      const msg = obj.msg as { [key: string]: unknown }
      if (typeof msg.threadId === 'string') return msg.threadId
      if (typeof msg.thread_id === 'string') return msg.thread_id
    }

    return null
  }

  private findItemId(params: unknown): string | null {
    if (!params || typeof params !== 'object') return null
    const obj = params as { [key: string]: unknown }

    if (typeof obj.itemId === 'string') return obj.itemId
    if (typeof obj.item_id === 'string') return obj.item_id
    if (typeof obj.call_id === 'string') return obj.call_id
    if (typeof obj.callId === 'string') return obj.callId
    if (obj.item && typeof (obj.item as { id?: unknown }).id === 'string') return (obj.item as { id: string }).id

    if (obj.msg && typeof obj.msg === 'object') {
      const msg = obj.msg as { [key: string]: unknown }
      if (typeof msg.itemId === 'string') return msg.itemId
      if (typeof msg.item_id === 'string') return msg.item_id
      if (typeof msg.call_id === 'string') return msg.call_id
      if (typeof msg.callId === 'string') return msg.callId
      if (msg.item && typeof (msg.item as { id?: unknown }).id === 'string') return (msg.item as { id: string }).id
    }

    return null
  }

  private resolveTurnStream(params: unknown): { stream: TurnStream; turnId: string; inferred?: boolean } | null {
    const turnId = this.findTurnId(params)
    const threadId = this.findThreadId(params)
    if (turnId) {
      const stream = this.turnStreams.get(turnId)
      return stream && (!threadId || stream.threadId === threadId) ? { stream, turnId } : null
    }
    const itemId = this.findItemId(params)
    if (itemId) {
      const stream = this.itemTurnMap.get(itemId)
      if (stream) {
        return !threadId || stream.threadId === threadId ? { stream, turnId: stream.binding!.id } : null
      }
      if (this.retiredItems.has(itemId)) return null
    }
    const candidates = [...this.turnStreams].filter(([, stream]) => !threadId || stream.threadId === threadId)
    if (candidates.length !== 1 || (!threadId && this.pendingTurnStreams.size > 0)) return null
    const [boundTurnId, stream] = candidates[0]!
    if (threadId) return { stream, turnId: boundTurnId }
    return { stream, turnId: boundTurnId, inferred: true }
  }

  private bindTurn(stream: TurnStream, id: string, source: 'response' | 'started'): void {
    if (this.turnStreams.has(id) || this.retiredTurns.has(id)) {
      throw new Error('codex app-server reused a turn id')
    }
    stream.binding = { id, source }
    this.turnStreams.set(id, stream)
  }

  private confirmTurnStart(turnId: string, threadId: string): boolean {
    if (this.retiredTurns.has(turnId)) return false
    const bound = this.turnStreams.get(turnId)
    if (bound) {
      if (bound.threadId !== threadId) return false
      if (bound.binding?.source === 'response') bound.binding = { id: turnId, source: 'started' }
      return true
    }
    const provisional = [...this.turnStreams.values()].find(
      (stream) => stream.threadId === threadId && stream.binding?.source === 'response',
    )
    if (!provisional) return false
    const previous = provisional.binding!.id
    this.turnStreams.delete(previous)
    this.retiredTurns.add(previous)
    this.bindTurn(provisional, turnId, 'started')
    return true
  }

  private releaseTurn(stream: TurnStream): void {
    const id = stream.binding?.id
    if (!id || this.turnStreams.get(id) !== stream) return
    this.turnStreams.delete(id)
    this.retiredTurns.add(id)
    for (const itemId of stream.items) {
      if (this.itemTurnMap.get(itemId) === stream) this.itemTurnMap.delete(itemId)
      this.retiredItems.add(itemId)
    }
    stream.items.clear()
  }

  private notifyThreadStatusWaiters(): void {
    for (const waiter of this.threadStatusWaiters) waiter()
  }

  private rejectAllPending(error: unknown): void {
    for (const [, entry] of this.pending) {
      entry.reject(error)
    }
    this.pending.clear()
  }

  private failAllStreams(error: unknown): void {
    for (const stream of this.turnStreams.values()) {
      stream.fail(error)
      this.releaseTurn(stream)
    }
    for (const { stream } of this.pendingTurnStreams.values()) stream.fail(error)
    this.pendingTurnStreams.clear()
    this.retiredTurns.clear()
    this.retiredItems.clear()
  }

  private request<T = unknown>(
    method: JsonRpcRequestMethod,
    params: unknown,
    onResponse?: (value: T) => void,
  ): Promise<T> {
    if (this.closed) return Promise.reject(this.closed.reason)
    const id: RequestId = newId()
    const payload: JsonRpcRequest = { id, method, params }

    const promise = new Promise<T>((resolve, reject) => {
      const wrappedResolve = (value: unknown) => {
        try {
          onResponse?.(value as T)
          resolve(value as T)
        } catch (error) {
          reject(error)
        }
      }
      this.pending.set(id, { resolve: wrappedResolve, reject, method, startedAt: Date.now() })
    })

    try {
      this.writeToChild(payload)
      this.log('info', 'codex app-server request', { id, method })
    } catch (error) {
      // writeToChild already triggered fatal handling; return the same promise which will reject.
      this.log('error', 'failed to send codex app-server request', { id, method, error })
    }

    return promise
  }

  private log(level: AppServerLogLevel, message: string, meta?: Record<string, unknown>): void {
    if (this.logger) {
      this.logger(level, message, meta)
      return
    }
    if (level === 'debug' && process.env.CODEX_LOG_LEVEL !== 'debug') return

    const entry = {
      ts: new Date().toISOString(),
      level,
      message,
      component: 'codex-app-server-client',
      ...meta,
    }

    const line = JSON.stringify(entry)
    const sink: typeof console.log = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
    sink(line)
  }

  private writeToChild(payload: unknown): void {
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`)
    } catch (error) {
      const err = error instanceof Error ? error : new Error('failed to write to codex app-server')
      this.log('error', 'failed to write to codex app-server', { error: err.message })
      this.handleFatalError(err)
      throw err
    }
  }
}

export { normalizeApprovalPolicy, normalizeSandboxMode, toSandboxPolicy }
