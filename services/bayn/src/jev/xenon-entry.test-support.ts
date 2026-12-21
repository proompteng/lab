import { Result, Schema } from 'effect'
import { IsoDateSchema } from '../schemas'
import { regularEquitySessions } from '../market-hours'
import { streamingFixtureRequest, streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { flatJevPortfolioAt, nativeJevCycleDraft, nativeJevMarketInputs } from './native.test-support'
import { makeJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import { candidateJevProtocolV58Document } from './protocol'

export const xenonEntryFixture = (shortAllowed: boolean, minute = 1, bidSize = 1_000, account?: string) => {
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const observedAt = new Date(Date.parse(open) + (minute + 1) * 60_000 + 1_000).toISOString()
  const portfolio = Result.getOrThrow(flatJevPortfolioAt(observedAt, account))
  const accountId = portfolio.brokerState.account.accountId
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV58Document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => bidSize),
  )
  const { snapshot, query: signalQuery } = streamingFixtureFromRaw(
    {
      ...raw,
      bars: raw.bars.map((bar) => ({
        ...bar,
        close: Date.parse(bar.eventAt) === Date.parse(open) + 150 * 60_000 ? 100 : 100.2,
      })),
    },
    query,
  )
  const xenonHistory = Array.from({ length: 10 }, (_, i) => ({
    sessionDate: Schema.decodeUnknownSync(IsoDateSchema)(
      new Date(Date.parse(open) - (10 - i) * 86_400_000).toISOString().slice(0, 10),
    ),
    symbols: perSymbol(() => ({ close: 90 + i, volume: 100_000, rangeBps: 180 })),
  }))
  const equityShortEligibility = perSymbol((symbol) => ({
    schemaVersion: 'bayn.equity-short-eligibility.v1' as const,
    accountId,
    symbol,
    accountHash: 'c'.repeat(64),
    configurationHash: 'd'.repeat(64),
    assetHash: 'e'.repeat(64),
    accountObservedAt: observedAt,
    configurationObservedAt: observedAt,
    assetObservedAt: observedAt,
    accountActive: true,
    shortingEnabled: true,
    noShorting: false,
    assetActive: true,
    tradable: true,
    marginable: true,
    shortable: true,
    easyToBorrow: shortAllowed,
  }))
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
    }),
  )
  return { snapshot, query: signalQuery, observation, portfolio, protocol, draft }
}
