import { dirname } from 'node:path'

import { Effect, FileSystem } from 'effect'

import { makeRunnerAlpaca } from '@/tools/macro-canary-runner/alpaca'
import { Mode } from '@/tools/macro-canary-runner/contract'
import {
  hashEvidence,
  newPrivateFile,
  readSnapshot,
  submitPaperRebalance,
  writeRecord,
} from '@/tools/macro-canary-runner/paper-rebalance'
import { failure, parseOptions } from '@/tools/macro-etf-core-runner/contract'
import { orderPrefix } from '@/tools/macro-etf-core-runner/planner'
import { prepareMacroEtfCoreRebalance } from '@/tools/macro-etf-core-runner/rebalance'

export const runRebalance = Effect.fn('macro-etf-core.rebalance')(function* (args: readonly string[]) {
  const options = yield* Effect.fromResult(parseOptions(args))
  const { alpaca, expectedAccountId } = yield* makeRunnerAlpaca(
    'CORE',
    options.mode,
    options.excludeSymbols.length === 0,
    options.confirmPaperAccount,
  )
  const fs = yield* FileSystem.FileSystem
  const snapshot = yield* readSnapshot(alpaca, expectedAccountId ?? options.confirmPaperAccount)
  const { material, timestamp, window } = yield* prepareMacroEtfCoreRebalance(alpaca, snapshot, options)
  const retainedMaterial = { ...material, reconciliation: snapshot }
  const receipt = {
    ...retainedMaterial,
    mode: options.mode,
    timestamp,
    planSha256: yield* hashEvidence(retainedMaterial),
  }
  const receiptFile = yield* fs.open(options.output, newPrivateFile)
  yield* writeRecord(receiptFile, receipt)
  const outputDirectory = dirname(options.output)
  const directory = yield* fs.open(outputDirectory, { flag: 'r' })
  yield* directory.sync

  if (options.mode === Mode.Shadow) return receipt
  if (receipt.plan.blocked !== null) return yield* failure('paper-submit', receipt.plan.blocked)
  yield* submitPaperRebalance({
    alpaca,
    snapshot,
    window,
    orders: receipt.plan.orders,
    planSha256: receipt.planSha256,
    output: options.output,
    journalPrefix: orderPrefix(snapshot.account.id, window.executionDate),
  })
  return receipt
})
