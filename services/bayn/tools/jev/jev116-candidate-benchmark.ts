import { readFileSync, writeFileSync } from 'node:fs'
import { constants, zstdCompressSync } from 'node:zlib'
import { Result, Schema } from 'effect'

import type { EquityShortEligibility } from '@/src/execution/equity-short'
import { canonicalHashV1Result } from '@/src/hash'
import { ChartSourceSchema, makeNativeChartEvidence, type NativeChartEvidence } from '@/src/jev/chart-evidence'
import { candleProjection } from '@/src/jev/chart-projection'
import { buildChartJevRequest, chartAssessmentsFromBoxes } from '@/src/jev/chart-questions'
import { makeCompositeEntryJudgmentRequest } from '@/src/jev/composite-questions'
import { compositeQuestionNames, readCompositeRank } from '@/src/jev/composite-scoring'
import { decodeJevResponse, jevModel, JevResponseSchema, type JevRequest, type JevResponse } from '@/src/jev/contract'
import { CurrentEntryHandoffSchema } from '@/src/jev/entry-inference-evidence'
import {
  CandidateEntryInferenceInputSchema,
  compositeEntryContext,
  verifyEntryInferenceSource,
} from '@/src/jev/entry-inference-input'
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
  proposalEconomicIdentityHash,
  resolveAdditiveStage1Recovery,
  resolveFundedChartAssessmentsFromBoxes,
  selectJev116CandidateEntries,
  speculativeContinuationQuestionName,
  type Stage1ArmComparison,
} from '@/src/jev/jev116-research-candidate'
import {
  isShortEntryProposal,
  nativeModeledGainMicros,
  nativeModeledLossMicros,
  type NativeEntryProposal,
} from '@/src/jev/native-entry-proposal'
import { ShortEntrySetup } from '@/src/jev/short-entry'
import {
  decodeJevProtocol,
  defaultJevProtocolDocument,
  jevDocumentsByVersion,
  JevProtocolSchema,
} from '@/src/jev/protocol'
import { hasBoxChartProtocol, hasCompositeEntryProtocol } from '@/src/jev/protocol-features'
import { equityMacroContext, MacroContextSchema, type MacroContext } from '@/src/jev/v47-equity-policy'
import { Sha256Schema, strictParseOptions } from '@/src/schemas'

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

const SupportedBoxProtocolVersionSchema = Schema.Literals([
  'bayn.jev.protocol.v47',
  'bayn.jev.protocol.v49',
  'bayn.jev.protocol.v50',
  'bayn.jev.protocol.v51',
])

const CompactStage1ReceiptSchema = Schema.Struct({
  receiptId: Schema.optionalKey(Schema.NonEmptyString),
  chartSource: ChartSourceSchema,
  funding: CandidateEntryInferenceInputSchema.fields.funding,
  boxResponse: JevResponseSchema,
  protocol: Schema.optionalKey(JevProtocolSchema),
  protocolVersion: Schema.optionalKey(SupportedBoxProtocolVersionSchema),
  macro: Schema.optionalKey(MacroContextSchema),
  visualRequestHash: Schema.optionalKey(Sha256Schema),
  visualResponseHash: Schema.optionalKey(Sha256Schema),
})

const BaynHandoffStage1ReceiptSchema = Schema.Struct({
  input: CandidateEntryInferenceInputSchema,
  handoff: CurrentEntryHandoffSchema,
})

const RetainedStage1ReceiptSchema = Schema.Union([BaynHandoffStage1ReceiptSchema, CompactStage1ReceiptSchema])

const decodeRetainedReceipt = Schema.decodeUnknownSync(RetainedStage1ReceiptSchema, strictParseOptions)

const parseReceiptRows = (rawText: string): readonly unknown[] => {
  const trimmed = rawText.trim()
  if (trimmed.length === 0) return []
  if (trimmed.startsWith('[')) {
    const parsed: unknown = JSON.parse(trimmed)
    if (!Array.isArray(parsed)) throw new Error('Expected JSON array or NDJSON receipt rows')
    return parsed
  }
  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as unknown)
}

const incrementCounter = (counts: Record<string, number>, key: string) => {
  counts[key] = (counts[key] ?? 0) + 1
}

const nearestRankP95 = (values: readonly number[]): number => {
  if (values.length === 0) return 0
  const sorted = values.toSorted((a, b) => a - b)
  const index = Math.max(0, Math.ceil(sorted.length * 0.95) - 1)
  return sorted[index] ?? 0
}

interface ArmDecompositionAccumulator {
  totalProposals: number
  receiptsWithProposal: number
  receiptDecomposition: {
    noChangeEmpty: number
    noChangeIdenticalRow: number
    sameEconomicsDifferentProposalId: number
    genuinelyNewRowRecovered: number
    existingRowAlteredOrDropped: number
  }
  proposalDecomposition: {
    baselineTotalProposals: number
    armTotalProposals: number
    unchangedExactProposalId: number
    unchangedEconomicPlanChangedProposalId: number
    alteredOriginalProposals: number
    droppedOriginalProposals: number
    addedOnEmptyBaselineRows: number
    addedOnExistingFundedRows: number
  }
  bySetupRecoveredOnEmptyBaseline: Record<string, number>
  byRecoveryMechanismOnEmptyBaseline: {
    RESISTANCE_ONLY: number
    BASE_ONLY: number
    SUPPORT_ONLY: number
    MULTIPLE: number
  }
  recoveredEmptyBaselineProposalsWithRrGe5000Bps: number
  sameRowMissingSetupCandidatesExcluded: number
  stage2CallsByCut: Map<string, number>
  incrementalFreshStage2CallsByCut: Map<string, number>
  totalStage2CallsRequired: number
  reusedBaselineStage2Calls: number
  freshStage2CallsRequired: number
  incrementalFreshStage2Calls: number
  stage2SerializedCalls: number
  stage2SkippedNonCompositeProposals: number
  stage2TotalQuestions: number
  stage2MaxQuestionsPerCall: number
  stage2JsonBytesSum: number
  stage2ZstdBytesSum: number
  stage2MaxJsonBytes: number
}

const makeArmAccumulator = (): ArmDecompositionAccumulator => ({
  totalProposals: 0,
  receiptsWithProposal: 0,
  receiptDecomposition: {
    noChangeEmpty: 0,
    noChangeIdenticalRow: 0,
    sameEconomicsDifferentProposalId: 0,
    genuinelyNewRowRecovered: 0,
    existingRowAlteredOrDropped: 0,
  },
  proposalDecomposition: {
    baselineTotalProposals: 0,
    armTotalProposals: 0,
    unchangedExactProposalId: 0,
    unchangedEconomicPlanChangedProposalId: 0,
    alteredOriginalProposals: 0,
    droppedOriginalProposals: 0,
    addedOnEmptyBaselineRows: 0,
    addedOnExistingFundedRows: 0,
  },
  bySetupRecoveredOnEmptyBaseline: {
    SUPPORT_RECOVERY: 0,
    BASE_BREAKOUT: 0,
    RESISTANCE_REJECTION: 0,
    BASE_BREAKDOWN: 0,
  },
  byRecoveryMechanismOnEmptyBaseline: {
    RESISTANCE_ONLY: 0,
    BASE_ONLY: 0,
    SUPPORT_ONLY: 0,
    MULTIPLE: 0,
  },
  recoveredEmptyBaselineProposalsWithRrGe5000Bps: 0,
  sameRowMissingSetupCandidatesExcluded: 0,
  stage2CallsByCut: new Map<string, number>(),
  incrementalFreshStage2CallsByCut: new Map<string, number>(),
  totalStage2CallsRequired: 0,
  reusedBaselineStage2Calls: 0,
  freshStage2CallsRequired: 0,
  incrementalFreshStage2Calls: 0,
  stage2SerializedCalls: 0,
  stage2SkippedNonCompositeProposals: 0,
  stage2TotalQuestions: 0,
  stage2MaxQuestionsPerCall: 0,
  stage2JsonBytesSum: 0,
  stage2ZstdBytesSum: 0,
  stage2MaxJsonBytes: 0,
})

const recordStage2PayloadSize = (
  acc: ArmDecompositionAccumulator,
  input: {
    readonly model: JevResponse['model']
    readonly chart: NativeChartEvidence
    readonly assessments: Parameters<typeof makeCompositeEntryJudgmentRequest>[0]['assessments']
    readonly proposals: readonly NativeEntryProposal[]
    readonly funding: Parameters<typeof makeCompositeEntryJudgmentRequest>[0]['funding']
    readonly macro: MacroContext
  },
) => {
  const compositeProposals = input.proposals.filter((p) => p.source.setup !== ShortEntrySetup.BaseBreakdown)
  acc.stage2SkippedNonCompositeProposals += input.proposals.length - compositeProposals.length
  if (compositeProposals.length === 0) return
  const preparedEntry = Result.getOrThrow(
    makeCompositeEntryJudgmentRequest({
      model: input.model,
      chart: input.chart,
      assessments: input.assessments,
      proposals: compositeProposals,
      funding: input.funding,
      macro: input.macro,
      expectedBarCount: input.chart.barCount,
    }),
  )
  if (preparedEntry === null) return
  const jsonBytes = Buffer.byteLength(preparedEntry.body)
  const compressedBytes = zstdBytes(preparedEntry.body)
  const questionCount = Object.keys(preparedEntry.request.questions).length
  acc.stage2SerializedCalls++
  acc.stage2TotalQuestions += questionCount
  if (questionCount > acc.stage2MaxQuestionsPerCall) acc.stage2MaxQuestionsPerCall = questionCount
  acc.stage2JsonBytesSum += jsonBytes
  acc.stage2ZstdBytesSum += compressedBytes
  if (jsonBytes > acc.stage2MaxJsonBytes) acc.stage2MaxJsonBytes = jsonBytes
}

const recordArmComparison = (
  acc: ArmDecompositionAccumulator,
  baselineProposals: readonly NativeEntryProposal[],
  armProposals: readonly NativeEntryProposal[],
  comparison: Stage1ArmComparison,
  windowEndAt: string,
  sameRowMissingSetupCandidatesExcluded = 0,
) => {
  acc.totalProposals += armProposals.length
  if (armProposals.length > 0) acc.receiptsWithProposal++
  acc.sameRowMissingSetupCandidatesExcluded += sameRowMissingSetupCandidatesExcluded

  switch (comparison.receiptClass) {
    case 'NO_CHANGE_EMPTY':
      acc.receiptDecomposition.noChangeEmpty++
      break
    case 'NO_CHANGE_IDENTICAL_ROW':
      acc.receiptDecomposition.noChangeIdenticalRow++
      break
    case 'SAME_ECONOMICS_CHANGED_PROPOSAL_ID':
      acc.receiptDecomposition.sameEconomicsDifferentProposalId++
      break
    case 'GENUINELY_NEW_ROW_RECOVERED':
      acc.receiptDecomposition.genuinelyNewRowRecovered++
      if (comparison.recoveryMechanism !== 'NONE') {
        acc.byRecoveryMechanismOnEmptyBaseline[comparison.recoveryMechanism]++
      }
      for (const p of armProposals) {
        incrementCounter(acc.bySetupRecoveredOnEmptyBaseline, p.source.setup)
        const gain = nativeModeledGainMicros(p)
        const loss = nativeModeledLossMicros(p)
        if (loss > 0n && gain * 10_000n >= loss * 5_000n) {
          acc.recoveredEmptyBaselineProposalsWithRrGe5000Bps++
        }
      }
      break
    case 'EXISTING_ROW_ALTERED_OR_DROPPED':
      acc.receiptDecomposition.existingRowAlteredOrDropped++
      break
  }

  acc.proposalDecomposition.baselineTotalProposals += baselineProposals.length
  acc.proposalDecomposition.armTotalProposals += armProposals.length
  acc.proposalDecomposition.unchangedExactProposalId += comparison.unchangedExactProposalId
  acc.proposalDecomposition.unchangedEconomicPlanChangedProposalId += comparison.unchangedEconomicPlanChangedProposalId
  acc.proposalDecomposition.alteredOriginalProposals += comparison.alteredOriginalProposals
  acc.proposalDecomposition.droppedOriginalProposals += comparison.droppedOriginalProposals
  acc.proposalDecomposition.addedOnEmptyBaselineRows += comparison.addedOnEmptyBaselineRows
  acc.proposalDecomposition.addedOnExistingFundedRows += comparison.addedOnExistingFundedRows

  if (armProposals.length > 0) {
    acc.totalStage2CallsRequired++
    acc.stage2CallsByCut.set(windowEndAt, (acc.stage2CallsByCut.get(windowEndAt) ?? 0) + 1)
    if (comparison.reusesBaselineStage2Judgment) {
      acc.reusedBaselineStage2Calls++
    }
    if (comparison.requiresFreshStage2Inference) {
      acc.freshStage2CallsRequired++
      acc.incrementalFreshStage2Calls++
      acc.incrementalFreshStage2CallsByCut.set(
        windowEndAt,
        (acc.incrementalFreshStage2CallsByCut.get(windowEndAt) ?? 0) + 1,
      )
    }
  }
}

const summarizeArmAccumulator = (acc: ArmDecompositionAccumulator, includeExcludedCount: boolean) => ({
  totalProposals: acc.totalProposals,
  receiptsWithProposal: acc.receiptsWithProposal,
  receiptDecomposition: acc.receiptDecomposition,
  proposalDecomposition: {
    ...acc.proposalDecomposition,
    totalOriginalEconomicPlansPreserved:
      acc.proposalDecomposition.unchangedExactProposalId +
      acc.proposalDecomposition.unchangedEconomicPlanChangedProposalId,
  },
  bySetupRecoveredOnEmptyBaseline: acc.bySetupRecoveredOnEmptyBaseline,
  byRecoveryMechanismOnEmptyBaseline: acc.byRecoveryMechanismOnEmptyBaseline,
  recoveredEmptyBaselineProposalsWithRrGe5000Bps: acc.recoveredEmptyBaselineProposalsWithRrGe5000Bps,
  ...(includeExcludedCount ? { sameRowMissingSetupCandidatesExcluded: acc.sameRowMissingSetupCandidatesExcluded } : {}),
})

const summarizeArmStage2Budget = (acc: ArmDecompositionAccumulator, baselineStage2Calls: number) => {
  const cutCounts = [...acc.stage2CallsByCut.values()]
  const activeCuts = cutCounts.length
  const totalCalls = acc.totalStage2CallsRequired
  return {
    totalStage2CallsRequired: totalCalls,
    reusedBaselineStage2Calls: acc.reusedBaselineStage2Calls,
    freshStage2CallsRequired: acc.freshStage2CallsRequired,
    incrementalFreshStage2Calls: acc.incrementalFreshStage2Calls,
    stage2CallMultiplierVsBaseline:
      baselineStage2Calls > 0 ? Number((totalCalls / baselineStage2Calls).toFixed(4)) : null,
    cutsWithStage2: activeCuts,
    cutsWithIncrementalStage2: acc.incrementalFreshStage2CallsByCut.size,
    meanStage2CallsPerActiveCut: activeCuts > 0 ? Number((totalCalls / activeCuts).toFixed(4)) : 0,
    p95Stage2CallsPerActiveCut: nearestRankP95(cutCounts),
    maxStage2CallsInSingleCut: cutCounts.length > 0 ? Math.max(...cutCounts) : 0,
    cutsExceeding4Stage2Calls: cutCounts.filter((c) => c > 4).length,
    cutsExceeding6Stage2Calls: cutCounts.filter((c) => c > 6).length,
    cutsExceeding8Stage2Calls: cutCounts.filter((c) => c > 8).length,
    stage2SerializedCalls: acc.stage2SerializedCalls,
    stage2SkippedNonCompositeProposals: acc.stage2SkippedNonCompositeProposals,
    meanStage2QuestionsPerCall:
      acc.stage2SerializedCalls > 0 ? Number((acc.stage2TotalQuestions / acc.stage2SerializedCalls).toFixed(2)) : 0,
    maxStage2QuestionsPerCall: acc.stage2MaxQuestionsPerCall,
    within32QuestionLimit: acc.stage2MaxQuestionsPerCall <= 32,
    meanStage2JsonBytes:
      acc.stage2SerializedCalls > 0 ? Math.round(acc.stage2JsonBytesSum / acc.stage2SerializedCalls) : 0,
    meanStage2ZstdBytes:
      acc.stage2SerializedCalls > 0 ? Math.round(acc.stage2ZstdBytesSum / acc.stage2SerializedCalls) : 0,
    maxStage2JsonBytes: acc.stage2MaxJsonBytes,
    within128KbLimit: acc.stage2MaxJsonBytes <= 128_000,
  }
}

const runUnlabeledStage1Replay = (rawRows: readonly unknown[], exportRecoveredPath?: string) => {
  let replayedBoxReceipts = 0
  const skippedNonBoxDispositions = {
    SOURCE_INFEASIBLE: 0,
    VISUAL_FAILED: 0,
    PREPARATION_FAILED: 0,
  }
  const protocolVersionsObserved: Record<string, number> = {}
  const sourceModelsObserved: Record<string, number> = {}
  let requestHashChecksPassed = 0
  let responseHashChecksPassed = 0

  let baselineProposals = 0
  let baselineReceiptsWithProposal = 0
  let baselineInvalidPrices = 0
  let baselineStructureNotId = 0
  let baselineJsonBytes = 0
  let baselineZstdBytes = 0
  let stage2SizingNeutralMacroFallbacks = 0

  const symbolsByCut = new Map<string, Set<string>>()
  const baselineStage2CallsByCut = new Map<string, number>()
  let baselineStage2SerializedCalls = 0
  let baselineStage2SkippedNonCompositeProposals = 0
  let baselineStage2TotalQuestions = 0
  let baselineStage2MaxQuestionsPerCall = 0
  let baselineStage2JsonBytesSum = 0
  let baselineStage2ZstdBytesSum = 0
  let baselineStage2MaxJsonBytes = 0

  const replacementControl = makeArmAccumulator()
  const additiveArm = makeArmAccumulator()
  const exportedRecoveredLines: string[] = []

  for (let i = 0; i < rawRows.length; i++) {
    const row = decodeRetainedReceipt(rawRows[i])
    let receiptId: string
    let chart: NativeChartEvidence
    let rowProtocol: ReturnType<typeof decodeJevProtocol> extends Result.Result<infer A, infer _> ? A : never
    let funding: Parameters<typeof buildChartJevRequest>[0]['funding']
    let boxResponse: JevResponse
    let macro: MacroContext | undefined
    let expectedRequestHash: string | undefined
    let expectedResponseHash: string | undefined

    if ('handoff' in row) {
      const verifiedInput = Result.getOrThrow(verifyEntryInferenceSource(row.input))
      if (!hasBoxChartProtocol(row.input.protocol)) {
        throw new Error(
          `Receipt ${i + 1}: protocol ${row.input.protocol.schemaVersion} does not use Stage-1 Box charts`,
        )
      }
      const { disposition } = row.handoff
      if (
        disposition.status === 'SOURCE_INFEASIBLE' ||
        disposition.status === 'VISUAL_FAILED' ||
        disposition.status === 'PREPARATION_FAILED'
      ) {
        skippedNonBoxDispositions[disposition.status]++
        continue
      }
      if (row.handoff.inputHash !== verifiedInput.requestHash) {
        throw new Error(`Receipt ${i + 1}: handoff inputHash differs from verified input hash`)
      }
      receiptId = row.handoff.requestId
      chart = Result.getOrThrow(makeNativeChartEvidence(row.input.chartSource))
      rowProtocol = row.input.protocol
      funding = row.input.funding
      const decodedVisual = Schema.decodeUnknownResult(
        JevResponseSchema,
        strictParseOptions,
      )(disposition.visual.response)
      if (Result.isFailure(decodedVisual)) {
        throw new Error(`Receipt ${i + 1}: handoff visual response is not a Jev Box response`)
      }
      boxResponse = decodedVisual.success
      expectedRequestHash = disposition.visual.requestHash
      if (row.handoff.visualRequestHash !== disposition.visual.requestHash) {
        throw new Error(`Receipt ${i + 1}: handoff visualRequestHash differs from visual.requestHash`)
      }
      expectedResponseHash = disposition.visual.responseHash
      if (hasCompositeEntryProtocol(rowProtocol)) {
        macro = Result.getOrThrow(compositeEntryContext(row.input.numericalState)).macro
      }
    } else {
      if (row.protocol === undefined && row.protocolVersion === undefined) {
        throw new Error(`Receipt ${i + 1}: compact receipt requires explicit protocol or protocolVersion`)
      }
      if (row.protocol !== undefined && row.protocolVersion !== undefined) {
        const fromDoc = Result.getOrThrow(decodeJevProtocol(row.protocol))
        const fromVersion = Result.getOrThrow(decodeJevProtocol(jevDocumentsByVersion[row.protocolVersion]))
        const hashDoc = Result.getOrThrow(canonicalHashV1Result(fromDoc))
        const hashVersion = Result.getOrThrow(canonicalHashV1Result(fromVersion))
        if (hashDoc !== hashVersion) {
          throw new Error(`Receipt ${i + 1}: protocol document conflicts with protocolVersion ${row.protocolVersion}`)
        }
        rowProtocol = fromDoc
      } else if (row.protocol !== undefined) {
        rowProtocol = Result.getOrThrow(decodeJevProtocol(row.protocol))
      } else {
        rowProtocol = Result.getOrThrow(decodeJevProtocol(jevDocumentsByVersion[row.protocolVersion!]))
      }
      if (!hasBoxChartProtocol(rowProtocol)) {
        throw new Error(`Receipt ${i + 1}: protocol ${rowProtocol.schemaVersion} does not use Stage-1 Box charts`)
      }
      receiptId = row.receiptId ?? `receipt-${i + 1}`
      chart = Result.getOrThrow(makeNativeChartEvidence(row.chartSource))
      funding = row.funding
      boxResponse = row.boxResponse
      macro = row.macro
      expectedRequestHash = row.visualRequestHash
      expectedResponseHash = row.visualResponseHash
    }

    const prepared = Result.getOrThrow(buildChartJevRequest({ chart, protocol: rowProtocol, funding }))
    if (expectedRequestHash !== undefined) {
      if (expectedRequestHash !== prepared.requestHash) {
        throw new Error(
          `Receipt ${i + 1}: visualRequestHash mismatch (expected ${expectedRequestHash}, computed ${prepared.requestHash})`,
        )
      }
      requestHashChecksPassed++
    }
    if (expectedResponseHash !== undefined) {
      const actualResponseHash = Result.getOrThrow(canonicalHashV1Result(boxResponse))
      if (expectedResponseHash !== actualResponseHash) {
        throw new Error(
          `Receipt ${i + 1}: visualResponseHash mismatch (expected ${expectedResponseHash}, computed ${actualResponseHash})`,
        )
      }
      responseHashChecksPassed++
    }

    const validatedResponse = Result.getOrThrow(decodeJevResponse(prepared.request, boxResponse))
    if (validatedResponse.model !== rowProtocol.model) {
      throw new Error(
        `Receipt ${i + 1}: boxResponse model ${validatedResponse.model} differs from protocol model ${rowProtocol.model}`,
      )
    }

    const source = {
      chart,
      protocol: rowProtocol,
      funding,
      ...(macro === undefined ? {} : { macro }),
    }
    const outcome = Result.getOrThrow(resolveAdditiveStage1Recovery(source, prepared, validatedResponse))
    const baseProps = outcome.baseline.proposals
    const repProps = outcome.replacementControl.proposals
    const addProps = outcome.additiveArm.proposals

    replayedBoxReceipts++
    incrementCounter(protocolVersionsObserved, rowProtocol.schemaVersion)
    incrementCounter(sourceModelsObserved, validatedResponse.model)
    baselineJsonBytes += Buffer.byteLength(prepared.body)
    baselineZstdBytes += zstdBytes(prepared.body)

    let cutSymbols = symbolsByCut.get(chart.windowEndAt)
    if (cutSymbols === undefined) {
      cutSymbols = new Set<string>()
      symbolsByCut.set(chart.windowEndAt, cutSymbols)
    }
    cutSymbols.add(chart.symbol)

    baselineProposals += baseProps.length
    if (baseProps.length > 0) {
      baselineReceiptsWithProposal++
      baselineStage2CallsByCut.set(chart.windowEndAt, (baselineStage2CallsByCut.get(chart.windowEndAt) ?? 0) + 1)
    }
    for (const r of outcome.resolutionDiagnostics.v50WouldRejectReasons) {
      if (r.reason === 'INVALID_PROTECTIVE_PRICES') baselineInvalidPrices++
      if (r.reason === 'STRUCTURE_NOT_IDENTIFIED') baselineStructureNotId++
    }

    recordArmComparison(
      replacementControl,
      baseProps,
      repProps,
      outcome.replacementControl.comparison,
      chart.windowEndAt,
    )
    recordArmComparison(
      additiveArm,
      baseProps,
      addProps,
      outcome.additiveArm.comparison,
      chart.windowEndAt,
      outcome.additiveArm.sameRowMissingSetupCandidatesExcluded,
    )

    // Serialize real Stage-2 request payloads for composite protocols to verify 32-question and 128 KB limits.
    if (hasCompositeEntryProtocol(rowProtocol)) {
      const sizingMacro = macro ?? neutralMacro
      if (macro === undefined && (baseProps.length > 0 || repProps.length > 0 || addProps.length > 0)) {
        stage2SizingNeutralMacroFallbacks++
      }
      if (baseProps.length > 0) {
        const compositeBase = baseProps.filter((p) => p.source.setup !== ShortEntrySetup.BaseBreakdown)
        baselineStage2SkippedNonCompositeProposals += baseProps.length - compositeBase.length
        if (compositeBase.length > 0) {
          const baseEntry = Result.getOrThrow(
            makeCompositeEntryJudgmentRequest({
              model: rowProtocol.model,
              chart,
              assessments: outcome.baseline.assessments,
              proposals: compositeBase,
              funding,
              macro: sizingMacro,
              expectedBarCount: chart.barCount,
            }),
          )
          if (baseEntry !== null) {
            const jsonBytes = Buffer.byteLength(baseEntry.body)
            const compressedBytes = zstdBytes(baseEntry.body)
            const qCount = Object.keys(baseEntry.request.questions).length
            baselineStage2SerializedCalls++
            baselineStage2TotalQuestions += qCount
            if (qCount > baselineStage2MaxQuestionsPerCall) baselineStage2MaxQuestionsPerCall = qCount
            baselineStage2JsonBytesSum += jsonBytes
            baselineStage2ZstdBytesSum += compressedBytes
            if (jsonBytes > baselineStage2MaxJsonBytes) baselineStage2MaxJsonBytes = jsonBytes
          }
        }
      }
      if (repProps.length > 0) {
        recordStage2PayloadSize(replacementControl, {
          model: rowProtocol.model,
          chart,
          assessments: outcome.replacementControl.assessments,
          proposals: repProps,
          funding,
          macro: sizingMacro,
        })
      }
      if (addProps.length > 0) {
        recordStage2PayloadSize(additiveArm, {
          model: rowProtocol.model,
          chart,
          assessments: outcome.additiveArm.assessments,
          proposals: addProps,
          funding,
          macro: sizingMacro,
        })
      }
    }

    if (
      exportRecoveredPath !== undefined &&
      outcome.additiveArm.comparison.receiptClass === 'GENUINELY_NEW_ROW_RECOVERED'
    ) {
      for (const proposal of addProps) {
        const economicIdentityHash = Result.getOrThrow(proposalEconomicIdentityHash(proposal))
        const gain = nativeModeledGainMicros(proposal)
        const loss = nativeModeledLossMicros(proposal)
        const short = isShortEntryProposal(proposal)
        exportedRecoveredLines.push(
          JSON.stringify({
            receiptId,
            symbol: proposal.symbol,
            windowEndAt: chart.windowEndAt,
            protocolVersion: rowProtocol.schemaVersion,
            sourceModel: validatedResponse.model,
            setup: proposal.source.setup,
            positionSide: short ? 'SHORT' : 'LONG',
            proposalId: proposal.proposalId,
            economicIdentityHash,
            chartAssessmentsHash: proposal.chartAssessmentsHash,
            entryLimitPriceMicros: short ? proposal.minimumEntryPriceMicros : proposal.maximumEntryPriceMicros,
            stopPriceMicros: proposal.stopPriceMicros,
            stopLimitPriceMicros: proposal.stopLimitPriceMicros,
            profitLimitPriceMicros: proposal.profitLimitPriceMicros,
            maximumQuantityAtoms: proposal.funding.maximumQuantityAtoms,
            modeledGainMicros: gain.toString(),
            modeledLossMicros: loss.toString(),
            modeledRrBps: loss > 0n ? ((gain * 10_000n) / loss).toString() : '0',
            recoveryMechanism: outcome.additiveArm.comparison.recoveryMechanism,
            requiresFreshStage2Inference: true,
            proposal,
          }),
        )
      }
    }
  }

  if (exportRecoveredPath !== undefined) {
    writeFileSync(
      exportRecoveredPath,
      exportedRecoveredLines.length > 0 ? `${exportedRecoveredLines.join('\n')}\n` : '',
    )
  }

  const baselineCutCounts = [...baselineStage2CallsByCut.values()]
  const symbolCounts = [...symbolsByCut.values()].map((s) => s.size)
  const baselineActiveCuts = baselineCutCounts.length

  return {
    totalInputRows: rawRows.length,
    replayedBoxReceipts,
    skippedNonBoxDispositions,
    protocolVersionsObserved,
    sourceModelsObserved,
    hashBindingsVerified: {
      requestHashChecksPassed,
      responseHashChecksPassed,
    },
    baseline: {
      totalProposals: baselineProposals,
      receiptsWithProposal: baselineReceiptsWithProposal,
      invalidProtectivePriceRejections: baselineInvalidPrices,
      structureNotIdentifiedRejections: baselineStructureNotId,
      meanJsonBytes: replayedBoxReceipts > 0 ? Math.round(baselineJsonBytes / replayedBoxReceipts) : 0,
      meanZstdBytes: replayedBoxReceipts > 0 ? Math.round(baselineZstdBytes / replayedBoxReceipts) : 0,
    },
    replacementControl: summarizeArmAccumulator(replacementControl, false),
    additiveArm: {
      policy: 'ADDITIVE_EMPTY_BASELINE_ONLY' as const,
      ...summarizeArmAccumulator(additiveArm, true),
    },
    decisionBudgetAnalysis: {
      budgetLimits: {
        protocolInferenceValidityMs: 10_000,
        protocolMaximumDecisionLagMs: 60_000,
        stage2MaxQuestionsLimit: 32,
        requestMaxBytesLimit: 128_000,
        totalCutsObserved: symbolsByCut.size,
        maxSymbolsPerCutObserved: symbolCounts.length > 0 ? Math.max(...symbolCounts) : 0,
      },
      stage2SizingNeutralMacroFallbacks,
      baseline: {
        totalStage2CallsRequired: baselineReceiptsWithProposal,
        cutsWithStage2: baselineActiveCuts,
        meanStage2CallsPerActiveCut:
          baselineActiveCuts > 0 ? Number((baselineReceiptsWithProposal / baselineActiveCuts).toFixed(4)) : 0,
        p95Stage2CallsPerActiveCut: nearestRankP95(baselineCutCounts),
        maxStage2CallsInSingleCut: baselineCutCounts.length > 0 ? Math.max(...baselineCutCounts) : 0,
        cutsExceeding4Stage2Calls: baselineCutCounts.filter((c) => c > 4).length,
        cutsExceeding6Stage2Calls: baselineCutCounts.filter((c) => c > 6).length,
        cutsExceeding8Stage2Calls: baselineCutCounts.filter((c) => c > 8).length,
        stage2SerializedCalls: baselineStage2SerializedCalls,
        stage2SkippedNonCompositeProposals: baselineStage2SkippedNonCompositeProposals,
        meanStage2QuestionsPerCall:
          baselineStage2SerializedCalls > 0
            ? Number((baselineStage2TotalQuestions / baselineStage2SerializedCalls).toFixed(2))
            : 0,
        maxStage2QuestionsPerCall: baselineStage2MaxQuestionsPerCall,
        within32QuestionLimit: baselineStage2MaxQuestionsPerCall <= 32,
        meanStage2JsonBytes:
          baselineStage2SerializedCalls > 0
            ? Math.round(baselineStage2JsonBytesSum / baselineStage2SerializedCalls)
            : 0,
        meanStage2ZstdBytes:
          baselineStage2SerializedCalls > 0
            ? Math.round(baselineStage2ZstdBytesSum / baselineStage2SerializedCalls)
            : 0,
        maxStage2JsonBytes: baselineStage2MaxJsonBytes,
        within128KbLimit: baselineStage2MaxJsonBytes <= 128_000,
      },
      replacementControl: summarizeArmStage2Budget(replacementControl, baselineReceiptsWithProposal),
      additiveArm: summarizeArmStage2Budget(additiveArm, baselineReceiptsWithProposal),
      falsificationProtocol: {
        phase1ZeroCostOutcomeScreen:
          'Export genuinely new empty-baseline proposals with --export-recovered <path.ndjson> and simulate under causal 1-slot occupancy, entry/stop gaps, and 1/2/5 bp stress on retained OHLCV BEFORE spending any Stage-2 inference.',
        phase2BoundedStage2Replay:
          'Only if Phase 1 survives costs and R:R screening, run fresh Stage-2 calls on the exported empty-baseline rows (never reusing stale judgments) and measure acceptance rate, p95/p99 latency against the 10,000 ms inferenceValidityMs budget, and HTTP 429/529 rate limits.',
      },
    },
    ...(exportRecoveredPath !== undefined ? { exportedRecoveredProposalsCount: exportedRecoveredLines.length } : {}),
  }
}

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
  legend: Extract<JevResponse['answers'][string], { readonly type: 'score' }>['legend'],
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

const hypotheticalPayoffMicros = (winProbBps: number, gainMicros: bigint, lossMicros: bigint): bigint =>
  (BigInt(winProbBps) * gainMicros - BigInt(10_000 - winProbBps) * lossMicros) / 10_000n

const sharedFixedWinProbGrid = [5_000, 6_000, 7_000] as const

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

  let v50TotalGainMicros = 0n
  let v50TotalLossMicros = 0n
  let candTotalGainMicros = 0n
  let candTotalLossMicros = 0n
  let v50TotalProxyPayoffMicros = 0n
  let candTotalProxyPayoffMicros = 0n
  let v50ProxyWinProbBpsSum = 0
  let candProxyWinProbBpsSum = 0
  const fixedGridTotals = new Map<number, { v50: bigint; cand: bigint }>(
    sharedFixedWinProbGrid.map((p) => [p, { v50: 0n, cand: 0n }]),
  )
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
    const v50PickedLow = v50LowRank >= v50HighRank
    const v50Selected = v50PickedLow ? lowProp : highProp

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
    const candLowEvaluated = candLowEval.supported[0]!
    const candHighEvaluated = candHighEval.supported[0]!
    const v50SelectedInCandidateModel = v50PickedLow ? candLowEvaluated : candHighEvaluated
    const candSelected = selectJev116CandidateEntries([candLowEvaluated, candHighEvaluated], 1)[0]!

    const v50Gain = nativeModeledGainMicros(v50Selected)
    const v50Loss = nativeModeledLossMicros(v50Selected)
    v50TotalGainMicros += v50Gain
    v50TotalLossMicros += v50Loss
    candTotalGainMicros += candSelected.modeledGainMicros
    candTotalLossMicros += candSelected.modeledLossMicros

    // Price BOTH selections under the identical candidate-score-derived probability proxy.
    v50ProxyWinProbBpsSum += v50SelectedInCandidateModel.effectiveWinProbBps
    candProxyWinProbBpsSum += candSelected.effectiveWinProbBps
    v50TotalProxyPayoffMicros += hypotheticalPayoffMicros(
      v50SelectedInCandidateModel.effectiveWinProbBps,
      v50Gain,
      v50Loss,
    )
    candTotalProxyPayoffMicros += hypotheticalPayoffMicros(
      candSelected.effectiveWinProbBps,
      candSelected.modeledGainMicros,
      candSelected.modeledLossMicros,
    )

    // Price BOTH selections under identical shared fixed win probabilities.
    for (const pBps of sharedFixedWinProbGrid) {
      const bucket = fixedGridTotals.get(pBps)!
      bucket.v50 += hypotheticalPayoffMicros(pBps, v50Gain, v50Loss)
      bucket.cand += hypotheticalPayoffMicros(pBps, candSelected.modeledGainMicros, candSelected.modeledLossMicros)
    }

    v50RrSum += Number(v50Gain) / Number(v50Loss)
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

  const pairDivisor = BigInt(Math.max(1, pairCount))
  const fixedEntry = (pBps: (typeof sharedFixedWinProbGrid)[number]) => {
    const bucket = fixedGridTotals.get(pBps)!
    return {
      winProbBps: pBps,
      v50MeanHypotheticalPayoffMicros: (bucket.v50 / pairDivisor).toString(),
      candidateMeanHypotheticalPayoffMicros: (bucket.cand / pairDivisor).toString(),
      deltaMeanHypotheticalPayoffMicros: ((bucket.cand - bucket.v50) / pairDivisor).toString(),
    }
  }

  return {
    evaluationBasis: 'SYNTHETIC_HYPOTHETICAL_MODELED_PAYOFF_NOT_REALIZED_EV' as const,
    disclaimer:
      'Synthetic mock responses priced under identical shared probability assumptions. Measures selector payoff-geometry preference only; not realized EV, historical fills, or live profitability.',
    totalScenarios: pairCount + 4 + 2 + 2,
    competingPairs: pairCount,
    v50: {
      meanSelectedRr: pairCount > 0 ? Number((v50RrSum / pairCount).toFixed(4)) : 0,
      meanModeledGainMicros: (v50TotalGainMicros / pairDivisor).toString(),
      meanModeledLossMicros: (v50TotalLossMicros / pairDivisor).toString(),
      meanJsonBytes: pairCount > 0 ? Math.round(v50Stage2JsonBytes / (pairCount * 2)) : 0,
      meanZstdBytes: pairCount > 0 ? Math.round(v50Stage2ZstdBytes / (pairCount * 2)) : 0,
    },
    candidate: {
      meanSelectedRr: pairCount > 0 ? Number((candRrSum / pairCount).toFixed(4)) : 0,
      meanModeledGainMicros: (candTotalGainMicros / pairDivisor).toString(),
      meanModeledLossMicros: (candTotalLossMicros / pairDivisor).toString(),
      bimodalTrapsRejected: bimodalRejectedCount,
      unidentifiableRegimesNeutralized: unidentifiableNeutralizedCount,
      orderStabilityChecks: { stableAccepted: stabilityPass, unstableFlagged: stabilityFailCaught },
      meanJsonBytes: pairCount > 0 ? Math.round(candStage2JsonBytes / (pairCount * 2)) : 0,
      meanZstdBytes: pairCount > 0 ? Math.round(candStage2ZstdBytes / (pairCount * 2)) : 0,
    },
    hypotheticalPayoffUnderSharedAssumptions: {
      bySharedFixedWinProbBps: {
        '5000': fixedEntry(5_000),
        '6000': fixedEntry(6_000),
        '7000': fixedEntry(7_000),
      },
      underSharedCandidateScoreProxy: {
        assumptionDescription:
          'Both v50 and candidate selections priced using the identical candidate effectiveWinProbBps function.',
        v50MeanAssumedWinProbBps: pairCount > 0 ? Math.round(v50ProxyWinProbBpsSum / pairCount) : 0,
        candidateMeanAssumedWinProbBps: pairCount > 0 ? Math.round(candProxyWinProbBpsSum / pairCount) : 0,
        v50MeanHypotheticalPayoffMicros: (v50TotalProxyPayoffMicros / pairDivisor).toString(),
        candidateMeanHypotheticalPayoffMicros: (candTotalProxyPayoffMicros / pairDivisor).toString(),
        deltaMeanHypotheticalPayoffMicros: (
          (candTotalProxyPayoffMicros - v50TotalProxyPayoffMicros) /
          pairDivisor
        ).toString(),
      },
    },
  }
}

export const runJev116CandidateBenchmark = (
  privateInputPath?: string,
  options?: { readonly exportRecoveredPath?: string },
) => {
  if (options?.exportRecoveredPath !== undefined && privateInputPath === undefined) {
    throw new Error('--export-recovered requires --input <private-stage1-receipts>')
  }
  if (privateInputPath !== undefined) {
    const rawRows = parseReceiptRows(readFileSync(privateInputPath, 'utf8'))
    return {
      schemaVersion: 'bayn.jev116-candidate-benchmark.v3' as const,
      mode: 'OFFLINE_UNLABELED_STAGE1_BOX_REPLAY' as const,
      researchOnly: true as const,
      executionAuthority: 'none' as const,
      candidateAnchorPolicy: jev116ResearchCandidatePolicy.schemaVersion,
      modelRelabelingPerformed: false as const,
      liveModelCallsMade: 0 as const,
      labeledGroundTruth: 'NONE_UNLABELED_INPUT' as const,
      replayScope: {
        isolates: 'DETERMINISTIC_STAGE1_ANCHOR_AND_BASE_CLIP_EFFECTS_ON_UNCHANGED_RETAINED_BOXES' as const,
        doesNotMeasure: [
          'NEW_MODEL_BOX_LOCALIZATION_DIFFERENCES',
          'NEW_PROMPT_CRAFT_EFFECTS',
          'STAGE2_JUDGMENT_CHANGES',
          'REALIZED_FILLS_OR_PNL',
          'GROUND_TRUTH_PRECISION_OR_RECALL',
        ] as const,
        explanation:
          'Replays unchanged retained Stage-1 boxes under each receipt protocol and model without relabeling or calling a new model. Compares the replacement control against the non-displacing additive arm (ADDITIVE_EMPTY_BASELINE_ONLY) and reports incremental Stage-2 decision-budget load. Cannot measure ground-truth recall, precision, false positives, or live EV.',
      },
      stage1: runUnlabeledStage1Replay(rawRows, options?.exportRecoveredPath),
      stage2: null,
    }
  }

  return {
    schemaVersion: 'bayn.jev116-candidate-benchmark.v3' as const,
    mode: 'BENCHMARK_SYNTHETIC_CONTROL_VS_CANDIDATE' as const,
    researchOnly: true as const,
    executionAuthority: 'none' as const,
    syntheticFixtureModel: jevModel,
    candidateAnchorPolicy: jev116ResearchCandidatePolicy.schemaVersion,
    labeledGroundTruth: 'SYNTHETIC_FIXTURE_LABELS_ONLY' as const,
    stage1: runStage1Suite(makeDefaultStage1Scenarios()),
    stage2: runStage2Suite(),
  }
}

const usage =
  'Usage: bun services/bayn/tools/jev/jev116-candidate-benchmark.ts [--format json] [--input <private-stage1-receipts.json|ndjson>] [--export-recovered <recovered.ndjson>] | --help'

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.includes('--help')) {
    console.log(usage)
    process.exit(0)
  }
  let inputPath: string | undefined
  let exportRecoveredPath: string | undefined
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
    } else if (flag === '--export-recovered') {
      if (value === undefined || value.trim().length === 0 || value.startsWith('--')) {
        throw new Error(`Missing --export-recovered path. ${usage}`)
      }
      exportRecoveredPath = value
      i++
    } else {
      throw new Error(`Unknown argument: ${String(flag)}. ${usage}`)
    }
  }
  console.log(
    JSON.stringify(
      runJev116CandidateBenchmark(inputPath, exportRecoveredPath === undefined ? undefined : { exportRecoveredPath }),
      null,
      2,
    ),
  )
}
