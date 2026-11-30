import { NodeFileSystem, NodeRuntime } from '@effect/platform-node'
import { Console, Effect, Layer, Logger } from 'effect'
import { FetchHttpClient } from 'effect/http'

import { runMacroV3Rebalance, usage } from '@/tools/multi-account-daily-sleeves/runner'

export {
  MacroV3RebalanceFailure,
  macroV3OrderPrefix,
  parseOptions,
  runMacroV3Rebalance,
  runMacroV3Shadow,
  usage,
  type Options,
} from '@/tools/multi-account-daily-sleeves/runner'

const runtime = Layer.mergeAll(NodeFileSystem.layer, FetchHttpClient.layer, Logger.layer([Logger.consoleJson]))
if (import.meta.main) {
  const args = process.argv.slice(2)
  NodeRuntime.runMain(
    args.length === 1 && args[0] === '--help'
      ? Console.log(usage)
      : runMacroV3Rebalance(args).pipe(
          Effect.scoped,
          Effect.flatMap(({ mode, planSha256, plan }) =>
            Effect.logInfo('Macro V3 receipt written', { mode, planSha256, orders: plan.orders.length }),
          ),
          // @effect-diagnostics-next-line strictEffectProvide:off -- entry point owns HTTP and receipt files
          Effect.provide(runtime),
        ),
  )
}
