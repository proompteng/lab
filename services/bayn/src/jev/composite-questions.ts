import { BigDecimal, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { instrumentMarket, MarketKind } from '../instruments'
import { defaultMinimumShortBidDepthCoverageBps } from './alpha-gates'
import type { ChartAssessmentsMaterial } from './chart-assessments'
import type { NativeChartEvidence } from './chart-evidence'
import { candleProjection } from './chart-projection'
import { chartImageAsset, imagePriceGuide } from './chart-questions'
import {
  compositeEvidenceVersion,
  compositeQuestionNames,
  compositeRankPolicy,
  verifiedStopPolicy,
} from './composite-scoring'
import { JevContractError, jevModel, prepareJevRequest, type JevRequest } from './contract'
import type { EntryInferenceInput } from './entry-inference-input'
import { EntrySetup } from './entry-proposals'
import { jevInstructions } from './instructions'
import { entryJudgmentThresholds } from './judgment-policy'
import { isShortEntryProposal, type NativeEntryProposal } from './native-entry-proposal'
import { ShortEntrySetup } from './short-entry'
import { labelTargetObstruction } from './target-obstruction'
import { DEFAULT_BASELINE_FLAT_IEX_SPREAD_CAP_BPS } from './trade-anchored-entry'
import type { MacroContext } from './v47-equity-policy'

const quality = {
  cleanliness: {
    question: 'How cleanly does this structure resolve in the proposed direction?',
    criteria: [
      'Messy overlap',
      'Indistinct test',
      'Visible but contested',
      'Clear resolution',
      'Crisp acceptance or rejection',
    ],
  },
  momentum: {
    question: 'How convincing is the latest move in the proposed direction?',
    criteria: [
      'Exhausted or reversing',
      'Weak wick only',
      'Mixed follow-through',
      'Directional closes',
      'Strong sustained follow-through',
    ],
  },
  path: {
    question: 'How open does the chart look in the target direction?',
    criteria: [
      'Heavy nearby congestion',
      'Crowded',
      'Mixed space and congestion',
      'Mostly open space',
      'Clean open space',
    ],
  },
} as const

const setup = {
  [EntrySetup.SupportRecovery]: {
    question: 'Is price visibly recovering from the support test?',
    criteria: { true: 'Candles turn up from the defended floor.', false: 'The test lacks a clear recovery.' },
  },
  [EntrySetup.BaseBreakout]: {
    question: 'Is price establishing acceptance above the base?',
    criteria: {
      true: 'Completed candles hold above the range.',
      false: 'Price stays inside the base or rejects the break.',
    },
  },
  [ShortEntrySetup.ResistanceRejection]: {
    question: 'Is price visibly rejecting resistance?',
    criteria: { true: 'Candles turn down from the tested ceiling.', false: 'The test lacks a clear rejection.' },
  },
} as const

const stop = {
  question: 'Would reaching this stop invalidate the setup?',
  criteria: {
    true: 'The stop breaks the structure essential to this setup.',
    false: 'Ordinary movement within the intact setup can reach the stop.',
  },
} as const

const regime = {
  type: 'choice',
  instructions: 'Which regime best describes the latest completed candles for this symbol?',
  criteria: {
    clean_trend_continuation: 'An established trend continues cleanly.',
    range_breakout: 'Price is emerging from a bounded range.',
    choppy_range: 'Price rotates within a range without sustained direction.',
    exhaustion_reversal: 'A directional push fades or reverses.',
  },
} as const

export const compositeEntryJudgmentPolicy = {
  model: jevModel,
  stateDefinition: compositeEvidenceVersion,
  instructions: jevInstructions.entry,
  thresholds: entryJudgmentThresholds,
  setup,
  stop,
  structureBands: ['FAR_LEFT', 'LEFT', 'MIDDLE_LEFT', 'MIDDLE', 'MIDDLE_RIGHT', 'RIGHT', 'FAR_RIGHT'],
  quality,
  regime,
  rank: compositeRankPolicy,
  tightSpreadBps: DEFAULT_BASELINE_FLAT_IEX_SPREAD_CAP_BPS,
  minimumDepthBps: defaultMinimumShortBidDepthCoverageBps,
}

export const verifiedStopJudgmentPolicy = { ...compositeEntryJudgmentPolicy, verifiedStopPolicy } as const

type Funding = EntryInferenceInput['funding']
const bidDepthCoverage = (funding: Funding, proposal: NativeEntryProposal) => {
  if (funding.displayedBidQuantityAtoms === undefined) return 'UNAVAILABLE'
  const depth = BigInt(funding.displayedBidQuantityAtoms)
  const target = BigInt(proposal.funding.maximumQuantityAtoms)
  if (depth >= target) return 'FULL'
  return depth * 10_000n >= target * BigInt(compositeEntryJudgmentPolicy.minimumDepthBps) ? 'G1_COVERED' : 'BELOW_G1'
}

const invalid = (message: string) => Result.fail(new JevContractError({ message }))

export interface CompositeProposalStructure {
  readonly start: number
  readonly end: number
  readonly low: number
  readonly high: number
  readonly stopBeyondStructure: boolean
  readonly stopTouchedSinceStructure: boolean
  readonly deterministicTargetObstruction: ReturnType<typeof labelTargetObstruction>['status']
  readonly structurallyValid: boolean
}

export const evaluateCompositeProposalStructure = (
  chart: NativeChartEvidence,
  proposal: NativeEntryProposal,
  expectedBarCount: number,
): Result.Result<CompositeProposalStructure, JevContractError> => {
  const short = isShortEntryProposal(proposal)
  const { source } = proposal
  if (source.setup === ShortEntrySetup.BaseBreakdown) return invalid('Composite entry excludes base breakdown')
  const [startId, endId] =
    'firstBarId' in source
      ? [source.firstBarId, source.lastBarId]
      : short
        ? [source.resistanceBarId, source.resistanceBarId]
        : [source.supportBarId, source.supportBarId]
  const start = chart.bars.findIndex((bar) => bar.id === startId)
  const end = chart.bars.findIndex((bar) => bar.id === endId)
  const first = chart.bars[start]
  const last = chart.bars[end]
  if (
    first === undefined ||
    last === undefined ||
    end < start ||
    ('supportBarId' in source &&
      !chart.bars.some((bar) => bar.id === (short ? source.supportBarId : source.resistanceBarId)))
  )
    return invalid('Composite judgment has a structure outside the chart')
  const bars = chart.bars.slice(start, end + 1)
  const low = Math.min(...bars.map((bar) => bar.low))
  const high = Math.max(...bars.map((bar) => bar.high))
  const stopPrice = BigDecimal.make(BigInt(proposal.stopPriceMicros), 6)
  const stopBeyondStructure = short
    ? BigDecimal.isGreaterThan(stopPrice, BigDecimal.fromNumberUnsafe(high))
    : BigDecimal.isLessThan(stopPrice, BigDecimal.fromNumberUnsafe(low))
  const stopTouchedSinceStructure = chart.bars
    .slice(end + 1)
    .some((bar) =>
      short
        ? BigDecimal.isGreaterThanOrEqualTo(BigDecimal.fromNumberUnsafe(bar.high), stopPrice)
        : BigDecimal.isLessThanOrEqualTo(BigDecimal.fromNumberUnsafe(bar.low), stopPrice),
    )
  const deterministicTargetObstruction = labelTargetObstruction(chart, proposal, expectedBarCount).status
  return Result.succeed({
    start,
    end,
    low,
    high,
    stopBeyondStructure,
    stopTouchedSinceStructure,
    deterministicTargetObstruction,
    structurallyValid: stopBeyondStructure && !stopTouchedSinceStructure && deterministicTargetObstruction === 'ABSENT',
  })
}

export const makeCompositeEntryJudgmentRequest = (input: {
  readonly model: JevRequest['model']
  readonly chart: NativeChartEvidence
  readonly assessments: ChartAssessmentsMaterial
  readonly proposals: readonly NativeEntryProposal[]
  readonly funding: Funding
  readonly macro: MacroContext
  readonly expectedBarCount: number
}) =>
  Result.gen(function* () {
    const { chart, assessments, proposals, funding } = input
    if (proposals.length === 0) return null
    const assessmentsHash = yield* canonicalHashV1Result(assessments)
    const latest = chart.bars.at(-1)
    if (
      latest === undefined ||
      instrumentMarket(chart.symbol) !== MarketKind.Equity ||
      chart.symbol !== assessments.symbol ||
      chart.windowEndAt !== assessments.windowEndAt ||
      chart.barsHash !== assessments.barsHash ||
      chart.pngHash !== assessments.pngHash ||
      new Set(proposals.map((p) => p.source.setup)).size !== proposals.length ||
      proposals.some(
        (p) =>
          p.chartAssessmentsHash !== assessmentsHash ||
          p.symbol !== chart.symbol ||
          p.barsHash !== chart.barsHash ||
          p.sourceEndAt !== chart.windowEndAt,
      )
    )
      return yield* invalid('Composite judgments require one source-bound equity proposal per setup')

    const bid = BigInt(funding.bidMicros)
    const ask = BigInt(funding.askMicros)
    const tight = (ask - bid) * 20_000n <= BigInt(compositeEntryJudgmentPolicy.tightSpreadBps) * (ask + bid)
    const projection = candleProjection(chart.bars)
    const { structureBands } = compositeEntryJudgmentPolicy
    const structureBand = (index: number) => {
      const { left, right } = projection.plot
      return structureBands[
        Math.floor(((projection.bars[index]!.x - left) * structureBands.length) / (right - left + 1))
      ]!
    }
    const { reference, assets } = chartImageAsset(chart)
    const evidence: Record<string, Schema.Json> = {}
    const questions: Record<string, JevRequest['questions'][string]> = { intraday_regime: regime }
    for (const proposal of proposals) {
      const short = isShortEntryProposal(proposal)
      const { source } = proposal
      if (source.setup === ShortEntrySetup.BaseBreakdown)
        return yield* invalid('Composite entry excludes base breakdown')
      const structure = yield* evaluateCompositeProposalStructure(chart, proposal, input.expectedBarCount)
      const { start, end, low, high, stopBeyondStructure, stopTouchedSinceStructure, deterministicTargetObstruction } =
        structure
      evidence[source.setup] = {
        positionSide: short ? 'SHORT' : 'LONG',
        structureSpan: [...new Set([structureBand(start), structureBand(end)])],
        stopGuide: imagePriceGuide(projection, proposal.stopPriceMicros),
        targetGuide: imagePriceGuide(projection, proposal.profitLimitPriceMicros),
        stopBeyondStructure,
        stopTouchedSinceStructure,
        macroLeadLagRegime: (short ? input.macro.short : input.macro.long).regime,
        deterministicTargetObstruction,
        microstructureBuckets: {
          quoteSpread: tight ? 'TIGHT' : 'WIDE',
          bidDepthCoverage: bidDepthCoverage(funding, proposal),
          structureLocation: latest.close > high ? 'ABOVE' : latest.close < low ? 'BELOW' : 'INSIDE',
        },
      }
      const names = compositeQuestionNames(source.setup)
      const prompt = (question: string) => `${source.setup}: ${question}`
      const confirmation = setup[source.setup]
      questions[names.setup] = {
        type: 'noul',
        instructions: prompt(confirmation.question),
        criteria: confirmation.criteria,
      }
      questions[names.stop] = { type: 'noul', instructions: prompt(stop.question), criteria: stop.criteria }
      for (const key of ['cleanliness', 'momentum', 'path'] as const) {
        const { question, criteria } = quality[key]
        questions[names[key]] = { type: 'score', instructions: prompt(question), criteria }
      }
    }
    return yield* prepareJevRequest({
      model: input.model,
      state: {
        schemaVersion: compositeEvidenceVersion,
        symbol: chart.symbol,
        instructions: compositeEntryJudgmentPolicy.instructions,
        chart: reference,
        proposals: evidence,
      },
      assets,
      questions,
    })
  })
