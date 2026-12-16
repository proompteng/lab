import { describe, expect, test } from 'bun:test'
import { createServer } from 'node:http'

import type { Request as RestateRequest } from '@restatedev/restate-sdk'
import { Effect, Option } from 'effect'

import {
  acquireRestateTelemetry,
  currentOpenTelemetryLogAnnotations,
  currentOpenTelemetryParentSpan,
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
    let resolveRequest: ((request: { readonly path: string; readonly body: Uint8Array }) => void) | undefined
    const received = new Promise<{ readonly path: string; readonly body: Uint8Array }>((resolve) => {
      resolveRequest = resolve
    })
    const server = createServer((request, response) => {
      const chunks: Uint8Array[] = []
      request.on('data', (chunk: Uint8Array) => chunks.push(chunk))
      request.on('end', () => {
        resolveRequest?.({ path: request.url ?? '', body: Buffer.concat(chunks) })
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
      expect(request.body.byteLength).toBeGreaterThan(0)
      expect(Buffer.from(request.body).includes(Buffer.from('bayn-execution-controller-test'))).toBe(true)
      expect(Buffer.from(request.body).includes(Buffer.from('attempt BaynExecutionController/tick'))).toBe(true)
      for (const attribute of [
        'k8s.pod.name',
        'bayn-execution-controller-test-0',
        'k8s.pod.uid',
        '30593454-a2df-4b21-a94b-f97d0b89305b',
      ]) {
        expect(Buffer.from(request.body).includes(Buffer.from(attribute)), attribute).toBe(true)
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
})
