import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

import { resolveDurableWriterFenceFromEnv, type SteeringRecoveryState } from './session-recovery'

const exec = promisify(execFile)

const POLL_MS = 2_500
const HTTP_TIMEOUT_MS = 2_000
const TOOLS_HTTP_TIMEOUT_MS = 15_000
const TOOLS_MAX_ATTEMPTS = 3
const TOOLS_RETRY_DELAY_MS = 150
const RUNNER_TOOLS_EXECUTE_PATH = '/internal/agent-run-tools/operations/execute'
const STEERING_WORKSPACE_UID_HEADER = 'x-agent-run-workspace-uid'
const STEERING_ATTEMPT_GENERATION_HEADER = 'x-agent-run-attempt-generation'
const STEERING_ACK_EFFECT_POLICY = Object.freeze({
  mode: 'idempotent_write',
  retryPolicy: 'reconcile_only',
  requiresWorkspaceFence: false,
  requiresBodyForResume: true,
})
const ACTION_TIMEOUT_MS = 8_000
const CLOSE_FLUSH_TIMEOUT_MS = 2_500
const HEARTBEAT_INTERVAL_MS = 30_000
const MAX_DIFF_FILES = 24
const MAX_ACTIVE_TOOLS = 8
const MAX_RECENT_EVENTS = 5
const MAX_MCP_SERVERS = 32

export type SteeringMode = 'steer' | 'interrupt' | 'pause' | 'resume'
export type SteeringStatus = 'queued' | 'delivered' | 'applied' | 'rejected'

export type SteeringDirective = {
  id: string
  seq: number
  mode: SteeringMode
  message?: string
  sender: string
  createdAt: string
  status: SteeringStatus
  acknowledgedAt?: string
  note?: string
}

export type SteeringAck = {
  status: Exclude<SteeringStatus, 'queued'>
  note?: string
}

export type SteeringTransport = {
  list: (after: number, signal: AbortSignal) => Promise<SteeringDirective[]>
  ack: (id: string, value: SteeringAck, signal: AbortSignal) => Promise<SteeringDirective>
}

export type AnypiToolKind = 'commandExecution' | 'mcpToolCall' | 'fileChange' | 'webSearch' | 'dynamicToolCall'

export type AnypiTokenUsage = {
  inputTokens: number
  cachedInputTokens: number
  cacheWriteInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
}

export type AnypiWorkspaceDiff = {
  at: string
  files: Array<{ path: string; change: string }>
  truncated: boolean
}

export type AnypiTelemetrySnapshot = {
  version: 1
  state: 'starting' | 'running' | 'finished'
  startedAt: string
  heartbeatAt: string
  lastActivityAt: string | null
  podName: string | null
  model: string | null
  effort: string | null
  threadId: string | null
  turnId: string | null
  activeTools: Array<{
    id: string
    kind: AnypiToolKind
    title: string
    startedAt: string
  }>
  activeToolCount: number
  usage: AnypiTokenUsage | null
  quota: null
  publishErrors: number
  paused: boolean
  recentEvents: Array<{ at: string; type: 'reasoning' | 'tool'; text: string }>
  mcpTools: Array<{ server: string; calls: number; errors: number }>
  errors: number
  lastError?: string
  diff: AnypiWorkspaceDiff | null
}

export type AnypiSteerableSession = {
  readonly isStreaming: boolean
  steer: (text: string) => Promise<unknown>
  followUp?: (text: string) => Promise<unknown>
  abort: () => Promise<void>
}

export class AnypiSteeringRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    cause?: unknown,
  ) {
    super(`Steering API returned HTTP ${status}`, cause !== undefined ? { cause } : undefined)
  }
}

const VALID_MODES = new Set<SteeringMode>(['steer', 'interrupt', 'pause', 'resume'])
const VALID_STATUSES = new Set<SteeringStatus>(['queued', 'delivered', 'applied', 'rejected'])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const RUNNER_TERMINATION_BYTES = 4096
export const RUNNER_STATUS_LOG_BYTES = 1_048_576
export const RUNNER_STATUS_EVENT = 'runner_terminal_status'

export const runnerStatusDigest = (status: object): string =>
  createHash('sha256').update(JSON.stringify(status)).digest('hex')

export const encodeAnypiRunnerStatus = (status: object): { message: string; logLine: string | null } => {
  const message = `${JSON.stringify(status)}\n`
  if (Buffer.byteLength(message) <= RUNNER_TERMINATION_BYTES) return { message, logLine: null }
  const logLine = `${JSON.stringify({ event: { type: RUNNER_STATUS_EVENT, status } })}\n`
  if (Buffer.byteLength(logLine) > RUNNER_STATUS_LOG_BYTES) {
    throw new Error('runner status exceeds the log byte budget')
  }
  return {
    message: `${JSON.stringify({ runnerStatusDigest: runnerStatusDigest(status) })}\n`,
    logLine,
  }
}

export const redactSteeringText = (text: string): string =>
  text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#"<>\\]*@/gi, '$1[REDACTED]@')
    .replace(/(\bauthorization["']?\s*:\s*["']?(?:bearer|basic)[ \t]+)[^\s"'`,;<>\\]+/gi, '$1[REDACTED]')
    .replace(/(\bx-access-token:[ \t]*)[^@\s"'`,;<>\\]+/gi, '$1[REDACTED]')
    .replace(
      /\b([A-Z0-9_]*(?:AUTH|CREDENTIAL|PASSWORD|PASSWD|SECRET|TOKEN|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY)[A-Z0-9_]*)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2[REDACTED]',
    )
    .replace(/(?:gh[pousr]_|github_pat_)[a-z0-9_-]+/gi, '[REDACTED]')
    .replace(/\bhf_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]')
    // Inspection output can be rendered in terminals as well as JSON; strip control characters.
    // oxlint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')

const steeringPath = (name: string, namespace: string, action = 'steering') =>
  `/v1/agent-runs/${encodeURIComponent(name)}/${action}?namespace=${encodeURIComponent(namespace)}`

const parseDirective = (value: unknown): SteeringDirective => {
  if (!isRecord(value)) throw new Error('Invalid steering directive payload')
  const { id, seq, mode, message, sender, createdAt, status, acknowledgedAt, note } = value
  if (typeof id !== 'string' || !id) throw new Error('Invalid steering directive id')
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0)
    throw new Error('Invalid steering directive seq')
  if (typeof mode !== 'string' || !VALID_MODES.has(mode as SteeringMode))
    throw new Error('Invalid steering directive mode')
  if (typeof status !== 'string' || !VALID_STATUSES.has(status as SteeringStatus))
    throw new Error('Invalid steering directive status')
  if (typeof sender !== 'string' || !sender) throw new Error('Invalid steering directive sender')
  if (typeof createdAt !== 'string' || !createdAt) throw new Error('Invalid steering directive createdAt')
  if (message !== undefined && typeof message !== 'string') throw new Error('Invalid steering directive message')
  if ((mode === 'steer' || mode === 'interrupt') && (!message || !message.trim())) {
    throw new Error('Steering directive requires a nonempty message')
  }
  if (acknowledgedAt !== undefined && typeof acknowledgedAt !== 'string') {
    throw new Error('Invalid steering directive acknowledgedAt')
  }
  if (note !== undefined && typeof note !== 'string') throw new Error('Invalid steering directive note')
  return {
    id,
    seq,
    mode: mode as SteeringMode,
    ...(message !== undefined ? { message } : {}),
    sender,
    createdAt,
    status: status as SteeringStatus,
    ...(acknowledgedAt !== undefined ? { acknowledgedAt } : {}),
    ...(note !== undefined ? { note } : {}),
  }
}

export const formatSteeringPrompt = (directives: readonly SteeringDirective[]) =>
  directives.map(({ seq, message }) => `[SUPERVISOR STEERING #${seq}]: ${message ?? ''}`).join('\n\n')

export const buildSteeringFollowUpPrompt = (directives: readonly SteeringDirective[], worktree: string) =>
  [
    formatSteeringPrompt(directives),
    `Keep the existing worktree at ${worktree}. Inspect the current repository state before making further changes, apply the supervisor instructions above, run the relevant checks, and leave the final changes in the worktree.`,
  ].join('\n\n')

const isRetryableToolHttpFailure = (status: number, json: Record<string, unknown> | null): boolean => {
  if (status === 409 && json?.outcome === 'in_flight') return true
  if (status !== 502 && status !== 503) return false
  if (!json) return true
  if (json.outcome === 'failed') return false
  if (json.error === 'result_body_corrupted') return false
  return true
}

const isValidVerifiedResultRef = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.refId === 'string' &&
  value.refId.length > 0 &&
  typeof value.sha256 === 'string' &&
  /^[a-f0-9]{64}$/.test(value.sha256) &&
  typeof value.bytes === 'number' &&
  Number.isSafeInteger(value.bytes) &&
  value.bytes >= 0 &&
  typeof value.contentType === 'string' &&
  value.contentType.length > 0 &&
  value.verifiedReadback === true

const extractToolErrorCode = (json: Record<string, unknown> | null): string | undefined => {
  if (!json) return undefined
  if (typeof json.error === 'string') return json.error
  if (isRecord(json.error) && typeof json.error.code === 'string') return json.error.code
  return undefined
}

export const createAnypiSteeringTransport = (
  env: NodeJS.ProcessEnv = process.env,
  options: {
    fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
    timeoutMs?: number
    maxAttempts?: number
    retryDelayMs?: number
  } = {},
): SteeringTransport | undefined => {
  const base = env.AGENTS_STEERING_RUNNER_URL?.trim()
  const tokenPath = env.AGENTS_STEERING_TOKEN_PATH?.trim()
  const name = env.AGENT_RUN_NAME?.trim()
  const namespace = env.AGENT_RUN_NAMESPACE?.trim()
  const uid = env.AGENT_RUN_UID?.trim()
  if (!base || !tokenPath || !name || !namespace || !uid) return undefined

  const rawWorkspaceUid =
    env.AGENTS_DURABLE_WORKSPACE_UID?.trim() || env.AGENT_RUN_WORKSPACE_UID?.trim() || env.AGENTS_WORKSPACE_UID?.trim()
  const durableFence = rawWorkspaceUid ? resolveDurableWriterFenceFromEnv(env) : undefined
  const rawAttemptGeneration =
    durableFence !== undefined
      ? String(durableFence.attemptGeneration)
      : env.AGENTS_DURABLE_ATTEMPT_GENERATION?.trim() ||
        env.AGENT_RUN_ATTEMPT_GENERATION?.trim() ||
        env.AGENTS_ATTEMPT_GENERATION?.trim()

  const getFetch = () => options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? HTTP_TIMEOUT_MS
  const toolsTimeoutMs = options.timeoutMs ?? TOOLS_HTTP_TIMEOUT_MS
  const maxAttempts = Math.max(1, options.maxAttempts ?? TOOLS_MAX_ATTEMPTS)
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? TOOLS_RETRY_DELAY_MS)

  const request = async (path: string, signal: AbortSignal, body?: SteeringAck): Promise<unknown> => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    // Read the kubelet-rotated projected SA token fresh on every request; never log it or allow redirects.
    const token = (await readFile(tokenPath, { encoding: 'utf8', signal: deadline })).trim()
    const response = await getFetch()(new URL(path, base), {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-agent-run-uid': uid,
        ...(durableFence ? { [STEERING_WORKSPACE_UID_HEADER]: durableFence.workspaceUid } : {}),
        ...(rawAttemptGeneration ? { [STEERING_ATTEMPT_GENERATION_HEADER]: rawAttemptGeneration } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: deadline,
      redirect: 'error',
    })
    if (!response.ok) throw new AnypiSteeringRequestError(response.status)
    return response.json()
  }

  const executeDurableAck = async (id: string, ack: SteeringAck, signal: AbortSignal): Promise<SteeringDirective> => {
    const payload = {
      operationId: `steering-ack:${id}:${ack.status}`,
      logicalStepId: `steering-ack:${id}`,
      operation: 'steering.ack',
      input: {
        directiveId: id,
        status: ack.status,
        ...(ack.note !== undefined ? { note: ack.note } : {}),
      },
      expectedEffectPolicy: STEERING_ACK_EFFECT_POLICY,
      workspaceUid: durableFence!.workspaceUid,
      attemptGeneration: durableFence!.attemptGeneration,
    }
    const serialized = JSON.stringify(payload)

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      signal.throwIfAborted()
      try {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(toolsTimeoutMs)])
        // Read the kubelet-rotated projected SA token fresh on every request; never log it or allow redirects.
        const token = (await readFile(tokenPath, { encoding: 'utf8', signal: deadline })).trim()
        const response = await getFetch()(new URL(RUNNER_TOOLS_EXECUTE_PATH, base), {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: serialized,
          signal: deadline,
          redirect: 'error',
        })
        const text = await response.text()
        let parsed: Record<string, unknown> | null = null
        if (text.length > 0) {
          try {
            const candidate = JSON.parse(text) as unknown
            parsed = isRecord(candidate) ? candidate : null
          } catch (error) {
            if (response.ok) {
              throw new Error('AgentRun tools gateway returned a truncated response body', { cause: error })
            }
          }
        }

        if (response.status === 200 && parsed?.outcome === 'succeeded') {
          if (!isValidVerifiedResultRef(parsed.resultRef) || !isRecord(parsed.result)) {
            throw new AnypiSteeringRequestError(502, 'result_body_corrupted')
          }
          return parseDirective(parsed.result.directive)
        }
        if (attempt < maxAttempts && isRetryableToolHttpFailure(response.status, parsed)) {
          if (retryDelayMs > 0) await sleep(retryDelayMs * attempt, undefined, { signal })
          continue
        }
        throw new AnypiSteeringRequestError(response.status, extractToolErrorCode(parsed))
      } catch (error) {
        if (signal.aborted) throw error
        if (error instanceof AnypiSteeringRequestError) throw error
        if (attempt >= maxAttempts) {
          throw new AnypiSteeringRequestError(503, 'gateway_unavailable', error)
        }
        if (retryDelayMs > 0) await sleep(retryDelayMs * attempt, undefined, { signal })
      }
    }
    throw new AnypiSteeringRequestError(503, 'gateway_unavailable')
  }

  return {
    list: async (after, signal) => {
      const result = await request(`${steeringPath(name, namespace)}&runner=true&after=${after}`, signal)
      if (!isRecord(result) || !Array.isArray(result.directives)) {
        throw new Error('Invalid steering list response')
      }
      return result.directives.map(parseDirective)
    },
    ack: async (id, ack, signal) => {
      if (durableFence) {
        return executeDurableAck(id, ack, signal)
      }
      const result = await request(steeringPath(name, namespace, `steering/${encodeURIComponent(id)}/ack`), signal, ack)
      if (!isRecord(result)) throw new Error('Invalid steering ack response')
      return parseDirective(result.directive)
    },
  }
}

export const createAnypiWorkspaceDiffReader = async (
  cwd: string | null | undefined,
  signal?: AbortSignal,
): Promise<((signal?: AbortSignal) => Promise<AnypiWorkspaceDiff | null>) | undefined> => {
  if (!cwd) return undefined
  const git = async (args: string[], callSignal?: AbortSignal) =>
    (await exec('git', args, { cwd, signal: callSignal, timeout: 1_500, maxBuffer: 512 * 1024 })).stdout
  const revision = await git(['rev-parse', '--verify', 'HEAD'], signal).then(
    (value) => value.trim(),
    () => '',
  )
  if (!/^[a-f0-9]{40,64}$/.test(revision)) return undefined

  return async (callSignal?: AbortSignal): Promise<AnypiWorkspaceDiff | null> => {
    try {
      const [tracked, untracked] = await Promise.all([
        git(['diff', '--name-status', '--no-renames', '--no-ext-diff', '-z', revision, '--'], callSignal),
        git(['ls-files', '--others', '--exclude-standard', '-z', '--'], callSignal),
      ])
      const fields = tracked.split('\0').slice(0, -1)
      const untrackedPaths = untracked.split('\0').slice(0, -1)
      const files: Array<{ path: string; change: string }> = []
      const pushFile = (path: string, change: string) => {
        files.push({ path: redactSteeringText(path).slice(0, 200), change: change.slice(0, 16) })
      }
      for (let i = 0; i + 1 < fields.length && files.length < MAX_DIFF_FILES; i += 2) {
        pushFile(fields[i + 1]!, fields[i]!)
      }
      for (const path of untrackedPaths.slice(0, MAX_DIFF_FILES - files.length)) {
        pushFile(path, '?')
      }
      return {
        at: new Date().toISOString(),
        files,
        truncated: fields.length / 2 + untrackedPaths.length > files.length,
      }
    } catch {
      return null
    }
  }
}

export const mapPiToolKind = (toolName: string): AnypiToolKind => {
  if (toolName === 'bash' || toolName === 'run_command') return 'commandExecution'
  if (toolName === 'edit' || toolName === 'write') return 'fileChange'
  if (toolName === 'web_search' || toolName === 'search_web') return 'webSearch'
  if (toolName === 'call_mcp_tool' || toolName.startsWith('mcp_')) return 'mcpToolCall'
  return 'dynamicToolCall'
}

const nonNegInt = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0

export const createAnypiTelemetry = (options: {
  model?: string
  effort?: string
  podName?: string
  now?: () => Date
  heartbeatIntervalMs?: number
  readDiff?: (signal?: AbortSignal) => Promise<AnypiWorkspaceDiff | null>
  signal?: AbortSignal
  write?: (line: string) => void
}) => {
  const now = options.now ?? (() => new Date())
  const write = options.write ?? ((line: string) => process.stdout.write(line))
  const startedAt = now().toISOString()
  const active = new Map<string, AnypiTelemetrySnapshot['activeTools'][number]>()
  const mcp = new Map<string, AnypiTelemetrySnapshot['mcpTools'][number]>()
  const recent: AnypiTelemetrySnapshot['recentEvents'] = []
  let readDiff = options.readDiff
  let timer: ReturnType<typeof setInterval> | undefined
  let finished = false
  let reasoningCarry = ''
  let reasoningOverflowed = false
  const MAX_REASONING_CARRY = 4_096
  type UsageTotals = NonNullable<AnypiTelemetrySnapshot['usage']>
  let committedUsage: UsageTotals | null = null
  let activeSessionUsage: UsageTotals | null = null

  const sumUsage = (left: UsageTotals | null, right: UsageTotals | null): UsageTotals | null => {
    if (!left) return right ? { ...right } : null
    if (!right) return { ...left }
    return {
      inputTokens: left.inputTokens + right.inputTokens,
      cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
      cacheWriteInputTokens: left.cacheWriteInputTokens + right.cacheWriteInputTokens,
      outputTokens: left.outputTokens + right.outputTokens,
      reasoningOutputTokens: left.reasoningOutputTokens + right.reasoningOutputTokens,
      totalTokens: left.totalTokens + right.totalTokens,
    }
  }

  const commitSessionUsage = () => {
    if (!activeSessionUsage) return
    committedUsage = sumUsage(committedUsage, activeSessionUsage)
    activeSessionUsage = null
    current.usage = committedUsage ? { ...committedUsage } : null
  }

  const current: Omit<AnypiTelemetrySnapshot, 'activeTools' | 'activeToolCount' | 'recentEvents' | 'mcpTools'> = {
    version: 1,
    state: 'starting',
    startedAt,
    heartbeatAt: startedAt,
    lastActivityAt: null,
    podName: options.podName ? redactSteeringText(options.podName).slice(0, 256) : null,
    model: options.model ? redactSteeringText(options.model).slice(0, 256) : null,
    effort: options.effort ? redactSteeringText(options.effort).slice(0, 32) : null,
    threadId: null,
    turnId: null,
    usage: null,
    quota: null,
    publishErrors: 0,
    paused: false,
    errors: 0,
    diff: null,
  }

  const emit = (event: Record<string, unknown>) => {
    write(`${JSON.stringify({ ts: now().toISOString(), event })}\n`)
  }

  const remember = (type: 'reasoning' | 'tool', text: string) => {
    const cleaned = redactSteeringText(text).trim().slice(0, 400)
    if (!cleaned) return
    recent.push({ at: now().toISOString(), type, text: cleaned })
    if (recent.length > MAX_RECENT_EVENTS) recent.shift()
  }

  const flushReasoning = () => {
    const trimmed = reasoningCarry.trim()
    reasoningCarry = ''
    reasoningOverflowed = false
    if (trimmed) remember('reasoning', trimmed)
  }

  const snapshot = (): AnypiTelemetrySnapshot => ({
    ...current,
    activeTools: [...active.values()].slice(0, MAX_ACTIVE_TOOLS),
    activeToolCount: active.size,
    recentEvents: [...recent],
    mcpTools: [...mcp.values()].slice(0, MAX_MCP_SERVERS).map((entry) => ({ ...entry })),
  })

  const emitHeartbeat = () => {
    current.heartbeatAt = now().toISOString()
    const value = snapshot()
    emit({ type: 'heartbeat', telemetry: value })
    return value
  }

  const refreshDiff = async (signal?: AbortSignal) => {
    if (!readDiff) return current.diff
    const next = await readDiff(signal).catch(() => null)
    if (next) {
      current.diff = next
      emit({ type: 'workspace_diff', diff: next })
    }
    return current.diff
  }

  const flush = async () => {
    if (finished || options.signal?.aborted) return snapshot()
    if (readDiff) {
      await refreshDiff(options.signal)
    }
    return emitHeartbeat()
  }

  return {
    setDiffReader: (reader: ((signal?: AbortSignal) => Promise<AnypiWorkspaceDiff | null>) | undefined) => {
      readDiff = reader
    },
    refreshDiff,
    turnStarted: (threadId: string | null, turnId: string) => {
      if (finished) return
      flushReasoning()
      commitSessionUsage()
      active.clear()
      current.state = 'running'
      current.paused = false
      if (threadId) current.threadId = redactSteeringText(threadId).slice(0, 256)
      current.turnId = redactSteeringText(turnId).slice(0, 256)
      current.lastActivityAt = now().toISOString()
    },
    turnCompleted: () => {
      if (finished) return
      flushReasoning()
      commitSessionUsage()
      active.clear()
      current.lastActivityAt = now().toISOString()
    },
    toolStarted: (input: { id: string; toolName: string; summary?: string }) => {
      if (finished) return
      const at = now().toISOString()
      const kind = mapPiToolKind(input.toolName)
      const id = redactSteeringText(input.id).slice(0, 256)
      const safeName = redactSteeringText(input.toolName).slice(0, 256) || kind
      const title = kind === 'commandExecution' ? kind : safeName
      current.lastActivityAt = at
      active.set(id, { id, kind, title, startedAt: at })
      remember('tool', `Started ${safeName}`)
      emit({ type: 'tool', id, kind, title, status: 'started', startedAt: at })
    },
    toolCompleted: (input: { id: string; toolName: string; isError: boolean }) => {
      if (finished) return
      const at = now().toISOString()
      const kind = mapPiToolKind(input.toolName)
      const id = redactSteeringText(input.id).slice(0, 256)
      const safeName = redactSteeringText(input.toolName).slice(0, 256) || kind
      const title = kind === 'commandExecution' ? kind : safeName
      current.lastActivityAt = at
      active.delete(id)
      if (input.isError) current.errors += 1
      remember('tool', `${input.isError ? 'Failed' : 'Completed'} ${safeName}`)
      emit({
        type: 'tool',
        id,
        kind,
        title,
        status: 'completed',
        ...(input.isError ? { failed: true } : {}),
      })
    },
    recordReasoning: (delta: string) => {
      if (finished || !delta) return
      current.lastActivityAt = now().toISOString()
      const parts = delta.split('\n')
      for (let i = 0; i < parts.length; i += 1) {
        const segment = parts[i] ?? ''
        const hasNewline = i < parts.length - 1
        if (!reasoningOverflowed && segment.length > 0) {
          const remaining = MAX_REASONING_CARRY - reasoningCarry.length
          if (remaining > 0) {
            reasoningCarry += segment.slice(0, remaining)
          }
          if (segment.length > remaining) {
            // Preserve the leading context needed by redactSteeringText (e.g. URL scheme / KEY=)
            // and discard only the excess tail of this line until the next newline.
            reasoningOverflowed = true
          }
        }
        if (hasNewline) {
          flushReasoning()
        }
      }
    },
    recordActivity: () => {
      if (finished) return
      current.lastActivityAt = now().toISOString()
    },
    recordUsage: (tokens: {
      input?: number
      output?: number
      cacheRead?: number
      cacheWrite?: number
      total?: number
    }) => {
      if (finished) return
      const inputTokens = nonNegInt(tokens.input)
      const outputTokens = nonNegInt(tokens.output)
      const cachedInputTokens = nonNegInt(tokens.cacheRead)
      const cacheWriteInputTokens = nonNegInt(tokens.cacheWrite)
      const totalTokens =
        nonNegInt(tokens.total) || inputTokens + outputTokens + cachedInputTokens + cacheWriteInputTokens
      activeSessionUsage = {
        inputTokens,
        cachedInputTokens,
        cacheWriteInputTokens,
        outputTokens,
        reasoningOutputTokens: 0,
        totalTokens,
      }
      current.usage = sumUsage(committedUsage, activeSessionUsage)
      current.lastActivityAt = now().toISOString()
    },
    recordError: (message: string) => {
      if (finished) return
      current.lastActivityAt = now().toISOString()
      current.errors += 1
      const safe = redactSteeringText(message).slice(0, 400)
      current.lastError = safe
      emit({ type: 'error', message: safe })
    },
    setPaused: (paused: boolean) => {
      if (finished) return
      current.paused = paused
      emitHeartbeat()
    },
    steeringEvent: ({ id, seq, mode }: SteeringDirective, status: SteeringStatus) => {
      emit({ type: 'steering_directive', id, seq, mode, status })
    },
    snapshot,
    flush,
    start: () => {
      if (!timer && !finished) {
        timer = setInterval(() => {
          void flush()
        }, options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS)
        timer.unref()
      }
      emitHeartbeat()
    },
    finish: async (signal?: AbortSignal) => {
      if (timer) {
        clearInterval(timer)
        timer = undefined
      }
      if (finished) return snapshot()
      flushReasoning()
      active.clear()
      await refreshDiff(signal)
      finished = true
      current.state = 'finished'
      current.paused = false
      return emitHeartbeat()
    },
  }
}

export type AnypiTelemetry = ReturnType<typeof createAnypiTelemetry>

type ActiveSteeringHandler = (directive: SteeringDirective, signal: AbortSignal) => Promise<'applied' | 'follow-up'>

const waitWithSignal = async <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) return promise
  if (signal.aborted) throw signal.reason ?? new Error('aborted')
  let onAbort: (() => void) | undefined
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([promise, abortPromise])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export const createAnypiSteering = ({
  transport,
  telemetry,
  signal: externalSignal,
  pollIntervalMs = POLL_MS,
  initialRecoveryState,
}: {
  transport: SteeringTransport
  telemetry?: Pick<AnypiTelemetry, 'steeringEvent' | 'setPaused' | 'recordError'>
  signal?: AbortSignal
  pollIntervalMs?: number
  initialRecoveryState?: SteeringRecoveryState
}) => {
  const controller = new AbortController()
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal
  const pending: SteeringDirective[] = []
  const starting = new Map<string, SteeringDirective>()
  const acks = new Map<string, SteeringAck>()
  const appliedIds = new Set<string>()
  let active: ActiveSteeringHandler | undefined
  let requestedPause = false
  let paused = false
  let lastGate = 0
  let after = 0
  let inFlightDelivery: SteeringDirective | undefined
  let inFlight: Promise<void> | undefined
  let ackFlushInFlight: Promise<void> | undefined
  let reportedFailure = false
  let sealed = false
  let timer: ReturnType<typeof setInterval> | undefined

  const recordAppliedId = (id: string) => {
    appliedIds.delete(id)
    appliedIds.add(id)
    while (appliedIds.size > 128) {
      const oldest = appliedIds.values().next().value
      if (oldest === undefined) break
      appliedIds.delete(oldest)
    }
  }

  const hydrateRecoveryState = (state: SteeringRecoveryState) => {
    after = Math.max(after, state.checkpointAfterSeq)
    lastGate = Math.max(lastGate, state.gateSeq)
    if (state.paused) requestedPause = true
    for (const id of state.appliedDirectiveIds) recordAppliedId(id)
  }

  if (initialRecoveryState) hydrateRecoveryState(initialRecoveryState)

  const exportRecoveryState = (): SteeringRecoveryState => {
    const unconfirmed = new Map<string, number>()
    if (inFlightDelivery) unconfirmed.set(inFlightDelivery.id, inFlightDelivery.seq)
    for (const directive of pending) unconfirmed.set(directive.id, directive.seq)
    for (const directive of starting.values()) unconfirmed.set(directive.id, directive.seq)
    return {
      checkpointAfterSeq: after,
      gateSeq: lastGate,
      paused: requestedPause || paused,
      unconfirmedDeliveredIds: [...unconfirmed.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id),
      appliedDirectiveIds: [...appliedIds],
    }
  }

  const settle = (directives: readonly SteeringDirective[], status: 'applied' | 'rejected', note?: string) => {
    for (const directive of directives) {
      starting.delete(directive.id)
      acks.set(directive.id, { status, ...(note ? { note } : {}) })
      if (status === 'applied') recordAppliedId(directive.id)
      telemetry?.steeringEvent(directive, status)
    }
  }

  const flushAcks = async () => {
    if (ackFlushInFlight) return ackFlushInFlight
    ackFlushInFlight = (async () => {
      for (const [id, ack] of acks) {
        try {
          await transport.ack(id, ack, signal)
        } catch (error) {
          // A durable terminal ack may have succeeded and subsequently been evicted from the bounded queue.
          if (!(error instanceof AnypiSteeringRequestError && error.status === 404)) throw error
        }
        acks.delete(id)
      }
    })().finally(() => {
      ackFlushInFlight = undefined
    })
    return ackFlushInFlight
  }

  const setPause = (directive: SteeringDirective) => {
    if (directive.seq <= lastGate) return
    const next = directive.mode === 'pause'
    requestedPause = next
    lastGate = directive.seq
    if (!next && paused) {
      paused = false
      telemetry?.setPaused(false)
    }
  }

  const receive = async () => {
    await flushAcks()
    const list = await transport.list(after, signal)
    for (const directive of list) {
      if (signal.aborted || sealed) return
      const actionSignal = AbortSignal.any([signal, AbortSignal.timeout(ACTION_TIMEOUT_MS)])
      if (directive.status === 'applied') {
        // Only the latest durable pause/resume gate is replayed on initial poll for a replacement Pod.
        if (directive.seq > lastGate) {
          requestedPause = directive.mode === 'pause'
          lastGate = directive.seq
        }
        continue
      }
      if (appliedIds.has(directive.id)) continue
      inFlightDelivery = directive
      try {
        const received = await transport.ack(directive.id, { status: 'delivered' }, signal)
        if (received.status !== 'delivered') continue
        after = received.seq
        telemetry?.steeringEvent(received, 'delivered')
        if (sealed || signal.aborted) {
          settle([received], 'rejected', 'Runner finished before applying the directive')
          await flushAcks()
          return
        }
        try {
          if (received.mode === 'pause' || received.mode === 'resume') {
            setPause(received)
            settle([received], 'applied', received.mode === 'pause' ? 'Hold at the next turn boundary' : undefined)
          } else if (
            active &&
            (received.mode === 'interrupt' || pending.length === 0) &&
            (await active(received, actionSignal)) === 'applied'
          ) {
            settle([received], 'applied')
          } else {
            pending.push(received)
          }
        } catch {
          settle([received], 'rejected', 'Provider did not confirm steering')
        }
        await flushAcks()
      } finally {
        inFlightDelivery = undefined
      }
    }
  }

  const poll = () => {
    if (signal.aborted || sealed) return Promise.resolve()
    inFlight ??= receive()
      .then(
        () => {
          reportedFailure = false
        },
        () => {
          if (!reportedFailure && !signal.aborted) {
            telemetry?.recordError('Steering queue temporarily unavailable')
            reportedFailure = true
          }
        },
      )
      .finally(() => {
        inFlight = undefined
      })
    return inFlight
  }

  const start = () => {
    timer ??= setInterval(() => {
      void poll()
    }, pollIntervalMs)
    timer.unref()
  }

  const seal = () => {
    sealed = true
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
  }

  const bindSession = (session: AnypiSteerableSession) => {
    let interrupted = false
    let unbound = false
    active = async (directive, actionSignal) => {
      if (unbound) return 'follow-up'
      if (directive.mode === 'steer') {
        if (!interrupted && session.isStreaming) {
          try {
            await waitWithSignal(session.steer(formatSteeringPrompt([directive])), actionSignal)
            return 'applied'
          } catch (error) {
            if (!session.isStreaming && !actionSignal.aborted) return 'follow-up'
            throw error
          }
        }
        return 'follow-up'
      }
      if (directive.mode === 'interrupt') {
        if (!interrupted) {
          interrupted = true
          await waitWithSignal(session.abort(), actionSignal)
        }
        return 'follow-up'
      }
      return 'follow-up'
    }
    return {
      wasInterrupted: () => interrupted,
      unbind: () => {
        unbound = true
        active = undefined
      },
    }
  }

  return {
    start,
    poll,
    seal,
    hydrateRecoveryState,
    exportRecoveryState,
    setActive: (handler: ActiveSteeringHandler | undefined) => {
      active = handler
    },
    bindSession,
    isPauseRequested: () => requestedPause,
    boundary: async () => {
      await poll()
      while (requestedPause && !signal.aborted) {
        if (!paused) {
          paused = true
          telemetry?.setPaused(true)
        }
        await sleep(pollIntervalMs, undefined, { signal })
        await poll()
      }
      signal.throwIfAborted()
      const taken = pending.splice(0)
      for (const directive of taken) starting.set(directive.id, directive)
      return taken
    },
    settle: (directives: readonly SteeringDirective[], status: 'applied' | 'rejected', note?: string) => {
      settle(directives, status, note)
      if (!signal.aborted && directives.length > 0) {
        void flushAcks().catch(() => undefined)
      }
    },
    flushAcks: () => flushAcks(),
    close: async (flushSignal?: AbortSignal) => {
      seal()
      const effectiveFlushSignal = flushSignal ?? AbortSignal.timeout(CLOSE_FLUSH_TIMEOUT_MS)
      if (!effectiveFlushSignal.aborted && !signal.aborted) {
        const deadline = AbortSignal.any([effectiveFlushSignal, AbortSignal.timeout(CLOSE_FLUSH_TIMEOUT_MS)])
        await waitWithSignal(inFlight ?? Promise.resolve(), deadline).catch(() => undefined)
        settle(pending.splice(0), 'rejected', 'Runner finished before starting the follow-up')
        if (!deadline.aborted) {
          await waitWithSignal(flushAcks(), deadline).catch(() => undefined)
        }
      }
      controller.abort()
    },
  }
}

export type AnypiSteeringController = ReturnType<typeof createAnypiSteering>
