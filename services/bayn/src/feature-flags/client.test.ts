import { describe, expect, test } from 'bun:test'
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Logger, References, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import type { FeatureFlagsRuntimeConfig } from '../config/model'
import { provideTestLayer } from '../effect-test-support'
import {
  BAYN_FEATURE_FLAG_CATALOG,
  BAYN_XENON_OBSERVED_RANKING_FLAG_KEY,
  BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
  BaynFeatureFlagsLive,
  BaynFeatureFlagsSchema,
  BaynFeatureFlagsService,
  BaynFeatureFlagsStatic,
  baynFeatureFlagsFromEvaluations,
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

const TRIPLE_RISK_FLAG: BaynFeatureFlagKey = BAYN_XENON_TRIPLE_RISK_FLAG_KEY
const OBSERVED_RANKING_FLAG: BaynFeatureFlagKey = BAYN_XENON_OBSERVED_RANKING_FLAG_KEY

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
  test('a defective flag provider disables all switches and emits a warning without the cause', async () => {
    const capture = makeWarningCapture()
    const snapshot = await Effect.runPromise(
      readBaynFeatureFlagsSnapshot.pipe(
        Effect.provideService(BaynFeatureFlagsService, {
          snapshot: Effect.die('unexpected provider detail'),
          evaluateBoolean: () => Effect.succeed(true),
        }),
        Effect.provide(capture.layer),
      ),
    )
    expect(snapshot).toEqual(defaultBaynFeatureFlags)
    expect(capture.warnings).toHaveLength(1)
    expect(capture.warnings[0]?.annotations['event']).toBe('bayn.feature-flags.snapshot-fallback')
    expect(JSON.stringify(capture.warnings)).not.toContain('unexpected provider detail')
  })

  test('interrupting the provider cancels the decision without evaluating the default strategy', async () => {
    const exit = await Effect.runPromiseExit(
      readBaynFeatureFlagsSnapshot.pipe(
        Effect.provideService(BaynFeatureFlagsService, {
          snapshot: Effect.interrupt,
          evaluateBoolean: () => Effect.succeed(true),
        }),
      ),
    )
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
  })

  test('disabled config returns defaultBaynFeatureFlags (both false) without calling transport or logging warnings', async () => {
    let calls = 0
    const transport: FliptFetch = async () => {
      calls += 1
      return jsonResponse({ enabled: true, flagKey: TRIPLE_RISK_FLAG })
    }
    const capture = makeWarningCapture()

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeBaynFeatureFlagsService(enabledConfig({ enabled: false }), transport)
        const snapshot = yield* client.snapshot
        const triple = yield* client.evaluateBoolean(TRIPLE_RISK_FLAG)
        const ranking = yield* client.evaluateBoolean(OBSERVED_RANKING_FLAG)
        return { snapshot, triple, ranking }
      }).pipe(Effect.provide(capture.layer)),
    )

    expect(calls).toBe(0)
    expect(result.snapshot).toEqual(defaultBaynFeatureFlags)
    expect(Object.keys(result.snapshot)).toHaveLength(2)
    expect(result.triple).toBe(false)
    expect(result.ranking).toBe(false)
    expect(hasEnabledBaynFeatureFlag(result.snapshot)).toBe(false)
    expect(capture.warnings).toEqual([])
  })

  test('enabled config with unset URL fails closed to false for both flags and logs structured fallback warnings', async () => {
    let calls = 0
    const transport: FliptFetch = async () => {
      calls += 1
      return jsonResponse({ enabled: true })
    }
    const capture = makeWarningCapture()

    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeBaynFeatureFlagsService(enabledConfig({ url: undefined }), transport)
        return yield* client.snapshot
      }).pipe(Effect.provide(capture.layer)),
    )

    expect(calls).toBe(0)
    expect(snapshot).toEqual(defaultBaynFeatureFlags)
    expect(capture.warnings).toHaveLength(2)
    const warnedKeys = new Set(capture.warnings.map((w) => String(w.annotations['flagKey'])))
    expect(warnedKeys).toEqual(new Set([TRIPLE_RISK_FLAG, OBSERVED_RANKING_FLAG]))
    for (const warning of capture.warnings) {
      expect(warning.annotations).toMatchObject({
        event: 'bayn.feature-flags.evaluate-fallback',
        reason: 'unset-url',
        namespaceKey: 'default',
        entityId: 'bayn',
      })
    }
  })

  test('evaluates both flags via POST /evaluate/v1/boolean with exact Flipt v2.14.3 contract and accepts extra metadata fields', async () => {
    const requests: Array<{
      readonly url: string
      readonly method: string | undefined
      readonly headers: Record<string, string>
      readonly body: unknown
    }> = []

    const expectedByKey = new Map<BaynFeatureFlagKey, boolean>([
      [TRIPLE_RISK_FLAG, true],
      [OBSERVED_RANKING_FLAG, false],
    ])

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
      const flagKey =
        typeof parsedBody === 'object' && parsedBody !== null && 'flagKey' in parsedBody
          ? (parsedBody.flagKey as BaynFeatureFlagKey)
          : undefined
      const enabled = flagKey !== undefined ? (expectedByKey.get(flagKey) ?? false) : false
      return jsonResponse({
        enabled,
        reason: enabled ? 'DEFAULT_EVALUATION_REASON' : 'FLAG_DISABLED_EVALUATION_REASON',
        requestId: '6b839aac-2b51-44f6-88da-45f289abd1fa',
        requestDurationMillis: 0.311181,
        timestamp: '2026-12-29T17:21:48.974789607Z',
        flagKey,
        segmentKeys: [],
      })
    }

    const capture = makeWarningCapture()
    const snapshot = await Effect.runPromise(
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
        return yield* client.snapshot
      }).pipe(Effect.provide(capture.layer)),
    )

    expect(requests).toHaveLength(2)
    expect(capture.warnings).toEqual([])
    expect(Schema.is(BaynFeatureFlagsSchema)(snapshot)).toBe(true)
    expect(hasEnabledBaynFeatureFlag(snapshot)).toBe(true)

    const seenKeys = new Set<string>()
    for (const req of requests) {
      expect(req.url).toBe('http://feature-flags.feature-flags.svc.cluster.local:8013/evaluate/v1/boolean')
      expect(req.method).toBe('POST')
      expect(req.headers['content-type']).toBe('application/json')
      expect(req.headers['accept']).toBe('application/json')
      expect(req.body).toEqual({
        namespaceKey: 'default',
        flagKey: expect.any(String),
        entityId: 'bayn-execution-controller',
        context: {},
      })
      seenKeys.add((req.body as { readonly flagKey: string }).flagKey)
    }

    expect(seenKeys).toEqual(new Set(BAYN_FEATURE_FLAG_CATALOG.map((entry) => entry.flagKey)))
    expect(snapshot).toEqual({ xenonTripleRisk: true, xenonObservedRanking: false })
  })

  test('returns healthy explicit mixed settings independently across all four boolean combinations', async () => {
    const combinations: ReadonlyArray<readonly [boolean, boolean]> = [
      [false, false],
      [true, false],
      [false, true],
      [true, true],
    ]
    for (const [tripleEnabled, rankingEnabled] of combinations) {
      const capture = makeWarningCapture()
      const transport: FliptFetch = async (_input, init) => {
        const parsed = JSON.parse(String(init.body)) as { readonly flagKey: BaynFeatureFlagKey }
        const enabled = parsed.flagKey === TRIPLE_RISK_FLAG ? tripleEnabled : rankingEnabled
        return jsonResponse({
          enabled,
          flagKey: parsed.flagKey,
          reason: enabled ? 'DEFAULT_EVALUATION_REASON' : 'FLAG_DISABLED_EVALUATION_REASON',
        })
      }

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* makeBaynFeatureFlagsService(enabledConfig({ cacheTtlMs: 0 }), transport)
          const snapshot = yield* client.snapshot
          const triple = yield* client.evaluateBoolean(TRIPLE_RISK_FLAG)
          const ranking = yield* client.evaluateBoolean(OBSERVED_RANKING_FLAG)
          return { snapshot, triple, ranking }
        }).pipe(Effect.provide(capture.layer)),
      )

      const label = `triple=${tripleEnabled},ranking=${rankingEnabled}`
      expect(result.snapshot, label).toEqual({
        xenonTripleRisk: tripleEnabled,
        xenonObservedRanking: rankingEnabled,
      })
      expect(result.triple, label).toBe(tripleEnabled)
      expect(result.ranking, label).toBe(rankingEnabled)
      expect(capture.warnings, label).toEqual([])
    }
  })

  test('fails the entire two-key snapshot closed to defaults across all 8 failure modes for either key', async () => {
    const failureCases: ReadonlyArray<{
      readonly label: string
      readonly responder: () => Response
      readonly expectedReason: string
      readonly expectedStatus?: number
    }> = [
      {
        label: 'http-404',
        responder: () =>
          new Response(JSON.stringify({ code: 5, message: 'flag not found', details: [] }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
        expectedReason: 'http-status',
        expectedStatus: 404,
      },
      {
        label: 'http-503',
        responder: () => new Response('service unavailable', { status: 503 }),
        expectedReason: 'http-status',
        expectedStatus: 503,
      },
      {
        label: 'network-error',
        responder: () => {
          throw new TypeError('connect ECONNREFUSED')
        },
        expectedReason: 'network-error',
      },
      {
        label: 'invalid-json',
        responder: () => new Response('<html>502 Bad Gateway</html>', { status: 200 }),
        expectedReason: 'invalid-payload',
      },
      {
        label: 'non-boolean-enabled',
        responder: () => jsonResponse({ enabled: 'yes', flagKey: TRIPLE_RISK_FLAG }, 200),
        expectedReason: 'invalid-payload',
      },
      {
        label: 'missing-enabled',
        responder: () => jsonResponse({ flagKey: TRIPLE_RISK_FLAG }, 200),
        expectedReason: 'invalid-payload',
      },
      {
        label: 'mismatched-flag-key',
        responder: () => jsonResponse({ enabled: true, flagKey: 'other_flag' }, 200),
        expectedReason: 'invalid-payload',
      },
      {
        label: 'abort',
        responder: () => {
          throw new DOMException('The operation was aborted', 'AbortError')
        },
        expectedReason: 'abort',
      },
    ]

    for (const failingFlag of [TRIPLE_RISK_FLAG, OBSERVED_RANKING_FLAG] as const) {
      for (const failure of failureCases) {
        const capture = makeWarningCapture()
        const requestedKeys: string[] = []
        const transport: FliptFetch = async (_input, init) => {
          const parsed = JSON.parse(String(init.body)) as { readonly flagKey: BaynFeatureFlagKey }
          requestedKeys.push(parsed.flagKey)
          if (parsed.flagKey === failingFlag) {
            return failure.responder()
          }
          return jsonResponse({ enabled: true, flagKey: parsed.flagKey, reason: 'DEFAULT_EVALUATION_REASON' }, 200)
        }

        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const client = yield* makeBaynFeatureFlagsService(enabledConfig({ cacheTtlMs: 0 }), transport)
            const snapshot = yield* client.snapshot
            const triple = yield* client.evaluateBoolean(TRIPLE_RISK_FLAG)
            return { snapshot, triple }
          }).pipe(Effect.provide(capture.layer)),
        )

        const label = `${failingFlag}:${failure.label}`
        expect(new Set(requestedKeys.slice(0, 2)), label).toEqual(new Set([TRIPLE_RISK_FLAG, OBSERVED_RANKING_FLAG]))
        expect(result.snapshot, label).toEqual(defaultBaynFeatureFlags)
        expect(result.triple, label).toBe(false)
        expect(capture.warnings, label).toHaveLength(2)
        expect(capture.warnings[0]?.annotations).toMatchObject({
          event: 'bayn.feature-flags.evaluate-fallback',
          flagKey: failingFlag,
          reason: failure.expectedReason,
          namespaceKey: 'default',
          entityId: 'bayn',
          ...(failure.expectedStatus === undefined ? {} : { httpStatus: failure.expectedStatus }),
        })
      }
    }
  })

  test('a single-key timeout fails the entire two-key snapshot closed without enabling the healthy key', async () => {
    const capture = makeWarningCapture()
    const transport: FliptFetch = async (_input, init) => {
      const parsed = JSON.parse(String(init.body)) as { readonly flagKey: BaynFeatureFlagKey }
      if (parsed.flagKey === TRIPLE_RISK_FLAG) {
        return jsonResponse({ enabled: true, flagKey: parsed.flagKey, reason: 'DEFAULT_EVALUATION_REASON' }, 200)
      }
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'))
        })
      })
    }

    const snapshot = await Effect.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          const client = yield* makeBaynFeatureFlagsService(enabledConfig({ timeoutMs: 250, cacheTtlMs: 0 }), transport)
          const fiber = yield* Effect.forkChild(client.snapshot)
          yield* TestClock.adjust(250)
          return yield* Fiber.join(fiber)
        }),
        Layer.merge(TestClock.layer(), capture.layer),
      ),
    )

    expect(snapshot).toEqual(defaultBaynFeatureFlags)
    expect(capture.warnings).toHaveLength(1)
    expect(capture.warnings[0]?.annotations).toMatchObject({
      event: 'bayn.feature-flags.evaluate-fallback',
      flagKey: OBSERVED_RANKING_FLAG,
      reason: 'timeout',
    })
  })

  test('when both flags are absent (HTTP 404), performs one parallel wave, fails closed, and caches for cacheTtlMs', async () => {
    let calls = 0
    let inFlight = 0
    let maxInFlight = 0
    const allStarted = await Effect.runPromise(Deferred.make<void>())
    const release = await Effect.runPromise(Deferred.make<void>())
    const capture = makeWarningCapture()

    const transport: FliptFetch = async (_input, init) => {
      const parsed = JSON.parse(String(init.body)) as { readonly flagKey: string }
      calls += 1
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      if (calls === 2) {
        await Effect.runPromise(Deferred.succeed(allStarted, undefined))
      }
      if (calls <= 2) {
        await Effect.runPromise(Deferred.await(release))
      }
      inFlight -= 1
      return new Response(
        JSON.stringify({ code: 5, message: `flag "default/${parsed.flagKey}" not found`, details: [] }),
        { status: 404, headers: { 'content-type': 'application/json' } },
      )
    }

    const result = await Effect.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          yield* TestClock.setTime(2_000_000)
          const client = yield* makeBaynFeatureFlagsService(enabledConfig({ cacheTtlMs: 15_000 }), transport)
          const fiber = yield* Effect.forkChild(client.snapshot)

          yield* Deferred.await(allStarted)
          expect(calls).toBe(2)
          expect(maxInFlight).toBe(2)

          yield* Deferred.succeed(release, undefined)
          const first = yield* Fiber.join(fiber)
          expect(calls).toBe(2)

          yield* TestClock.adjust(14_999)
          const cachedSnapshot = yield* client.snapshot
          const cachedSingle = yield* client.evaluateBoolean(OBSERVED_RANKING_FLAG)
          expect(calls).toBe(2)

          yield* TestClock.adjust(1)
          const refreshed = yield* client.snapshot
          expect(calls).toBe(4)

          return { first, cachedSnapshot, cachedSingle, refreshed }
        }),
        Layer.merge(TestClock.layer(), capture.layer),
      ),
    )

    expect(result.first).toEqual(defaultBaynFeatureFlags)
    expect(result.cachedSnapshot).toEqual(defaultBaynFeatureFlags)
    expect(result.cachedSingle).toBe(false)
    expect(result.refreshed).toEqual(defaultBaynFeatureFlags)
    expect(capture.warnings).toHaveLength(4)
  })

  test('timeout bounds both concurrent flag requests to a single timeoutMs wave, aborts both, and fails closed', async () => {
    const capture = makeWarningCapture()
    let startedCount = 0
    let abortedCount = 0
    const allStarted = await Effect.runPromise(Deferred.make<void>())

    const transport: FliptFetch = async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        startedCount += 1
        if (startedCount === 2) {
          void Effect.runPromise(Deferred.succeed(allStarted, undefined))
        }
        init.signal?.addEventListener('abort', () => {
          abortedCount += 1
          reject(new DOMException('aborted', 'AbortError'))
        })
      })

    const snapshot = await Effect.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          const client = yield* makeBaynFeatureFlagsService(enabledConfig({ timeoutMs: 250 }), transport)
          const fiber = yield* Effect.forkChild(client.snapshot)
          yield* Deferred.await(allStarted)
          expect(startedCount).toBe(2)
          yield* TestClock.adjust(250)
          return yield* Fiber.join(fiber)
        }),
        Layer.merge(TestClock.layer(), capture.layer),
      ),
    )

    expect(abortedCount).toBe(2)
    expect(snapshot).toEqual(defaultBaynFeatureFlags)
    expect(capture.warnings).toHaveLength(2)
    for (const warning of capture.warnings) {
      expect(warning.annotations).toMatchObject({
        event: 'bayn.feature-flags.evaluate-fallback',
        reason: 'timeout',
      })
    }
  })

  test('single-flight bounded cache shares one wave of 2 requests across concurrent callers and refreshes after TTL', async () => {
    let calls = 0
    let remoteEnabled = true
    const gate = await Effect.runPromise(Deferred.make<void>())
    const started = await Effect.runPromise(Deferred.make<void>())

    const transport: FliptFetch = async (_input, init) => {
      const parsed = JSON.parse(String(init.body)) as { readonly flagKey: BaynFeatureFlagKey }
      calls += 1
      if (calls === 2) {
        await Effect.runPromise(Deferred.succeed(started, undefined))
      }
      if (calls <= 2) {
        await Effect.runPromise(Deferred.await(gate))
      }
      return jsonResponse({ enabled: remoteEnabled, flagKey: parsed.flagKey, reason: 'DEFAULT_EVALUATION_REASON' })
    }

    const result = await Effect.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          yield* TestClock.setTime(1_000_000)
          const client = yield* makeBaynFeatureFlagsService(enabledConfig({ cacheTtlMs: 15_000 }), transport)

          const f1 = yield* Effect.forkChild(client.snapshot)
          const f2 = yield* Effect.forkChild(client.snapshot)
          const f3 = yield* Effect.forkChild(client.evaluateBoolean(TRIPLE_RISK_FLAG))

          yield* Deferred.await(started)
          yield* Effect.yieldNow
          expect(calls).toBe(2)

          yield* Deferred.succeed(gate, undefined)
          const [s1, s2, b3] = yield* Effect.all([Fiber.join(f1), Fiber.join(f2), Fiber.join(f3)])
          expect(calls).toBe(2)

          remoteEnabled = false
          yield* TestClock.adjust(14_999)
          const cached = yield* client.snapshot
          expect(calls).toBe(2)

          yield* TestClock.adjust(1)
          const refreshed = yield* client.snapshot
          expect(calls).toBe(4)

          return { s1, s2, b3, cached, refreshed }
        }),
        TestClock.layer(),
      ),
    )

    const allTrue = baynFeatureFlagsFromEvaluations(
      new Map(BAYN_FEATURE_FLAG_CATALOG.map((entry) => [entry.flagKey, true] as const)),
    )
    expect(result.s1).toEqual(allTrue)
    expect(result.s2).toEqual(allTrue)
    expect(result.b3).toBe(true)
    expect(result.cached).toEqual(allTrue)
    expect(result.refreshed).toEqual(defaultBaynFeatureFlags)
  })

  test('BaynFeatureFlagsStatic, BaynFeatureFlagsLive, and readBaynFeatureFlagsSnapshot integrate cleanly via Effect Context', async () => {
    expect(BAYN_FEATURE_FLAG_CATALOG).toHaveLength(2)
    const absent = await Effect.runPromise(readBaynFeatureFlagsSnapshot)
    expect(absent).toEqual(defaultBaynFeatureFlags)

    const disabledOverride: Partial<BaynFeatureFlags> = { xenonTripleRisk: false }
    expect(resolveBaynFeatureFlagsOverride(disabledOverride)).toEqual(defaultBaynFeatureFlags)

    const overrides: Partial<BaynFeatureFlags> = { xenonTripleRisk: true, xenonObservedRanking: false }
    const staticResult = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* BaynFeatureFlagsService
        const snapshot = yield* readBaynFeatureFlagsSnapshot
        const triple = yield* service.evaluateBoolean(TRIPLE_RISK_FLAG)
        const ranking = yield* service.evaluateBoolean(OBSERVED_RANKING_FLAG)
        return { snapshot, triple, ranking }
      }).pipe(Effect.provide(BaynFeatureFlagsStatic(overrides))),
    )

    expect(staticResult.snapshot).toEqual(resolveBaynFeatureFlagsOverride(overrides))
    expect(staticResult.triple).toBe(true)
    expect(staticResult.ranking).toBe(false)

    const liveTrue = await Effect.runPromise(
      readBaynFeatureFlagsSnapshot.pipe(
        Effect.provide(
          BaynFeatureFlagsLive(enabledConfig(), async (_input, init) => {
            const parsed = JSON.parse(String(init.body)) as { readonly flagKey: BaynFeatureFlagKey }
            return jsonResponse({
              enabled: parsed.flagKey === TRIPLE_RISK_FLAG,
              flagKey: parsed.flagKey,
              reason: 'DEFAULT_EVALUATION_REASON',
            })
          }),
        ),
      ),
    )

    const liveFalse = await Effect.runPromise(
      readBaynFeatureFlagsSnapshot.pipe(
        Effect.provide(
          BaynFeatureFlagsLive(enabledConfig(), async (_input, init) => {
            const parsed = JSON.parse(String(init.body)) as { readonly flagKey: BaynFeatureFlagKey }
            return jsonResponse({
              enabled: false,
              flagKey: parsed.flagKey,
              reason: 'FLAG_DISABLED_EVALUATION_REASON',
            })
          }),
        ),
      ),
    )

    const unavailableCapture = makeWarningCapture()
    const liveUnavailableStatus = await Effect.runPromise(
      readBaynFeatureFlagsSnapshot.pipe(
        Effect.provide(
          Layer.merge(
            BaynFeatureFlagsLive(enabledConfig(), async () => new Response('service unavailable', { status: 503 })),
            unavailableCapture.layer,
          ),
        ),
      ),
    )
    const liveUnavailableNetwork = await Effect.runPromise(
      readBaynFeatureFlagsSnapshot.pipe(
        Effect.provide(
          Layer.merge(
            BaynFeatureFlagsLive(enabledConfig(), async () => {
              throw new TypeError('connect ECONNREFUSED')
            }),
            unavailableCapture.layer,
          ),
        ),
      ),
    )

    expect(liveTrue).toEqual(resolveBaynFeatureFlagsOverride(overrides))
    expect(liveFalse).toEqual(defaultBaynFeatureFlags)
    expect(liveUnavailableStatus).toEqual(defaultBaynFeatureFlags)
    expect(liveUnavailableNetwork).toEqual(defaultBaynFeatureFlags)
    expect(unavailableCapture.warnings).toHaveLength(4)
    const statusWarnings = unavailableCapture.warnings.slice(0, 2)
    const networkWarnings = unavailableCapture.warnings.slice(2)
    for (const warning of statusWarnings) {
      expect(warning.annotations).toMatchObject({
        event: 'bayn.feature-flags.evaluate-fallback',
        reason: 'http-status',
        httpStatus: 503,
      })
    }
    for (const warning of networkWarnings) {
      expect(warning.annotations).toMatchObject({
        event: 'bayn.feature-flags.evaluate-fallback',
        reason: 'network-error',
      })
    }
  })
})
