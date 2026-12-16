import { ExportResultCode } from '@proompteng/otel/core'
import { OTLPTraceExporter } from '@proompteng/otel/exporter-trace-otlp-http'
import { kubernetesPodAttributes, Resource } from '@proompteng/otel/resources'
import { type Span, type SpanData, SpanStatusCode, type Tracer, TracerProvider } from '@proompteng/otel/sdk-trace'

import type { RunnerTelemetry } from '../runner-telemetry'
import { waitWithSignal } from './shutdown'

const MAX_SPANS = 256
const EXPORT_TIMEOUT_MS = 750
const TURN_SPAN = 'codex.turn'
const EFFORT_ATTRIBUTE = 'agentrun.reasoning_effort'

export type TrajectoryRun = { name: string; provider: string; namespace?: string; uid?: string }
type Usage = RunnerTelemetry['usage']
type Trajectory = NonNullable<RunnerTelemetry['trajectory']>

export const cacheHitRatio = (input: number, cached: number) => (input > 0 ? Math.min(1, cached / input) : null)

const setProgress = (span: Span, trajectory: Trajectory) => {
  span.setAttribute('tool.consecutive_errors', trajectory.consecutiveToolErrors ?? 0)
  span.setAttribute('trajectory.stuck_reason', trajectory.stuckReason ?? 'none')
  span.setAttribute('trajectory.repeated_command_count', trajectory.repeatedCommandCount ?? 0)
}

const setUsage = (span: Span, usage: Usage, baseline: Usage = null) => {
  if (!usage) return
  const previous =
    baseline && usage.inputTokens >= baseline.inputTokens && usage.cachedInputTokens >= baseline.cachedInputTokens
      ? baseline
      : null
  const input = usage.inputTokens - (previous?.inputTokens ?? 0)
  const cached = usage.cachedInputTokens - (previous?.cachedInputTokens ?? 0)
  span.setAttribute('gen_ai.usage.input_tokens', input)
  span.setAttribute('gen_ai.usage.cached_input_tokens', cached)
  const ratio = cacheHitRatio(input, cached)
  if (ratio !== null) span.setAttribute('gen_ai.usage.cache_hit_ratio', ratio)
}

export const startTrajectoryTrace = (tracer: Tracer, run: TrajectoryRun, startTime: number) => {
  const attributes = {
    'agent.run.name': run.name,
    'agent.provider': run.provider,
    ...(run.namespace ? { 'agent.run.namespace': run.namespace } : {}),
    ...(run.uid ? { 'agent.run.uid': run.uid } : {}),
  }
  const root = tracer.startSpan('agent.run.start', { startTime, attributes })
  root.end(startTime)
  const summary = tracer.startSpan('agents.agentrun', { parentSpan: root, startTime, attributes: { ...attributes } })
  const { traceId } = root.spanContext()
  let turnIndex = 0
  return {
    traceId,
    startTurn: (turnId: string, startedAt: number, baseline: Usage, effort: string | null) => {
      const attributesForTurn = {
        ...attributes,
        ...(effort ? { [EFFORT_ATTRIBUTE]: effort } : {}),
        'agent.run.trace_id': traceId,
        'agent.turn.index': ++turnIndex,
        'turn.id': turnId,
      }
      // Each turn is searchable as it starts. The turn duration and totals arrive on its completion span.
      const anchor = tracer.startSpan('codex.turn.start', { startTime: startedAt, attributes: attributesForTurn })
      anchor.end(startedAt)
      const duration = tracer.startSpan(TURN_SPAN, {
        parentSpan: anchor,
        startTime: startedAt,
        attributes: { ...attributesForTurn },
      })
      let usage: Usage = null
      let toolFailures = 0
      let commandFailures = 0
      let mcpFailures = 0
      return {
        turnId,
        root: anchor,
        traceId: anchor.spanContext().traceId,
        setEffort: (next: string) => duration.setAttribute(EFFORT_ATTRIBUTE, next),
        recordUsage: (totals: Usage) => {
          usage = totals
        },
        recordFailure: (kind: string) => {
          toolFailures++
          if (kind === 'commandExecution') commandFailures++
          if (kind === 'mcpToolCall') mcpFailures++
        },
        finish: (at: number, outcome: string, trajectory: Trajectory) => {
          setUsage(duration, usage, baseline)
          setProgress(duration, trajectory)
          duration.setAttribute('tool.failure_count', toolFailures)
          duration.setAttribute('command.failure_count', commandFailures)
          duration.setAttribute('mcp.failure_count', mcpFailures)
          duration.setAttribute('turn.outcome', outcome)
          if (outcome === 'failed') duration.setStatus({ code: SpanStatusCode.ERROR })
          duration.end(at)
        },
      }
    },
    finish: (at: number, outcome: string, usage: Usage, trajectory: Trajectory, effort: string | null) => {
      setUsage(summary, usage)
      setProgress(summary, trajectory)
      if (effort) summary.setAttribute(EFFORT_ATTRIBUTE, effort)
      summary.setAttribute('agent.run.outcome', outcome)
      if (outcome === 'failed') summary.setStatus({ code: SpanStatusCode.ERROR })
      summary.end(at)
    },
  }
}

export const createTrajectoryTracing = (env: NodeJS.ProcessEnv, warn: (message: string) => void) => {
  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) return
  let url: URL
  try {
    url = new URL(env.OTEL_EXPORTER_OTLP_ENDPOINT.trim())
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('invalid endpoint')
    }
  } catch {
    warn('OTEL_EXPORTER_OTLP_ENDPOINT must be an uncredentialed HTTP(S) base URL')
    return
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/traces`
  const exporter = new OTLPTraceExporter({
    url: url.href,
    protocol: 'http/protobuf',
    timeoutMillis: EXPORT_TIMEOUT_MS,
    logErrors: false,
  })
  const provider = new TracerProvider({
    resource: new Resource({
      'service.name': env.OTEL_SERVICE_NAME?.trim() || 'agents-codex-runner',
      ...kubernetesPodAttributes({
        namespace: env.AGENTS_POD_NAMESPACE,
        name: env.AGENTS_POD_NAME,
        uid: env.AGENTS_POD_UID,
      }),
    }),
  })
  const queue: SpanData[] = []
  const exportedRoots = new Set<string>()
  let inFlight: Promise<void> | undefined
  let warned = false
  let closed = false
  const shouldFlush = () => queue.length >= 32 || queue.some((span) => !span.parentSpanId || span.name === TURN_SPAN)
  const flush = () => {
    if (!inFlight && queue.length) {
      const pending = queue.splice(0)
      const roots = new Set(pending.filter((span) => !span.parentSpanId).map((span) => span.traceId))
      // Do not send descendants alone if their root was dropped or its export failed.
      const batch = pending.filter((span) => roots.has(span.traceId) || exportedRoots.has(span.traceId))
      if (batch.length === 0) return
      inFlight = new Promise<void>((resolve) => {
        // Defer encoding and transport off the app-server notification callback.
        setImmediate(() => {
          const complete = (code: ExportResultCode) => {
            if (code === ExportResultCode.SUCCESS) {
              for (const traceId of roots) exportedRoots.add(traceId)
            } else if (!warned) {
              warned = true
              warn('OTLP trace export failed; continuing without waiting for the collector')
            }
            resolve()
          }
          try {
            exporter.export(batch, ({ code }) => complete(code))
          } catch {
            complete(ExportResultCode.FAILED)
          }
        })
      }).finally(() => {
        inFlight = undefined
        if (!closed && shouldFlush()) void flush()
      })
    }
    return inFlight
  }
  const timer = setInterval(flush, 5_000)
  timer.unref()
  const close = async () => {
    closed = true
    clearInterval(timer)
    const deadline = AbortSignal.timeout(EXPORT_TIMEOUT_MS)
    try {
      if (inFlight) await waitWithSignal(inFlight, deadline)
      await waitWithSignal(flush() ?? Promise.resolve(), deadline)
    } catch {
      // The terminal receipt is authoritative even when Tempo is unavailable.
    }
  }
  provider.addSpanProcessor({
    onStart() {},
    onEnd(span) {
      if (closed) return
      if (queue.length === MAX_SPANS) {
        const oldestChild = queue.findIndex((entry) => entry.parentSpanId !== undefined)
        if (oldestChild !== -1) queue.splice(oldestChild, 1)
        else if (span.parentSpanId) return
        else queue.shift()
      }
      queue.push(span)
      if (shouldFlush()) void flush()
    },
    forceFlush: close,
    shutdown: close,
  })
  return { tracer: provider.getTracer('agents.codex.trajectory'), close }
}
