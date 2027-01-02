import { context, isSpanContextValid, propagation, trace } from '@opentelemetry/api'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { resourceFromAttributes } from '@opentelemetry/resources'
import {
  BatchSpanProcessor,
  NodeTracerProvider,
  type ReadableSpan,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-node'
import type { HooksProvider, LogMetadata, LoggerTransport, RestateLogLevel } from '@restatedev/restate-sdk'
import { openTelemetryHook } from '@restatedev/restate-sdk-opentelemetry'
import { Effect, Tracer } from 'effect'

import { decodeOtlpTraceEndpoint, type TelemetryRuntimeOptions, traceResourceAttributes } from '../telemetry'

export interface TraceContextHeaders {
  readonly traceparent?: string
  readonly tracestate?: string
}

export interface RestateTelemetry {
  readonly hooks: readonly HooksProvider[]
  readonly traceHeaders: () => TraceContextHeaders
}

interface RestateTelemetryResource extends RestateTelemetry {
  readonly shutdown: () => Promise<void>
}

const disabledTelemetry: RestateTelemetryResource = {
  hooks: [],
  traceHeaders: () => ({}),
  shutdown: () => Promise.resolve(),
}

const currentTraceHeaders = (): TraceContextHeaders => {
  const carrier: Record<string, string> = {}
  propagation.inject(context.active(), carrier)
  return {
    ...(carrier['traceparent'] === undefined ? {} : { traceparent: carrier['traceparent'] }),
    ...(carrier['tracestate'] === undefined ? {} : { tracestate: carrier['tracestate'] }),
  }
}

export const currentOpenTelemetryLogAnnotations = (): Readonly<Record<string, string>> => {
  const spanContext = trace.getSpan(context.active())?.spanContext()
  return spanContext === undefined || !isSpanContextValid(spanContext)
    ? {}
    : { trace_id: spanContext.traceId, span_id: spanContext.spanId }
}

export const currentOpenTelemetryParentSpan = (): Tracer.ExternalSpan | undefined => {
  const span = trace.getSpan(context.active())?.spanContext()
  return span === undefined || !isSpanContextValid(span)
    ? undefined
    : Tracer.externalSpan({ spanId: span.spanId, traceId: span.traceId, sampled: (span.traceFlags & 1) === 1 })
}

const formatLogValue = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.message.length > 0 ? `${value.name}: ${value.message}` : value.name
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

const toLogLevelLabel = (level: RestateLogLevel): 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' => {
  switch (level as string) {
    case 'trace':
      return 'TRACE'
    case 'debug':
      return 'DEBUG'
    case 'warn':
      return 'WARN'
    case 'error':
      return 'ERROR'
    default:
      return 'INFO'
  }
}

/**
 * Structured JSON logger for Restate endpoints that injects active OTel trace_id/span_id
 * annotations and suppresses high-volume per-invocation SDK lifecycle INFO chatter.
 */
export const createRestateLoggerTransport = (
  serviceName: string,
  write?: (level: 'INFO' | 'WARN' | 'ERROR', line: string) => void,
): LoggerTransport => {
  const emit =
    write ??
    ((level, line) => {
      if (level === 'INFO') console.log(line)
      else console.error(line)
    })
  return (params: LogMetadata, message?: unknown, ...optionalParams: unknown[]): void => {
    const isWarnOrError = params.level === 'warn' || params.level === 'error'
    if (!isWarnOrError) {
      if (params.replaying) return
      // Suppress routine per-invocation Restate runtime/journal lifecycle logs ("Starting invocation.",
      // "Invocation completed successfully.") while retaining startup INFO and all USER logs.
      if (params.source !== 'USER') {
        if (params.level !== 'info' || params.context !== undefined) return
      }
    }
    const parts: string[] = []
    if (message !== undefined) parts.push(formatLogValue(message))
    for (const item of optionalParams) parts.push(formatLogValue(item))
    const text = parts.join(' ')
    const traceAnnotations = currentOpenTelemetryLogAnnotations()
    const levelLabel = toLogLevelLabel(params.level)
    const entry = {
      timestamp: new Date().toISOString(),
      level: levelLabel,
      message: text,
      annotations: {
        service: serviceName,
        restateSource: params.source,
        ...(params.context === undefined
          ? {}
          : {
              invocationId: params.context.invocationId,
              invocationTarget: params.context.invocationTarget,
            }),
        ...traceAnnotations,
      },
    }
    emit(isWarnOrError ? (params.level === 'error' ? 'ERROR' : 'WARN') : 'INFO', JSON.stringify(entry))
  }
}

export const makeObservedSpanExporter = (
  delegate: SpanExporter,
  options: Pick<TelemetryRuntimeOptions, 'serviceName' | 'serviceVersion'>,
  writeError: (line: string) => void = (line) => console.error(line),
): SpanExporter => {
  let failedAttempts = 0
  let firstFailureAt: number | undefined
  return {
    export(spans: ReadableSpan[], resultCallback) {
      delegate.export(spans, (result) => {
        if (result.code === 0) {
          if (failedAttempts > 0) {
            const outageElapsedMs = firstFailureAt === undefined ? 0 : Math.max(0, Date.now() - firstFailureAt)
            writeError(
              JSON.stringify({
                timestamp: new Date().toISOString(),
                level: 'INFO',
                message: 'Bayn OTLP trace export request recovered',
                annotations: {
                  stage: 'bayn.telemetry.export',
                  dependency: 'telemetry',
                  signal: 'traces',
                  serviceName: options.serviceName,
                  ...(options.serviceVersion === undefined ? {} : { sourceRevision: options.serviceVersion }),
                  failedAttempts,
                  outageElapsedMs,
                  exporter: 'restate-otel',
                },
              }),
            )
            failedAttempts = 0
            firstFailureAt = undefined
          }
        } else {
          failedAttempts++
          firstFailureAt ??= Date.now()
          const detail = result.error instanceof Error ? result.error.message : undefined
          writeError(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              level: 'WARN',
              message: 'Bayn OTLP trace export attempt failed',
              annotations: {
                stage: 'bayn.telemetry.export',
                dependency: 'telemetry',
                signal: 'traces',
                serviceName: options.serviceName,
                ...(options.serviceVersion === undefined ? {} : { sourceRevision: options.serviceVersion }),
                failureReason: 'TransportError',
                consecutiveFailedAttempts: failedAttempts,
                exporter: 'restate-otel',
                ...(detail === undefined ? {} : { detail }),
              },
            }),
          )
        }
        resultCallback(result)
      })
    },
    shutdown: () => delegate.shutdown(),
    ...(delegate.forceFlush === undefined ? {} : { forceFlush: () => delegate.forceFlush!() }),
  }
}

type OtlpTraceExporterCompression = NonNullable<
  NonNullable<ConstructorParameters<typeof OTLPTraceExporter>[0]>['compression']
>

const gzipCompression = 'gzip' as OtlpTraceExporterCompression

const configuredTelemetry = (options: TelemetryRuntimeOptions, endpoint: string): RestateTelemetryResource => {
  const resourceAttributes = traceResourceAttributes(options)
  const serviceVersion = options.serviceVersion ?? resourceAttributes['bayn.execution_build.source_revision']
  const exporter = makeObservedSpanExporter(
    new OTLPTraceExporter({
      url: endpoint,
      timeoutMillis: 3_000,
      compression: gzipCompression,
      httpAgentOptions: { keepAlive: true, maxSockets: 4 },
    }),
    {
      serviceName: options.serviceName,
      ...(serviceVersion === undefined ? {} : { serviceVersion }),
    },
  )
  const processor = new BatchSpanProcessor(exporter, {
    maxQueueSize: 2_048,
    maxExportBatchSize: 512,
    scheduledDelayMillis: 5_000,
    exportTimeoutMillis: 3_000,
  })
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({
      ...resourceAttributes,
      'service.name': options.serviceName,
      ...(serviceVersion === undefined ? {} : { 'service.version': serviceVersion }),
    }),
    spanProcessors: [processor],
  })
  provider.register()
  return {
    hooks: [
      openTelemetryHook({
        tracer: provider.getTracer('bayn-restate-execution', serviceVersion),
        runSpans: true,
        suppressSpanEventsDuringReplay: true,
        additionalAttemptAttributes: { 'service.namespace': 'bayn' },
      }),
    ],
    traceHeaders: currentTraceHeaders,
    shutdown: () => provider.shutdown(),
  }
}

export const acquireRestateTelemetry = (
  options: TelemetryRuntimeOptions,
): Effect.Effect<RestateTelemetry, never, import('effect').Scope.Scope> => {
  const endpoint = decodeOtlpTraceEndpoint(options.endpoint)
  if (endpoint._tag === 'Disabled') return Effect.succeed(disabledTelemetry)
  if (endpoint._tag === 'Invalid') {
    return Effect.logWarning('Bayn Restate tracing is disabled because its OTLP endpoint is invalid').pipe(
      Effect.annotateLogs({ reason: endpoint.reason }),
      Effect.as(disabledTelemetry),
    )
  }
  const acquire: Effect.Effect<RestateTelemetryResource> = Effect.try({
    try: () => configuredTelemetry(options, endpoint.url),
    catch: () => 'INITIALIZATION_FAILED' as const,
  }).pipe(
    Effect.catch(() =>
      Effect.logWarning('Bayn Restate tracing failed to initialize and is disabled').pipe(Effect.as(disabledTelemetry)),
    ),
  )
  return Effect.acquireRelease(acquire, (telemetry) =>
    Effect.promise(() => telemetry.shutdown()).pipe(Effect.timeout('3 seconds'), Effect.ignore),
  )
}
