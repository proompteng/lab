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
import type { RecoveryFirstRuntime } from '../observe-composition/model'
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
    const expected = resolveBaynFeatureFlagsOverride({
      xenonWinnerHoldExtension: true,
      xenonMatureGivebackExit: true,
    })

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const flagsContext = yield* Layer.build(
            BaynFeatureFlagsStatic({
              xenonWinnerHoldExtension: true,
              xenonMatureGivebackExit: true,
            }),
          )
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

  test('driver.advance safely defaults to all-false feature flags when BaynFeatureFlagsService is absent in isolated tests', async () => {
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
})
