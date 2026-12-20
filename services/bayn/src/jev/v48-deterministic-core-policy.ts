import { Result, Schema } from 'effect'

import { makeStrategyProtocolHashResult } from '../contracts'
import { canonicalHashV1Result, canonicalJsonEqualV1, sha256 } from '../hash'
import { freezeEvidence } from '../immutable-evidence'
import { EquityCutFeed } from '../market-data/sip/provenance'
import { intradayJevPolicy } from '../strategy/deterministic-intraday-core/jev/questions'
import { intradayLimits, intradayRisk, sleeves } from '../strategy/deterministic-intraday-core/model'
import { catchupGroups } from '../strategy/deterministic-intraday-core/sleeves/cross-asset-catchup'
import { openingStocks } from '../strategy/deterministic-intraday-core/sleeves/opening-hour-momentum'
import { retainedJevModelV49 } from './contract'
import { defaultCrossAssetLeadLagPolicy } from './cross-asset-alpha-signal'
import { v48EquityMarketProfile } from './markets'
import { v45CandidateHold45Breakeven30Policy } from './profitability-policy'
import type { EntrySpreadGatePolicy } from './spread-gate'

const spread = {
  schemaVersion: 'bayn.jev-spread-gate-policy.v1',
  feed: EquityCutFeed.Iex,
  maximumSpreadBps: 5,
  maximumHalfSpreadToTargetRatioBps: 1_000,
  minimumDisplayedSize: 10,
  maximumQuoteAgeMs: 1_000,
} as const satisfies EntrySpreadGatePolicy

export const makeV48DeterministicCoreProtocol = () =>
  freezeEvidence({
    schemaVersion: 'bayn.jev.protocol.v48',
    inputDefinition: 'bayn.jev-intraday-cut.v1',
    entrySignalPolicy: 'deterministic-intraday-core',
    entrySelectionPolicy: 'single-batch-jev-improver',
    model: retainedJevModelV49,
    entryQuestionPolicyHash: Result.getOrThrow(canonicalHashV1Result(intradayJevPolicy)),
    jev: intradayJevPolicy,
    chart: { maximumAssets: intradayJevPolicy.maxPng, encoding: 'PNG_UP_RLE_V1', windowMinutes: 120 },
    marketProfiles: [v48EquityMarketProfile],
    universe: v48EquityMarketProfile.universe,
    candidateSymbols: v48EquityMarketProfile.candidateSymbols,
    positionPolicy: 'equity-long-short',
    sleeves,
    catchupGroups,
    catchupLogReturn: 'binary64-log1p-ratio-minus-one-invert-below-half',
    openingStocks,
    risk: intradayRisk,
    perNameBps: intradayLimits.perNameBps,
    grossCapBps: intradayLimits.grossCapBps,
    cryptoBps: 0,
    overnightBps: 0,
    entryClock: 'completed-minute-next-open-only',
    maximumDecisionLagMs: 60_000,
    hardFlatBeforeCloseMinutes: 5,
    hardFlatEastern: { regular: '15:55', earlyClose: '12:55' },
    spread,
    native: { openingMinutes: 120, preOpenMinutes: 5, missingPrint: 'null', decisionCut: 'immutable-prefix' },
    obstruction: { kind: 'nearest-strict-three-bar-pivot-through-target', minimumBars: 5, lookback: 60 },
    admission: 'acknowledged-iex-reconciled-book-first-print-all-legs',
    coverage: 'evidenced-iex-connection-sequence-continuity.v1',
    spy: { ...defaultCrossAssetLeadLagPolicy, maxLookbackToleranceMs: 0, maxBenchmarkBarAgeMs: 0 },
    protection: {
      kind: 'atomic-stop-replace-once',
      ratchet: v45CandidateHold45Breakeven30Policy.breakevenRatchet,
      limitSlippageBps: 5,
      evidence: 'contiguous-full-post-fill-bars.v1',
    },
    corporateActions: {
      schemaVersion: 'bayn.v48-corporate-actions.v1',
      adjustment: 'explicit-as-of-split-only',
      inferFromJump: false,
      unknownMeansClear: false,
      preserveRawExecution: true,
    },
  } as const)

export const v48DeterministicCoreProtocolDocument = makeV48DeterministicCoreProtocol()
export type V48DeterministicCoreProtocol = typeof v48DeterministicCoreProtocolDocument

// No parameter overrides on the registered challenger, including nested question criteria.
export const V48DeterministicCoreProtocolSchema = Schema.declare<V48DeterministicCoreProtocol>(
  (input): input is V48DeterministicCoreProtocol => canonicalJsonEqualV1(input, v48DeterministicCoreProtocolDocument),
)

const schemaVersion = v48DeterministicCoreProtocolDocument.schemaVersion
const behaviorHash = sha256('bayn.deterministic-intraday-core.single-batch-jev.behavior.v3')
const parameterHash = Result.getOrThrow(canonicalHashV1Result(v48DeterministicCoreProtocolDocument))
export const v48DeterministicCoreIdentity = Object.freeze({
  schemaVersion,
  behaviorHash,
  parameterHash,
  protocolHash: Result.getOrThrow(
    makeStrategyProtocolHashResult({ name: 'jev', behaviorHash, parameterHash, parameterSchemaVersion: schemaVersion }),
  ),
})
