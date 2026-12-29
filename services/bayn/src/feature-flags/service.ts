import { Context, Effect, Layer, Option } from 'effect'

import { defaultFeatureFlagsRuntimeConfig, type FeatureFlagsRuntimeConfig } from '../config/model'
import { defaultBaynFeatureFlags, type BaynFeatureFlags, type BaynFeatureFlagsSnapshot } from './catalog'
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
 * Reads the current Bayn feature-flags snapshot from Effect context, defaulting to
 * fail-closed all-false flags when the service is absent in isolated unit tests.
 */
export const readBaynFeatureFlagsSnapshot: Effect.Effect<BaynFeatureFlagsSnapshot> = Effect.serviceOption(
  BaynFeatureFlagsService,
).pipe(
  Effect.flatMap((service) =>
    Option.isSome(service) ? service.value.snapshot : Effect.succeed(defaultBaynFeatureFlags),
  ),
)
