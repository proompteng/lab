import { Result } from 'effect'

import { retryableOperationalError, type OperationalError } from '../errors'
import {
  deriveModeledAlphaBaselines,
  modeledAlphaDevelopmentCutoff,
} from '../market-data/alpaca-history/modeled-alpha-warmup'
import { alpacaRestReplayReceiptVersion } from '../market-data/alpaca-history/model'
import type { IntradayAlphaTrailingBaseline } from '../market-data/intraday/trailing-baseline'
import type { IsoDate } from '../schemas'
import { intradayAlphaEquityMarketProfile } from '../strategy/intraday-alpha/policy'
import { ResearchStrategyEngine, type ResearchStrategyBinding } from '../system-assessment/strategy-binding'
import { ReplayBrokerFailure } from './broker'
import type { BacktestSourceReceipt } from './source'

export const prepareModeledReplayAlphaBaselines = (
  binding: ResearchStrategyBinding,
  receipt: BacktestSourceReceipt,
  sessions: readonly { readonly date: string; readonly openAt: string; readonly closeAt: string }[],
) =>
  Result.gen(function* () {
    const source = receipt.value
    if (
      binding.engine !== ResearchStrategyEngine.PureEtf ||
      source.schemaVersion !== alpacaRestReplayReceiptVersion ||
      source.modeledAlphaWarmup === undefined ||
      source.marketSources.length !== 1 ||
      source.marketSources[0]?.universeId !== intradayAlphaEquityMarketProfile.universeId ||
      ![...binding.parameters.candidateSymbols, binding.parameters.benchmarkSymbol].every((symbol) =>
        source.acquiredSymbols.includes(symbol),
      ) ||
      source.coverageEndMs > Date.parse(`${modeledAlphaDevelopmentCutoff}T23:59:59.999Z`)
    )
      return yield* Result.fail(
        new ReplayBrokerFailure({ message: 'Modeled alpha replay requires a pinned Pure ETF development REST source' }),
      )
    const warmup = source.modeledAlphaWarmup
    if (
      sessions.map(({ date }) => date).join(',') !== warmup.targetSessions.join(',') ||
      sessions.some(({ date, openAt, closeAt }) => {
        const calendar = warmup.calendar.find((row) => row.date === date)
        return calendar?.openAt !== openAt || calendar.closeAt !== closeAt
      })
    )
      return yield* Result.fail(
        new ReplayBrokerFailure({ message: 'Modeled warm-up targets differ from the replay calendar' }),
      )
    return {
      sourceReceiptHash: receipt.contentHash,
      sessions: yield* deriveModeledAlphaBaselines(warmup, binding.parameters),
    }
  })

export type ModeledReplayAlphaBaselines = Result.Result.Success<ReturnType<typeof prepareModeledReplayAlphaBaselines>>
export interface ModeledReplayAlphaBaseline {
  readonly sourceReceiptHash: string
  readonly trailingBaseline: IntradayAlphaTrailingBaseline
}

export const selectModeledReplayAlphaBaseline = (
  modeled: ModeledReplayAlphaBaselines,
  sessionDate: IsoDate,
  commandIssuedAt: string,
): Result.Result<ModeledReplayAlphaBaseline, OperationalError> => {
  const session = modeled.sessions.find((entry) => entry.sessionDate === sessionDate)
  const at = Date.parse(commandIssuedAt)
  if (session?.baseline == null || !Number.isFinite(at) || Date.parse(session.availableAt) > at)
    return Result.fail(
      retryableOperationalError({
        component: 'market-data',
        operation: 'replay-alpha-baseline',
        message: 'No modeled baseline is available on this replay session clock',
      }),
    )
  return Result.succeed({ sourceReceiptHash: modeled.sourceReceiptHash, trailingBaseline: session.baseline })
}
