import { NodeFileSystem, NodeRuntime } from '@effect/platform-node'
import { Console, Effect, Layer, Logger } from 'effect'
import { FetchHttpClient } from 'effect/http'

import { usage } from '@/tools/macro-etf-core-runner/contract'
import { runRebalance } from '@/tools/macro-etf-core-runner/runner'

export { runRebalance } from '@/tools/macro-etf-core-runner/runner'

const runtime = Layer.mergeAll(NodeFileSystem.layer, FetchHttpClient.layer, Logger.layer([Logger.consoleJson]))
if (import.meta.main) {
  const args = process.argv.slice(2)
  NodeRuntime.runMain(
    args.length === 1 && args[0] === '--help'
      ? Console.log(usage)
      : runRebalance(args).pipe(
          Effect.scoped,
          Effect.flatMap(({ mode, planSha256, plan }) =>
            Effect.logInfo('Macro ETF core receipt written', { mode, planSha256, orders: plan.orders.length }),
          ),
          // @effect-diagnostics-next-line strictEffectProvide:off -- entry point owns HTTP and receipt files
          Effect.provide(runtime),
        ),
  )
}
