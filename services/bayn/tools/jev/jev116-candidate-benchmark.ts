import { readFileSync } from 'node:fs'
import { constants, zstdCompressSync } from 'node:zlib'
import { Result, Schema } from 'effect'

import type { EquityShortEligibility } from '@/src/execution/equity-short'
import { canonicalHashV1Result } from '@/src/hash'
import { makeNativeChartEvidence, type NativeChartEvidence } from '@/src/jev/chart-evidence'
import { candleProjection } from '@/src/jev/chart-projection'
import { buildChartJevRequest, chartAssessmentsFromBoxes } from '@/src/jev/chart-questions'
import { makeCompositeEntryJudgmentRequest } from '@/src/jev/composite-questions'
import { compositeQuestionNames, readCompositeRank } from '@/src/jev/composite-scoring'
import { decodeJevResponse, jevModel, type JevRequest, type JevResponse } from '@/src/jev/contract'
import { EntrySetup } from '@/src/jev/entry-proposals'
import {
  buildJev116CandidateChartRequest,
  buildJev116CandidateEntryRequest,
  buildPermutedRegimeProbeRequest,
  buildProposalsFromAssessments,
  candidateRegimeIdentifiableName,
  checkRegimeOrderStability,
  evaluateJev116CandidateProposals,
  jev116ResearchCandidatePolicy,
  resolveFundedChartAssessmentsFromBoxes,
  selectJev116CandidateEntries,
  speculativeContinuationQuestionName,
} from '@/src/jev/jev116-research-candidate'
import {
  nativeModeledGainMicros,
  nativeModeledLossMicros,
  type NativeEntryProposal,
} from '@/src/jev/native-entry-proposal'
import { decodeJevProtocol, defaultJevProtocolDocument } from '@/src/jev/protocol'
import { equityMacroContext, type MacroContext } from '@/src/jev/v47-equity-policy'
import { strictParseOptions } from '@/src/schemas'

const protocol = Result.getOrThrow(decodeJevProtocol(defaultJevProtocolDocument))
const neutralMacro = Result.getOrThrow(equityMacroContext([], '2026-12-18T15:30:00.000Z'))
const zstdOpts = { params: { [constants.ZSTD_c_compressionLevel]: 1, [constants.ZSTD_c_windowLog]: 17 } }

const zstdBytes = (payload: string) => zstdCompressSync(Buffer.from(payload), zstdOpts).byteLength

const syntheticShortEligibility = (accountId: string, symbol: string, observedAt: string): EquityShortEligibility => ({
  schemaVersion: 'bayn.equity-short-eligibility.v1',
  accountId,
  symbol,
  accountHash: 'a'.repeat(64),
  configurationHash: 'b'.repeat(64),
  assetHash: 'c'.repeat(64),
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
  easyToBorrow: true,
})

const boxForBars = (chart: NativeChartEvidence, firstIdx: number, lastIdx = firstIdx) => {
  const projection = candleProjection(chart.bars)
  const slice = projection.bars.slice(firstIdx, lastIdx + 1)
  return {
    top: Math.max(0, (Math.min(...slice.map((b) => b.high)) - 1) / projection.height),
    bottom: Math.min(1, (Math.max(...slice.map((b) => b.low)) + 1) / projection.height),
    left: Math.max(0, (Math.min(...slice.map((b) => b.x)) - 1) / projection.width),
    right: Math.min(1, (Math.max(...slice.map((b) => b.x)) + 1) / projection.width),
  }
}

type BoxScenario = {
  readonly id: string
  readonly category:
    | 'resistance_shelf_long'
    | 'resistance_shelf_short'
    | 'support_zone_funded'
    | 'base_margin_clip'
    | 'negative_control'
  readonly chart: NativeChartEvidence
  readonly funding: Parameters<typeof buildChartJevRequest>[0]['funding']
  readonly boxResponse: JevResponse
  readonly macro?: MacroContext
}

const make60Bars = (overrides: Readonly<Record<number, readonly [number, number, number, number]>>, basePrice = 100) =>
  Array.from({ length: 60 }, (_, idx) => {
    const custom = overrides[idx]
    const open = custom !== undefined ? custom[0] : basePrice
    const high = custom !== undefined ? custom[1] : basePrice + 0.08
    const low = custom !== undefined ? custom[2] : basePrice - 0.08
    const close = custom !== undefined ? custom[3] : basePrice + 0.02
    return {
      minuteBeforeWindowEnd: 60 - idx,
      open,
      high,
      low,
      close,
      volume: 15_000,
    }
  })

const buildStage1Response = (boxes: {
  readonly supportPresent: number
  readonly supportBox: { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number }
  readonly resistancePresent: number
  readonly resistanceBox: {
    readonly top: number
    readonly bottom: number
    readonly left: number
    readonly right: number
  }
  readonly basePresent: number
  readonly baseBox: { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number }
}): JevResponse => ({
  model: jevModel,
  answers: {
    support_present: { type: 'noul', noul: boxes.supportPresent },
    support_region: { type: 'box', box: boxes.supportBox, confidence: 0.9 },
    resistance_present: { type: 'noul', noul: boxes.resistancePresent },
    resistance_region: { type: 'box', box: boxes.resistanceBox, confidence: 0.91 },
    base_present: { type: 'noul', noul: boxes.basePresent },
    base_region: { type: 'box', box: boxes.baseBox, confidence: 0.89 },
  },
  usage: { input_tokens: 1850, output_tokens: 0 },
})

const makeDefaultStage1Scenarios = (): readonly BoxScenario[] => {
  const symbols = ['AAPL', 'MSFT', 'NVDA', 'META', 'AMZN', 'GOOGL', 'TSLA', 'NFLX'] as const
  const windowEndAt = '2026-12-18T16:00:00.000Z'
  const capitalMicros = '92773000000'
  const scenarios: BoxScenario[] = []

  // 1) 8 Long SUPPORT_RECOVERY resistance-shelf scenarios:
  // Box covers a lower shoulder candle (just above bid, insufficient R:R or INVALID_PROTECTIVE_PRICES)
  // AND a higher defining resistance peak candle. v50 picks `<=` (shoulder); candidate picks `>` (peak).
  for (let i = 0; i < 8; i++) {
    const base = 100 + i * 5
    const bid = base
    const bars = make60Bars(
      {
        20: [base - 0.1, base + 0.05, base - 0.45 - i * 0.02, base - 0.05], // defended support (>= 45bp below bid)
        38: [base + 0.02, base + 0.04, base - 0.02, base + 0.01], // lower shoulder inside box (below ask+drift/tiny gain)
        39: [base + 0.01, base + 0.95 + i * 0.05, base - 0.02, base + 0.08], // defining peak inside box
        59: [base - 0.04, base + 0.06, base - 0.06, base + 0.01],
      },
      base,
    )
    const chart = Result.getOrThrow(makeNativeChartEvidence({ symbol: symbols[i]!, windowEndAt, bars }))
    const boxResponse = buildStage1Response({
      supportPresent: 0.92,
      supportBox: boxForBars(chart, 20, 20),
      resistancePresent: 0.91,
      resistanceBox: boxForBars(chart, 38, 39),
      basePresent: 0.15,
      baseBox: boxForBars(chart, 10, 12),
    })
    scenarios.push({
      id: `long-shelf-${i + 1}`,
      category: 'resistance_shelf_long',
      chart,
      funding: {
        bidMicros: String(Math.round(bid * 1_000_000)),
        askMicros: String(Math.round((bid + 0.02) * 1_000_000)),
        capitalMicros,
        cryptoFeeTier: null,
        displayedBidQuantityAtoms: '500000000000',
      },
      boxResponse,
      macro: neutralMacro,
    })
  }

  // 2) 6 Short RESISTANCE_REJECTION shelf scenarios:
  // Resistance box spans a low shoulder (<15bp above ask, rejected by stop distance floor)
  // AND a defining peak (>= 45bp above ask). v50 picks lower shoulder -> INVALID_PROTECTIVE_PRICES.
  for (let i = 0; i < 6; i++) {
    const base = 120 + i * 4
    const bars = make60Bars(
      {
        18: [base - 0.05, base + 0.04, base - 0.95 - i * 0.05, base - 0.08], // defended support target
        35: [base + 0.03, base + 0.08, base - 0.02, base + 0.02], // shoulder < 15bp above ask
        36: [base + 0.02, base + 0.55 + i * 0.03, base - 0.06, base - 0.04], // defining peak >= 45bp above ask
        59: [base + 0.04, base + 0.06, base - 0.05, base - 0.02],
      },
      base,
    )
    const chart = Result.getOrThrow(makeNativeChartEvidence({ symbol: symbols[i]!, windowEndAt, bars }))
    const boxResponse = buildStage1Response({
      supportPresent: 0.9,
      supportBox: boxForBars(chart, 18, 18),
      resistancePresent: 0.94,
      resistanceBox: boxForBars(chart, 35, 36),
      basePresent: 0.1,
      baseBox: boxForBars(chart, 10, 12),
    })
    scenarios.push({
      id: `short-shelf-${i + 1}`,
      category: 'resistance_shelf_short',
      chart,
      funding: {
        bidMicros: String(Math.round(base * 1_000_000)),
        askMicros: String(Math.round((base + 0.02) * 1_000_000)),
        capitalMicros,
        cryptoFeeTier: null,
        accountId: 'benchmark-paper',
        equityShortEligibility: syntheticShortEligibility('benchmark-paper', symbols[i]!, windowEndAt),
        displayedBidQuantityAtoms: '500000000000',
      },
      boxResponse,
      macro: neutralMacro,
    })
  }

  // 3) 4 Support-zone scenarios where resistance box spans shoulder+peak while support box contains
  // an unfunded bar (<15bp) and a funded support bar (same low ties or slightly lower).
  for (let i = 0; i < 4; i++) {
    const base = 150 + i * 3
    const bars = make60Bars(
      {
        24: [base - 0.01, base + 0.05, base - 0.1, base + 0.01], // < 15bp (unfunded)
        25: [base + 0.01, base + 0.06, base - 0.65 - i * 0.05, base + 0.02], // funded support
        42: [base + 0.02, base + 0.04, base - 0.02, base + 0.01], // shoulder
        43: [base + 0.01, base + 1.15 + i * 0.05, base - 0.02, base + 0.05], // defining peak
        59: [base - 0.02, base + 0.05, base - 0.05, base + 0.01],
      },
      base,
    )
    const chart = Result.getOrThrow(makeNativeChartEvidence({ symbol: symbols[i]!, windowEndAt, bars }))
    const boxResponse = buildStage1Response({
      supportPresent: 0.91,
      supportBox: boxForBars(chart, 24, 25),
      resistancePresent: 0.93,
      resistanceBox: boxForBars(chart, 42, 43),
      basePresent: 0.2,
      baseBox: boxForBars(chart, 8, 10),
    })
    scenarios.push({
      id: `support-zone-${i + 1}`,
      category: 'support_zone_funded',
      chart,
      funding: {
        bidMicros: String(Math.round(base * 1_000_000)),
        askMicros: String(Math.round((base + 0.02) * 1_000_000)),
        capitalMicros,
        cryptoFeeTier: null,
        displayedBidQuantityAtoms: '500000000000',
      },
      boxResponse,
      macro: neutralMacro,
    })
  }

  // 4) 6 Base-breakout scenarios where Jev's box + marginX overlaps the newest breakout bar (idx 59).
  // v50 aborts the entire base (`STRUCTURE_NOT_IDENTIFIED`); candidate clips idx 59 and recovers the base.
  for (let i = 0; i < 6; i++) {
    const base = 100 + i * 5
    const baseTop = base - 0.02
    const baseLow = base - 0.85 - i * 0.03
    const bars = make60Bars(
      {
        55: [base - 0.25, baseTop, baseLow, base - 0.2],
        56: [base - 0.2, baseTop - 0.02, baseLow + 0.02, base - 0.18],
        57: [base - 0.18, baseTop, baseLow + 0.04, base - 0.16],
        58: [base - 0.16, baseTop - 0.01, baseLow + 0.03, base - 0.14],
        59: [base - 0.04, base + 0.12, base - 0.06, base + 0.08], // breakout bar overlapped by base box
      },
      base - 0.2,
    )
    const chart = Result.getOrThrow(makeNativeChartEvidence({ symbol: symbols[i]!, windowEndAt, bars }))
    const boxResponse = buildStage1Response({
      supportPresent: 0.1,
      supportBox: boxForBars(chart, 10, 11),
      resistancePresent: 0.15,
      resistanceBox: boxForBars(chart, 20, 21),
      basePresent: 0.94,
      baseBox: boxForBars(chart, 55, 59),
    })
    scenarios.push({
      id: `base-clip-${i + 1}`,
      category: 'base_margin_clip',
      chart,
      funding: {
        bidMicros: String(Math.round(base * 1_000_000)),
        askMicros: String(Math.round((base + 0.02) * 1_000_000)),
        capitalMicros,
        cryptoFeeTier: null,
        displayedBidQuantityAtoms: '500000000000',
      },
      boxResponse,
      macro: neutralMacro,
    })
  }

  // 5) 6 Negative controls — MUST produce 0 proposals on BOTH v50 and candidate (0 false positives).
  const flatBars = make60Bars({}, 100)
  const negChart = Result.getOrThrow(makeNativeChartEvidence({ symbol: 'AAPL', windowEndAt, bars: flatBars }))
  const negFunding = {
    bidMicros: '100000000',
    askMicros: '100020000',
    capitalMicros,
    cryptoFeeTier: null,
    displayedBidQuantityAtoms: '500000000000',
  }
  const richBars = make60Bars(
    {
      20: [99.8, 100.05, 99.4, 99.9],
      39: [100.0, 101.2, 99.95, 100.05],
      55: [99.7, 99.9, 99.45, 99.75],
      56: [99.75, 99.9, 99.48, 99.8],
      59: [99.9, 100.1, 99.85, 100.05],
    },
    100,
  )
  const richChart = Result.getOrThrow(makeNativeChartEvidence({ symbol: 'MSFT', windowEndAt, bars: richBars }))
  const validBox = boxForBars(richChart, 20, 20)
  const validResBox = boxForBars(richChart, 39, 39)
  const validBaseBox = boxForBars(richChart, 55, 56)

  const negativeCases: readonly {
    readonly id: string
    readonly chart: NativeChartEvidence
    readonly resp: JevResponse
  }[] = [
    {
      id: 'neg-low-presence-support',
      chart: richChart,
      resp: buildStage1Response({
        supportPresent: 0.25,
        supportBox: validBox,
        resistancePresent: 0.3,
        resistanceBox: validResBox,
        basePresent: 0.1,
        baseBox: validBaseBox,
      }),
    },
    {
      id: 'neg-zero-area-support',
      chart: richChart,
      resp: buildStage1Response({
        supportPresent: 0.95,
        supportBox: { ...validBox, right: validBox.left },
        resistancePresent: 0.95,
        resistanceBox: { ...validResBox, bottom: validResBox.top },
        basePresent: 0.95,
        baseBox: { ...validBaseBox, left: validBaseBox.right },
      }),
    },
    {
      id: 'neg-volume-panel',
      chart: richChart,
      resp: buildStage1Response({
        supportPresent: 0.95,
        supportBox: { top: 0.8, bottom: 0.92, left: 0.1, right: 0.9 },
        resistancePresent: 0.95,
        resistanceBox: { top: 0.78, bottom: 0.95, left: 0.2, right: 0.8 },
        basePresent: 0.95,
        baseBox: { top: 0.82, bottom: 0.94, left: 0.1, right: 0.9 },
      }),
    },
    {
      id: 'neg-genuinely-unfunded-flat',
      chart: negChart,
      resp: buildStage1Response({
        supportPresent: 0.95,
        supportBox: boxForBars(negChart, 20, 22),
        resistancePresent: 0.95,
        resistanceBox: boxForBars(negChart, 35, 37),
        basePresent: 0.95,
        baseBox: boxForBars(negChart, 55, 58),
      }),
    },
    {
      id: 'neg-base-presence-boundary',
      chart: richChart,
      resp: buildStage1Response({
        supportPresent: 0.05,
        supportBox: validBox,
        resistancePresent: 0.95,
        resistanceBox: validResBox,
        basePresent: 0.3,
        baseBox: validBaseBox,
      }),
    },
    {
      id: 'neg-short-missing-resistance-presence',
      chart: richChart,
      resp: buildStage1Response({
        supportPresent: 0.95,
        supportBox: validBox,
        resistancePresent: 0.2,
        resistanceBox: validResBox,
        basePresent: 0.05,
        baseBox: validBaseBox,
      }),
    },
  ]
  for (const nc of negativeCases) {
    scenarios.push({
      id: nc.id,
      category: 'negative_control',
      chart: nc.chart,
      funding: negFunding,
      boxResponse: nc.resp,
      macro: neutralMacro,
    })
  }

  return scenarios
}

const InputReceiptSchema = Schema.Struct({
  chartSource: Schema.Unknown,
  funding: Schema.Struct({
    bidMicros: Schema.String,
    askMicros: Schema.String,
    capitalMicros: Schema.String,
    cryptoFeeTier: Schema.NullOr(Schema.String),
    accountId: Schema.optionalKey(Schema.String),
    equityShortEligibility: Schema.optionalKey(Schema.Unknown),
    displayedBidQuantityAtoms: Schema.optionalKey(Schema.String),
    postStopCooldownSides: Schema.optionalKey(Schema.Array(Schema.Literals(['LONG', 'SHORT']))),
    tradeAnchoredContext: Schema.optionalKey(Schema.Unknown),
  }),
  boxResponse: Schema.Unknown,
  macro: Schema.optionalKey(Schema.Unknown),
})

const runStage1Suite = (scenarios: readonly BoxScenario[]) => {
  let v50Proposals = 0
  let candidateProposals = 0
  let positiveScenarios = 0
  let v50PositiveWithProposal = 0
  let candidatePositiveWithProposal = 0
  let negativeScenarios = 0
  let v50FalsePositives = 0
  let candidateFalsePositives = 0
  let v50InvalidPrices = 0
  let v50StructureNotId = 0
  let candidateRecoveredSupport = 0
  let candidateRecoveredResistance = 0
  let candidateRecoveredBase = 0
  let v50Stage1JsonBytes = 0
  let v50Stage1ZstdBytes = 0
  let candStage1JsonBytes = 0
  let candStage1ZstdBytes = 0

  for (const s of scenarios) {
    const v50Req = Result.getOrThrow(buildChartJevRequest({ chart: s.chart, protocol, funding: s.funding }))
    const candReq = Result.getOrThrow(
      buildJev116CandidateChartRequest({ chart: s.chart, protocol, funding: s.funding }),
    )
    v50Stage1JsonBytes += Buffer.byteLength(v50Req.body)
    v50Stage1ZstdBytes += zstdBytes(v50Req.body)
    candStage1JsonBytes += Buffer.byteLength(candReq.body)
    candStage1ZstdBytes += zstdBytes(candReq.body)

    const v50Assessed = Result.getOrThrow(
      chartAssessmentsFromBoxes({ chart: s.chart, protocol, funding: s.funding }, v50Req, s.boxResponse),
    )
    const source = {
      chart: s.chart,
      protocol,
      funding: s.funding,
      ...(s.macro === undefined ? {} : { macro: s.macro }),
    }
    const v50Props = Result.getOrThrow(buildProposalsFromAssessments(source, v50Assessed))

    const resolved = Result.getOrThrow(resolveFundedChartAssessmentsFromBoxes(source, v50Req, s.boxResponse))
    const candProps = Result.getOrThrow(buildProposalsFromAssessments(source, resolved.assessments))

    v50Proposals += v50Props.length
    candidateProposals += candProps.length
    if (resolved.diagnostics.recoveredAnchors.support) candidateRecoveredSupport++
    if (resolved.diagnostics.recoveredAnchors.resistance) candidateRecoveredResistance++
    if (resolved.diagnostics.recoveredAnchors.base) candidateRecoveredBase++
    for (const r of resolved.diagnostics.v50WouldRejectReasons) {
      if (r.reason === 'INVALID_PROTECTIVE_PRICES') v50InvalidPrices++
      if (r.reason === 'STRUCTURE_NOT_IDENTIFIED') v50StructureNotId++
    }

    if (s.category === 'negative_control') {
      negativeScenarios++
      if (v50Props.length > 0) v50FalsePositives++
      if (candProps.length > 0) candidateFalsePositives++
    } else {
      positiveScenarios++
      if (v50Props.length > 0) v50PositiveWithProposal++
      if (candProps.length > 0) candidatePositiveWithProposal++
    }
  }

  return {
    totalScenarios: scenarios.length,
    positiveScenarios,
    negativeScenarios,
    v50: {
      totalProposals: v50Proposals,
      positiveWithProposal: v50PositiveWithProposal,
      recoveryRate: positiveScenarios > 0 ? v50PositiveWithProposal / positiveScenarios : null,
      falsePositives: v50FalsePositives,
      invalidProtectivePriceRejections: v50InvalidPrices,
      structureNotIdentifiedRejections: v50StructureNotId,
      meanJsonBytes: scenarios.length > 0 ? Math.round(v50Stage1JsonBytes / scenarios.length) : 0,
      meanZstdBytes: scenarios.length > 0 ? Math.round(v50Stage1ZstdBytes / scenarios.length) : 0,
    },
    candidate: {
      totalProposals: candidateProposals,
      positiveWithProposal: candidatePositiveWithProposal,
      recoveryRate: positiveScenarios > 0 ? candidatePositiveWithProposal / positiveScenarios : null,
      falsePositives: candidateFalsePositives,
      recoveredAnchors: {
        support: candidateRecoveredSupport,
        resistance: candidateRecoveredResistance,
        base: candidateRecoveredBase,
      },
      meanJsonBytes: scenarios.length > 0 ? Math.round(candStage1JsonBytes / scenarios.length) : 0,
      meanZstdBytes: scenarios.length > 0 ? Math.round(candStage1ZstdBytes / scenarios.length) : 0,
    },
    deltaProposals: candidateProposals - v50Proposals,
    deltaRecoveryRate:
      positiveScenarios > 0 ? (candidatePositiveWithProposal - v50PositiveWithProposal) / positiveScenarios : null,
  }
}

const makeSyntheticProposal = (input: {
  readonly symbol: string
  readonly setup: NativeEntryProposal['source']['setup']
  readonly chart: NativeChartEvidence
  readonly assessmentsHash: string
  readonly gainMicros: bigint
  readonly lossMicros: bigint
  readonly stopMicros: bigint
  readonly entryMicros: bigint
  readonly targetMicros: bigint
}): NativeEntryProposal => {
  const first = input.chart.bars[0]!
  const last = input.chart.bars[input.chart.bars.length - 1]!
  const material = {
    schemaVersion: 'bayn.entry-proposal.v1' as const,
    symbol: input.symbol,
    source:
      input.setup === EntrySetup.BaseBreakout
        ? {
            setup: EntrySetup.BaseBreakout as const,
            firstBarId: first.id,
            lastBarId: input.chart.bars[1]!.id,
            targetBasis: 'PROJECTED_MEASURED_BASE_RANGE' as const,
          }
        : {
            setup: EntrySetup.SupportRecovery as const,
            supportBarId: first.id,
            resistanceBarId: input.chart.bars[2]!.id,
            targetBasis: 'OBSERVED_RESISTANCE' as const,
          },
    barsHash: input.chart.barsHash,
    chartAssessmentsHash: input.assessmentsHash,
    sourceStartAt: first.timestamp,
    sourceEndAt: last.timestamp,
    maximumHoldingMinutes: 45,
    maximumEntryPriceMicros: input.entryMicros.toString(),
    stopPriceMicros: input.stopMicros.toString(),
    stopLimitPriceMicros: (input.stopMicros - 50_000n).toString(),
    profitLimitPriceMicros: input.targetMicros.toString(),
    funding: {
      maximumQuantityAtoms: '100000000000',
      receivedQuantityAtoms: '100000000000',
      maximumTargetWeight: 0.18,
      acquisitionCostMicros: (input.entryMicros * 100n).toString(),
      estimatedStopNetMicros: (input.entryMicros * 100n - input.lossMicros).toString(),
      estimatedTargetNetMicros: (input.entryMicros * 100n + input.gainMicros).toString(),
    },
  }
  const fixedMaterial = { ...material, sourceEndAt: input.chart.windowEndAt }
  return { ...fixedMaterial, proposalId: Result.getOrThrow(canonicalHashV1Result(fixedMaterial)) }
}

const scoreAnswer = (
  probs: readonly [number, number, number, number, number],
  legend: Readonly<Record<string, string>>,
) => {
  const score = probs.reduce((sum, p, i) => sum + p * i, 0)
  return {
    type: 'score' as const,
    score,
    confidence: Math.max(...probs),
    probabilities: { '0': probs[0], '1': probs[1], '2': probs[2], '3': probs[3], '4': probs[4] },
    legend: { ...legend },
  }
}

const buildStage2MockResponse = (
  request: JevRequest,
  spec: {
    readonly setup: number
    readonly stop: number
    readonly cleanliness: readonly [number, number, number, number, number]
    readonly momentum: readonly [number, number, number, number, number]
    readonly path: readonly [number, number, number, number, number]
    readonly exhaustion: number
    readonly regimeIdentifiable?: number
    readonly continuationRoom?: number
  },
  proposalSetup: NativeEntryProposal['source']['setup'],
): JevResponse => {
  const names = compositeQuestionNames(proposalSetup)
  const answers: Record<string, JevResponse['answers'][string]> = {}
  const legendOf = (name: string) => {
    const q = request.questions[name]
    if (q?.type !== 'score') return { '0': '0', '1': '1', '2': '2', '3': '3', '4': '4' }
    return Object.fromEntries(q.criteria.map((c, i) => [String(i), c]))
  }
  answers[names.setup] = { type: 'noul', noul: spec.setup }
  answers[names.stop] = { type: 'noul', noul: spec.stop }
  answers[names.cleanliness] = scoreAnswer(spec.cleanliness, legendOf(names.cleanliness))
  answers[names.momentum] = scoreAnswer(spec.momentum, legendOf(names.momentum))
  answers[names.path] = scoreAnswer(spec.path, legendOf(names.path))
  const rest = Number(((1 - spec.exhaustion) / 3).toFixed(4))
  const trend = Number((1 - spec.exhaustion - rest * 2).toFixed(4))
  const regimeProbs: Record<string, number> = {
    clean_trend_continuation: Math.max(0, trend),
    range_breakout: rest,
    choppy_range: rest,
    exhaustion_reversal: spec.exhaustion,
  }
  const topChoice = Object.entries(regimeProbs).toSorted((a, b) => b[1] - a[1])[0]![0]
  answers['intraday_regime'] = {
    type: 'choice',
    choice: topChoice,
    confidence: regimeProbs[topChoice] ?? 0.5,
    probabilities: regimeProbs,
  }
  if (candidateRegimeIdentifiableName in request.questions) {
    answers[candidateRegimeIdentifiableName] = { type: 'noul', noul: spec.regimeIdentifiable ?? 0.9 }
  }
  const contName = speculativeContinuationQuestionName(proposalSetup)
  if (contName in request.questions) {
    answers[contName] = { type: 'noul', noul: spec.continuationRoom ?? 0.75 }
  }
  return Result.getOrThrow(
    decodeJevResponse(request, { model: request.model, answers, usage: { input_tokens: 2100, output_tokens: 0 } }),
  )
}

const runStage2Suite = () => {
  const windowEndAt = '2026-12-18T15:30:00.000Z'
  const bars = make60Bars(
    {
      0: [99.8, 100.0, 99.4, 99.8],
      1: [99.8, 100.0, 99.45, 99.9],
      2: [99.9, 102.5, 99.85, 100.1],
      59: [100.0, 100.2, 99.95, 100.15],
    },
    100.05,
  )
  const makeChartAssessments = (symbol: string) => {
    const chart = Result.getOrThrow(makeNativeChartEvidence({ symbol, windowEndAt, bars }))
    const assessments = {
      schemaVersion: 'bayn.chart-assessments.v4' as const,
      symbol,
      windowEndAt,
      barsHash: chart.barsHash,
      pngHash: chart.pngHash,
      support: {
        presence: { status: 'ASSESSED' as const, probability: 0.9 },
        anchor: { status: 'ASSESSED' as const, barId: chart.bars[0]!.id, probability: 0.9 },
      },
      resistance: {
        presence: { status: 'ASSESSED' as const, probability: 0.9 },
        anchor: { status: 'ASSESSED' as const, barId: chart.bars[2]!.id, probability: 0.9 },
      },
      base: {
        presence: { status: 'ASSESSED' as const, probability: 0.9 },
        first: { status: 'ASSESSED' as const, barId: chart.bars[0]!.id, probability: 0.9 },
        last: { status: 'ASSESSED' as const, barId: chart.bars[1]!.id, probability: 0.9 },
      },
    }
    const assessmentsHash = Result.getOrThrow(canonicalHashV1Result(assessments))
    return { chart, assessments, assessmentsHash }
  }

  let v50TotalEvMicros = 0n
  let candTotalEvMicros = 0n
  let v50RrSum = 0
  let candRrSum = 0
  let pairCount = 0
  let v50Stage2JsonBytes = 0
  let v50Stage2ZstdBytes = 0
  let candStage2JsonBytes = 0
  let candStage2ZstdBytes = 0
  const funding = {
    bidMicros: '100000000',
    askMicros: '100020000',
    capitalMicros: '92773000000',
    cryptoFeeTier: null,
    displayedBidQuantityAtoms: '500000000000',
  }

  // 8 competing pairs: low-R:R (~0.35) high-aesthetic setup vs asymmetric (~2.0-2.7 R:R) slightly lower aesthetic setup
  for (let i = 0; i < 8; i++) {
    const lowSym = makeChartAssessments('AAPL')
    const highSym = makeChartAssessments('NVDA')
    const lossMicros = 65_000_000n // unchanged $65 risk budget
    const lowGain = 22_000_000n + BigInt(i) * 500_000n // ~0.34-0.39 R:R
    const highGain = 130_000_000n + BigInt(i) * 6_500_000n // ~2.0-2.7 R:R

    const lowProp = makeSyntheticProposal({
      symbol: 'AAPL',
      setup: EntrySetup.SupportRecovery,
      chart: lowSym.chart,
      assessmentsHash: lowSym.assessmentsHash,
      gainMicros: lowGain,
      lossMicros,
      stopMicros: 99_300_000n,
      entryMicros: 100_000_000n,
      targetMicros: 100_250_000n,
    })
    const highProp = makeSyntheticProposal({
      symbol: 'NVDA',
      setup: EntrySetup.BaseBreakout,
      chart: highSym.chart,
      assessmentsHash: highSym.assessmentsHash,
      gainMicros: highGain,
      lossMicros,
      stopMicros: 99_300_000n,
      entryMicros: 100_000_000n,
      targetMicros: 102_000_000n,
    })

    const v50LowReq = Result.getOrThrow(
      makeCompositeEntryJudgmentRequest({
        model: jevModel,
        chart: lowSym.chart,
        assessments: lowSym.assessments,
        proposals: [lowProp],
        funding,
        macro: neutralMacro,
        expectedBarCount: 60,
      }),
    )!
    const v50HighReq = Result.getOrThrow(
      makeCompositeEntryJudgmentRequest({
        model: jevModel,
        chart: highSym.chart,
        assessments: highSym.assessments,
        proposals: [highProp],
        funding,
        macro: neutralMacro,
        expectedBarCount: 60,
      }),
    )!
    const candLowReq = Result.getOrThrow(
      buildJev116CandidateEntryRequest({
        chart: lowSym.chart,
        assessments: lowSym.assessments,
        proposals: [lowProp],
        funding,
        macro: neutralMacro,
        expectedBarCount: 60,
      }),
    )!
    const candHighReq = Result.getOrThrow(
      buildJev116CandidateEntryRequest({
        chart: highSym.chart,
        assessments: highSym.assessments,
        proposals: [highProp],
        funding,
        macro: neutralMacro,
        expectedBarCount: 60,
      }),
    )!

    v50Stage2JsonBytes += Buffer.byteLength(v50LowReq.body) + Buffer.byteLength(v50HighReq.body)
    v50Stage2ZstdBytes += zstdBytes(v50LowReq.body) + zstdBytes(v50HighReq.body)
    candStage2JsonBytes += Buffer.byteLength(candLowReq.body) + Buffer.byteLength(candHighReq.body)
    candStage2ZstdBytes += zstdBytes(candLowReq.body) + zstdBytes(candHighReq.body)

    const lowSpec = {
      setup: 0.9,
      stop: 0.9,
      cleanliness: [0, 0, 0.05, 0.15, 0.8] as const,
      momentum: [0, 0, 0.05, 0.15, 0.8] as const,
      path: [0, 0, 0.05, 0.15, 0.8] as const,
      exhaustion: 0.05,
      continuationRoom: 0.65,
    }
    const highSpec = {
      setup: 0.8,
      stop: 0.8,
      cleanliness: [0, 0, 0.2, 0.6, 0.2] as const,
      momentum: [0, 0, 0.2, 0.6, 0.2] as const,
      path: [0, 0, 0.2, 0.6, 0.2] as const,
      exhaustion: 0.1,
      continuationRoom: 0.85,
    }

    const v50LowResp = buildStage2MockResponse(v50LowReq.request, lowSpec, lowProp.source.setup)
    const v50HighResp = buildStage2MockResponse(v50HighReq.request, highSpec, highProp.source.setup)
    const v50LowRank = Result.getOrThrow(readCompositeRank(lowProp, v50LowResp))
    const v50HighRank = Result.getOrThrow(readCompositeRank(highProp, v50HighResp))
    const v50Selected = v50LowRank >= v50HighRank ? lowProp : highProp
    const v50SelectedProb = v50LowRank >= v50HighRank ? 8_500n : 7_500n
    const v50Ev =
      (v50SelectedProb * nativeModeledGainMicros(v50Selected) -
        (10_000n - v50SelectedProb) * nativeModeledLossMicros(v50Selected)) /
      10_000n

    const candLowEval = Result.getOrThrow(
      evaluateJev116CandidateProposals({
        proposals: [lowProp],
        response: buildStage2MockResponse(candLowReq.request, lowSpec, lowProp.source.setup),
        verifiedRequest: candLowReq.request,
      }),
    )
    const candHighEval = Result.getOrThrow(
      evaluateJev116CandidateProposals({
        proposals: [highProp],
        response: buildStage2MockResponse(candHighReq.request, highSpec, highProp.source.setup),
        verifiedRequest: candHighReq.request,
      }),
    )
    const candSelected = selectJev116CandidateEntries([...candLowEval.supported, ...candHighEval.supported], 1)[0]!

    v50TotalEvMicros += v50Ev
    candTotalEvMicros += candSelected.modeledEvMicros
    v50RrSum += Number(nativeModeledGainMicros(v50Selected)) / Number(nativeModeledLossMicros(v50Selected))
    candRrSum += Number(candSelected.modeledGainMicros) / Number(candSelected.modeledLossMicros)
    pairCount++
  }

  // 4 bimodal Score trap scenarios (`[0.5, 0, 0, 0, 0.5]`, mean score = 2.0)
  let bimodalRejectedCount = 0
  const trapSym = makeChartAssessments('META')
  const trapProp = makeSyntheticProposal({
    symbol: 'META',
    setup: EntrySetup.SupportRecovery,
    chart: trapSym.chart,
    assessmentsHash: trapSym.assessmentsHash,
    gainMicros: 130_000_000n,
    lossMicros: 65_000_000n,
    stopMicros: 99_300_000n,
    entryMicros: 100_000_000n,
    targetMicros: 102_000_000n,
  })
  const trapReq = Result.getOrThrow(
    buildJev116CandidateEntryRequest({
      chart: trapSym.chart,
      assessments: trapSym.assessments,
      proposals: [trapProp],
      funding,
      macro: neutralMacro,
      expectedBarCount: 60,
    }),
  )!
  for (let i = 0; i < 4; i++) {
    const trapResp = buildStage2MockResponse(
      trapReq.request,
      {
        setup: 0.85,
        stop: 0.85,
        cleanliness: i === 0 ? [0.5, 0, 0, 0, 0.5] : [0, 0, 0, 0.5, 0.5],
        momentum: i === 1 ? [0.45, 0, 0.05, 0, 0.5] : [0, 0, 0, 0.5, 0.5],
        path: i >= 2 ? [0.4, 0.05, 0.05, 0, 0.5] : [0, 0, 0, 0.5, 0.5],
        exhaustion: 0.1,
      },
      trapProp.source.setup,
    )
    const evaluated = Result.getOrThrow(
      evaluateJev116CandidateProposals({ proposals: [trapProp], response: trapResp, verifiedRequest: trapReq.request }),
    )
    if (evaluated.rejections.some((r) => r.reason === 'BIMODAL_OR_TAIL_SCORE_RISK')) {
      bimodalRejectedCount++
    }
  }

  // 2 unidentifiable-regime companion Noul traps
  let unidentifiableNeutralizedCount = 0
  for (let i = 0; i < 2; i++) {
    const noiseResp = buildStage2MockResponse(
      trapReq.request,
      {
        setup: 0.85,
        stop: 0.85,
        cleanliness: [0, 0, 0.1, 0.5, 0.4],
        momentum: [0, 0, 0.1, 0.5, 0.4],
        path: [0, 0, 0.1, 0.5, 0.4],
        exhaustion: 0.9,
        regimeIdentifiable: 0.25,
      },
      trapProp.source.setup,
    )
    const evaluated = Result.getOrThrow(
      evaluateJev116CandidateProposals({
        proposals: [trapProp],
        response: noiseResp,
        verifiedRequest: trapReq.request,
      }),
    )
    if (
      evaluated.supported[0] !== undefined &&
      !evaluated.supported[0].regimeIdentifiable &&
      evaluated.supported[0].effectiveExhaustion === jev116ResearchCandidatePolicy.neutralExhaustionProbability
    ) {
      unidentifiableNeutralizedCount++
    }
  }

  // 2 option-order permutation stability probes
  const permutedReq = Result.getOrThrow(buildPermutedRegimeProbeRequest(trapReq.request))
  const stablePrimary = buildStage2MockResponse(
    trapReq.request,
    {
      setup: 0.85,
      stop: 0.85,
      cleanliness: [0, 0, 0.1, 0.5, 0.4],
      momentum: [0, 0, 0.1, 0.5, 0.4],
      path: [0, 0, 0.1, 0.5, 0.4],
      exhaustion: 0.1,
    },
    trapProp.source.setup,
  )
  const unstablePermuted = buildStage2MockResponse(
    permutedReq.request,
    {
      setup: 0.85,
      stop: 0.85,
      cleanliness: [0, 0, 0.1, 0.5, 0.4],
      momentum: [0, 0, 0.1, 0.5, 0.4],
      path: [0, 0, 0.1, 0.5, 0.4],
      exhaustion: 0.65,
    },
    trapProp.source.setup,
  )
  const stabilityPass = Result.getOrThrow(checkRegimeOrderStability(stablePrimary, stablePrimary)).stable
  const stabilityFailCaught = !Result.getOrThrow(checkRegimeOrderStability(stablePrimary, unstablePermuted)).stable

  return {
    totalScenarios: pairCount + 4 + 2 + 2,
    competingPairs: pairCount,
    v50: {
      meanSelectedRr: pairCount > 0 ? Number((v50RrSum / pairCount).toFixed(4)) : 0,
      meanModeledEvMicros: (v50TotalEvMicros / BigInt(Math.max(1, pairCount))).toString(),
      meanJsonBytes: pairCount > 0 ? Math.round(v50Stage2JsonBytes / (pairCount * 2)) : 0,
      meanZstdBytes: pairCount > 0 ? Math.round(v50Stage2ZstdBytes / (pairCount * 2)) : 0,
    },
    candidate: {
      meanSelectedRr: pairCount > 0 ? Number((candRrSum / pairCount).toFixed(4)) : 0,
      meanModeledEvMicros: (candTotalEvMicros / BigInt(Math.max(1, pairCount))).toString(),
      bimodalTrapsRejected: bimodalRejectedCount,
      unidentifiableRegimesNeutralized: unidentifiableNeutralizedCount,
      orderStabilityChecks: { stableAccepted: stabilityPass, unstableFlagged: stabilityFailCaught },
      meanJsonBytes: pairCount > 0 ? Math.round(candStage2JsonBytes / (pairCount * 2)) : 0,
      meanZstdBytes: pairCount > 0 ? Math.round(candStage2ZstdBytes / (pairCount * 2)) : 0,
    },
    deltaMeanModeledEvMicros: ((candTotalEvMicros - v50TotalEvMicros) / BigInt(Math.max(1, pairCount))).toString(),
  }
}

export const runJev116CandidateBenchmark = (privateInputPath?: string) => {
  if (privateInputPath !== undefined) {
    const raw: unknown = JSON.parse(readFileSync(privateInputPath, 'utf8'))
    const decoded = Schema.decodeUnknownSync(Schema.Array(InputReceiptSchema), strictParseOptions)(raw)
    const scenarios: BoxScenario[] = decoded.map((row, idx) => {
      const chart = Result.getOrThrow(makeNativeChartEvidence(row.chartSource))
      const funding = row.funding as Parameters<typeof buildChartJevRequest>[0]['funding']
      const boxResponse = row.boxResponse as JevResponse
      return {
        id: `receipt-${idx + 1}`,
        category: 'resistance_shelf_long',
        chart,
        funding,
        boxResponse,
        ...(row.macro === undefined ? {} : { macro: row.macro as MacroContext }),
      }
    })
    return {
      schemaVersion: 'bayn.jev116-candidate-benchmark.v1' as const,
      mode: 'OFFLINE_PRIVATE_STAGE1_RECEIPTS' as const,
      researchOnly: true as const,
      executionAuthority: 'none' as const,
      model: jevModel,
      policy: jev116ResearchCandidatePolicy.schemaVersion,
      stage1: runStage1Suite(scenarios),
      stage2: null,
    }
  }

  return {
    schemaVersion: 'bayn.jev116-candidate-benchmark.v1' as const,
    mode: 'BENCHMARK_SYNTHETIC_CONTROL_VS_CANDIDATE' as const,
    researchOnly: true as const,
    executionAuthority: 'none' as const,
    model: jevModel,
    policy: jev116ResearchCandidatePolicy.schemaVersion,
    stage1: runStage1Suite(makeDefaultStage1Scenarios()),
    stage2: runStage2Suite(),
  }
}

const usage =
  'Usage: bun services/bayn/tools/jev/jev116-candidate-benchmark.ts [--format json] [--input <private-stage1-receipts.json>] | --help'

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.includes('--help')) {
    console.log(usage)
    process.exit(0)
  }
  let inputPath: string | undefined
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    const value = args[i + 1]
    if (flag === '--format') {
      if (value !== 'json') throw new Error(`Unsupported format: ${String(value)}. ${usage}`)
      i++
    } else if (flag === '--input') {
      if (value === undefined || value.trim().length === 0 || value.startsWith('--')) {
        throw new Error(`Missing --input path. ${usage}`)
      }
      inputPath = value
      i++
    } else {
      throw new Error(`Unknown argument: ${String(flag)}. ${usage}`)
    }
  }
  console.log(JSON.stringify(runJev116CandidateBenchmark(inputPath), null, 2))
}
