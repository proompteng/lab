import { NodeRuntime } from '@effect/platform-node'
import { Effect, Layer, pipe } from 'effect'

import { loadApplicationPlan } from './application-plan'
import { runApplicationPlan } from './composition'
import { initializeErrorTracking, reportTerminalFailure } from './error-tracking'
import { makeConfiguredRuntimeMetricsLayer, makeConfiguredTelemetryRuntimeLayer } from './telemetry'

export const baynRuntimeLayer = Layer.mergeAll(
  makeConfiguredTelemetryRuntimeLayer('bayn'),
  makeConfiguredRuntimeMetricsLayer('bayn'),
)

if (import.meta.main) {
  initializeErrorTracking('bayn')
  NodeRuntime.runMain(
    pipe(
      loadApplicationPlan,
      Effect.flatMap(runApplicationPlan),
      Effect.scoped,
      Effect.annotateLogs({ service: 'bayn' }),
      // @effect-diagnostics-next-line strictEffectProvide:off -- process entry point owns the telemetry and runtime metrics layers
      Effect.provide(baynRuntimeLayer),
      reportTerminalFailure('bayn'),
    ),
  )
}
