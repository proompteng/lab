import { NodeFileSystem, NodeRuntime } from '@effect/platform-node'
import { Cause, Effect, Layer, Logger } from 'effect'

import { runScorecard } from '@/tools/reports/scorecard/runner'

export { isTransientConnectionCause, runScorecard } from '@/tools/reports/scorecard/runner'

if (import.meta.main) {
  NodeRuntime.runMain(
    runScorecard(process.argv.slice(2)).pipe(
      Effect.tapCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError(cause))),
      // @effect-diagnostics-next-line strictEffectProvide:off -- CLI composition
      Effect.provide(Layer.mergeAll(NodeFileSystem.layer, Logger.layer([Logger.withConsoleError(Logger.formatJson)]))),
    ),
    { disableErrorReporting: true },
  )
}
