import { createServer } from 'node:http'

import { expect, test } from 'bun:test'
import { ConfigProvider, Effect, Metric, Ref } from 'effect'
import { HttpServer } from 'effect/http'

import { ExecutionControllerOutcome } from './execution/controller-status'
import { HttpServerLive, renderPrometheusMetrics, serveHttp } from './http'
import { baynRuntimeLayer } from './index'
import { initialState } from './runtime-state'
import { config, provenance } from './testing/runtime-fixtures'
import { makeTelemetryRuntimeLayer, withObservedStage } from './telemetry'

test('the existing pull endpoint includes native histograms, source identity and a fresh scrape heartbeat', async () => {
  const metrics = await Effect.runPromise(
    Effect.gen(function* () {
      const state = yield* Ref.make(initialState({}))
      yield* serveHttp(config, state, provenance, config.build.verification)
      const server = yield* HttpServer.HttpServer
      const origin = HttpServer.formatAddress(server.address)
      yield* Effect.void.pipe(withObservedStage('bayn.postgres.commit', { dependency: 'postgresql' }))
      return yield* Effect.tryPromise(async () => {
        const response = await fetch(`${origin}/metrics`)
        expect(response.status).toBe(200)
        return response.text()
      })
    }).pipe(
      Effect.scoped,
      Effect.provide(HttpServerLive({ host: '127.0.0.1', port: 0 })),
      Effect.provide(makeTelemetryRuntimeLayer({ serviceName: 'bayn', serviceVersion: provenance.sourceRevision })),
      Effect.provideService(Metric.MetricRegistry, new Map()),
    ),
  )
  expect(metrics).toContain(`bayn_operation_metrics_expected{source_revision="${provenance.sourceRevision}"} 1`)
  expect(metrics).toContain('bayn_build_info{')
  expect(metrics).toMatch(/bayn_operation_duration_seconds_count\{[^\n]*stage="bayn.postgres.commit"[^\n]*\} 1/)
  expect(metrics).toMatch(/bayn_telemetry_heartbeat_timestamp_seconds\{[^\n]*service="bayn"/)
  expect(metrics).toContain(`source_revision="${provenance.sourceRevision}"`)
  expect(metrics.match(/# TYPE bayn_operation_duration_seconds histogram/g)).toHaveLength(1)
})

test('when OTLP metrics export is configured, /metrics keeps pull gauges without duplicating OTLP native metrics', async () => {
  const bodies: Buffer[] = []
  const collector = createServer((request, response) => {
    const chunks: Uint8Array[] = []
    request.on('data', (chunk: Uint8Array) => chunks.push(chunk))
    request.on('end', () => {
      expect(request.url).toBe('/otlp/v1/metrics')
      bodies.push(Buffer.concat(chunks))
      response.writeHead(200).end()
    })
  })
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve))
  const address = collector.address()
  if (address === null || typeof address === 'string') throw new Error('metrics test server did not bind TCP')
  try {
    const metrics = await Effect.runPromise(
      Effect.gen(function* () {
        const state = yield* Ref.make(initialState({}))
        yield* serveHttp(config, state, provenance, config.build.verification)
        const server = yield* HttpServer.HttpServer
        const origin = HttpServer.formatAddress(server.address)
        yield* Effect.void.pipe(withObservedStage('bayn.postgres.commit', { dependency: 'postgresql' }))
        return yield* Effect.tryPromise(async () => {
          const response = await fetch(`${origin}/metrics`)
          expect(response.status).toBe(200)
          return response.text()
        })
      }).pipe(
        Effect.scoped,
        Effect.provide(HttpServerLive({ host: '127.0.0.1', port: 0 })),
        Effect.provide(baynRuntimeLayer),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            BAYN_CODE_REVISION: provenance.sourceRevision,
            POD_NAMESPACE: 'bayn',
            HOSTNAME: 'bayn-api-test-0',
            OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `http://127.0.0.1:${address.port}/otlp/v1/metrics`,
          }),
        ),
        Effect.provideService(Metric.MetricRegistry, new Map()),
      ),
    )
    expect(metrics).toContain(`bayn_operation_metrics_expected{source_revision="${provenance.sourceRevision}"} 1`)
    expect(metrics).toContain('bayn_build_info{')
    expect(metrics).not.toContain('bayn_telemetry_heartbeat_timestamp_seconds')
    expect(metrics).not.toContain('bayn_operation_duration_seconds')
    expect(metrics).not.toContain('bayn_runtime_process_resident_memory_bytes')

    expect(bodies).toHaveLength(1)
    const exported = Buffer.concat(bodies)
    for (const field of [
      'bayn_telemetry_heartbeat_timestamp_seconds',
      'bayn_operation_duration_seconds',
      'bayn_runtime_process_resident_memory_bytes',
      'bayn-api-test-0',
      provenance.sourceRevision,
    ]) {
      expect(exported.includes(Buffer.from(field)), field).toBe(true)
    }
  } finally {
    await new Promise<void>((resolve, reject) =>
      collector.close((cause) => (cause === undefined ? resolve() : reject(cause))),
    )
  }
})

test.each(Object.values(ExecutionControllerOutcome))('exports one active controller outcome for %s', (lastOutcome) => {
  const metrics = renderPrometheusMetrics(
    {
      ...initialState({}),
      executionController: {
        configured: true,
        controllerKey: 'primary',
        planHash: 'f'.repeat(64),
        readAvailable: true,
        checkedAt: '2026-09-17T14:30:00.000Z',
        error: null,
        status: {
          schemaVersion: 1,
          controllerKey: 'primary',
          planHash: 'f'.repeat(64),
          active: true,
          epoch: 1,
          nextSequence: 2,
          lastSequence: 1,
          lastOutcome,
          lastReceiptHash: 'a'.repeat(64),
          completedAt: '2026-09-17T14:30:00.000Z',
        },
      },
    },
    config,
    provenance,
    config.build.verification,
  )
  const outcomes = metrics.split('\n').filter((line) => line.startsWith('bayn_execution_controller_last_outcome{'))
  expect(outcomes).toHaveLength(4)
  expect(outcomes.filter((line) => line.endsWith(' 1'))).toEqual([
    `bayn_execution_controller_last_outcome{outcome="${lastOutcome.toLowerCase()}"} 1`,
  ])
})
