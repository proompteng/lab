import { Result, Schema } from 'effect'

import { IntradayBenchmarkEvidencePolicy } from '../market-data/intraday/model'
import { MarketKind, instrumentMarket } from '../instruments'
import { canonicalHashV1Result, sha256 } from '../hash'
import {
  cryptoFeatureDefinitionMaterial,
  cryptoFeatureTopic,
  cryptoRawTopic,
  cryptoUniverse,
} from '../market-data/features/crypto-contract'
import {
  intradaySourceTopics,
  intradayStreamingContract,
  intradayUniverse,
  currentEquityUniverse,
  sp100EntrySymbols,
} from '../strategy/intraday-market'
import type { AutonomousCycle } from '../cycle/model'
import { intradayLimits } from '../strategy/deterministic-intraday-core/model'
import { openingStocks } from '../strategy/deterministic-intraday-core/sleeves/opening-hour-momentum'
import { catchupGroups } from '../strategy/deterministic-intraday-core/sleeves/cross-asset-catchup'
import { v52CandidateSymbols } from './v47-equity-policy'

// The snapshot universe is larger than the single acknowledged IEX subscription.
const v48Candidates = Object.freeze(
  [...new Set([...openingStocks, ...catchupGroups.flatMap((g) => g.followers)])].sort(),
)
const v48Universe = Object.freeze(
  [...new Set([...v48Candidates, ...intradayLimits.benchmarks, ...intradayLimits.extraLeaders, 'SPY'])].sort(),
)
export const v48EquityMarketProfile = Object.freeze({
  market: MarketKind.Equity,
  universeId: 'bayn-deterministic-intraday-iex-v1',
  universeSymbolHash: sha256(v48Universe.join(',')),
  universe: v48Universe,
  candidateSymbols: v48Candidates,
  hedgeSymbol: 'QQQ',
  benchmarkSymbol: 'SPY',
  feed: 'iex',
  delayClass: 'real_time_exchange_only',
  nativeBarMinutes: [1, 5],
  maxSymbols: intradayLimits.maxSymbols,
  channels: intradayLimits.channels,
  benchmarks: intradayLimits.benchmarks,
  extraLeaders: intradayLimits.extraLeaders,
  maxChannels: intradayLimits.maxSymbols * intradayLimits.channels.length,
} as const)

export const retainedEquityMarketProfile = Object.freeze({
  market: MarketKind.Equity,
  maximumEntrySpreadBps: 5,
  estimatedTakerFeeBps: 0,
  universeId: intradayUniverse.id,
  universeSymbolHash: intradayUniverse.symbolHash,
  universe: intradayUniverse.symbols,
  candidateSymbols: intradayUniverse.symbols.filter((symbol) => symbol !== 'SPY'),
  feed: 'iex' as const,
  delayClass: 'real_time_exchange_only' as const,
  sourceTopics: intradaySourceTopics,
  streamingInput: intradayStreamingContract,
})
export const currentEquityMarketProfile = Object.freeze({
  ...retainedEquityMarketProfile,
  universeId: currentEquityUniverse.id,
  universeSymbolHash: currentEquityUniverse.symbolHash,
  universe: currentEquityUniverse.symbols,
  candidateSymbols: sp100EntrySymbols,
})
export const v52EquityMarketProfile = Object.freeze({
  ...currentEquityMarketProfile,
  candidateSymbols: v52CandidateSymbols,
})
export const equityMarketProfile = retainedEquityMarketProfile
export const cryptoMarketProfile = Object.freeze({
  market: MarketKind.Crypto,
  maximumEntrySpreadBps: 25,
  estimatedTakerFeeBps: 25,
  universeId: cryptoUniverse.id,
  universeSymbolHash: sha256(cryptoUniverse.symbols.join(',')),
  universe: cryptoUniverse.symbols,
  candidateSymbols: cryptoUniverse.symbols,
  feed: 'us' as const,
  benchmarkEvidencePolicy: IntradayBenchmarkEvidencePolicy.CompletedBars,
  delayClass: 'real_time_crypto' as const,
  sourceTopics: Object.freeze({ bars: cryptoRawTopic, quotes: cryptoRawTopic, trades: cryptoRawTopic }),
  streamingInput: Object.freeze({
    featureTopic: cryptoFeatureTopic,
    requiredDefinitionId: 'dorvud.crypto-continuous-1m.v2',
    requiredDefinitionHash: Result.getOrThrow(canonicalHashV1Result(cryptoFeatureDefinitionMaterial)),
  }),
})
export const jevMarketProfiles = Object.freeze([retainedEquityMarketProfile, cryptoMarketProfile])
export type JevMarketProfile =
  | typeof retainedEquityMarketProfile
  | typeof currentEquityMarketProfile
  | typeof v52EquityMarketProfile
  | typeof cryptoMarketProfile
export const jevUniverse = Object.freeze(jevMarketProfiles.flatMap((profile) => profile.universe).sort())
export const jevCandidateSymbols = Object.freeze(
  jevMarketProfiles.flatMap((profile) => profile.candidateSymbols).sort(),
)
export const currentJevMarketProfiles = Object.freeze([currentEquityMarketProfile, cryptoMarketProfile])
export const currentJevUniverse = Object.freeze(currentJevMarketProfiles.flatMap((profile) => profile.universe).sort())
export const currentJevCandidateSymbols = Object.freeze(
  currentJevMarketProfiles.flatMap((profile) => profile.candidateSymbols).sort(),
)

export const equityOnlyJevMarketProfiles = Object.freeze([currentEquityMarketProfile])
const equityProfilesHash = Result.getOrThrow(canonicalHashV1Result(equityOnlyJevMarketProfiles))
export const EquityOnlyJevMarketProfilesSchema = Schema.declare<readonly JevMarketProfile[]>(
  (input): input is readonly JevMarketProfile[] => {
    const hash = canonicalHashV1Result(input)
    return Result.isSuccess(hash) && hash.success === equityProfilesHash
  },
)

export const v52EquityOnlyJevMarketProfiles = Object.freeze([v52EquityMarketProfile])
const v52EquityProfilesHash = Result.getOrThrow(canonicalHashV1Result(v52EquityOnlyJevMarketProfiles))
export const V52EquityOnlyJevMarketProfilesSchema = Schema.declare<readonly JevMarketProfile[]>(
  (input): input is readonly JevMarketProfile[] => {
    const hash = canonicalHashV1Result(input)
    return Result.isSuccess(hash) && hash.success === v52EquityProfilesHash
  },
)

const profilesHash = Result.getOrThrow(canonicalHashV1Result(jevMarketProfiles))
export const JevMarketProfilesSchema = Schema.declare<readonly JevMarketProfile[]>(
  (input): input is readonly JevMarketProfile[] => {
    const hash = canonicalHashV1Result(input)
    return Result.isSuccess(hash) && hash.success === profilesHash
  },
)
const currentProfilesHash = Result.getOrThrow(canonicalHashV1Result(currentJevMarketProfiles))
export const CurrentJevMarketProfilesSchema = Schema.declare<readonly JevMarketProfile[]>(
  (input): input is readonly JevMarketProfile[] => {
    const hash = canonicalHashV1Result(input)
    return Result.isSuccess(hash) && hash.success === currentProfilesHash
  },
)

export const jevMarketForSymbol = (symbol: string, sourceUniverseId?: string): JevMarketProfile =>
  instrumentMarket(symbol) === MarketKind.Crypto
    ? cryptoMarketProfile
    : sourceUniverseId === currentEquityMarketProfile.universeId
      ? currentEquityMarketProfile
      : retainedEquityMarketProfile
export const jevMarketForCycle = (cycle: {
  readonly window: Pick<AutonomousCycle['window'], 'executionCalendarSchemaVersion'>
}): JevMarketProfile =>
  cycle.window.executionCalendarSchemaVersion === 'bayn.continuous-market-hours.v1'
    ? cryptoMarketProfile
    : currentEquityMarketProfile
export const jevMarketForFeed = (feed: string, sourceUniverseId?: string): JevMarketProfile =>
  feed === 'us'
    ? cryptoMarketProfile
    : sourceUniverseId === currentEquityMarketProfile.universeId
      ? currentEquityMarketProfile
      : retainedEquityMarketProfile
export const jevBenchmarkSymbol = (symbol: string): string =>
  instrumentMarket(symbol) === MarketKind.Equity ? 'SPY' : symbol === 'BTC/USD' ? 'ETH/USD' : 'BTC/USD'
export const jevCycleCandidates = (
  cycle: { readonly window: Pick<AutonomousCycle['window'], 'executionCalendarSchemaVersion'> },
  allowed: readonly string[],
  profiles?: readonly JevMarketProfile[],
): readonly string[] => {
  const selected = jevMarketForCycle(cycle)
  const market = profiles?.find((profile) => profile.market === selected.market) ?? selected
  return allowed.filter((symbol) => market.candidateSymbols.some((candidate) => candidate === symbol))
}
