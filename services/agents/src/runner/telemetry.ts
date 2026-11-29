import { type Span, SpanStatusCode, type Tracer } from '@proompteng/otel/sdk-trace'

import { ArtifactUploadConfigurationError, putS3Object, resolveArtifactUploadConfig } from '../artifact-storage'
import type { AgentRunSteeringDirective } from '../steering/schema'

import { runnerQuotaSchema, runnerUsageSchema, runnerTelemetryKey, type RunnerTelemetry } from '../runner-telemetry'

import { redactCredentials, redactInspectionText, runnerErrorMessage, stringifyRunnerOutput } from '../runner-redact'
import { waitWithSignal } from './shutdown'
import { isRecord } from './spec'
import type { SteeringTransport } from './steering'
import { cacheHitRatio, startTrajectoryTrace, type TrajectoryRun } from './trajectory-tracing'

const HEARTBEAT_INTERVAL_MS = 30_000
const TELEMETRY_PUT_TIMEOUT_MS = 8_000
const MAX_DELTA_CHARS = 65_536
const STEERING_POLL_FAILURES = 3
const STEERING_WARNING_INTERVAL_MS = 5 * 60_000

type Notification = { method: string; params?: unknown; inferredTurn?: boolean }
type Tool = RunnerTelemetry['activeTools'][number]
type DeltaType = 'output' | 'message' | 'reasoning'
type Options = {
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

const record = (value: unknown) => (isRecord(value) ? value : {})
const text = (value: unknown, limit = 256) =>
  typeof value === 'string' ? redactCredentials(value).slice(0, limit) : ''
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

export const createRunnerTelemetry = (options: Options) => {
  const now = options.now ?? (() => new Date())
  const startedAt = now().toISOString()
  const active = new Map<string, Tool>()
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
  const pending = new Map<string, { type: DeltaType; id: string; carry: string; skipLine: boolean }>()
  let inFlight: Promise<void> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let completion: Promise<RunnerTelemetry> | undefined
  let diskReading: Promise<void> | undefined
  const trajectory: RunnerTelemetry['trajectory'] = options.trajectory && {
    diskUsedBytes: null,
    diskLimitBytes: options.trajectory.diskLimitBytes,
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
    podName: options.podName ? redactCredentials(options.podName) : null,
    model: options.model ? redactCredentials(options.model) : null,
    effort: options.effort ? redactCredentials(options.effort) : null,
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
  const snapshot = (): RunnerTelemetry => ({
    ...current,
    activeTools: [...active.values()].slice(0, 8),
    activeToolCount: active.size,
    recentEvents: [...recent],
    mcpTools: [...mcp.values()].map((count) => ({ ...count })),
    ...(trajectory ? { trajectory: { ...trajectory } } : {}),
    ...(traceId ? { traceId } : {}),
  })
  const runLabels = options.run ? { agent_run: options.run.name, provider: options.run.provider } : {}
  const emit = (
    event: Record<string, unknown>,
    { ts = now().toISOString(), ...fields }: { ts?: string; trace_id?: string; level?: 'warn' } = {},
  ) => options.write(`${stringifyRunnerOutput({ ts, ...runLabels, ...fields, event })}\n`)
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
    const safe = redactCredentials(value)
    if (type === 'reasoning' && safe.trim()) remember('reasoning', safe.trim())
    emit({
      type,
      ...(type === 'output' ? { id } : {}),
      delta: safe.slice(0, MAX_DELTA_CHARS),
      truncated: truncated || safe.length > MAX_DELTA_CHARS,
    })
  }
  const flushDeltas = (id?: string) => {
    for (const [key, delta] of pending) {
      if (id !== undefined && id !== delta.id) continue
      if (delta.carry) emitDelta(delta.type, delta.id, delta.carry)
      pending.delete(key)
    }
  }
  const observeDelta = (type: DeltaType, id: string, value: string) => {
    // Credentials can span notifications. Emit complete lines, or the tail at item/turn completion.
    const key = `${type}:${id}`
    const delta = pending.get(key) ?? { type, id, carry: '', skipLine: false }
    if (delta.skipLine) {
      const newline = value.indexOf('\n')
      if (newline === -1) return
      delta.skipLine = false
      value = value.slice(newline + 1)
    }
    const combined = delta.carry + value
    const end = combined.lastIndexOf('\n') + 1
    if (end) emitDelta(type, id, combined.slice(0, end))
    delta.carry = combined.slice(end)
    if (delta.carry.length > MAX_DELTA_CHARS) {
      emitDelta(type, id, '', true)
      delta.carry = ''
      delta.skipLine = true
    }
    if (delta.carry || delta.skipLine) pending.set(key, delta)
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
    if (!options.trajectory || !trajectory || signal?.aborted) return
    const readDisk = options.trajectory.readDisk
    diskReading ??= Promise.resolve()
      .then(() => readDisk(signal))
      .catch(() => null)
      .then((used) => {
        trajectory.diskUsedBytes = used
        trajectory.diskWarnAt75Pct =
          used !== null && trajectory.diskLimitBytes !== null ? used >= trajectory.diskLimitBytes * 0.75 : null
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
        ? refreshDiff(options.signal).then(() => publish({ ...value, diff: current.diff }, options.signal))
        : publish(value, options.signal)
    inFlight ??= publishBeat()
      .catch(recordPublishError)
      .finally(() => {
        inFlight = undefined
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
    completed?.finish(at, outcome)
    return completed?.traceId
  }
  const observe = ({ method, params: raw, inferredTurn }: Notification) => {
    if (completion) return
    const params = record(raw)
    const thread = text(params.threadId) || text(record(params.thread).id)
    if (thread && current.threadId && thread !== current.threadId) return
    if (thread) current.threadId = thread
    const turn = text(params.turnId) || text(record(params.turn).id)
    if (turn) current.turnId = turn
    if (trajectory && inferredTurn && turn && !inferredTurns.has(turn)) {
      inferredTurns.add(turn)
      trajectory.inferredTurns++
    }
    const at = now().toISOString()
    switch (method) {
      case 'turn/started':
        current.paused = false
        flushDeltas()
        finishTurn(Date.parse(at), 'incomplete')
        turnTrace = runTrace?.startTurn(turn, Date.parse(at), current.usage)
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
        const server = kind === 'mcpToolCall' ? text(item.server, 96) || 'unknown' : ''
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
        const previous = active.get(id)
        const measuredDurationMs =
          typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs >= 0
            ? Math.round(item.durationMs)
            : previous
              ? Math.max(0, Date.parse(at) - Date.parse(previous.startedAt))
              : undefined
        // Keep only tool names, not command arguments or file contents, in recent activity.
        const display = text(item.tool) || kind
        const label = server ? `${server}/${display}` : display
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
            id,
            kind,
            title: (server ? label : title).slice(0, 256),
            startedAt: previous?.startedAt ?? at,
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
          if (trajectory) {
            if (kind === 'commandExecution') {
              trajectory.commandTotal++
              if (failed) trajectory.commandFailed++
            }
            if (server && failed) trajectory.mcpCallErrors++
            if (measuredDurationMs !== undefined) {
              trajectory.slowestToolMs = Math.max(trajectory.slowestToolMs ?? 0, measuredDurationMs)
            }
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
        const output = typeof item.aggregatedOutput === 'string' ? redactCredentials(item.aggregatedOutput) : ''
        const durationMs =
          typeof item.durationMs === 'number' ? item.durationMs : started ? undefined : measuredDurationMs
        emit({
          type: 'tool',
          id,
          kind,
          title,
          status: started ? 'started' : 'completed',
          ...(server ? { server } : {}),
          ...(failed ? { failed: true } : {}),
          ...(typeof item.exitCode === 'number' ? { exitCode: item.exitCode } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(output && !streamedOutput.has(id)
            ? { output: output.slice(0, MAX_DELTA_CHARS), outputTruncated: output.length > MAX_DELTA_CHARS }
            : {}),
        })
        break
      }
      case 'item/commandExecution/outputDelta': {
        const id = text(params.itemId)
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
        observeDelta(method === 'item/agentMessage/delta' ? 'message' : 'reasoning', text(params.itemId), delta)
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
        if (trajectory) trajectory.tokenCacheHitRatio = cacheHitRatio(inputTokens, cachedInputTokens)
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
    flushDeltas()
    active.clear()
    finishTurn(now().getTime(), 'incomplete')
    current.state = 'finished'
    current.paused = false
    emitHeartbeat()
    try {
      // Drain the active PUT before publishing the terminal snapshot; the local heartbeat never waits for S3.
      if (inFlight) await waitWithSignal(inFlight, signal)
      signal?.throwIfAborted()
      await waitWithSignal(publish(snapshot(), signal), signal)
    } catch (error) {
      recordPublishError(error)
    }
    return snapshot()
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
    finishTrace: (outcome: string) => runTrace?.finish(now().getTime(), outcome, current.usage),
    forSteering,
    setPaused,
    steeringEvent,
    snapshot,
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
    await putS3Object({
      config,
      key: runnerTelemetryKey(namespace, uid),
      body: Buffer.from(stringifyRunnerOutput(snapshot)),
      fetch: fetchImpl,
      now: new Date(),
      timeoutMs: TELEMETRY_PUT_TIMEOUT_MS,
      signal,
    })
  }
}
