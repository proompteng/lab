import { describe, expect, test } from 'bun:test'
import { Deferred, Effect, Fiber, Layer, Logger, References, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import type { FeatureFlagsRuntimeConfig } from '../config/model'
import { provideTestLayer } from '../effect-test-support'
import {
  BAYN_FEATURE_FLAG_CATALOG,
  BaynFeatureFlagsLive,
  BaynFeatureFlagsSchema,
  BaynFeatureFlagsService,
  BaynFeatureFlagsStatic,
  defaultBaynFeatureFlags,
  hasEnabledBaynFeatureFlag,
  makeBaynFeatureFlagsService,
  readBaynFeatureFlagsSnapshot,
  resolveBaynFeatureFlagsOverride,
  type BaynFeatureFlagKey,
  type BaynFeatureFlags,
  type FliptFetch,
} from './index'

interface CapturedWarning {
  readonly message: unknown
  readonly annotations: Record<string, unknown>
}

const FLAG_KEY: BaynFeatureFlagKey = 'bayn_xenon_triple_risk_enabled'

const makeWarningCapture = () => {
  const warnings: CapturedWarning[] = []
  const logger = Logger.make(({ fiber, logLevel, message }) => {
    if (logLevel === 'Warn') {
      warnings.push({
        message,
        annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
      })
    }
  })
  return {
    warnings,
    layer: Logger.layer([logger]),
  }
}

const enabledConfig = (overrides: Partial<FeatureFlagsRuntimeConfig> = {}): FeatureFlagsRuntimeConfig => ({
  enabled: true,
  url: 'http://feature-flags.feature-flags.svc.cluster.local:8013',
  timeoutMs: 500,
  namespaceKey: 'default',
  entityId: 'bayn',
  cacheTtlMs: 15_000,
  ...overrides,
})

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

describe('Bayn feature flags client and service', () => {
  test('disabled config returns defaultBaynFeatureFlags without calling transport or logging warnings', async () => {
    let calls = 0
    const transport: FliptFetch = async () => {
      calls += 1
      return jsonResponse({ enabled: true, flagKey: FLAG_KEY })
    }
    const capture = makeWarningCapture()

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeBaynFeatureFlagsService(enabledConfig({ enabled: false }), transport)
        const snapshot = yield* client.snapshot
        const single = yield* client.evaluateBoolean(FLAG_KEY)
        return { snapshot, single }
      }).pipe(Effect.provide(capture.layer)),
    )

    expect(calls).toBe(0)
    expect(result.snapshot).toEqual(defaultBaynFeatureFlags)
    expect(result.single).toBe(false)
    expect(hasEnabledBaynFeatureFlag(result.snapshot)).toBe(false)
    expect(capture.warnings).toEqual([])
  })

  test('enabled config with unset URL fails closed to false and logs structured fallback warnings', async () => {
    let calls = 0
    const transport: FliptFetch = async () => {
      calls += 1
      return jsonResponse({ enabled: true, flagKey: FLAG_KEY })
    }
    const capture = makeWarningCapture()

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeBaynFeatureFlagsService(enabledConfig({ url: undefined }), transport)
        return yield* client.evaluateBoolean(FLAG_KEY)
      }).pipe(Effect.provide(capture.layer)),
    )

    expect(calls).toBe(0)
    expect(result).toBe(false)
    expect(capture.warnings).toHaveLength(1)
    expect(capture.warnings[0]?.annotations).toMatchObject({
      event: 'bayn.feature-flags.evaluate-fallback',
      flagKey: FLAG_KEY,
      reason: 'unset-url',
      namespaceKey: 'default',
      entityId: 'bayn',
    })
  })

  test('evaluates bayn_xenon_triple_risk_enabled via POST /evaluate/v1/boolean with exact Flipt v2.14.3 contract', async () => {
    const requests: Array<{
      readonly url: string
      readonly method: string | undefined
      readonly headers: Record<string, string>
      readonly body: unknown
    }> = []

    const responses = [
      {
        enabled: true,
        reason: 'DEFAULT_EVALUATION_REASON',
        requestId: '6b839aac-2b51-44f6-88da-45f289abd1fa',
        requestDurationMillis: 0.311181,
        timestamp: '2026-12-29T17:21:48.974789607Z',
        flagKey: FLAG_KEY,
        segmentKeys: [],
      },
      {
        enabled: false,
        reason: 'FLAG_DISABLED_EVALUATION_REASON',
        requestId: 'd5266fee-d482-4ae8-bdee-11a10ee3abcb',
        requestDurationMillis: 0.094401,
        timestamp: '2026-12-29T17:22:02.733469615Z',
        flagKey: FLAG_KEY,
        segmentKeys: [],
      },
    ]

    let idx = 0
    const transport: FliptFetch = async (input, init) => {
      const parsedBody: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
      const headerEntries =
        init.headers instanceof Headers
          ? Object.fromEntries(init.headers.entries())
          : Array.isArray(init.headers)
            ? Object.fromEntries(init.headers)
            : { ...init.headers }
      requests.push({
        url: input,
        method: init.method,
        headers: headerEntries,
        body: parsedBody,
      })
      const payload = responses[idx]
      idx += 1
      return jsonResponse(payload)
    }

    const capture = makeWarningCapture()
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeBaynFeatureFlagsService(
          enabledConfig({
            url: 'http://feature-flags.feature-flags.svc.cluster.local:8013/',
            namespaceKey: 'default',
            entityId: 'bayn-execution-controller',
            cacheTtlMs: 0,
          }),
          transport,
        )
        const onSnapshot = yield* client.snapshot
        const offSnapshot = yield* client.snapshot
        return { onSnapshot, offSnapshot }
      }).pipe(Effect.provide(capture.layer)),
    )

    expect(requests).toHaveLength(2)
    expect(capture.warnings).toEqual([])
    expect(Schema.is(BaynFeatureFlagsSchema)(result.onSnapshot)).toBe(true)
    expect(result.onSnapshot).toEqual({ xenonTripleRisk: true })
    expect(hasEnabledBaynFeatureFlag(result.onSnapshot)).toBe(true)
    expect(result.offSnapshot).toEqual({ xenonTripleRisk: false })
    expect(hasEnabledBaynFeatureFlag(result.offSnapshot)).toBe(false)

    for (const req of requests) {
      expect(req.url).toBe('http://feature-flags.feature-flags.svc.cluster.local:8013/evaluate/v1/boolean')
      expect(req.method).toBe('POST')
      expect(req.headers['content-type']).toBe('application/json')
      expect(req.headers['accept']).toBe('application/json')
      expect(req.body).toEqual({
        namespaceKey: 'default',
        flagKey: FLAG_KEY,
        entityId: 'bayn-execution-controller',
        context: {},
      })
    }
  })

  test.each([
    [
      'http-404-not-found',
      () =>
        new Response(
          JSON.stringify({ code: 5, message: 'flag "default/bayn_xenon_triple_risk_enabled" not found', details: [] }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        ),
      'http-status',
      404,
    ],
    ['http-503', () => new Response('service unavailable', { status: 503 }), 'http-status', 503],
    [
      'network-error',
      () => {
        throw new TypeError('connect ECONNREFUSED')
      },
      'network-error',
      undefined,
    ],
    ['invalid-json', () => new Response('<html>502 Bad Gateway</html>', { status: 200 }), 'invalid-payload', undefined],
    [
      'non-boolean-enabled',
      () => jsonResponse({ enabled: 'yes', flagKey: FLAG_KEY }, 200),
      'invalid-payload',
      undefined,
    ],
    ['missing-enabled', () => jsonResponse({ flagKey: FLAG_KEY }, 200), 'invalid-payload', undefined],
    [
      'mismatched-flagKey',
      () => jsonResponse({ enabled: true, flagKey: 'other_flag' }, 200),
      'invalid-payload',
      undefined,
    ],
    [
      'abort-error',
      () => {
        throw new DOMException('The operation was aborted', 'AbortError')
      },
      'abort',
      undefined,
    ],
  ] as const)(
    'fails closed to false with structured warning on %s',
    async (_label, responder, expectedReason, expectedStatus) => {
      const capture = makeWarningCapture()
      const transport: FliptFetch = async () => responder()

      const snapshot = await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* makeBaynFeatureFlagsService(enabledConfig({ cacheTtlMs: 0 }), transport)
          return yield* client.snapshot
        }).pipe(Effect.provide(capture.layer)),
      )

      expect(snapshot).toEqual({ xenonTripleRisk: false })
      expect(capture.warnings).toHaveLength(1)
      expect(capture.warnings[0]?.annotations).toMatchObject({
        event: 'bayn.feature-flags.evaluate-fallback',
        flagKey: FLAG_KEY,
        reason: expectedReason,
        namespaceKey: 'default',
        entityId: 'bayn',
        ...(expectedStatus === undefined ? {} : { httpStatus: expectedStatus }),
      })
    },
  )

  test('timeout aborts transport signal, logs timeout fallback, and fails closed to false', async () => {
    const capture = makeWarningCapture()
    let aborted = false

    const transport: FliptFetch = async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          aborted = true
          reject(new DOMException('aborted', 'AbortError'))
        })
      })

    const snapshot = await Effect.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          const client = yield* makeBaynFeatureFlagsService(enabledConfig({ timeoutMs: 250 }), transport)
          const fiber = yield* Effect.forkChild(client.snapshot)
          yield* TestClock.adjust(250)
          return yield* Fiber.join(fiber)
        }),
        Layer.merge(TestClock.layer(), capture.layer),
      ),
    )

    expect(aborted).toBe(true)
    expect(snapshot).toEqual({ xenonTripleRisk: false })
    expect(capture.warnings).toHaveLength(1)
    expect(capture.warnings[0]?.annotations).toMatchObject({
      event: 'bayn.feature-flags.evaluate-fallback',
      flagKey: FLAG_KEY,
      reason: 'timeout',
    })
  })

  test('single-flight bounded cache shares one in-flight request across concurrent callers and refreshes after TTL', async () => {
    let calls = 0
    let remoteEnabled = true
    const gate = await Effect.runPromise(Deferred.make<void>())
    const started = await Effect.runPromise(Deferred.make<void>())

    const transport: FliptFetch = async () => {
      calls += 1
      if (calls === 1) {
        await Effect.runPromise(Deferred.succeed(started, undefined))
        await Effect.runPromise(Deferred.await(gate))
      }
      return jsonResponse({ enabled: remoteEnabled, flagKey: FLAG_KEY, reason: 'DEFAULT_EVALUATION_REASON' })
    }

    const result = await Effect.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          yield* TestClock.setTime(1_000_000)
          const client = yield* makeBaynFeatureFlagsService(enabledConfig({ cacheTtlMs: 15_000 }), transport)

          const f1 = yield* Effect.forkChild(client.snapshot)
          const f2 = yield* Effect.forkChild(client.snapshot)
          const f3 = yield* Effect.forkChild(client.evaluateBoolean(FLAG_KEY))

          yield* Deferred.await(started)
          yield* Effect.yieldNow
          expect(calls).toBe(1)

          yield* Deferred.succeed(gate, undefined)
          const [s1, s2, b3] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2), Fiber.join(f3)])
          expect(calls).toBe(1)

          remoteEnabled = false
          yield* TestClock.adjust(14_999)
          const cached = yield* client.snapshot
          expect(calls).toBe(1)

          yield* TestClock.adjust(1)
          const refreshed = yield* client.snapshot
          expect(calls).toBe(2)

          return { s1, s2, b3, cached, refreshed }
        }),
        TestClock.layer(),
      ),
    )

    expect(result.s1).toEqual({ xenonTripleRisk: true })
    expect(result.s2).toEqual({ xenonTripleRisk: true })
    expect(result.b3).toBe(true)
    expect(result.cached).toEqual({ xenonTripleRisk: true })
    expect(result.refreshed).toEqual({ xenonTripleRisk: false })
  })

  test('BaynFeatureFlagsStatic, BaynFeatureFlagsLive, and readBaynFeatureFlagsSnapshot integrate cleanly via Effect Context', async () => {
    expect(BAYN_FEATURE_FLAG_CATALOG).toHaveLength(1)
    const absent = await Effect.runPromise(readBaynFeatureFlagsSnapshot)
    expect(absent).toEqual(defaultBaynFeatureFlags)

    const overrides: Partial<BaynFeatureFlags> = { xenonTripleRisk: true }
    const staticResult = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* BaynFeatureFlagsService
        const snapshot = yield* readBaynFeatureFlagsSnapshot
        const flagValue = yield* service.evaluateBoolean(FLAG_KEY)
        return { snapshot, flagValue }
      }).pipe(Effect.provide(BaynFeatureFlagsStatic(overrides))),
    )

    expect(staticResult.snapshot).toEqual(resolveBaynFeatureFlagsOverride(overrides))
    expect(staticResult.flagValue).toBe(true)

    const liveTrue = await Effect.runPromise(
      readBaynFeatureFlagsSnapshot.pipe(
        Effect.provide(
          BaynFeatureFlagsLive(enabledConfig(), async () =>
            jsonResponse({ enabled: true, flagKey: FLAG_KEY, reason: 'DEFAULT_EVALUATION_REASON' }),
          ),
        ),
      ),
    )

    const liveFalse = await Effect.runPromise(
      readBaynFeatureFlagsSnapshot.pipe(
        Effect.provide(
          BaynFeatureFlagsLive(enabledConfig(), async () =>
            jsonResponse({ enabled: false, flagKey: FLAG_KEY, reason: 'FLAG_DISABLED_EVALUATION_REASON' }),
          ),
        ),
      ),
    )

    const unavailableCapture = makeWarningCapture()
    const liveUnavailableStatus = await Effect.runPromise(
      readBaynFeatureFlagsSnapshot.pipe(
        Effect.provide(
          BaynFeatureFlagsLive(enabledConfig(), async () => new Response('service unavailable', { status: 503 })),
        ),
        Effect.provide(unavailableCapture.layer),
      ),
    )
    const liveUnavailableNetwork = await Effect.runPromise(
      readBaynFeatureFlagsSnapshot.pipe(
        Effect.provide(
          BaynFeatureFlagsLive(enabledConfig(), async () => {
            throw new TypeError('connect ECONNREFUSED')
          }),
        ),
        Effect.provide(unavailableCapture.layer),
      ),
    )

    expect(liveTrue).toEqual({ xenonTripleRisk: true })
    expect(liveFalse).toEqual({ xenonTripleRisk: false })
    expect(liveUnavailableStatus).toEqual({ xenonTripleRisk: false })
    expect(liveUnavailableNetwork).toEqual({ xenonTripleRisk: false })
    expect(unavailableCapture.warnings).toHaveLength(2)
    expect(unavailableCapture.warnings[0]?.annotations).toMatchObject({
      event: 'bayn.feature-flags.evaluate-fallback',
      flagKey: FLAG_KEY,
      reason: 'http-status',
      httpStatus: 503,
    })
    expect(unavailableCapture.warnings[1]?.annotations).toMatchObject({
      event: 'bayn.feature-flags.evaluate-fallback',
      flagKey: FLAG_KEY,
      reason: 'network-error',
    })
  })
})
