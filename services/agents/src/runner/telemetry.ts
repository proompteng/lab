import { createHash } from 'node:crypto'

import { type Span, SpanStatusCode, type Tracer } from '@proompteng/otel/sdk-trace'

import { ArtifactUploadConfigurationError, putS3Object, resolveArtifactUploadConfig } from '../artifact-storage'
import { redactCredentials, redactInspectionText, runnerErrorMessage, stringifyRunnerOutput } from '../runner-redact'
import {
  RUNNER_TELEMETRY_MAX_BYTES,
  TRAJECTORY_TOOL_LIMIT,
  runnerQuotaSchema,
  runnerUsageSchema,
  runnerTelemetryKey,
  type RunnerTelemetry,
  type RunnerToolStats,
} from '../runner-telemetry'
import type { AgentRunSteeringDirective } from '../steering/schema'
import { createCommandRecorder } from '@proompteng/agent-contracts/src/command-history'
import { diskWarnAt75Pct } from './disk-usage'
import { waitWithSignal } from './shutdown'
import { isRecord } from './spec'
import type { SteeringTransport } from './steering'
import { cacheHitRatio, startTrajectoryTrace, type TrajectoryRun } from './trajectory-tracing'

const HEARTBEAT_INTERVAL_MS = 30_000
const TELEMETRY_PUT_TIMEOUT_MS = 8_000
const MAX_DELTA_CHARS = 65_536
const REDACT_LOOKAHEAD_CHARS = 4_096
const LOOP_THRESHOLD = 3
const MAX_TRACKED_TOOLS = 64
const STEERING_POLL_FAILURES = 3
const STEERING_WARNING_INTERVAL_MS = 5 * 60_000

type Notification = { method: string; params?: unknown; inferredTurn?: boolean }
type Tool = RunnerTelemetry['activeTools'][number]
type ActiveTool = { tool: Tool; server: string; display: string; signature: string | null }
type Trajectory = NonNullable<RunnerTelemetry['trajectory']>
type DeltaType = 'output' | 'message' | 'reasoning'
type Options = {
  cwd?: string | null
  model?: string
  effort?: string
  now?: () => Date
  podName?: string
  readDiff?: (signal?: AbortSignal) => Promise<RunnerTelemetry['diff']>
  heartbeatIntervalMs?: number
  publish?: (snapshot: RunnerTelemetry, signal?: AbortSignal) => Promise<void>
  signal?: AbortSignal
  trajectory?: {
    readDisk: (signal?: AbortSignal) => Promise<number | null>
    diskLimitBytes: number | null
  }
  run?: TrajectoryRun
  tracer?: Tracer
  write: (line: string) => void
}

// Characters that cannot appear inside the secret portion of any pattern in redactCredentials():
// ASCII whitespace (\t, \n, \v, \f, \r, ' ') plus '"', '<', '>', '\'.
const isSafeCutDelimiter = (code: number) =>
  code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0x22 || code === 0x3c || code === 0x3e || code === 0x5c

// Redact only a bounded prefix so multi-MB tool output never causes unbounded regex scans
// while still preventing credentials straddling the capture cutoff from escaping redaction.
export const redactBoundedPrefix = (raw: string, limit: number): { text: string; truncated: boolean } => {
  if (!raw || limit <= 0) return { text: '', truncated: Boolean(raw) }
  if (raw.length <= limit + REDACT_LOOKAHEAD_CHARS) {
    const safe = redactCredentials(raw)
    return {
      text: safe.length > limit ? safe.slice(0, limit) : safe,
      truncated: safe.length > limit,
    }
  }
  const maxProbe = limit + REDACT_LOOKAHEAD_CHARS
  let sliceEnd = -1
  for (let i = limit; i < maxProbe; i++) {
    if (isSafeCutDelimiter(raw.charCodeAt(i))) {
      sliceEnd = i
      break
    }
  }
  if (sliceEnd === -1) {
    for (let i = limit - 1; i >= 0; i--) {
      if (isSafeCutDelimiter(raw.charCodeAt(i))) {
        sliceEnd = i + 1
        break
      }
    }
  }
  if (sliceEnd <= 0) return { text: '', truncated: true }
  const safe = redactCredentials(raw.slice(0, sliceEnd))
  return {
    text: safe.length > limit ? safe.slice(0, limit) : safe,
    truncated: true,
  }
}

const record = (value: unknown) => (isRecord(value) ? value : {})
const text = (value: unknown, limit = 256) =>
  typeof value === 'string' ? redactBoundedPrefix(value, limit).text.toWellFormed() : ''
const toolKind = (value: unknown): Tool['kind'] | null => {
  switch (value) {
    case 'commandExecution':
    case 'mcpToolCall':
    case 'fileChange':
    case 'webSearch':
    case 'dynamicToolCall':
      return value
    default:
      return null
  }
}

// Never put an argument, shell command or its digest in the trajectory.
const toolSignature = (kind: Tool['kind'], label: string, item: Record<string, unknown>) => {
  if (kind === 'fileChange') return null
  let input = item.arguments
  if (kind === 'commandExecution') {
    if (typeof item.command !== 'string' || !item.command.trim()) return null
    input = [item.cwd, item.command.trim().replace(/\s+/g, ' ')]
  } else if (kind === 'webSearch') input = item.query ?? item.arguments
  const normalized = JSON.stringify([kind, label, input], (_, value: unknown) =>
    isRecord(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  )
  return createHash('sha256').update(normalized).digest('hex')
}

// Error text can include the entire command, uploaded code or credentials. Only classify known signals.
const toolErrorCode = (item: Record<string, unknown>) => {
  if (typeof item.exitCode === 'number' && Number.isSafeInteger(item.exitCode) && item.exitCode !== 0)
    return `EXIT_${item.exitCode}`
  const error = record(item.error)
  const data = record(error.data)
  const result = record(item.result)
  const details = record(result.structuredContent)
  const content = Array.isArray(result.content) ? record(result.content[0]).text : undefined
  const message = [
    data.errorCode,
    data.code,
    error.errorCode,
    error.status,
    error.code,
    error.message,
    item.error,
    details.errorCode,
    details.status,
    record(details.error).status,
    content,
  ]
    .map((part) => (typeof part === 'string' ? redactInspectionText(part.slice(0, 512)) : ''))
    .join(' ')
  if (
    error.code === 429 ||
    /\b(?:429|rate[ _-]limit(?:ed)?|too many requests|colab_rate_limit_timeout|quota is unavailable)\b/i.test(message)
  )
    return 'RATE_LIMITED'
  if (error.code === 413 || /\b(?:413|request_too_large|payload too large)\b/i.test(message)) return 'PAYLOAD_TOO_LARGE'
  const code =
    /\b(?:RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|INVALID_ARGUMENT|FAILED_PRECONDITION|PERMISSION_DENIED|NOT_FOUND|UNAUTHENTICATED|UNAVAILABLE|CANCELLED)\b/.exec(
      message,
    )
  return code?.[0] ?? (item.status === 'declined' ? 'DECLINED' : 'TOOL_ERROR')
}

const rankTools = (a: RunnerToolStats, b: RunnerToolStats) =>
  b.errors - a.errors || b.calls - a.calls || (b.maxDurationMs ?? 0) - (a.maxDurationMs ?? 0)

const createToolDiagnostics = () => {
  const stats = new Map<string, RunnerToolStats>()
  let previousSignature: string | null = null
  let identicalCalls = 0
  let consecutiveToolErrors = 0
  let throttles = 0
  let lastMeaningfulProgressAt: string | null = null
  const stuckReason = (diskPressure: boolean | null): Trajectory['stuckReason'] => {
    if (diskPressure) return 'disk_pressure'
    if (throttles >= LOOP_THRESHOLD) return 'mcp_throttle_loop'
    if (identicalCalls >= LOOP_THRESHOLD) return 'repeated_command_loop'
    if (consecutiveToolErrors >= LOOP_THRESHOLD) return 'repeated_tool_errors'
    return null
  }
  return {
    complete({
      server,
      display,
      signature,
      error,
      duration,
      at,
    }: Omit<ActiveTool, 'tool'> & {
      error: string | null
      duration?: number
      at: string
    }) {
      const label = server ? `${server.slice(0, 48)}/${display}` : display
      const tool = redactInspectionText(label).slice(0, 96).toWellFormed()
      const entry = stats.get(tool) ?? { tool, calls: 0, errors: 0, maxDurationMs: null, lastErrorCode: null }
      entry.calls++
      if (duration !== undefined) entry.maxDurationMs = Math.max(entry.maxDurationMs ?? 0, duration)
      if (error) {
        entry.errors++
        entry.lastErrorCode = error
      }
      if (!stats.has(tool) && stats.size === MAX_TRACKED_TOOLS) {
        const coldest = [...stats.values()].sort(rankTools).at(-1)!
        stats.delete(coldest.tool)
      }
      stats.set(tool, entry)

      const recovered = !error && consecutiveToolErrors > 0
      const repeated = signature !== null && signature === previousSignature && !recovered
      identicalCalls = repeated ? identicalCalls + 1 : 1
      previousSignature = signature
      consecutiveToolErrors = error ? consecutiveToolErrors + 1 : 0
      throttles = server && error === 'RATE_LIMITED' ? throttles + 1 : 0
      if (!error && !repeated) lastMeaningfulProgressAt = at
    },
    summary: (diskPressure: boolean | null) => ({
      toolStats: [...stats.values()]
        .sort(rankTools)
        .slice(0, TRAJECTORY_TOOL_LIMIT)
        .map((entry) => ({ ...entry })),
      consecutiveToolErrors,
      repeatedCommandCount: identicalCalls > 1 ? identicalCalls : 0,
      lastMeaningfulProgressAt,
      stuckReason: stuckReason(diskPressure),
    }),
  }
}

// Character limits alone do not bound UTF-8 or JSON escapes. Trim detail, not counters or diagnostics.
const fitTelemetry = (value: RunnerTelemetry): RunnerTelemetry => {
  let excess = Buffer.byteLength(stringifyRunnerOutput(value)) - RUNNER_TELEMETRY_MAX_BYTES
  if (excess <= 0) return value
  const trim = <T>(items: T[]) => {
    let keep = items.length
    while (keep > 0 && excess > 0) excess -= Buffer.byteLength(stringifyRunnerOutput(items[--keep]))
    return items.slice(0, keep)
  }
  return {
    ...value,
    diff: value.diff && { ...value.diff, files: trim(value.diff.files), truncated: true },
    recentEvents: value.recentEvents && trim(value.recentEvents.toReversed()).reverse(),
    activeTools: trim(value.activeTools),
  }
}

export const createRunnerTelemetry = (options: Options) => {
  const commands = createCommandRecorder(options.cwd)
  const now = options.now ?? (() => new Date())
  const startedAt = now().toISOString()
  const active = new Map<string, ActiveTool>()
  const toolSpans = new Map<string, Span>()
  const completedTools = new Set<string>()
  const inferredTurns = new Set<string>()
  const runTrace =
    options.tracer && options.run && startTrajectoryTrace(options.tracer, options.run, Date.parse(startedAt))
  const traceId = runTrace?.traceId
  let turnTrace: ReturnType<ReturnType<typeof startTrajectoryTrace>['startTurn']> | undefined
  const mcp = new Map<string, NonNullable<RunnerTelemetry['mcpTools']>[number]>()
  const recent: NonNullable<RunnerTelemetry['recentEvents']> = []
  const streamedOutput = new Set<string>()
  const pending = new Map<
    string,
    { type: DeltaType; id: string; carryParts: string[]; carryLen: number; skipLine: boolean }
  >()
  let lastItemIdRaw = ''
  let lastItemId = ''
  const itemIdText = (value: unknown) => {
    if (typeof value !== 'string' || !value) return ''
    if (value === lastItemIdRaw) return lastItemId
    const redacted = text(value)
    if (value.length <= 256 && redacted === value) {
      lastItemIdRaw = value
      lastItemId = redacted
    }
    return redacted
  }
  let inFlight: Promise<void> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let completion: Promise<RunnerTelemetry> | undefined
  let diskReading: Promise<void> | undefined
  const diagnostics = createToolDiagnostics()
  const trajectory: Trajectory = {
    diskUsedBytes: null,
    diskLimitBytes: options.trajectory?.diskLimitBytes ?? null,
    diskWarnAt75Pct: null,
    commandTotal: 0,
    commandFailed: 0,
    mcpCallErrors: 0,
    slowestToolMs: null,
    tokenCacheHitRatio: null,
    inferredTurns: 0,
  }
  const current: RunnerTelemetry = {
    version: 1,
    state: 'starting',
    startedAt,
    heartbeatAt: startedAt,
    lastActivityAt: null,
    podName: text(options.podName) || null,
    model: text(options.model) || null,
    effort: text(options.effort, 32) || null,
    threadId: null,
    turnId: null,
    activeTools: [],
    activeToolCount: 0,
    usage: null,
    quota: null,
    publishErrors: 0,
    paused: false,
    errors: 0,
    diff: null,
  }
  const trajectorySummary = () => ({ ...trajectory, ...diagnostics.summary(trajectory.diskWarnAt75Pct) })
  const snapshot = (): RunnerTelemetry =>
    fitTelemetry({
      ...current,
      activeTools: [...active.values()].slice(0, 8).map(({ tool }) => tool),
      activeToolCount: active.size,
      recentEvents: [...recent],
      mcpTools: [...mcp.values()].map((count) => ({ ...count })),
      trajectory: trajectorySummary(),
      ...(traceId ? { traceId } : {}),
    })
  const runLabels = options.run
    ? { agent_run: redactCredentials(options.run.name), provider: redactCredentials(options.run.provider) }
    : {}
  const emit = (
    event: Record<string, unknown>,
    { ts = now().toISOString(), ...fields }: { ts?: string; trace_id?: string; level?: 'warn' } = {},
  ) => options.write(`${stringifyRunnerOutput({ ts, ...runLabels, ...fields, event })}\n`)
  // Hot-path writer for events whose string fields are already redacted (delta / tool output).
  const emitPreRedacted = (event: Record<string, unknown>) =>
    options.write(`${JSON.stringify({ ts: now().toISOString(), ...runLabels, event })}\n`)
  const remember = (type: 'reasoning' | 'tool', value: string) => {
    recent.push({ type, text: redactInspectionText(value).slice(0, 400), at: now().toISOString() })
    if (recent.length > 5) recent.shift()
  }
  const countMcp = (server: string, error = false) => {
    const key = mcp.has(server) || mcp.size < 31 ? server : 'other'
    const count = mcp.get(key) ?? { server: key, calls: 0, errors: 0 }
    if (error) count.errors++
    else count.calls++
    mcp.set(key, count)
  }
  const emitDelta = (type: DeltaType, id: string, value: string, truncated = false) => {
    const bounded = redactBoundedPrefix(value, MAX_DELTA_CHARS)
    if (type === 'reasoning') {
      const trimmed = bounded.text.trim()
      if (trimmed) remember('reasoning', trimmed.slice(0, 400))
    }
    emitPreRedacted({
      type,
      ...(type === 'output' ? { id } : {}),
      delta: bounded.text,
      truncated: truncated || bounded.truncated,
    })
  }
  const flushDeltas = (id?: string) => {
    for (const [key, delta] of pending) {
      if (id !== undefined && id !== delta.id) continue
      if (delta.carryLen > 0) emitDelta(delta.type, delta.id, delta.carryParts.join(''))
      pending.delete(key)
    }
  }
  const observeDelta = (type: DeltaType, id: string, value: string) => {
    // Credentials can span notifications. Emit complete lines, or the tail at item/turn completion.
    const key = `${type}:${id}`
    const delta = pending.get(key) ?? { type, id, carryParts: [], carryLen: 0, skipLine: false }
    if (delta.skipLine) {
      const newline = value.indexOf('\n')
      if (newline === -1) return
      delta.skipLine = false
      value = value.slice(newline + 1)
    }
    const lastNewline = value.lastIndexOf('\n')
    if (lastNewline !== -1) {
      const headLen = lastNewline + 1
      let complete: string
      if (delta.carryLen > 0) {
        const maxHead = MAX_DELTA_CHARS + REDACT_LOOKAHEAD_CHARS + 1 - delta.carryLen
        delta.carryParts.push(headLen > maxHead ? value.slice(0, maxHead) : value.slice(0, headLen))
        complete = delta.carryParts.join('')
        delta.carryParts.length = 0
        delta.carryLen = 0
      } else {
        complete = value.slice(0, headLen)
      }
      emitDelta(type, id, complete)
      const tail = value.slice(headLen)
      if (tail.length > MAX_DELTA_CHARS) {
        emitDelta(type, id, '', true)
        delta.skipLine = true
      } else if (tail.length > 0) {
        delta.carryParts.push(tail)
        delta.carryLen = tail.length
      }
    } else if (value.length > 0) {
      if (delta.carryLen + value.length > MAX_DELTA_CHARS) {
        emitDelta(type, id, '', true)
        delta.carryParts.length = 0
        delta.carryLen = 0
        delta.skipLine = true
      } else {
        delta.carryParts.push(value)
        delta.carryLen += value.length
      }
    }
    if (delta.carryLen > 0 || delta.skipLine) pending.set(key, delta)
    else pending.delete(key)
  }
  const recordPublishError = (error: unknown) => {
    current.publishErrors += 1
    emit({ type: 'telemetry_error', message: runnerErrorMessage(error).slice(0, 640) })
  }
  const refreshDiff = async (signal?: AbortSignal) => {
    if (options.readDiff) current.diff = (await options.readDiff(signal)) ?? null
  }
  const publish = async (value: RunnerTelemetry, signal?: AbortSignal) => {
    try {
      await options.publish?.(value, signal)
    } catch (error) {
      if (!signal?.aborted) recordPublishError(error)
    }
  }
  const emitHeartbeat = () => {
    current.heartbeatAt = now().toISOString()
    const value = snapshot()
    emit({ type: 'heartbeat', telemetry: value }, { ts: current.heartbeatAt, trace_id: traceId })
    return value
  }
  const refreshDisk = (signal?: AbortSignal) => {
    if (!options.trajectory || signal?.aborted) return
    const readDisk = options.trajectory.readDisk
    diskReading ??= Promise.resolve()
      .then(() => readDisk(signal))
      .catch(() => null)
      .then((used) => {
        if (completion) return
        const warned = trajectory.diskWarnAt75Pct
        trajectory.diskUsedBytes = used
        trajectory.diskWarnAt75Pct = diskWarnAt75Pct(used, trajectory.diskLimitBytes)
        if (trajectory.diskWarnAt75Pct && !warned) {
          emit(
            { type: 'disk_pressure', diskUsedBytes: used, diskLimitBytes: trajectory.diskLimitBytes },
            { level: 'warn' },
          )
        }
      })
      .finally(() => {
        diskReading = undefined
      })
    return diskReading
  }
  const flush = () => {
    if (completion || options.signal?.aborted) return
    // The heartbeat is independent of the diff read and object-store write.
    const value = emitHeartbeat()
    void refreshDisk(options.signal)
    const publishBeat = () =>
      options.readDiff
        ? refreshDiff(options.signal).then(() =>
            publish(fitTelemetry({ ...value, diff: current.diff }), options.signal),
          )
        : publish(value, options.signal)
    inFlight ??= publishBeat()
      .catch(recordPublishError)
      .finally(() => {
        inFlight = undefined
        // An effort change during a PUT must not wait for the next periodic heartbeat.
        if (value.effort !== current.effort) void flush()
      })
    return inFlight
  }
  const finishTurn = (at: number, outcome: string) => {
    for (const span of toolSpans.values()) {
      span.setAttribute('tool.outcome', 'incomplete')
      span.end(at)
    }
    toolSpans.clear()
    const completed = turnTrace
    turnTrace = undefined
    completed?.finish(at, outcome, trajectorySummary())
    return completed?.traceId
  }
  const observe = ({ method, params: raw, inferredTurn }: Notification) => {
    if (completion) return
    const params = record(raw)
    const rawThread = typeof params.threadId === 'string' ? params.threadId : ''
    const thread =
      rawThread && rawThread === current.threadId ? current.threadId : text(rawThread) || text(record(params.thread).id)
    if (thread && current.threadId && thread !== current.threadId) return
    if (thread) current.threadId = thread
    const rawTurn = typeof params.turnId === 'string' ? params.turnId : ''
    const turn = rawTurn && rawTurn === current.turnId ? current.turnId : text(rawTurn) || text(record(params.turn).id)
    if (turn) current.turnId = turn
    if (inferredTurn && turn && !inferredTurns.has(turn)) {
      inferredTurns.add(turn)
      trajectory.inferredTurns++
    }
    const at = now().toISOString()
    switch (method) {
      case 'turn/started':
        current.paused = false
        flushDeltas()
        finishTurn(Date.parse(at), 'incomplete')
        turnTrace = runTrace?.startTurn(turn, Date.parse(at), current.usage, current.effort)
        active.clear()
        completedTools.clear()
        streamedOutput.clear()
        current.state = 'running'
        current.lastActivityAt = at
        emit(
          { type: 'turn_started', threadId: current.threadId, turnId: current.turnId },
          { trace_id: turnTrace?.traceId },
        )
        break
      case 'turn/completed': {
        flushDeltas()
        const completedTraceId = finishTurn(Date.parse(at), text(record(params.turn).status) || 'unknown')
        active.clear()
        current.lastActivityAt = at
        emit(
          {
            type: 'turn_completed',
            threadId: current.threadId,
            turnId: current.turnId,
            status: record(params.turn).status,
          },
          { trace_id: completedTraceId },
        )
        break
      }
      case 'item/started':
      case 'item/completed': {
        const item = record(params.item)
        const id = text(item.id)
        if (!id) return
        if (method === 'item/completed') flushDeltas(id)
        const kind = toolKind(item.type)
        if (!kind || completedTools.has(id)) return
        const previous = active.get(id)
        const server =
          kind === 'mcpToolCall' ? redactInspectionText(text(item.server, 96)) || previous?.server || 'unknown' : ''
        const title = text(item.command) || text(item.tool) || kind
        const failed =
          item.status === 'failed' ||
          item.status === 'declined' ||
          item.isError === true ||
          record(item.result).isError === true ||
          Boolean(item.error) ||
          item.success === false ||
          (typeof item.exitCode === 'number' && item.exitCode !== 0)
        const started = method === 'item/started'
        const measuredDurationMs =
          typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs >= 0
            ? Math.round(item.durationMs)
            : previous
              ? Math.max(0, Date.parse(at) - Date.parse(previous.tool.startedAt))
              : undefined
        // Keep only tool names, not command arguments or file contents, in recent activity.
        const display = text(item.tool) || previous?.display || kind
        const label = server ? `${server}/${display}` : display
        const signature = previous?.signature ?? toolSignature(kind, label, item)
        const spanAt = (startTime: number) =>
          turnTrace &&
          (!turn || turnTrace.turnId === turn) &&
          options.tracer?.startSpan(server ? 'codex.mcp.call' : 'codex.tool', {
            parentSpan: turnTrace.root,
            startTime,
            attributes: {
              'tool.kind': kind,
              ...(server ? { 'mcp.server': server, 'mcp.tool': display } : {}),
            },
          })
        current.lastActivityAt = at
        if (started) {
          if (!previous && server) countMcp(server)
          active.set(id, {
            server,
            display,
            signature,
            tool: {
              id,
              kind,
              title: (server ? label : title).slice(0, 256),
              startedAt: previous?.tool.startedAt ?? at,
            },
          })
          const span = previous ? undefined : spanAt(Date.parse(at))
          if (span) toolSpans.set(id, span)
        } else {
          active.delete(id)
          completedTools.add(id)
          if (server && !previous) countMcp(server)
          if (failed) {
            if (server) countMcp(server, true)
            current.errors = (current.errors ?? 0) + 1
            if (!turn || turnTrace?.turnId === turn) turnTrace?.recordFailure(kind)
          }
          diagnostics.complete({
            display,
            server,
            signature,
            error: failed ? toolErrorCode(item) : null,
            duration: measuredDurationMs,
            at,
          })
          if (kind === 'commandExecution') {
            if (!failed || item.exitCode !== 0) commands?.record(item, id, at, measuredDurationMs)
            trajectory.commandTotal++
            if (failed) trajectory.commandFailed++
          }
          if (server && failed) trajectory.mcpCallErrors++
          if (measuredDurationMs !== undefined) {
            trajectory.slowestToolMs = Math.max(trajectory.slowestToolMs ?? 0, measuredDurationMs)
          }
          const span =
            toolSpans.get(id) ??
            (measuredDurationMs !== undefined
              ? spanAt(Math.max(Date.parse(startedAt), Date.parse(at) - measuredDurationMs))
              : undefined)
          if (span) {
            span.setAttribute('tool.outcome', failed ? 'failed' : 'completed')
            if (typeof item.exitCode === 'number') span.setAttribute('tool.exit_code', item.exitCode)
            if (failed) span.setStatus({ code: SpanStatusCode.ERROR })
            span.end(Date.parse(at))
            toolSpans.delete(id)
          }
        }
        remember('tool', `${started ? 'Started' : failed ? 'Failed' : 'Completed'} ${label}`)
        const boundedOutput =
          !streamedOutput.has(id) && typeof item.aggregatedOutput === 'string' && item.aggregatedOutput.length > 0
            ? redactBoundedPrefix(item.aggregatedOutput, MAX_DELTA_CHARS)
            : null
        const durationMs =
          typeof item.durationMs === 'number' ? item.durationMs : started ? undefined : measuredDurationMs
        emitPreRedacted({
          type: 'tool',
          id,
          kind,
          title,
          status: started ? 'started' : 'completed',
          ...(server ? { server } : {}),
          ...(failed ? { failed: true } : {}),
          ...(typeof item.exitCode === 'number' ? { exitCode: item.exitCode } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(boundedOutput && (boundedOutput.text || boundedOutput.truncated)
            ? { output: boundedOutput.text, outputTruncated: boundedOutput.truncated }
            : {}),
        })
        break
      }
      case 'item/commandExecution/outputDelta': {
        const id = itemIdText(params.itemId)
        const delta = typeof params.delta === 'string' ? params.delta : ''
        if (!delta) return
        current.lastActivityAt = at
        if (id) streamedOutput.add(id)
        observeDelta('output', id, delta)
        break
      }
      case 'item/agentMessage/delta':
      case 'item/reasoning/summaryTextDelta': {
        const delta = typeof params.delta === 'string' ? params.delta : ''
        if (!delta) return
        current.lastActivityAt = at
        observeDelta(method === 'item/agentMessage/delta' ? 'message' : 'reasoning', itemIdText(params.itemId), delta)
        break
      }
      case 'thread/tokenUsage/updated': {
        const parsed = runnerUsageSchema.safeParse(record(params.tokenUsage).total)
        if (!parsed.success) {
          emit({ type: 'telemetry_error', message: 'invalid token usage notification' })
          return
        }
        current.usage = parsed.data
        if (!turn || turnTrace?.turnId === turn) turnTrace?.recordUsage(parsed.data)
        const { inputTokens, cachedInputTokens } = parsed.data
        trajectory.tokenCacheHitRatio = cacheHitRatio(inputTokens, cachedInputTokens)
        current.lastActivityAt = at
        emit({ type: 'usage', usage: current.usage })
        break
      }
      case 'account/rateLimits/updated': {
        const parsed = runnerQuotaSchema.safeParse(params.rateLimits)
        if (!parsed.success) {
          emit({ type: 'telemetry_error', message: 'invalid rate-limit notification' })
          return
        }
        current.quota = {
          ...parsed.data,
          limitId: parsed.data.limitId === null ? null : text(parsed.data.limitId),
          limitName: parsed.data.limitName === null ? null : text(parsed.data.limitName),
        }
        emit({ type: 'quota', quota: current.quota })
        break
      }
      case 'error': {
        current.lastActivityAt = at
        current.errors = (current.errors ?? 0) + 1
        const message = text(record(params.error).message, 640)
        current.lastError = redactInspectionText(message).slice(0, 400)
        emit({ type: 'error', message })
        break
      }
    }
  }
  const finish = async (signal?: AbortSignal) => {
    if (timer) clearInterval(timer)
    const drained = commands?.flush(signal)
    flushDeltas()
    active.clear()
    finishTurn(now().getTime(), 'incomplete')
    current.state = 'finished'
    current.paused = false
    const summary = trajectorySummary()
    if (options.trajectory || summary.toolStats.length) {
      emit({ type: 'trajectory_summary', trajectory: summary }, { trace_id: traceId })
    }
    emitHeartbeat()
    try {
      // Drain the active PUT before publishing the terminal snapshot; the local heartbeat never waits for S3.
      if (inFlight) await waitWithSignal(inFlight, signal)
      signal?.throwIfAborted()
      await waitWithSignal(publish(snapshot(), signal), signal)
    } catch (error) {
      recordPublishError(error)
    }
    await drained
    return snapshot()
  }
  const setEffort = (nextEffort: string) => {
    const effort = text(nextEffort, 32)
    if (completion || !effort || current.effort === effort) return
    current.effort = effort
    turnTrace?.setEffort(effort)
    void flush()
  }
  const setPaused = (paused: boolean) => {
    current.paused = paused
    void flush()
  }
  const steeringEvent = ({ id, seq, mode }: AgentRunSteeringDirective, status: AgentRunSteeringDirective['status']) =>
    emit({ type: 'steering_directive', id, seq, mode, status })
  const forSteering = (transport: SteeringTransport) => {
    let failedPolls = 0
    let pollReported = false
    const lastWarning = { poll: -Infinity, ack: -Infinity }
    const warn = (operation: keyof typeof lastWarning, httpStatus?: number) => {
      const at = now().getTime()
      if (at - lastWarning[operation] < STEERING_WARNING_INTERVAL_MS) return false
      lastWarning[operation] = at
      emit({ type: 'steering_unavailable', operation, httpStatus }, { level: 'warn' })
      return true
    }
    const httpStatusOf = (error: unknown) =>
      isRecord(error) && typeof error.status === 'number' && error.status >= 400 && error.status <= 599
        ? error.status
        : undefined
    const monitoredTransport: SteeringTransport = {
      list: async (after, signal) => {
        try {
          const directives = await transport.list(after, signal)
          failedPolls = 0
          pollReported = false
          return directives
        } catch (error) {
          if (!completion && !signal.aborted && ++failedPolls >= STEERING_POLL_FAILURES && !pollReported) {
            pollReported = warn('poll', httpStatusOf(error))
          }
          throw error
        }
      },
      ack: async (id, ack, signal) => {
        try {
          return await transport.ack(id, ack, signal)
        } catch (error) {
          const httpStatus = httpStatusOf(error)
          // A terminal acknowledgement can race with eviction of the settled directive.
          if (!completion && !signal.aborted && (ack.status === 'delivered' || httpStatus !== 404)) {
            warn('ack', httpStatus)
          }
          throw error
        }
      },
    }
    return {
      transport: monitoredTransport,
      telemetry: {
        // The poller's generic notification reports transport failures, not app-server execution errors.
        observe() {},
        steeringEvent,
        setPaused,
      },
    }
  }
  return {
    observe,
    refreshDiff,
    refreshDisk,
    finishTrace: (outcome: string) =>
      runTrace?.finish(now().getTime(), outcome, current.usage, trajectorySummary(), current.effort),
    forSteering,
    setEffort,
    setPaused,
    steeringEvent,
    snapshot,
    trajectorySummary,
    flush,
    start: () => {
      if (!timer && !completion) {
        timer = setInterval(() => void flush(), options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS)
        timer.unref()
      }
      return flush()
    },
    finish: (signal?: AbortSignal) => (completion ??= finish(signal)),
  }
}

export const createTelemetryPublisher = (
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  write: (line: string) => void = (line) => process.stdout.write(line),
) => {
  const namespace = env.AGENT_RUN_NAMESPACE
  const uid = env.AGENT_RUN_UID
  if (!namespace || !uid) return undefined
  const notice = (level: string, type: string, message?: string) =>
    write(`${stringifyRunnerOutput({ ts: new Date().toISOString(), level, event: { type, message } })}\n`)
  let config
  try {
    config = resolveArtifactUploadConfig(env)
  } catch (error) {
    if (error instanceof ArtifactUploadConfigurationError && error.missingCredentials) {
      notice('info', 'artifact_upload_disabled_missing_credentials')
    } else {
      notice('warn', 'telemetry_error', runnerErrorMessage(error))
    }
    return undefined
  }
  if (!config) return undefined
  return async (snapshot: RunnerTelemetry, signal?: AbortSignal) => {
    const body = Buffer.from(stringifyRunnerOutput(snapshot))
    if (body.byteLength > RUNNER_TELEMETRY_MAX_BYTES) throw new Error('runner telemetry exceeds its byte budget')
    await putS3Object({
      config,
      key: runnerTelemetryKey(namespace, uid),
      body,
      fetch: fetchImpl,
      now: new Date(),
      timeoutMs: TELEMETRY_PUT_TIMEOUT_MS,
      signal,
    })
  }
}
