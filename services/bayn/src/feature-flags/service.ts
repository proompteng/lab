import { Cause, Context, Effect, Layer, Option } from 'effect'

import { defaultFeatureFlagsRuntimeConfig, type FeatureFlagsRuntimeConfig } from '../config/model'
import { defaultBaynFeatureFlags, type BaynFeatureFlags } from './catalog'
import {
  makeBaynFeatureFlagsService,
  makeStaticBaynFeatureFlagsClient,
  type FeatureFlagsClient,
  type FliptFetch,
} from './client'

export class BaynFeatureFlagsService extends Context.Service<BaynFeatureFlagsService, FeatureFlagsClient>()(
  '@proompteng/bayn/feature-flags/BaynFeatureFlagsService',
) {}

export const BaynFeatureFlagsLive = (
  config: FeatureFlagsRuntimeConfig | undefined = defaultFeatureFlagsRuntimeConfig,
  transport?: FliptFetch,
): Layer.Layer<BaynFeatureFlagsService> =>
  Layer.effect(
    BaynFeatureFlagsService,
    makeBaynFeatureFlagsService(config ?? defaultFeatureFlagsRuntimeConfig, transport),
  )

export const BaynFeatureFlagsStatic = (overrides?: Partial<BaynFeatureFlags>): Layer.Layer<BaynFeatureFlagsService> =>
  Layer.succeed(BaynFeatureFlagsService, makeStaticBaynFeatureFlagsClient(overrides))

/**
 * Entry and exit decisions share the same failure policy. Missing or defective
 * providers disable optional behavior. A cancelled decision stays cancelled.
 */
export const readBaynFeatureFlagsSnapshot: Effect.Effect<BaynFeatureFlags> = Effect.serviceOption(
  BaynFeatureFlagsService,
).pipe(
  Effect.flatMap((service) =>
    Option.isSome(service) ? service.value.snapshot : Effect.succeed(defaultBaynFeatureFlags),
  ),
  Effect.catchCause((cause) =>
    Cause.hasInterrupts(cause)
      ? Effect.failCause(cause)
      : Effect.logWarning('Bayn could not read the flag snapshot. All optional behavior is disabled.').pipe(
          Effect.annotateLogs({ event: 'bayn.feature-flags.snapshot-fallback' }),
          Effect.as(defaultBaynFeatureFlags),
        ),
  ),
)
