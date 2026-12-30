import { describe, expect, test } from 'bun:test'
import { Context, Effect, Layer } from 'effect'

import {
  BaynFeatureFlagsService,
  BaynFeatureFlagsStatic,
  defaultBaynFeatureFlags,
  readBaynFeatureFlagsSnapshot,
  resolveBaynFeatureFlagsOverride,
  type BaynFeatureFlags,
} from '../feature-flags'
import { makeChartEntryTargetMaterial, selectJevEntryCandidates } from '../jev/decision'
import { entryCapacity } from '../jev/entry-capacity'
import { fundV59Order, selectFundedXenonBasket } from '../jev/xenon-basket'
import type { RecoveryFirstRuntime } from '../observe-composition/model'
import type { VerifiedStrategyContext } from '../strategy/core'
import { bindRecoveryFirstCycleDriver } from './native-execution-runtime'

const executionBuild = {
  sourceRevision: 'a'.repeat(40),
  imageRepository: 'registry.ide-newton.ts.net/lab/bayn',
  imageDigest: `sha256:${'b'.repeat(64)}`,
}

const minimalPassObservation = {
  result: 'SUCCESS' as const,
  outcome: 'RECOVERED' as const,
  recoveryAction: 'WAITING' as const,
  waitReason: 'JEV_POSITION_HELD' as const,
  observedAt: '2026-12-29T15:00:00.000Z',
}

describe('composition feature-flags runtime wiring', () => {
  test('bindRecoveryFirstCycleDriver preserves BaynFeatureFlagsService from bound context into driver.advance', async () => {
    let observedFlags: BaynFeatureFlags | undefined
    const expected = resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true })

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const flagsContext = yield* Layer.build(BaynFeatureFlagsStatic({ xenonTripleRisk: true }))
          const driver = {
            nextDelayMs: 30_000,
            advance: Effect.gen(function* () {
              observedFlags = yield* readBaynFeatureFlagsSnapshot
              return { observation: minimalPassObservation }
            }),
          }
          const bound = yield* bindRecoveryFirstCycleDriver(driver, executionBuild).pipe(
            Effect.provideContext(flagsContext as unknown as Context.Context<RecoveryFirstRuntime>),
          )
          yield* bound.advance
        }),
      ),
    )

    expect(observedFlags).toEqual(expected)
  })

  test('driver.advance safely defaults to xenonTripleRisk: false when BaynFeatureFlagsService is absent', async () => {
    let observedFlags: BaynFeatureFlags | undefined

    await Effect.runPromise(
      Effect.gen(function* () {
        const driver = {
          nextDelayMs: 30_000,
          advance: Effect.gen(function* () {
            observedFlags = yield* readBaynFeatureFlagsSnapshot
            return { observation: minimalPassObservation }
          }),
        }
        const bound = yield* bindRecoveryFirstCycleDriver(driver, executionBuild).pipe(
          Effect.provideContext(Context.empty() as Context.Context<RecoveryFirstRuntime>),
        )
        expect(Context.getOption(Context.empty(), BaynFeatureFlagsService)._tag).toBe('None')
        yield* bound.advance
      }),
    )

    expect(observedFlags).toEqual(defaultBaynFeatureFlags)
  })

  test('VerifiedStrategyContext and Jev/Xenon decision boundary helpers accept typed xenonTripleRisk featureFlags', () => {
    const offContext: VerifiedStrategyContext<string> = {
      market: 'ok',
      featureFlags: defaultBaynFeatureFlags,
    }
    const onContext: VerifiedStrategyContext<string> = {
      market: 'ok',
      featureFlags: resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true }),
    }

    expect(offContext.featureFlags?.xenonTripleRisk).toBe(false)
    expect(onContext.featureFlags?.xenonTripleRisk).toBe(true)
    expect(typeof entryCapacity).toBe('function')
    expect(typeof selectJevEntryCandidates).toBe('function')
    expect(typeof makeChartEntryTargetMaterial).toBe('function')
    expect(typeof fundV59Order).toBe('function')
    expect(typeof selectFundedXenonBasket).toBe('function')
  })
})
