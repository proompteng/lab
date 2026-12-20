import { BigDecimal, Result, Schema } from 'effect'

import { canonicalHashV1Result, sha256 } from '../hash'
import { instrumentMarket, MarketKind } from '../instruments'
import { defaultMinimumShortBidDepthCoverageBps } from './alpha-gates'
import type { Anchor, ChartAssessments, ChartAssessmentsMaterial } from './chart-assessments'
import type { NativeChartEvidence } from './chart-evidence'
import { candleProjection } from './chart-projection'
import {
  chartAssessmentsFromBoxes,
  chartImageAsset,
  chartPolicyFor,
  imagePriceGuide,
  type ChartDecisionSource,
  type PreparedChartRequest,
} from './chart-questions'
import { CompositeGateEvidence, compositeQuestionNames, hasJointConfirmation } from './composite-scoring'
import {
  decodeJevResponse,
  JevContractError,
  jevModel,
  prepareJevRequest,
  type JevRequest,
  type JevResponse,
} from './contract'
import { jevEntryEconomics } from './entry-economics'
import type { EntryInferenceInput } from './entry-inference-input'
import { EntrySetup, makeEntryProposals, makeEntrySourceCandidates, ProposalRejection } from './entry-proposals'
import { entryJudgmentThresholds } from './judgment-policy'
import {
  isShortEntryProposal,
  nativeModeledGainMicros,
  nativeModeledLossMicros,
  type NativeEntryProposal,
} from './native-entry-proposal'
import { hasEquityShortProtocol, hasPostStopCooldownProtocol, usesTimedAlphaFilter } from './protocol-features'
import { makeShortEntryProposals, mayHaveFundableShortSource, ShortEntrySetup } from './short-entry'
import { labelTargetObstruction } from './target-obstruction'
import { DEFAULT_BASELINE_FLAT_IEX_SPREAD_CAP_BPS } from './trade-anchored-entry'
import { equityRiskParityMode, type MacroContext } from './v47-equity-policy'

/**
 * Isolated Jev 1.16 research candidate (`executionAuthority: 'none'`).
 * Never modifies active v50/v49/v48/v51 protocol documents, admission, or risk limits.
 */
export const jev116ResearchCandidatePolicy = Object.freeze({
  schemaVersion: 'bayn.jev116-research-candidate.v1' as const,
  researchOnly: true as const,
  executionAuthority: 'none' as const,
  model: jevModel,
  affirmativeAtLeast: entryJudgmentThresholds.affirmativeAtLeast,
  negativeAtMost: entryJudgmentThresholds.negativeAtMost,
  regimeIdentifiableAtLeast: 0.7,
  maxLevelZeroProbability: 0.35,
  neutralExhaustionProbability: 0.25,
  minimumEvRatioBps: 1n,
  runnerBonusBps: 1_000,
  speculativeContinuationMaxWeightBps: 500,
  riskLimitsPreserved: Object.freeze({
    maximumPositions: 1,
    maximumGrossWeight: 0.2,
    riskBudgetBps: 18,
    maximumHoldingMinutes: 45,
    minimumProtectiveStopDistanceBps: 15,
  }),
  tightSpreadBps: DEFAULT_BASELINE_FLAT_IEX_SPREAD_CAP_BPS,
  minimumDepthBps: defaultMinimumShortBidDepthCoverageBps,
})

const invalid = (message: string) => Result.fail(new JevContractError({ message }))

export const candidateChartDefinitions = {
  support: {
    presence: {
      question: 'Is a defended support floor visible below `bidGuide` in `chart`?',
      inspect: '`chart`',
      focus: 'Require an observable rebound off the low, not an uninterrupted decline.',
    },
    criteria: {
      true: 'At least one candle low below `bidGuide` is followed by an upward rebound.',
      false: 'Price declines straight to the bottom without any defended rebound below `bidGuide`.',
    },
    region: 'the candlestick group establishing the most recently defended support floor below `bidGuide` in `chart`',
  },
  resistance: {
    presence: {
      question: 'Is an identifiable overhead rejection shelf visible above `bidGuide` in `chart`?',
      inspect: '`chart`',
      focus: 'Require a visible downward rejection at an observed high inside the plot.',
    },
    criteria: {
      true: 'At least one candle high above `bidGuide` shows rejection back below that peak.',
      false: 'Price rises uninterrupted without any rejected ceiling visible above `bidGuide`.',
    },
    region: 'the candlestick group establishing the nearest rejected resistance peak above `bidGuide` in `chart`',
  },
  base: {
    presence: {
      question: 'Is the latest directional move emerging from a completed consolidation base in `chart`?',
      inspect: '`chart`',
      focus: 'Look for at least two consecutive overlapping completed candles preceding the newest bar.',
    },
    criteria: {
      true: 'Consecutive overlapping candles form a bounded horizontal range prior to the breakout.',
      false: 'Price moves directionally without a distinct prior consolidation range.',
    },
    region: 'the most recent completed consolidation base before the newest directional candle in `chart`',
  },
} as const

export const buildJev116CandidateChartRequest = ({ chart, protocol, funding }: ChartDecisionSource) => {
  const { reference, assets } = chartImageAsset(chart)
  const bidGuide = imagePriceGuide(candleProjection(chart.bars), funding.bidMicros)
  return prepareJevRequest({
    model: protocol.model === jevModel ? protocol.model : jevModel,
    state: {
      symbol: chart.symbol,
      chart: reference,
      bidGuide,
      instructions:
        'Read completed one-minute candles left to right in the upper price plot of `chart`. The lower histogram is volume. `bidGuide` names the current vertical price band. Include full wicks when boxing a structure.',
    },
    assets,
    questions: {
      support_present: {
        type: 'noul',
        instructions: candidateChartDefinitions.support.presence,
        criteria: candidateChartDefinitions.support.criteria,
      },
      support_region: {
        type: 'box',
        instructions: candidateChartDefinitions.support.region,
      },
      resistance_present: {
        type: 'noul',
        instructions: candidateChartDefinitions.resistance.presence,
        criteria: candidateChartDefinitions.resistance.criteria,
      },
      resistance_region: {
        type: 'box',
        instructions: candidateChartDefinitions.resistance.region,
      },
      base_present: {
        type: 'noul',
        instructions: candidateChartDefinitions.base.presence,
        criteria: candidateChartDefinitions.base.criteria,
      },
      base_region: {
        type: 'box',
        instructions: candidateChartDefinitions.base.region,
      },
    },
  })
}

export type CandidateChartDecisionSource = ChartDecisionSource & {
  readonly macro?: MacroContext
}

export interface FundedBoxResolutionDiagnostics {
  readonly v50Assessments: ChartAssessments
  readonly v50WouldRejectReasons: readonly {
    readonly setup: EntrySetup
    readonly reason: ProposalRejection
  }[]
  readonly recoveredAnchors: {
    readonly support: boolean
    readonly resistance: boolean
    readonly base: boolean
  }
  readonly candidateFundedSets: {
    readonly supportBarCount: number
    readonly resistanceBarCount: number
    readonly baseWindowCount: number
  }
}

export interface FundedBoxResolution {
  readonly assessments: ChartAssessments
  readonly diagnostics: FundedBoxResolutionDiagnostics
}

/**
 * Resolves Stage-1 Box coordinates strictly onto source-funded candidate bars:
 * - Never invents a structure when presence <= 0.3, box is zero-area, box lies in the volume panel,
 *   or no production-funded long or short pair lies inside the box.
 * - Binds BOTH long and short anchor resolution directly to the production funding functions
 *   (`makeEntrySourceCandidates`, `makeEntryProposals`, `mayHaveFundableShortSource`, and
 *   `makeShortEntryProposals`) so an unfundable short (e.g., low displayed bid depth or dead-zone
 *   R:R) can never displace a genuinely funded long anchor through shared candidate sets.
 * - Support prefers the lowest funded low inside the box; resistance prefers the highest funded
 *   high inside the box (fixing v50's inverted `<=` shoulder bug).
 * - When both sides have funded in-box pairs, prefers a dual-funded pair if one exists, otherwise
 *   deterministically selects the canonical funded long pair.
 * - Base clips out the newest breakout bar when `marginX` overlaps it, rather than aborting the
 *   whole base, and matches strictly against contiguous funded base windows.
 */
export const resolveFundedChartAssessmentsFromBoxes = (
  source: CandidateChartDecisionSource,
  prepared: PreparedChartRequest,
  responseInput: unknown,
): Result.Result<FundedBoxResolution, JevContractError> =>
  Result.gen(function* () {
    const { chart, protocol, funding, macro } = source
    if (prepared.request.model !== protocol.model) {
      return yield* invalid('Prepared chart request model differs from protocol model')
    }
    const response = yield* decodeJevResponse(prepared.request, responseInput)
    const v50Assessments = yield* chartAssessmentsFromBoxes(source, prepared, responseInput)
    const policy = chartPolicyFor(protocol)
    const projection = candleProjection(chart.bars)
    const marginX = policy.coordinateReportingHalfStep * projection.width + 1
    const marginY = policy.coordinateReportingHalfStep * projection.height + 1

    const economics = yield* jevEntryEconomics({
      feeAt: chart.windowEndAt,
      protocol,
      symbol: chart.symbol,
      bidMicros: BigInt(funding.bidMicros),
      askMicros: BigInt(funding.askMicros),
      capitalMicros: funding.capitalMicros,
      cryptoFeeTier: funding.cryptoFeeTier,
    })

    const usesEquityFunding = usesTimedAlphaFilter(protocol) && instrumentMarket(chart.symbol) === MarketKind.Equity
    const cooldownSides = hasPostStopCooldownProtocol(protocol) ? (funding.postStopCooldownSides ?? []) : []
    const longBlocked = cooldownSides.includes('LONG')

    const v50WouldRejectReasons: { readonly setup: EntrySetup; readonly reason: ProposalRejection }[] = []
    if (longBlocked) {
      v50WouldRejectReasons.push(
        { setup: EntrySetup.SupportRecovery, reason: ProposalRejection.PostStopCooldown },
        { setup: EntrySetup.BaseBreakout, reason: ProposalRejection.PostStopCooldown },
      )
    } else if (economics === null) {
      v50WouldRejectReasons.push(
        { setup: EntrySetup.SupportRecovery, reason: ProposalRejection.NoQuantity },
        { setup: EntrySetup.BaseBreakout, reason: ProposalRejection.NoQuantity },
      )
    } else {
      const v50Eval = yield* makeEntryProposals({
        ...(macro === undefined ? {} : { sizingMode: equityRiskParityMode(protocol, macro.long) }),
        chart,
        assessments: v50Assessments,
        economics,
        protocol,
        bidMicros: BigInt(funding.bidMicros),
        ...(usesEquityFunding
          ? {
              capitalMicros: funding.capitalMicros,
              ...(funding.tradeAnchoredContext === undefined
                ? {}
                : { tradeAnchoredContext: funding.tradeAnchoredContext }),
            }
          : {}),
      })
      for (const rej of v50Eval.rejections) v50WouldRejectReasons.push(rej)
    }

    const longCandidates =
      longBlocked || economics === null
        ? {
            supportBarIds: [] as readonly string[],
            resistanceBarIds: [] as readonly string[],
            baseWindows: [] as readonly { readonly firstBarId: string; readonly lastBarId: string }[],
          }
        : yield* makeEntrySourceCandidates({
            ...(macro === undefined ? {} : { sizingMode: equityRiskParityMode(protocol, macro.long) }),
            chart,
            economics,
            protocol,
            bidMicros: BigInt(funding.bidMicros),
            ...(usesEquityFunding
              ? {
                  capitalMicros: funding.capitalMicros,
                  ...(funding.tradeAnchoredContext === undefined
                    ? {}
                    : { tradeAnchoredContext: funding.tradeAnchoredContext }),
                }
              : {}),
          })

    const shortEligible =
      hasEquityShortProtocol(protocol) &&
      !cooldownSides.includes('SHORT') &&
      funding.equityShortEligibility !== undefined
    const shortPossible = shortEligible
      ? yield* mayHaveFundableShortSource({
          chart,
          protocol,
          bidMicros: BigInt(funding.bidMicros),
          askMicros: BigInt(funding.askMicros),
          capitalMicros: funding.capitalMicros,
          ...(macro === undefined ? {} : { sizingMode: equityRiskParityMode(protocol, macro.short) }),
          ...(funding.displayedBidQuantityAtoms === undefined
            ? {}
            : { displayedBidQuantityAtoms: BigInt(funding.displayedBidQuantityAtoms) }),
          ...(usesEquityFunding && funding.tradeAnchoredContext !== undefined
            ? { tradeAnchoredContext: funding.tradeAnchoredContext }
            : {}),
        })
      : false

    const longSupportIdSet = new Set<string>(longCandidates.supportBarIds)
    const longResistanceIdSet = new Set<string>(longCandidates.resistanceBarIds)

    const absent: typeof Anchor.Type = { status: 'NOT_IDENTIFIED' }
    const presence = (name: 'support' | 'resistance' | 'base') => {
      const answer = response.answers[`${name}_present`]
      if (answer?.type !== 'noul') throw new Error('Validated chart presence is missing')
      return { status: 'ASSESSED' as const, probability: answer.noul }
    }
    const region = (name: 'support' | 'resistance' | 'base') => {
      const answer = response.answers[`${name}_region`]
      if (answer?.type !== 'box') throw new Error('Validated chart Box is missing')
      const { box } = answer
      const selected =
        box.left === box.right || box.top === box.bottom
          ? []
          : projection.bars.filter(
              (bar) =>
                bar.x >= box.left * projection.width - marginX && bar.x <= box.right * projection.width + marginX,
            )
      return { answer, selected }
    }

    const supportPresence = presence('support')
    const resistancePresence = presence('resistance')
    const basePresence = presence('base')
    const supportRegion = region('support')
    const resistanceRegion = region('resistance')

    const inBoxMatching = (name: 'support' | 'resistance') => {
      const evidence = name === 'support' ? supportPresence : resistancePresence
      if (evidence.probability <= jev116ResearchCandidatePolicy.negativeAtMost) return []
      const { answer, selected } = name === 'support' ? supportRegion : resistanceRegion
      return selected.filter(
        (bar) =>
          bar.low >= answer.box.top * projection.height - marginY &&
          bar.high <= answer.box.bottom * projection.height + marginY,
      )
    }

    const dedupeSorted = <T extends (typeof projection.bars)[number]>(
      bars: readonly T[],
      compare: (a: T, b: T) => number,
      keyOf: (bar: T) => number,
    ): readonly T[] => {
      const seen = new Set<number>()
      const result: T[] = []
      for (const bar of bars.toSorted(compare)) {
        const key = keyOf(bar)
        if (seen.has(key)) continue
        seen.add(key)
        result.push(bar)
      }
      return result
    }

    const inBoxSupport = dedupeSorted(
      inBoxMatching('support'),
      (a, b) => a.source.low - b.source.low || a.source.minuteBeforeWindowEnd - b.source.minuteBeforeWindowEnd,
      (bar) => bar.source.low,
    )
    const inBoxResistance = dedupeSorted(
      inBoxMatching('resistance'),
      (a, b) => b.source.high - a.source.high || a.source.minuteBeforeWindowEnd - b.source.minuteBeforeWindowEnd,
      (bar) => bar.source.high,
    )
    const longInBoxSupport = inBoxSupport.filter((bar) => longSupportIdSet.has(bar.source.id))
    const longInBoxResistance = inBoxResistance.filter((bar) => longResistanceIdSet.has(bar.source.id))

    type ProjectedBar = (typeof projection.bars)[number]
    const makePairProbe = (sup: ProjectedBar, res: ProjectedBar): ChartAssessments => ({
      schemaVersion: 'bayn.chart-assessments.v4',
      symbol: chart.symbol,
      windowEndAt: chart.windowEndAt,
      barsHash: chart.barsHash,
      pngHash: chart.pngHash,
      support: {
        presence: supportPresence,
        anchor: {
          status: 'ASSESSED',
          barId: sup.source.id,
          probability: supportRegion.answer.confidence ?? supportPresence.probability,
        },
      },
      resistance: {
        presence: resistancePresence,
        anchor: {
          status: 'ASSESSED',
          barId: res.source.id,
          probability: resistanceRegion.answer.confidence ?? resistancePresence.probability,
        },
      },
      base: { presence: basePresence, first: absent, last: absent },
    })

    const longPairCache = new Map<string, boolean>()
    const shortPairCache = new Map<string, boolean>()
    const verifiedShortSupportIds = new Set<string>()
    const verifiedShortResistanceIds = new Set<string>()

    const isLongPairFunded = (sup: ProjectedBar, res: ProjectedBar): Result.Result<boolean, JevContractError> => {
      if (
        longBlocked ||
        economics === null ||
        !longSupportIdSet.has(sup.source.id) ||
        !longResistanceIdSet.has(res.source.id)
      ) {
        return Result.succeed(false)
      }
      const key = `${sup.source.id}:${res.source.id}`
      const cached = longPairCache.get(key)
      if (cached !== undefined) return Result.succeed(cached)
      return makeEntryProposals({
        ...(macro === undefined ? {} : { sizingMode: equityRiskParityMode(protocol, macro.long) }),
        chart,
        assessments: makePairProbe(sup, res),
        economics,
        protocol,
        bidMicros: BigInt(funding.bidMicros),
        ...(usesEquityFunding
          ? {
              capitalMicros: funding.capitalMicros,
              ...(funding.tradeAnchoredContext === undefined
                ? {}
                : { tradeAnchoredContext: funding.tradeAnchoredContext }),
            }
          : {}),
      }).pipe(
        Result.map((evalResult) => {
          const funded = evalResult.proposals.some((p) => p.source.setup === EntrySetup.SupportRecovery)
          longPairCache.set(key, funded)
          return funded
        }),
      )
    }

    const isShortPairFunded = (sup: ProjectedBar, res: ProjectedBar): Result.Result<boolean, JevContractError> => {
      if (!shortPossible) return Result.succeed(false)
      const key = `${sup.source.id}:${res.source.id}`
      const cached = shortPairCache.get(key)
      if (cached !== undefined) return Result.succeed(cached)
      return makeShortEntryProposals({
        ...(macro === undefined ? {} : { sizingMode: equityRiskParityMode(protocol, macro.short) }),
        chart,
        assessments: makePairProbe(sup, res),
        protocol,
        bidMicros: BigInt(funding.bidMicros),
        askMicros: BigInt(funding.askMicros),
        capitalMicros: funding.capitalMicros,
        ...(funding.displayedBidQuantityAtoms === undefined
          ? {}
          : { displayedBidQuantityAtoms: BigInt(funding.displayedBidQuantityAtoms) }),
        ...(usesEquityFunding && funding.tradeAnchoredContext !== undefined
          ? { tradeAnchoredContext: funding.tradeAnchoredContext }
          : {}),
      }).pipe(
        Result.map((proposals) => {
          const funded = proposals.some((p) => p.source.setup === ShortEntrySetup.ResistanceRejection)
          shortPairCache.set(key, funded)
          if (funded) {
            verifiedShortSupportIds.add(sup.source.id)
            verifiedShortResistanceIds.add(res.source.id)
          }
          return funded
        }),
      )
    }

    type AnchorPair = { readonly sup: ProjectedBar; readonly res: ProjectedBar }
    let longPair: AnchorPair | undefined
    for (const sup of longInBoxSupport) {
      for (const res of longInBoxResistance) {
        if (yield* isLongPairFunded(sup, res)) {
          longPair = { sup, res }
          break
        }
      }
      if (longPair !== undefined) break
    }

    let shortPair: AnchorPair | undefined
    if (shortPossible) {
      for (const sup of inBoxSupport) {
        for (const res of inBoxResistance) {
          if (yield* isShortPairFunded(sup, res)) {
            shortPair = { sup, res }
            break
          }
        }
        if (shortPair !== undefined) break
      }
    }

    let chosenPair: AnchorPair | undefined
    if (longPair !== undefined && shortPair !== undefined) {
      if (yield* isShortPairFunded(longPair.sup, longPair.res)) {
        chosenPair = longPair
      } else if (yield* isLongPairFunded(shortPair.sup, shortPair.res)) {
        chosenPair = shortPair
      } else {
        for (const sup of longInBoxSupport) {
          for (const res of longInBoxResistance) {
            if ((yield* isLongPairFunded(sup, res)) && (yield* isShortPairFunded(sup, res))) {
              chosenPair = { sup, res }
              break
            }
          }
          if (chosenPair !== undefined) break
        }
        chosenPair ??= longPair
      }
    } else {
      chosenPair = longPair ?? shortPair
    }

    const supportAnchor: typeof Anchor.Type =
      chosenPair === undefined
        ? absent
        : {
            status: 'ASSESSED',
            barId: chosenPair.sup.source.id,
            probability: supportRegion.answer.confidence ?? supportPresence.probability,
          }
    const resistanceAnchor: typeof Anchor.Type =
      chosenPair === undefined
        ? absent
        : {
            status: 'ASSESSED',
            barId: chosenPair.res.source.id,
            probability: resistanceRegion.answer.confidence ?? resistancePresence.probability,
          }

    const resolveBase = () => {
      if (basePresence.probability <= jev116ResearchCandidatePolicy.negativeAtMost) {
        return { presence: basePresence, first: absent, last: absent }
      }
      const { answer, selected } = region('base')
      const newestBarId = chart.bars.at(-1)?.id
      // Clip the newest breakout candle if marginX overlapped it, rather than aborting the entire base.
      const contained = selected.filter(
        (bar) =>
          bar.source.id !== newestBarId &&
          bar.bodyTop >= answer.box.top * projection.height - marginY &&
          bar.bodyBottom <= answer.box.bottom * projection.height + marginY,
      )
      const barIndexById = new Map(chart.bars.map((bar, index) => [bar.id, index]))
      const containedIds = new Set(contained.map((bar) => bar.source.id))
      const matchedWindow = longCandidates.baseWindows
        .flatMap((candidate) => {
          const firstIdx = barIndexById.get(candidate.firstBarId)
          const lastIdx = barIndexById.get(candidate.lastBarId)
          if (firstIdx === undefined || lastIdx === undefined || lastIdx <= firstIdx) return []
          for (let i = firstIdx; i <= lastIdx; i++) {
            const bar = chart.bars[i]
            if (bar === undefined || !containedIds.has(bar.id)) return []
          }
          return [{ ...candidate, firstIdx, lastIdx }]
        })
        .toSorted((a, b) => b.lastIdx - b.firstIdx - (a.lastIdx - a.firstIdx) || b.lastIdx - a.lastIdx)[0]
      if (matchedWindow === undefined) {
        return { presence: basePresence, first: absent, last: absent }
      }
      const baseBoxProbability = answer.confidence ?? basePresence.probability
      return {
        presence: basePresence,
        first: { status: 'ASSESSED' as const, barId: matchedWindow.firstBarId, probability: baseBoxProbability },
        last: { status: 'ASSESSED' as const, barId: matchedWindow.lastBarId, probability: baseBoxProbability },
      }
    }

    const fundedSupportIds = new Set<string>([...longCandidates.supportBarIds, ...verifiedShortSupportIds])
    const fundedResistanceIds = new Set<string>([...longCandidates.resistanceBarIds, ...verifiedShortResistanceIds])
    const base = resolveBase()
    const assessments: ChartAssessments = {
      schemaVersion: 'bayn.chart-assessments.v4',
      symbol: chart.symbol,
      windowEndAt: chart.windowEndAt,
      barsHash: chart.barsHash,
      pngHash: chart.pngHash,
      support: { presence: supportPresence, anchor: supportAnchor },
      resistance: { presence: resistancePresence, anchor: resistanceAnchor },
      base,
    }

    const anchorChanged = (next: typeof Anchor.Type, prev: typeof Anchor.Type) =>
      next.status === 'ASSESSED' && (prev.status !== 'ASSESSED' || prev.barId !== next.barId)

    return {
      assessments,
      diagnostics: {
        v50Assessments,
        v50WouldRejectReasons,
        recoveredAnchors: {
          support: anchorChanged(supportAnchor, v50Assessments.support.anchor),
          resistance: anchorChanged(resistanceAnchor, v50Assessments.resistance.anchor),
          base:
            anchorChanged(base.first, v50Assessments.base.first) || anchorChanged(base.last, v50Assessments.base.last),
        },
        candidateFundedSets: {
          supportBarCount: fundedSupportIds.size,
          resistanceBarCount: fundedResistanceIds.size,
          baseWindowCount: longCandidates.baseWindows.length,
        },
      },
    }
  })

/**
 * Convenience helper to derive long + short proposals from a resolved assessment using existing
 * production proposal builders (zero duplicate sizing or fee math).
 */
export const buildProposalsFromAssessments = (
  source: CandidateChartDecisionSource,
  assessments: ChartAssessmentsMaterial,
): Result.Result<readonly NativeEntryProposal[], JevContractError> =>
  Result.gen(function* () {
    const { chart, protocol, funding, macro } = source
    const economics = yield* jevEntryEconomics({
      feeAt: chart.windowEndAt,
      protocol,
      symbol: chart.symbol,
      bidMicros: BigInt(funding.bidMicros),
      askMicros: BigInt(funding.askMicros),
      capitalMicros: funding.capitalMicros,
      cryptoFeeTier: funding.cryptoFeeTier,
    })
    const usesEquityFunding = usesTimedAlphaFilter(protocol) && instrumentMarket(chart.symbol) === MarketKind.Equity
    const cooldownSides = hasPostStopCooldownProtocol(protocol) ? (funding.postStopCooldownSides ?? []) : []
    const longProposals =
      cooldownSides.includes('LONG') || economics === null
        ? []
        : (yield* makeEntryProposals({
            ...(macro === undefined ? {} : { sizingMode: equityRiskParityMode(protocol, macro.long) }),
            chart,
            assessments,
            economics,
            protocol,
            bidMicros: BigInt(funding.bidMicros),
            ...(usesEquityFunding
              ? {
                  capitalMicros: funding.capitalMicros,
                  ...(funding.tradeAnchoredContext === undefined
                    ? {}
                    : { tradeAnchoredContext: funding.tradeAnchoredContext }),
                }
              : {}),
          })).proposals
    const shortProposals =
      !hasEquityShortProtocol(protocol) ||
      cooldownSides.includes('SHORT') ||
      funding.equityShortEligibility === undefined
        ? []
        : yield* makeShortEntryProposals({
            ...(macro === undefined ? {} : { sizingMode: equityRiskParityMode(protocol, macro.short) }),
            chart,
            assessments,
            protocol,
            bidMicros: BigInt(funding.bidMicros),
            askMicros: BigInt(funding.askMicros),
            capitalMicros: funding.capitalMicros,
            ...(funding.displayedBidQuantityAtoms === undefined
              ? {}
              : { displayedBidQuantityAtoms: BigInt(funding.displayedBidQuantityAtoms) }),
            ...(usesEquityFunding && funding.tradeAnchoredContext !== undefined
              ? { tradeAnchoredContext: funding.tradeAnchoredContext }
              : {}),
          })
    return [...longProposals, ...shortProposals]
  })

/**
 * Canonical hash of order-economic fields only (excluding `proposalId`, `chartAssessmentsHash`,
 * and anchor bar IDs) so offline audits can distinguish identical economic plans whose
 * `proposalId` shifted solely because a sibling structure anchor changed.
 */
export const proposalEconomicIdentityHash = (
  proposal: NativeEntryProposal,
): Result.Result<string, JevContractError> => {
  const material = isShortEntryProposal(proposal)
    ? {
        positionSide: 'SHORT' as const,
        symbol: proposal.symbol,
        setup: proposal.source.setup,
        barsHash: proposal.barsHash,
        sourceEndAt: proposal.sourceEndAt,
        maximumHoldingMinutes: proposal.maximumHoldingMinutes,
        entryLimitPriceMicros: proposal.minimumEntryPriceMicros,
        stopPriceMicros: proposal.stopPriceMicros,
        stopLimitPriceMicros: proposal.stopLimitPriceMicros,
        profitLimitPriceMicros: proposal.profitLimitPriceMicros,
        maximumQuantityAtoms: proposal.funding.maximumQuantityAtoms,
        saleNetProceedsMicros: proposal.funding.saleNetProceedsMicros,
        collateralMicros: proposal.funding.collateralMicros,
        estimatedStopPnlMicros: proposal.funding.estimatedStopPnlMicros,
        estimatedTargetPnlMicros: proposal.funding.estimatedTargetPnlMicros,
      }
    : {
        positionSide: 'LONG' as const,
        symbol: proposal.symbol,
        setup: proposal.source.setup,
        barsHash: proposal.barsHash,
        sourceEndAt: proposal.sourceEndAt,
        maximumHoldingMinutes: proposal.maximumHoldingMinutes,
        entryLimitPriceMicros: proposal.maximumEntryPriceMicros,
        stopPriceMicros: proposal.stopPriceMicros,
        stopLimitPriceMicros: proposal.stopLimitPriceMicros,
        profitLimitPriceMicros: proposal.profitLimitPriceMicros,
        maximumQuantityAtoms: proposal.funding.maximumQuantityAtoms,
        receivedQuantityAtoms: proposal.funding.receivedQuantityAtoms,
        acquisitionCostMicros: proposal.funding.acquisitionCostMicros,
        estimatedStopNetMicros: proposal.funding.estimatedStopNetMicros,
        estimatedTargetNetMicros: proposal.funding.estimatedTargetNetMicros,
      }
  return canonicalHashV1Result(material).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Failed to hash proposal economic identity', cause })),
  )
}

export type RecoveryAnchorMechanism = 'NONE' | 'RESISTANCE_ONLY' | 'BASE_ONLY' | 'SUPPORT_ONLY' | 'MULTIPLE'

export const classifyRecoveryAnchorMechanism = (recovered: {
  readonly support: boolean
  readonly resistance: boolean
  readonly base: boolean
}): RecoveryAnchorMechanism => {
  const count = Number(recovered.support) + Number(recovered.resistance) + Number(recovered.base)
  if (count === 0) return 'NONE'
  if (count > 1) return 'MULTIPLE'
  if (recovered.resistance) return 'RESISTANCE_ONLY'
  if (recovered.base) return 'BASE_ONLY'
  return 'SUPPORT_ONLY'
}

export type Stage1ReceiptOutcomeClass =
  | 'NO_CHANGE_EMPTY'
  | 'NO_CHANGE_IDENTICAL_ROW'
  | 'SAME_ECONOMICS_CHANGED_PROPOSAL_ID'
  | 'GENUINELY_NEW_ROW_RECOVERED'
  | 'EXISTING_ROW_ALTERED_OR_DROPPED'

export interface Stage1ArmComparison {
  readonly receiptClass: Stage1ReceiptOutcomeClass
  readonly recoveryMechanism: RecoveryAnchorMechanism
  readonly reusesBaselineStage2Judgment: boolean
  readonly requiresFreshStage2Inference: boolean
  readonly unchangedExactProposalId: number
  readonly unchangedEconomicPlanChangedProposalId: number
  readonly alteredOriginalProposals: number
  readonly droppedOriginalProposals: number
  readonly addedOnEmptyBaselineRows: number
  readonly addedOnExistingFundedRows: number
}

/**
 * Classifies one Stage-1 receipt comparing an arm's proposals against the baseline's proposals
 * at both exact `proposalId` level and economic-plan identity level.
 */
export const classifyStage1ArmComparison = (
  baselineProposals: readonly NativeEntryProposal[],
  armProposals: readonly NativeEntryProposal[],
  recoveredAnchors: {
    readonly support: boolean
    readonly resistance: boolean
    readonly base: boolean
  },
): Result.Result<Stage1ArmComparison, JevContractError> =>
  Result.gen(function* () {
    const baselineBySetup = new Map<string, { readonly proposal: NativeEntryProposal; readonly econHash: string }>()
    for (const proposal of baselineProposals) {
      baselineBySetup.set(proposal.source.setup, {
        proposal,
        econHash: yield* proposalEconomicIdentityHash(proposal),
      })
    }
    const armBySetup = new Map<string, { readonly proposal: NativeEntryProposal; readonly econHash: string }>()
    for (const proposal of armProposals) {
      armBySetup.set(proposal.source.setup, {
        proposal,
        econHash: yield* proposalEconomicIdentityHash(proposal),
      })
    }

    const sortedBaselineIds = baselineProposals.map((p) => p.proposalId).toSorted()
    const sortedArmIds = armProposals.map((p) => p.proposalId).toSorted()
    const sameIds =
      sortedBaselineIds.length === sortedArmIds.length && sortedBaselineIds.every((id, idx) => id === sortedArmIds[idx])

    const sortedBaselineEcon = [...baselineBySetup.values()].map((v) => v.econHash).toSorted()
    const sortedArmEcon = [...armBySetup.values()].map((v) => v.econHash).toSorted()
    const sameEcon =
      sortedBaselineEcon.length === sortedArmEcon.length &&
      sortedBaselineEcon.every((h, idx) => h === sortedArmEcon[idx])

    let receiptClass: Stage1ReceiptOutcomeClass
    if (baselineProposals.length === 0 && armProposals.length === 0) {
      receiptClass = 'NO_CHANGE_EMPTY'
    } else if (baselineProposals.length === 0 && armProposals.length > 0) {
      receiptClass = 'GENUINELY_NEW_ROW_RECOVERED'
    } else if (sameIds) {
      receiptClass = 'NO_CHANGE_IDENTICAL_ROW'
    } else if (sameEcon) {
      receiptClass = 'SAME_ECONOMICS_CHANGED_PROPOSAL_ID'
    } else {
      receiptClass = 'EXISTING_ROW_ALTERED_OR_DROPPED'
    }

    let unchangedExactProposalId = 0
    let unchangedEconomicPlanChangedProposalId = 0
    let alteredOriginalProposals = 0
    let droppedOriginalProposals = 0
    let addedOnEmptyBaselineRows = 0
    let addedOnExistingFundedRows = 0

    for (const [setup, baseEntry] of baselineBySetup.entries()) {
      const armEntry = armBySetup.get(setup)
      if (armEntry === undefined) {
        droppedOriginalProposals++
      } else if (armEntry.proposal.proposalId === baseEntry.proposal.proposalId) {
        unchangedExactProposalId++
      } else if (armEntry.econHash === baseEntry.econHash) {
        unchangedEconomicPlanChangedProposalId++
      } else {
        alteredOriginalProposals++
      }
    }

    for (const setup of armBySetup.keys()) {
      if (!baselineBySetup.has(setup)) {
        if (baselineProposals.length === 0) {
          addedOnEmptyBaselineRows++
        } else {
          addedOnExistingFundedRows++
        }
      }
    }

    const reusesBaselineStage2Judgment = baselineProposals.length > 0 && receiptClass === 'NO_CHANGE_IDENTICAL_ROW'
    const requiresFreshStage2Inference = armProposals.length > 0 && !reusesBaselineStage2Judgment

    return {
      receiptClass,
      recoveryMechanism:
        receiptClass === 'GENUINELY_NEW_ROW_RECOVERED' ? classifyRecoveryAnchorMechanism(recoveredAnchors) : 'NONE',
      reusesBaselineStage2Judgment,
      requiresFreshStage2Inference,
      unchangedExactProposalId,
      unchangedEconomicPlanChangedProposalId,
      alteredOriginalProposals,
      droppedOriginalProposals,
      addedOnEmptyBaselineRows,
      addedOnExistingFundedRows,
    }
  })

export interface AdditiveStage1RecoveryResult {
  readonly baseline: {
    readonly assessments: ChartAssessments
    readonly proposals: readonly NativeEntryProposal[]
  }
  readonly replacementControl: {
    readonly assessments: ChartAssessments
    readonly proposals: readonly NativeEntryProposal[]
    readonly comparison: Stage1ArmComparison
  }
  readonly additiveArm: {
    readonly policy: 'ADDITIVE_EMPTY_BASELINE_ONLY'
    readonly assessments: ChartAssessments
    readonly proposals: readonly NativeEntryProposal[]
    readonly comparison: Stage1ArmComparison
    readonly sameRowMissingSetupCandidatesExcluded: number
  }
  readonly resolutionDiagnostics: FundedBoxResolutionDiagnostics
}

/**
 * Offline non-displacing Stage-1 recovery arm (`ADDITIVE_EMPTY_BASELINE_ONLY`):
 * - When the baseline already produces >= 1 funded proposal, preserves the baseline assessments
 *   and proposals byte-for-byte (identical `proposalId`, `chartAssessmentsHash`, and economic plan)
 *   so existing Stage-2 judgments remain valid and zero original rows are altered or dropped.
 * - When the baseline produces 0 funded proposals, applies the candidate's funded-box recovery
 *   (`resolveFundedChartAssessmentsFromBoxes`) and marks recovered rows as requiring fresh
 *   Stage-2 inference (never reusing stale judgments).
 */
export const resolveAdditiveStage1Recovery = (
  source: CandidateChartDecisionSource,
  prepared: PreparedChartRequest,
  responseInput: unknown,
): Result.Result<AdditiveStage1RecoveryResult, JevContractError> =>
  Result.gen(function* () {
    const resolution = yield* resolveFundedChartAssessmentsFromBoxes(source, prepared, responseInput)
    const baselineAssessments = resolution.diagnostics.v50Assessments
    const baselineProposals = yield* buildProposalsFromAssessments(source, baselineAssessments)
    const replacementAssessments = resolution.assessments
    const replacementProposals = yield* buildProposalsFromAssessments(source, replacementAssessments)

    const replacementComparison = yield* classifyStage1ArmComparison(
      baselineProposals,
      replacementProposals,
      resolution.diagnostics.recoveredAnchors,
    )

    let additiveAssessments: ChartAssessments
    let additiveProposals: readonly NativeEntryProposal[]
    let sameRowMissingSetupCandidatesExcluded = 0
    if (baselineProposals.length > 0) {
      additiveAssessments = baselineAssessments
      additiveProposals = baselineProposals
      const baselineSetups = new Set(baselineProposals.map((p) => p.source.setup))
      sameRowMissingSetupCandidatesExcluded = replacementProposals.filter(
        (p) => !baselineSetups.has(p.source.setup),
      ).length
    } else {
      additiveAssessments = replacementAssessments
      additiveProposals = replacementProposals
    }

    const additiveComparison = yield* classifyStage1ArmComparison(
      baselineProposals,
      additiveProposals,
      resolution.diagnostics.recoveredAnchors,
    )

    return {
      baseline: { assessments: baselineAssessments, proposals: baselineProposals },
      replacementControl: {
        assessments: replacementAssessments,
        proposals: replacementProposals,
        comparison: replacementComparison,
      },
      additiveArm: {
        policy: 'ADDITIVE_EMPTY_BASELINE_ONLY',
        assessments: additiveAssessments,
        proposals: additiveProposals,
        comparison: additiveComparison,
        sameRowMissingSetupCandidatesExcluded,
      },
      resolutionDiagnostics: resolution.diagnostics,
    }
  })

const candidateQualityCriteria = {
  cleanliness: [
    'Chaotic whipsaw with overlapping wicks in both directions.',
    'Indistinct structure where the key boundary is blurred.',
    'Visible level with contested tests on both sides.',
    'Clear directional resolution away from the tested level.',
    'Crisp acceptance above the base or decisive rejection of the level.',
  ],
  momentum: [
    'Exhausted push reversing sharply against the proposed side.',
    'Weak isolated wick lacking follow-through closes.',
    'Mixed bars alternating direction with modest progress.',
    'Directional closes pushing steadily toward the target.',
    'Strong sustained closes expanding away from the entry area.',
  ],
  path: [
    'Heavy nearby congestion directly between entry and target.',
    'Crowded price history with multiple opposing swings nearby.',
    'Mixed space containing isolated opposing candles.',
    'Mostly open space with minimal opposing pivots.',
    'Clean open air extending smoothly toward the target.',
  ],
} as const

const candidateSetupCriteria = {
  [EntrySetup.SupportRecovery]: {
    question: 'Is price visibly recovering upward from the defended support test?',
    criteria: {
      true: 'Completed candles rebound upward off the defended support floor.',
      false: 'Price continues falling through support without rebounding.',
    },
  },
  [EntrySetup.BaseBreakout]: {
    question: 'Is price holding above the completed consolidation base?',
    criteria: {
      true: 'Completed candles close above the consolidation range.',
      false: 'Price remains inside the base range or falls back below its top.',
    },
  },
  [ShortEntrySetup.ResistanceRejection]: {
    question: 'Is price visibly rejecting downward from the overhead resistance shelf?',
    criteria: {
      true: 'Completed candles turn downward away from the rejected resistance peak.',
      false: 'Price pushes through resistance without turning lower.',
    },
  },
} as const

const candidateRegimeQuestion = {
  type: 'choice' as const,
  instructions: {
    question: 'Which intraday regime best describes the latest completed candles in `chart`?',
    inspect: '`chart`',
    focus: 'Classify the dominant price action pattern of the newest completed candles.',
  },
  criteria: {
    clean_trend_continuation: {
      what: 'An established directional move advances in orderly steps.',
      not_for: 'Breakouts from flat ranges or fading reversals.',
    },
    range_breakout: {
      what: 'Price escapes a bounded horizontal consolidation.',
      not_for: 'Mid-trend pullbacks or sideways rotation.',
    },
    choppy_range: {
      what: 'Price rotates sideways with overlapping wicks and no sustained direction.',
      not_for: 'Directional trends or decisive breakouts.',
    },
    exhaustion_reversal: {
      what: 'An extended directional push stalls and reverses against its prior move.',
      not_for: 'Early breakouts or orderly trend continuation.',
    },
  },
}

const candidateRegimeIdentifiableQuestion = {
  type: 'noul' as const,
  instructions: {
    question: 'Do the latest completed candles in `chart` clearly fit one of the four intraday regimes?',
    inspect: '`chart`',
    focus: 'Check whether the structure is legible enough to distinguish trend, breakout, chop, or reversal.',
  },
  criteria: {
    true: 'The chart displays a clear, readable candle structure matching one distinct regime.',
    false: 'Price action is sparse, ambiguous, or flat with no distinguishable regime.',
  },
}

export const speculativeContinuationQuestionName = (setup: NativeEntryProposal['source']['setup']) =>
  `equity_${setup.toLowerCase()}_asymmetric_continuation_room`

export const candidateRegimeIdentifiableName = 'intraday_regime_identifiable' as const

export const rewardToRiskBucket = (modeledGainMicros: bigint, modeledLossMicros: bigint) => {
  if (modeledLossMicros <= 0n || modeledGainMicros <= 0n) return 'LOW' as const
  if (modeledGainMicros * 100n >= modeledLossMicros * 200n) return 'STRONG_ASYMMETRIC' as const
  if (modeledGainMicros * 100n >= modeledLossMicros * 120n) return 'ASYMMETRIC' as const
  if (modeledGainMicros * 100n >= modeledLossMicros * 50n) return 'BALANCED' as const
  return 'LOW' as const
}

const bidDepthCoverageBucket = (funding: EntryInferenceInput['funding'], proposal: NativeEntryProposal) => {
  if (funding.displayedBidQuantityAtoms === undefined) return 'UNAVAILABLE' as const
  const depth = BigInt(funding.displayedBidQuantityAtoms)
  const target = BigInt(proposal.funding.maximumQuantityAtoms)
  if (depth >= target) return 'FULL' as const
  return depth * 10_000n >= target * BigInt(jev116ResearchCandidatePolicy.minimumDepthBps)
    ? ('G1_COVERED' as const)
    : ('BELOW_G1' as const)
}

/**
 * Builds the Stage-2 Jev 1.16 research candidate request applying official TypeSafe craft:
 * - Structured `instructions` objects with backticked state paths
 * - Contrastive Choice criteria paired with a companion presence Noul (`intraday_regime_identifiable`)
 * - Speculative continuation-room Noul bundled in the same parallel request (zero extra round trips)
 * - Semantic `rewardToRiskBucket` computed in code (never raw arithmetic for Jev)
 * - Standalone concrete situational Score criteria strings (compatible with `JevRequestSchema`)
 */
export const buildJev116CandidateEntryRequest = (input: {
  readonly chart: NativeChartEvidence
  readonly assessments: ChartAssessmentsMaterial
  readonly proposals: readonly NativeEntryProposal[]
  readonly funding: EntryInferenceInput['funding']
  readonly macro: MacroContext
  readonly expectedBarCount: number
}): Result.Result<Result.Result.Success<ReturnType<typeof prepareJevRequest>> | null, JevContractError> =>
  Result.gen(function* () {
    const { chart, assessments, proposals, funding } = input
    if (proposals.length === 0) return null
    const assessmentsHash = yield* canonicalHashV1Result(assessments).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Failed to hash chart assessments', cause })),
    )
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
    ) {
      return yield* invalid('Candidate entry judgments require one source-bound equity proposal per setup')
    }

    const bid = BigInt(funding.bidMicros)
    const ask = BigInt(funding.askMicros)
    const tight = (ask - bid) * 20_000n <= BigInt(jev116ResearchCandidatePolicy.tightSpreadBps) * (ask + bid)
    const projection = candleProjection(chart.bars)
    const structureBands = ['FAR_LEFT', 'LEFT', 'MIDDLE_LEFT', 'MIDDLE', 'MIDDLE_RIGHT', 'RIGHT', 'FAR_RIGHT'] as const
    const structureBand = (index: number) => {
      const { left, right } = projection.plot
      const bar = projection.bars[index]
      if (bar === undefined) return 'MIDDLE'
      return structureBands[Math.floor(((bar.x - left) * structureBands.length) / (right - left + 1))] ?? 'MIDDLE'
    }

    const { reference, assets } = chartImageAsset(chart)
    const evidence: Record<string, Schema.Json> = {}
    const questions: Record<string, JevRequest['questions'][string]> = {
      [candidateRegimeIdentifiableName]: candidateRegimeIdentifiableQuestion,
      intraday_regime: candidateRegimeQuestion,
    }

    for (const proposal of proposals) {
      const short = isShortEntryProposal(proposal)
      const { source } = proposal
      if (source.setup === ShortEntrySetup.BaseBreakdown) {
        return yield* invalid('Candidate entry excludes base breakdown')
      }
      const [startId, endId] =
        'firstBarId' in source
          ? [source.firstBarId, source.lastBarId]
          : short
            ? [source.resistanceBarId, source.resistanceBarId]
            : [source.supportBarId, source.supportBarId]
      const start = chart.bars.findIndex((bar) => bar.id === startId)
      const end = chart.bars.findIndex((bar) => bar.id === endId)
      if (
        start < 0 ||
        end < start ||
        ('supportBarId' in source &&
          !chart.bars.some((bar) => bar.id === (short ? source.supportBarId : source.resistanceBarId)))
      ) {
        return yield* invalid('Candidate entry judgment has a structure outside the chart')
      }
      const bars = chart.bars.slice(start, end + 1)
      const low = Math.min(...bars.map((bar) => bar.low))
      const high = Math.max(...bars.map((bar) => bar.high))
      const stopPrice = BigDecimal.make(BigInt(proposal.stopPriceMicros), 6)
      const beyond = short
        ? BigDecimal.isGreaterThan(stopPrice, BigDecimal.fromNumberUnsafe(high))
        : BigDecimal.isLessThan(stopPrice, BigDecimal.fromNumberUnsafe(low))
      const touched = chart.bars
        .slice(end + 1)
        .some((bar) =>
          short
            ? BigDecimal.isGreaterThanOrEqualTo(BigDecimal.fromNumberUnsafe(bar.high), stopPrice)
            : BigDecimal.isLessThanOrEqualTo(BigDecimal.fromNumberUnsafe(bar.low), stopPrice),
        )
      const gainMicros = nativeModeledGainMicros(proposal)
      const lossMicros = nativeModeledLossMicros(proposal)
      evidence[source.setup] = {
        positionSide: short ? 'SHORT' : 'LONG',
        structureSpan: [...new Set([structureBand(start), structureBand(end)])],
        stopGuide: imagePriceGuide(projection, proposal.stopPriceMicros),
        targetGuide: imagePriceGuide(projection, proposal.profitLimitPriceMicros),
        stopBeyondStructure: beyond,
        stopTouchedSinceStructure: touched,
        macroLeadLagRegime: (short ? input.macro.short : input.macro.long).regime,
        deterministicTargetObstruction: labelTargetObstruction(chart, proposal, input.expectedBarCount).status,
        rewardToRiskBucket: rewardToRiskBucket(gainMicros, lossMicros),
        microstructureBuckets: {
          quoteSpread: tight ? 'TIGHT' : 'WIDE',
          bidDepthCoverage: bidDepthCoverageBucket(funding, proposal),
          structureLocation: latest.close > high ? 'ABOVE' : latest.close < low ? 'BELOW' : 'INSIDE',
        },
      }

      const names = compositeQuestionNames(source.setup)
      const proposalPath = `\`proposals.${source.setup}\``
      const confirmation = candidateSetupCriteria[source.setup]
      questions[names.setup] = {
        type: 'noul',
        instructions: {
          question: confirmation.question,
          inspect: ['`chart`', proposalPath],
          focus: 'Judge only the completed candle sequence for this setup.',
        },
        criteria: confirmation.criteria,
      }
      questions[names.stop] = {
        type: 'noul',
        instructions: {
          question: 'Would reaching `stopGuide` invalidate the setup described in this proposal?',
          inspect: ['`chart`', proposalPath],
          focus: 'Confirm whether the stop sits beyond the structure essential to this setup.',
        },
        criteria: {
          true: 'Reaching the stop breaks the structural floor or ceiling essential to this setup.',
          false: 'Normal noise inside the intact setup could reach the stop.',
        },
      }
      questions[names.cleanliness] = {
        type: 'score',
        instructions: {
          question: 'How cleanly does this setup resolve in the proposed direction?',
          inspect: ['`chart`', proposalPath],
        },
        criteria: [...candidateQualityCriteria.cleanliness],
      }
      questions[names.momentum] = {
        type: 'score',
        instructions: {
          question: 'How convincing is the latest directional follow-through for this proposal?',
          inspect: ['`chart`', proposalPath],
        },
        criteria: [...candidateQualityCriteria.momentum],
      }
      questions[names.path] = {
        type: 'score',
        instructions: {
          question: 'How open does `chart` appear between entry and `targetGuide`?',
          inspect: ['`chart`', proposalPath],
        },
        criteria: [...candidateQualityCriteria.path],
      }
      questions[speculativeContinuationQuestionName(source.setup)] = {
        type: 'noul',
        instructions: {
          question:
            'Does `chart` show clean momentum room extending beyond the near-term move in the proposed direction?',
          inspect: ['`chart`', proposalPath],
          focus: 'Speculative runner signal; ignore if the setup itself is not confirmed.',
        },
        criteria: {
          true: 'Directional drive accelerates cleanly without visible exhaustion or nearby opposing swings.',
          false: 'Momentum looks stretched, choppy, or constrained by nearby opposing swings.',
        },
      }
    }

    return yield* prepareJevRequest({
      model: jevModel,
      state: {
        schemaVersion: 'bayn.jev-proposal-evidence.v3',
        symbol: chart.symbol,
        instructions:
          'Read completed candles left to right above the volume bars in `chart`. Structure spans name horizontal regions. Price guides name vertical bands. Macro and reward-to-risk buckets are precomputed in code. Judge each setup independently.',
        chart: reference,
        proposals: evidence,
      },
      assets,
      questions,
    })
  })

/**
 * Produces an option-order-reversed probe request for `intraday_regime` to detect Choice
 * first-option bias before promoting a question wording (`docs/jaggedness.md`).
 */
export const buildPermutedRegimeProbeRequest = (primary: JevRequest) => {
  const regime = primary.questions['intraday_regime']
  if (regime?.type !== 'choice') {
    return invalid('Primary request must include an intraday_regime Choice question')
  }
  const reversedCriteria = Object.fromEntries(Object.entries(regime.criteria).toReversed())
  return prepareJevRequest({
    ...primary,
    questions: {
      ...primary.questions,
      intraday_regime: { ...regime, criteria: reversedCriteria },
    },
  }).pipe(
    Result.map((prepared) => {
      const wireBody = JSON.stringify(prepared.request)
      return { ...prepared, wireBody, wireHash: sha256(wireBody) }
    }),
  )
}

export const checkRegimeOrderStability = (
  primary: JevResponse,
  permuted: JevResponse,
  maxDrift = 0.1,
): Result.Result<
  {
    readonly stable: boolean
    readonly primaryChoice: string
    readonly permutedChoice: string
    readonly maxProbabilityDrift: number
  },
  JevContractError
> => {
  const p = primary.answers['intraday_regime']
  const q = permuted.answers['intraday_regime']
  if (p?.type !== 'choice' || q?.type !== 'choice') {
    return invalid('Both responses must contain an intraday_regime Choice answer')
  }
  const keys = Object.keys(p.probabilities)
  if (keys.length !== Object.keys(q.probabilities).length) {
    return invalid('Regime choice options differ between primary and permuted responses')
  }
  let maxProbabilityDrift = 0
  for (const key of keys) {
    const pv = p.probabilities[key]
    const qv = q.probabilities[key]
    if (pv === undefined || qv === undefined) {
      return invalid('Regime choice options differ between primary and permuted responses')
    }
    const drift = Math.abs(pv - qv)
    if (drift > maxProbabilityDrift) maxProbabilityDrift = drift
  }
  return Result.succeed({
    stable: p.choice === q.choice && maxProbabilityDrift <= maxDrift + 1e-12,
    primaryChoice: p.choice,
    permutedChoice: q.choice,
    maxProbabilityDrift,
  })
}

export type CandidateRejectionReason =
  | 'SETUP_UNSUPPORTED'
  | 'INVALIDATION_UNSUPPORTED'
  | 'OBJECTIVE_OBSTRUCTED'
  | 'JUDGMENT_UNCERTAIN'
  | 'BIMODAL_OR_TAIL_SCORE_RISK'
  | 'NON_POSITIVE_MODELED_EV'

export interface EvaluatedJev116Candidate {
  readonly proposal: NativeEntryProposal
  readonly symbol: string
  readonly proposalId: string
  readonly structuralSupport: number
  readonly effectiveWinProbBps: number
  readonly regimeIdentifiable: boolean
  readonly effectiveExhaustion: number
  readonly continuationRoom: number | null
  readonly modeledGainMicros: bigint
  readonly modeledLossMicros: bigint
  readonly modeledEvMicros: bigint
  readonly modeledEvRatioBps: bigint
}

const clampBps = (value: number) => Math.max(0, Math.min(10_000, Math.round(value)))

/**
 * Evaluates Stage-2 responses for the Jev 1.16 research candidate:
 * 1. Enforces ALL v50 structural & deterministic gates.
 * 2. Rejects bimodal / lower-tail Score traps where `P(level=0) >= 0.35`.
 * 3. Gates `intraday_regime` exhaustion probability with the companion Noul `intraday_regime_identifiable`.
 * 4. Computes exact BigInt modeled expected net value (`modeledEvMicros`) so asymmetric high-R:R setups
 *    outrank low-R:R setups at identical risk budgets.
 */
export const evaluateJev116CandidateProposals = (input: {
  readonly proposals: readonly NativeEntryProposal[]
  readonly response: JevResponse
  readonly verifiedRequest: JevRequest
}): Result.Result<
  {
    readonly supported: readonly EvaluatedJev116Candidate[]
    readonly rejections: readonly { readonly proposalId: string; readonly reason: CandidateRejectionReason }[]
  },
  JevContractError
> =>
  Result.gen(function* () {
    const composite = yield* Schema.decodeUnknownResult(CompositeGateEvidence)(input.verifiedRequest.state).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Missing verified composite proposal evidence', cause }),
      ),
    )
    const {
      affirmativeAtLeast,
      negativeAtMost,
      maxLevelZeroProbability,
      regimeIdentifiableAtLeast,
      neutralExhaustionProbability,
      speculativeContinuationMaxWeightBps,
    } = jev116ResearchCandidatePolicy

    const supported: EvaluatedJev116Candidate[] = []
    const rejections: { readonly proposalId: string; readonly reason: CandidateRejectionReason }[] = []

    const regimeAnswer = input.response.answers['intraday_regime']
    const identifiableAnswer = input.response.answers[candidateRegimeIdentifiableName]
    if (regimeAnswer?.type !== 'choice' || regimeAnswer.probabilities['exhaustion_reversal'] === undefined) {
      return yield* invalid('Missing intraday_regime Choice answer')
    }
    const regimeIdentifiable =
      identifiableAnswer?.type === 'noul' ? identifiableAnswer.noul >= regimeIdentifiableAtLeast : true
    const effectiveExhaustion = regimeIdentifiable
      ? regimeAnswer.probabilities['exhaustion_reversal']
      : neutralExhaustionProbability

    for (const proposal of input.proposals) {
      const names = compositeQuestionNames(proposal.source.setup)
      const setup = input.response.answers[names.setup]
      const stop = input.response.answers[names.stop]
      const cleanliness = input.response.answers[names.cleanliness]
      const momentum = input.response.answers[names.momentum]
      const path = input.response.answers[names.path]
      const continuation = input.response.answers[speculativeContinuationQuestionName(proposal.source.setup)]
      if (
        setup?.type !== 'noul' ||
        stop?.type !== 'noul' ||
        cleanliness?.type !== 'score' ||
        momentum?.type !== 'score' ||
        path?.type !== 'score'
      ) {
        return yield* invalid('Candidate entry proposal is missing a required typed judgment')
      }

      const stopConfirmed = hasJointConfirmation(setup.noul, stop.noul, affirmativeAtLeast)
      if (setup.noul < affirmativeAtLeast || !stopConfirmed) {
        rejections.push({
          proposalId: proposal.proposalId,
          reason:
            setup.noul <= negativeAtMost
              ? 'SETUP_UNSUPPORTED'
              : stop.noul <= negativeAtMost
                ? 'INVALIDATION_UNSUPPORTED'
                : 'JUDGMENT_UNCERTAIN',
        })
        continue
      }

      const facts = composite.proposals[proposal.source.setup]
      if (facts === undefined) return yield* invalid('Missing verified proposal structure')
      if (!facts.stopBeyondStructure || facts.stopTouchedSinceStructure) {
        rejections.push({ proposalId: proposal.proposalId, reason: 'INVALIDATION_UNSUPPORTED' })
        continue
      }
      if (facts.deterministicTargetObstruction !== 'ABSENT') {
        rejections.push({
          proposalId: proposal.proposalId,
          reason: facts.deterministicTargetObstruction === 'PRESENT' ? 'OBJECTIVE_OBSTRUCTED' : 'JUDGMENT_UNCERTAIN',
        })
        continue
      }

      // Bimodal / lower-tail Score guard: a mean score of 2.0 from [0.5, 0, 0, 0, 0.5] fails.
      const zeroProbMax = Math.max(
        cleanliness.probabilities['0'] ?? 0,
        momentum.probabilities['0'] ?? 0,
        path.probabilities['0'] ?? 0,
      )
      if (zeroProbMax >= maxLevelZeroProbability) {
        rejections.push({ proposalId: proposal.proposalId, reason: 'BIMODAL_OR_TAIL_SCORE_RISK' })
        continue
      }

      const scoreNorm = (s: { readonly score: number; readonly legend: Readonly<Record<string, unknown>> }) => {
        const denom = Math.max(1, Object.keys(s.legend).length - 1)
        return Math.max(0, Math.min(1, s.score / denom))
      }

      const coreQuality =
        (setup.noul +
          stop.noul +
          (1 - effectiveExhaustion) +
          scoreNorm(cleanliness) +
          scoreNorm(momentum) +
          scoreNorm(path)) /
        6
      const continuationRoom = continuation?.type === 'noul' ? continuation.noul : null
      const baseBps = clampBps(coreQuality * 10_000)
      const contBonusBps =
        continuationRoom === null ? 0 : Math.round((continuationRoom - 0.5) * 2 * speculativeContinuationMaxWeightBps)
      const effectiveWinProbBps = Math.max(0, Math.min(10_000, baseBps + contBonusBps))

      const modeledGainMicros = nativeModeledGainMicros(proposal)
      const modeledLossMicros = nativeModeledLossMicros(proposal)
      const evNumerator =
        BigInt(effectiveWinProbBps) * modeledGainMicros - BigInt(10_000 - effectiveWinProbBps) * modeledLossMicros
      const modeledEvMicros = evNumerator / 10_000n
      const modeledEvRatioBps = modeledLossMicros > 0n ? evNumerator / modeledLossMicros : -1n
      if (modeledEvMicros <= 0n || modeledEvRatioBps < jev116ResearchCandidatePolicy.minimumEvRatioBps) {
        rejections.push({ proposalId: proposal.proposalId, reason: 'NON_POSITIVE_MODELED_EV' })
        continue
      }

      supported.push({
        proposal,
        symbol: proposal.symbol,
        proposalId: proposal.proposalId,
        structuralSupport: Math.min(setup.noul, stop.noul),
        effectiveWinProbBps,
        regimeIdentifiable,
        effectiveExhaustion,
        continuationRoom,
        modeledGainMicros,
        modeledLossMicros,
        modeledEvMicros,
        modeledEvRatioBps,
      })
    }

    return { supported, rejections }
  })

/**
 * Selects candidates by exact BigInt modeled expected value at unchanged risk budgets,
 * keeping at most one setup per symbol and respecting `maximumPositions`.
 */
export const selectJev116CandidateEntries = <Candidate extends EvaluatedJev116Candidate>(
  candidates: readonly Candidate[],
  maximumPositions: number,
): readonly Candidate[] => {
  const ordered = candidates.toSorted((left, right) => {
    if (left.modeledEvMicros !== right.modeledEvMicros) {
      return left.modeledEvMicros > right.modeledEvMicros ? -1 : 1
    }
    if (left.modeledEvRatioBps !== right.modeledEvRatioBps) {
      return left.modeledEvRatioBps > right.modeledEvRatioBps ? -1 : 1
    }
    if (left.effectiveWinProbBps !== right.effectiveWinProbBps) {
      return right.effectiveWinProbBps - left.effectiveWinProbBps
    }
    if (left.modeledLossMicros !== right.modeledLossMicros) {
      return left.modeledLossMicros < right.modeledLossMicros ? -1 : 1
    }
    const symbolOrder = left.symbol.localeCompare(right.symbol)
    return symbolOrder !== 0 ? symbolOrder : left.proposalId.localeCompare(right.proposalId)
  })
  const selected: Candidate[] = []
  for (const candidate of ordered) {
    if (selected.some((entry) => entry.symbol === candidate.symbol)) continue
    selected.push(candidate)
    if (selected.length >= maximumPositions) break
  }
  return selected
}
