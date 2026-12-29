import { describe, expect, test } from 'bun:test'
import { Effect, Fiber, Layer, Logger, References, Schema } from 'effect'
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
      return jsonResponse({ enabled: true })
    }
    const capture = makeWarningCapture()

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeBaynFeatureFlagsService(enabledConfig({ enabled: false }), transport)
        const snapshot = yield* client.snapshot
        const single = yield* client.evaluateBoolean('bayn_xenon_winner_hold_extension_enabled')
        return { snapshot, single }
      }).pipe(Effect.provide(capture.layer)),
    )

    expect(calls).toBe(0)
    expect(result.snapshot).toEqual(defaultBaynFeatureFlags)
    expect(result.single).toBe(false)
    expect(capture.warnings).toEqual([])
  })

  test('enabled config with unset URL fails closed to false and logs structured fallback warnings', async () => {
    let calls = 0
    const transport: FliptFetch = async () => {
      calls += 1
      return jsonResponse({ enabled: true })
    }
    const capture = makeWarningCapture()

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeBaynFeatureFlagsService(enabledConfig({ url: undefined }), transport)
        return yield* client.evaluateBoolean('bayn_xenon_winner_hold_extension_enabled')
      }).pipe(Effect.provide(capture.layer)),
    )

    expect(calls).toBe(0)
    expect(result).toBe(false)
    expect(capture.warnings).toHaveLength(1)
    expect(capture.warnings[0]?.annotations).toMatchObject({
      event: 'bayn.feature-flags.evaluate-fallback',
      flagKey: 'bayn_xenon_winner_hold_extension_enabled',
      reason: 'unset-url',
    })
  })

  test('evaluates all 13 flags via POST /evaluate/v1/boolean with exact Flipt v2 wire contract and accepts extra metadata fields', async () => {
    const requests: Array<{
      readonly url: string
      readonly method: string | undefined
      readonly headers: Record<string, string>
      readonly body: unknown
    }> = []

    const expectedByKey = new Map<BaynFeatureFlagKey, boolean>(
      BAYN_FEATURE_FLAG_CATALOG.map((entry, index) => [entry.flagKey, index % 2 === 0]),
    )

    const transport: FliptFetch = async (input, init) => {
      const parsedBody: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
      const headerEntries =
        init.headers instanceof Headers
          ? Object.fromEntries(init.headers.entries())
          : Array.isArray(init.headers)
            ? Object.fromEntries(init.headers)
            : { ...(init.headers ?? {}) }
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
        flagKey,
        reason: 'MATCH_EVALUATION_REASON',
        requestId: 'req-flipt-v2-123',
        timestamp: '2026-12-29T10:00:00.000Z',
        requestDurationMillis: 0.42,
      })
    }

    const capture = makeWarningCapture()
    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeBaynFeatureFlagsService(
          enabledConfig({
            url: 'http://feature-flags.feature-flags.svc.cluster.local:8013/',
            namespaceKey: 'bayn-ns',
            entityId: 'bayn-exec-0',
          }),
          transport,
        )
        return yield* client.snapshot
      }).pipe(Effect.provide(capture.layer)),
    )

    expect(requests).toHaveLength(13)
    expect(capture.warnings).toEqual([])
    expect(Schema.is(BaynFeatureFlagsSchema)(snapshot)).toBe(true)

    const seenKeys = new Set<string>()
    for (const req of requests) {
      expect(req.url).toBe('http://feature-flags.feature-flags.svc.cluster.local:8013/evaluate/v1/boolean')
      expect(req.method).toBe('POST')
      expect(req.headers['content-type']).toBe('application/json')
      expect(req.headers['accept']).toBe('application/json')
      expect(req.body).toEqual({
        namespaceKey: 'bayn-ns',
        flagKey: expect.any(String),
        entityId: 'bayn-exec-0',
        context: {},
      })
      const flagKey = (req.body as { readonly flagKey: string }).flagKey
      seenKeys.add(flagKey)
    }

    expect(seenKeys.size).toBe(13)
    for (const entry of BAYN_FEATURE_FLAG_CATALOG) {
      const expected = expectedByKey.get(entry.flagKey)
      expect(expected).toBeDefined()
      if (expected !== undefined) {
        expect(snapshot[entry.field]).toBe(expected)
      }
    }
  })

  test('degrades per key independently without short-circuiting on 404, network error, invalid JSON, or malformed payload', async () => {
    const capture = makeWarningCapture()
    const [flag1, flag2, flag3, flag4, ...healthyFlags] = BAYN_FEATURE_FLAG_CATALOG

    const transport: FliptFetch = async (_input, init) => {
      const parsed = JSON.parse(String(init.body)) as { readonly flagKey: BaynFeatureFlagKey }
      if (parsed.flagKey === flag1.flagKey) {
        return new Response(JSON.stringify({ code: 5, message: 'flag not found' }), { status: 404 })
      }
      if (parsed.flagKey === flag2.flagKey) {
        throw new TypeError('connect ECONNREFUSED')
      }
      if (parsed.flagKey === flag3.flagKey) {
        return new Response('<html>502 Bad Gateway</html>', { status: 200 })
      }
      if (parsed.flagKey === flag4.flagKey) {
        return jsonResponse({ enabled: 'yes' }, 200)
      }
      return jsonResponse({ enabled: true, reason: 'DEFAULT_EVALUATION_REASON' }, 200)
    }

    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeBaynFeatureFlagsService(enabledConfig(), transport)
        return yield* client.snapshot
      }).pipe(Effect.provide(capture.layer)),
    )

    expect(snapshot[flag1.field]).toBe(false)
    expect(snapshot[flag2.field]).toBe(false)
    expect(snapshot[flag3.field]).toBe(false)
    expect(snapshot[flag4.field]).toBe(false)
    for (const healthy of healthyFlags) {
      expect(snapshot[healthy.field]).toBe(true)
    }

    const reasonsByKey = new Map(
      capture.warnings.map((entry) => [String(entry.annotations['flagKey']), String(entry.annotations['reason'])]),
    )
    expect(capture.warnings).toHaveLength(4)
    expect(reasonsByKey.get(flag1.flagKey)).toBe('http-status')
    expect(reasonsByKey.get(flag2.flagKey)).toBe('network-error')
    expect(reasonsByKey.get(flag3.flagKey)).toBe('invalid-payload')
    expect(reasonsByKey.get(flag4.flagKey)).toBe('invalid-payload')
    for (const warning of capture.warnings) {
      expect(warning.annotations['event']).toBe('bayn.feature-flags.evaluate-fallback')
    }
  })

  test('bounds concurrency to at most 4 in-flight requests when snapshotting all 13 keys', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const pending: Array<() => void> = []

    const transport: FliptFetch = async () => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise<void>((resolve) => {
        pending.push(() => {
          inFlight -= 1
          resolve()
        })
        queueMicrotask(() => {
          while (pending.length > 0) {
            pending.shift()?.()
          }
        })
      })
      return jsonResponse({ enabled: true })
    }

    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeBaynFeatureFlagsService(enabledConfig(), transport)
        return yield* client.snapshot
      }),
    )

    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(4)
    for (const entry of BAYN_FEATURE_FLAG_CATALOG) {
      expect(snapshot[entry.field]).toBe(true)
    }
  })

  test('timeout aborts transport signal, logs timeout fallback, and fails closed to false without failing other keys', async () => {
    const capture = makeWarningCapture()
    const stalledKey = BAYN_FEATURE_FLAG_CATALOG[0].flagKey
    let stalledAborted = false

    const transport: FliptFetch = async (_input, init) => {
      const parsed = JSON.parse(String(init.body)) as { readonly flagKey: BaynFeatureFlagKey }
      if (parsed.flagKey === stalledKey) {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            stalledAborted = true
            reject(new DOMException('aborted', 'AbortError'))
          })
        })
      }
      return jsonResponse({ enabled: true })
    }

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

    expect(stalledAborted).toBe(true)
    expect(snapshot[BAYN_FEATURE_FLAG_CATALOG[0].field]).toBe(false)
    for (const entry of BAYN_FEATURE_FLAG_CATALOG.slice(1)) {
      expect(snapshot[entry.field]).toBe(true)
    }
    expect(capture.warnings).toHaveLength(1)
    expect(capture.warnings[0]?.annotations).toMatchObject({
      event: 'bayn.feature-flags.evaluate-fallback',
      flagKey: stalledKey,
      reason: 'timeout',
    })
  })

  test('transport abort rejection fails closed to false with abort fallback reason', async () => {
    const capture = makeWarningCapture()
    const transport: FliptFetch = async () => {
      throw new DOMException('The operation was aborted', 'AbortError')
    }

    const value = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeBaynFeatureFlagsService(enabledConfig(), transport)
        return yield* client.evaluateBoolean('bayn_xenon_executable_profit_lock_enabled')
      }).pipe(Effect.provide(capture.layer)),
    )

    expect(value).toBe(false)
    expect(capture.warnings).toHaveLength(1)
    expect(capture.warnings[0]?.annotations).toMatchObject({
      event: 'bayn.feature-flags.evaluate-fallback',
      flagKey: 'bayn_xenon_executable_profit_lock_enabled',
      reason: 'abort',
    })
  })

  test('caches snapshot for cacheTtlMs and refreshes after TestClock.adjust crosses TTL', async () => {
    let calls = 0
    let remoteEnabled = false
    const transport: FliptFetch = async () => {
      calls += 1
      return jsonResponse({ enabled: remoteEnabled })
    }

    const result = await Effect.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          yield* TestClock.setTime(1_000_000)
          const client = yield* makeBaynFeatureFlagsService(enabledConfig({ cacheTtlMs: 15_000 }), transport)

          const first = yield* client.snapshot
          expect(calls).toBe(13)

          remoteEnabled = true
          yield* TestClock.adjust(14_999)
          const cached = yield* client.snapshot
          expect(calls).toBe(13)

          yield* TestClock.adjust(1)
          const refreshed = yield* client.snapshot
          expect(calls).toBe(26)

          return { first, cached, refreshed }
        }),
        TestClock.layer(),
      ),
    )

    expect(result.first.xenonWinnerHoldExtension).toBe(false)
    expect(result.cached.xenonWinnerHoldExtension).toBe(false)
    expect(result.refreshed.xenonWinnerHoldExtension).toBe(true)
  })

  test('disables snapshot caching when cacheTtlMs is 0', async () => {
    let calls = 0
    let remoteEnabled = false
    const transport: FliptFetch = async () => {
      calls += 1
      return jsonResponse({ enabled: remoteEnabled })
    }

    const result = await Effect.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          const client = yield* makeBaynFeatureFlagsService(enabledConfig({ cacheTtlMs: 0 }), transport)
          const first = yield* client.snapshot
          remoteEnabled = true
          const second = yield* client.snapshot
          return { first, second }
        }),
        TestClock.layer(),
      ),
    )

    expect(calls).toBe(26)
    expect(result.first.xenonV59ContextChartV2).toBe(false)
    expect(result.second.xenonV59ContextChartV2).toBe(true)
  })

  test('BaynFeatureFlagsStatic, BaynFeatureFlagsLive, and readBaynFeatureFlagsSnapshot integrate cleanly via Effect Context', async () => {
    const absent = await Effect.runPromise(readBaynFeatureFlagsSnapshot)
    expect(absent).toEqual(defaultBaynFeatureFlags)

    const overrides: Partial<BaynFeatureFlags> = {
      xenonWinnerHoldExtension: true,
      xenonV59ContextChartV2: true,
    }
    const staticResult = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* BaynFeatureFlagsService
        const snapshot = yield* readBaynFeatureFlagsSnapshot
        const enabledFlag = yield* service.evaluateBoolean('bayn_xenon_winner_hold_extension_enabled')
        const disabledFlag = yield* service.evaluateBoolean('bayn_xenon_mature_giveback_exit_enabled')
        return { snapshot, enabledFlag, disabledFlag }
      }).pipe(Effect.provide(BaynFeatureFlagsStatic(overrides))),
    )

    expect(staticResult.snapshot).toEqual(resolveBaynFeatureFlagsOverride(overrides))
    expect(staticResult.enabledFlag).toBe(true)
    expect(staticResult.disabledFlag).toBe(false)

    const liveResult = await Effect.runPromise(
      readBaynFeatureFlagsSnapshot.pipe(
        Effect.provide(
          BaynFeatureFlagsLive(enabledConfig(), async (_url, init) => {
            const parsed = JSON.parse(String(init.body)) as { readonly flagKey: BaynFeatureFlagKey }
            return jsonResponse({
              enabled: parsed.flagKey === 'bayn_jev_entry_evidence_drift_guard_enabled',
            })
          }),
        ),
      ),
    )

    expect(liveResult).toEqual(resolveBaynFeatureFlagsOverride({ jevEntryEvidenceDriftGuard: true }))
  })
})
