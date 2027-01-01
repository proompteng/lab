import { describe, expect, test } from 'bun:test'
import { createServer } from 'node:http'
import { gunzipSync } from 'node:zlib'

import type { LogMetadata, LogSource, Request as RestateRequest, RestateLogLevel } from '@restatedev/restate-sdk'
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-node'
import { Effect, Option } from 'effect'

import {
  acquireRestateTelemetry,
  createRestateLoggerTransport,
  currentOpenTelemetryLogAnnotations,
  currentOpenTelemetryParentSpan,
  makeObservedSpanExporter,
} from './restate-telemetry'

const fakeRequest = {
  target: {
    service: 'BaynExecutionController',
    handler: 'tick',
    toString: () => 'BaynExecutionController/tick',
  },
  id: 'inv_test',
  headers: new Map(),
  attemptHeaders: new Map(),
  body: new Uint8Array(),
  extraArgs: [],
  signal: new AbortController().signal,
} as unknown as RestateRequest

describe('Bayn Restate telemetry', () => {
  test('is a no-op when no OTLP endpoint is configured', async () => {
    const telemetry = await Effect.runPromise(
      Effect.scoped(acquireRestateTelemetry({ serviceName: 'bayn-execution-controller' })),
    )

    expect(telemetry.hooks).toEqual([])
    expect(telemetry.traceHeaders()).toEqual({})
  })

  test('exports official Restate attempt spans and propagates their W3C context', async () => {
    let resolveRequest:
      | ((request: {
          readonly path: string
          readonly contentEncoding: string | undefined
          readonly body: Uint8Array
        }) => void)
      | undefined
    const received = new Promise<{
      readonly path: string
      readonly contentEncoding: string | undefined
      readonly body: Uint8Array
    }>((resolve) => {
      resolveRequest = resolve
    })
    const server = createServer((request, response) => {
      const chunks: Uint8Array[] = []
      request.on('data', (chunk: Uint8Array) => chunks.push(chunk))
      request.on('end', () => {
        resolveRequest?.({
          path: request.url ?? '',
          contentEncoding: request.headers['content-encoding'],
          body: Buffer.concat(chunks),
        })
        response.writeHead(200).end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('telemetry test server did not bind TCP')

    let traceparent: string | undefined
    let logAnnotations: Readonly<Record<string, string>> = {}
    let childTraceId: string | undefined
    let childParentId: string | undefined
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const telemetry = yield* acquireRestateTelemetry({
              serviceName: 'bayn-execution-controller-test',
              serviceVersion: 'test-version',
              namespace: 'bayn',
              podName: 'bayn-execution-controller-test-0',
              podUid: '30593454-a2df-4b21-a94b-f97d0b89305b',
              endpoint: `http://127.0.0.1:${address.port}/v1/traces`,
            })
            const provider = telemetry.hooks[0]
            if (provider === undefined) throw new Error('Restate tracing hook was not configured')
            const handler = provider({ request: fakeRequest }).interceptor?.handler
            if (handler === undefined) throw new Error('Restate tracing handler interceptor was not configured')
            const services = yield* Effect.context<never>()
            yield* Effect.promise(() =>
              handler(async () => {
                traceparent = telemetry.traceHeaders().traceparent
                logAnnotations = currentOpenTelemetryLogAnnotations()
                const parent = currentOpenTelemetryParentSpan()
                if (parent === undefined) throw new Error('Native Restate parent span was missing')
                await Effect.runPromiseWith(services)(
                  Effect.gen(function* () {
                    const span = yield* Effect.currentSpan.pipe(Effect.orDie)
                    childTraceId = span.traceId
                    childParentId = span.parent.pipe(Option.getOrUndefined)?.spanId
                  }).pipe(Effect.withSpan('research-child'), Effect.withParentSpan(parent)),
                )
              }),
            )
          }),
        ),
      )

      const request = await received
      expect(request.path).toBe('/v1/traces')
      expect(request.contentEncoding).toBe('gzip')
      expect(request.body.byteLength).toBeGreaterThan(0)
      const decodedBody = gunzipSync(request.body)
      expect(decodedBody.includes(Buffer.from('bayn-execution-controller-test'))).toBe(true)
      expect(decodedBody.includes(Buffer.from('attempt BaynExecutionController/tick'))).toBe(true)
      for (const attribute of [
        'k8s.pod.name',
        'bayn-execution-controller-test-0',
        'k8s.pod.uid',
        '30593454-a2df-4b21-a94b-f97d0b89305b',
      ]) {
        expect(decodedBody.includes(Buffer.from(attribute)), attribute).toBe(true)
      }
      expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
      if (traceparent === undefined) throw new Error('Restate trace context was not propagated')
      const [, traceId, spanId] = traceparent.split('-')
      expect(logAnnotations['trace_id']).toBe(traceId)
      expect(logAnnotations['span_id']).toBe(spanId)
      expect(childTraceId).toBe(traceId)
      expect(childParentId).toBe(spanId)
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((cause) => (cause === undefined ? resolve() : reject(cause))),
      )
    }
  })

  test('Restate logger transport emits structured JSON with trace context and suppresses per-invocation INFO chatter', () => {
    const emitted: Array<{ readonly level: string; readonly payload: Record<string, unknown> }> = []
    const transport = createRestateLoggerTransport('bayn-execution-controller', (level, line) => {
      emitted.push({ level, payload: JSON.parse(line) as Record<string, unknown> })
    })
    const ctx = {
      invocationId: 'inv_123',
      serviceName: 'BaynExecutionController',
      handlerName: 'marketChanged',
      key: 'key',
      invocationTarget: 'BaynExecutionController/key/marketChanged',
    } as NonNullable<LogMetadata['context']>
    const meta = (
      source: `${LogSource}`,
      level: `${RestateLogLevel}`,
      replaying: boolean,
      context?: LogMetadata['context'],
    ): LogMetadata => ({
      source: source as LogSource,
      level: level as RestateLogLevel,
      replaying,
      ...(context === undefined ? {} : { context }),
    })

    // Routine per-invocation SYSTEM/JOURNAL INFO logs are suppressed.
    transport(meta('SYSTEM', 'info', false, ctx), 'Starting invocation.')
    transport(meta('SYSTEM', 'info', false, ctx), 'Invocation completed successfully.')
    transport(meta('JOURNAL', 'debug', false, ctx), 'Journal entry')
    // Replay INFO logs are suppressed.
    transport(meta('USER', 'info', true, ctx), 'replayed')
    expect(emitted).toHaveLength(0)

    // Startup non-invocation INFO, WARN/ERROR, and non-replaying USER logs are emitted as JSON.
    transport(meta('SYSTEM', 'info', false), 'Validating requests')
    transport(meta('SYSTEM', 'warn', false, ctx), 'Transient failure:', new Error('connection reset'))
    transport(meta('USER', 'info', false, ctx), 'User note')

    expect(emitted).toHaveLength(3)
    expect(emitted[0]).toMatchObject({
      level: 'INFO',
      payload: {
        level: 'INFO',
        message: 'Validating requests',
        annotations: { service: 'bayn-execution-controller', restateSource: 'SYSTEM' },
      },
    })
    expect(emitted[1]).toMatchObject({
      level: 'WARN',
      payload: {
        level: 'WARN',
        message: 'Transient failure: Error: connection reset',
        annotations: {
          service: 'bayn-execution-controller',
          restateSource: 'SYSTEM',
          invocationId: 'inv_123',
        },
      },
    })
    expect(emitted[2]).toMatchObject({
      level: 'INFO',
      payload: {
        level: 'INFO',
        message: 'User note',
        annotations: { service: 'bayn-execution-controller', restateSource: 'USER', invocationId: 'inv_123' },
      },
    })
  })

  test('observed Restate span exporter logs structured warnings on failure and recovery on success', () => {
    const lines: Array<Record<string, unknown>> = []
    let nextCode: 0 | 1 = 1
    const delegate: SpanExporter = {
      export(_spans: ReadableSpan[], resultCallback) {
        resultCallback(nextCode === 0 ? { code: 0 } : { code: 1, error: new Error('ECONNREFUSED') })
      },
      shutdown: () => Promise.resolve(),
    }
    const observed = makeObservedSpanExporter(
      delegate,
      { serviceName: 'bayn-execution-controller', serviceVersion: 'rev123' },
      (line) => {
        lines.push(JSON.parse(line) as Record<string, unknown>)
      },
    )
    observed.export([], () => undefined)
    observed.export([], () => undefined)
    nextCode = 0
    observed.export([], () => undefined)
    observed.export([], () => undefined)

    expect(lines).toHaveLength(3)
    expect(lines[0]).toMatchObject({
      level: 'WARN',
      annotations: {
        stage: 'bayn.telemetry.export',
        signal: 'traces',
        serviceName: 'bayn-execution-controller',
        sourceRevision: 'rev123',
        consecutiveFailedAttempts: 1,
        detail: 'ECONNREFUSED',
      },
    })
    expect(lines[1]).toMatchObject({
      level: 'WARN',
      annotations: { consecutiveFailedAttempts: 2 },
    })
    expect(lines[2]).toMatchObject({
      level: 'INFO',
      annotations: {
        stage: 'bayn.telemetry.export',
        signal: 'traces',
        serviceName: 'bayn-execution-controller',
        failedAttempts: 2,
      },
    })
  })
})
