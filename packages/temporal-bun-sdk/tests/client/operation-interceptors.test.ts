import { afterEach, describe, expect, test } from 'bun:test'
import { Effect } from 'effect'
import { createClient, createRouterTransport } from '@connectrpc/connect'
import { createTemporalClient } from '../../src/client'
import { WorkflowService } from '../../src/proto/temporal/api/workflowservice/v1/service_pb'
import { createTestTemporalConfig } from '../helpers/observability'

import { metrics as sharedMetrics, trace as sharedTrace } from '../../../otel/src/api'
import { ExportResultCode } from '../../../otel/src/core'
import {
  MeterProvider as SharedMeterProvider,
  NoopMeterProvider as SharedNoopMeterProvider,
} from '../../../otel/src/sdk-metrics'
import {
  createSimpleSpanProcessor,
  NoopTracerProvider,
  SpanStatusCode,
  type SpanData,
  type SpanExporter,
  TracerProvider,
} from '../../../otel/src/sdk-trace'
import { metrics as temporalMetrics } from '../../src/otel/api'
import {
  MeterProvider as TemporalMeterProvider,
  NoopMeterProvider as TemporalNoopMeterProvider,
} from '../../src/otel/sdk-metrics'
import { makeDefaultClientInterceptors, runClientInterceptors } from '../../src/interceptors/client'
import type { TemporalInterceptor } from '../../src/interceptors/types'
import type { Logger } from '../../src/observability/logger'
import type { MetricsExporter, MetricsRegistry } from '../../src/observability/metrics'
import { defaultRetryPolicy } from '../../src/client/retries'

const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect)

const createLogger = () => {
  const entries: { level: string; message: string }[] = []
  const logger: Logger = {
    log(level, message) {
      entries.push({ level, message })
      return Effect.void
    },
  }
  return { logger, entries }
}

const createMetrics = () => {
  const counters = new Map<string, number>()
  const histograms = new Map<string, number[]>()
  const registry: MetricsRegistry = {
    counter(name) {
      return Effect.succeed({
        inc(value = 1) {
          return Effect.sync(() => {
            counters.set(name, (counters.get(name) ?? 0) + value)
          })
        },
      })
    },
    histogram(name) {
      return Effect.succeed({
        observe(value) {
          return Effect.sync(() => {
            const bucket = histograms.get(name) ?? []
            bucket.push(value)
            histograms.set(name, bucket)
          })
        },
      })
    },
  }
  const exporter: MetricsExporter = {
    recordCounter() {
      return Effect.void
    },
    recordHistogram() {
      return Effect.void
    },
    flush() {
      return Effect.void
    },
  }
  return { registry, exporter, counters, histograms }
}

describe('client operation interceptors', () => {
  afterEach(() => {
    sharedTrace.setGlobalTracerProvider(new NoopTracerProvider())
    sharedMetrics.setGlobalMeterProvider(new SharedNoopMeterProvider())
    temporalMetrics.setGlobalMeterProvider(new TemporalNoopMeterProvider())
  })

  test('retries transient rpc and records attempt metadata', async () => {
    const { logger } = createLogger()
    const metrics = createMetrics()
    const interceptors = await run(
      makeDefaultClientInterceptors({
        namespace: 'integration',
        taskQueue: 'demo',
        identity: 'client-1',
        logger,
        metricsRegistry: metrics.registry,
        metricsExporter: metrics.exporter,
        retryPolicy: { ...defaultRetryPolicy, maxAttempts: 3 },
        tracingEnabled: false,
      }),
    )

    let calls = 0
    const context = {
      kind: 'rpc' as const,
      namespace: 'integration',
      taskQueue: 'demo',
      identity: 'client-1',
      headers: {},
      metadata: { retryPolicy: { ...defaultRetryPolicy, maxAttempts: 3 } },
    }

    const result = await run(
      runClientInterceptors(interceptors as readonly TemporalInterceptor[], context, () =>
        Effect.tryPromise(async () => {
          calls += 1
          if (calls < 2) {
            throw new Error('flaky')
          }
          return 'ok'
        }),
      ),
    )

    expect(result).toBe('ok')
    expect(calls).toBe(2)
    expect(context.attempt).toBe(2)
    expect(metrics.counters.get('temporal_client_interceptor_rpc_total')).toBe(2)
    expect(metrics.counters.get('temporal_client_interceptor_rpc_errors_total') ?? 0).toBe(1)
  })

  test('records workflow operation telemetry and preserves headers', async () => {
    const { logger } = createLogger()
    const metrics = createMetrics()
    const interceptors = await run(
      makeDefaultClientInterceptors({
        namespace: 'integration',
        taskQueue: 'demo',
        identity: 'client-2',
        logger,
        metricsRegistry: metrics.registry,
        metricsExporter: metrics.exporter,
        tracingEnabled: true,
      }),
    )

    const headers: Record<string, string> = {}
    const context = {
      kind: 'workflow.signal' as const,
      namespace: 'integration',
      taskQueue: 'demo',
      identity: 'client-2',
      headers,
    }

    await run(
      runClientInterceptors(interceptors as readonly TemporalInterceptor[], context, () =>
        Effect.tryPromise(async () => 'signalled'),
      ),
    )

    expect(headers['temporal-namespace']).toBe('integration')
    expect(headers['temporal-client-identity']).toBe('client-2')
    expect(metrics.counters.get('temporal_client_interceptor_operation_total')).toBe(1)
  })

  test('uses the tracer provider registered by the shared OTEL API', async () => {
    const exportedSpans: SpanData[] = []
    const exporter: SpanExporter = {
      export(spans, resultCallback) {
        exportedSpans.push(...spans)
        resultCallback({ code: ExportResultCode.SUCCESS })
      },
      async shutdown() {},
    }
    const provider = new TracerProvider()
    provider.addSpanProcessor(createSimpleSpanProcessor(exporter))
    sharedTrace.setGlobalTracerProvider(provider)

    const { logger } = createLogger()
    const metrics = createMetrics()
    const interceptors = await run(
      makeDefaultClientInterceptors({
        namespace: 'integration',
        taskQueue: 'demo',
        identity: 'client-shared-otel',
        logger,
        metricsRegistry: metrics.registry,
        metricsExporter: metrics.exporter,
        tracingEnabled: true,
      }),
    )

    await run(
      runClientInterceptors(
        interceptors as readonly TemporalInterceptor[],
        {
          kind: 'workflow.signal',
          namespace: 'integration',
          taskQueue: 'demo',
          identity: 'client-shared-otel',
          headers: {},
        },
        () => Effect.succeed('signalled'),
      ),
    )

    expect(exportedSpans.map((span) => span.name)).toContain('temporal.client.workflow.signal')
    await provider.shutdown()
  })

  test('describes a namespace with one correctly named trace, preserving RPC headers, failures and counters', async () => {
    const spans: SpanData[] = []
    const provider = new TracerProvider()
    provider.addSpanProcessor({
      onStart: () => {},
      onEnd: span => spans.push(span),
      shutdown: async () => {},
      forceFlush: async () => {},
    })
    sharedTrace.setGlobalTracerProvider(provider)
    const traceHeaders: (string | null)[] = []
    const transport = createRouterTransport(router => {
      router.service(WorkflowService, {
        describeNamespace(request, context) {
          traceHeaders.push(context.requestHeader.get('x-temporal-trace-id'))
          if (request.namespace === 'absent') throw new Error('not found')
          return {}
        },
      })
    })
    const metrics = createMetrics()
    const { client } = await createTemporalClient({
      config: createTestTemporalConfig({ tracingInterceptorsEnabled: true }),
      tracingEnabled: true,
      workflowService: createClient(WorkflowService, transport),
      metrics: metrics.registry,
      metricsExporter: metrics.exporter,
      logger: createLogger().logger,
    })
    try {
      await client.describeNamespace()
      await expect(client.describeNamespace('absent')).rejects.toThrow()
      expect(traceHeaders).toHaveLength(2)
      expect(traceHeaders.every(Boolean)).toBe(true)
      expect(metrics.counters.get('temporal_client_interceptor_rpc_total')).toBe(2)
      expect(metrics.counters.get('temporal_client_interceptor_operation_total')).toBe(2)
      expect(metrics.counters.get('temporal_client_interceptor_rpc_errors_total')).toBe(1)
      expect(metrics.counters.get('temporal_client_interceptor_operation_errors_total')).toBe(1)
      expect(spans.map(span => [span.name, span.status?.code])).toEqual([
        ['temporal.client.namespace.describe', SpanStatusCode.OK],
        ['temporal.client.namespace.describe', SpanStatusCode.ERROR],
      ])
    } finally {
      await client.shutdown()
      await provider.shutdown()
    }
  })

  test('keeps incompatible OTEL meter providers isolated', () => {
    sharedMetrics.setGlobalMeterProvider(new SharedMeterProvider())
    temporalMetrics.setGlobalMeterProvider(new TemporalMeterProvider())

    const gauge = sharedMetrics.getMeter('shared-meter').createGauge('shared_gauge')

    expect(() => gauge.set(1)).not.toThrow()
  })
})
