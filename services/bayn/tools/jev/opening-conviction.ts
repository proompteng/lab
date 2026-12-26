import { Result } from 'effect'
import { hasOpposingScorePeaks } from '../../src/jev/v59-xenon-filter'
import {
  applyV59BasketHedgePolicy,
  decodeV59JevResponse,
  V59_XENON_QUESTION_NAMES as names,
  v59XenonJevPolicy as policy,
  type V59XenonFilterDecision as Decision,
} from '../../src/jev/v59-xenon-jev-questions'
import { scoreOpeningBasket } from './opening-chart-study'
import {
  openingBasketReport,
  openingBasketStress,
  openingLegDetail,
  type OpeningUnpricedReason,
} from './opening-outcomes'
import { evaluateV59ShadowAdmission, type V59ShadowRejectionReason } from './v59-shadow-admission'

const variants = [
  'baseline',
  'noTail',
  'shape',
  'noCatalystGate',
  'noCompositeFloor',
  'neitherFloorNorCatalyst',
  'vetoOnly',
  'distributionGuard',
  'unfiltered',
] as const
type Variant = (typeof variants)[number]
type ReplayVariant = Exclude<Variant, 'distributionGuard'>
const scale = Number(policy.scale)
const tailLimit = Number(policy.bimodalLowerTailP0P1RejectAtLeastMicros)

export function tailShape(probabilities: Readonly<Record<string, number>>) {
  const [a, b] = ['0', '1'].map((key) => Math.round(probabilities[key]! * scale))
  const blocked = a + b >= tailLimit
  const twoPeaks = hasOpposingScorePeaks(probabilities)
  return { tail: (a + b) / scale, blocked, twoPeaks }
}

function compositeGate({ catalystBand, excursionBand, redFlagBand }: Decision, variant: Variant) {
  const catalyst = variant === 'noCatalystGate' || variant === 'neitherFloorNorCatalyst' ? 'YES' : catalystBand
  if (catalyst === null || excursionBand === null || redFlagBand === null) return 'FAIL_CLOSED_API_ERROR'
  if (catalyst === 'NO' || excursionBand === 'NO') return 'THESIS_UNSUPPORTED'
  if (catalyst === 'UNCERTAIN' && excursionBand === 'UNCERTAIN') return 'BOTH_CORE_UNCERTAIN'
  if (catalyst === 'YES' && excursionBand === 'YES') {
    if (redFlagBand === 'NO')
      return { floor: policy.compositeHighConvictionAtLeastMicros, tier: 'HIGH_CONVICTION' } as const
    if (redFlagBand === 'UNCERTAIN')
      return { floor: policy.compositeCautiousStandardAtLeastMicros, tier: 'CAUTIOUS_STANDARD' } as const
  }
  if (redFlagBand === 'NO')
    return { floor: policy.compositeStandardAtLeastMicros, tier: 'STANDARD_CONVICTION' } as const
  return 'MIDDLE_BAND_UNCERTAIN'
}

export function replayOpeningGate(base: Decision, variant: ReplayVariant, twoPeaks: boolean): Decision {
  if (variant === 'unfiltered') {
    return {
      ...base,
      admitted: true,
      rejectionReason: null,
      tier: null,
    }
  }
  const { rejectionReason, compositeQualityMicros } = base
  if (
    rejectionReason === 'FAIL_CLOSED_API_ERROR' ||
    rejectionReason === 'RED_FLAG_VETO' ||
    rejectionReason === 'UNREADABLE_CHART' ||
    rejectionReason === 'REGIME_EXHAUSTION'
  )
    return base
  if (
    rejectionReason === 'BIMODAL_SCORE_RISK' &&
    variant !== 'noTail' &&
    !((variant === 'shape' || variant === 'vetoOnly') && !twoPeaks)
  )
    return base
  if (variant === 'vetoOnly') {
    return {
      ...base,
      admitted: true,
      rejectionReason: null,
      tier: null,
    }
  }
  const gate = compositeGate(base, variant)
  const dropFloor = variant === 'noCompositeFloor' || variant === 'neitherFloorNorCatalyst'
  const reject = (reason: Decision['rejectionReason']): Decision => ({
    ...base,
    admitted: false,
    rejectionReason: reason,
    tier: null,
  })
  if (typeof gate === 'string') return reject(gate)
  if (!dropFloor && compositeQualityMicros < gate.floor)
    return reject(gate.tier === 'HIGH_CONVICTION' ? 'COMPOSITE_BELOW_FLOOR' : 'MIDDLE_BAND_UNCERTAIN')
  return {
    ...base,
    admitted: true,
    rejectionReason: null,
    tier: gate.tier,
  }
}

export const scoreOpeningConviction = (
  session: Parameters<typeof scoreOpeningBasket>[0],
  pairs: Parameters<typeof scoreOpeningBasket>[1],
  arm: 'control' | 'candidate',
  responses: ReadonlyMap<string, unknown>,
) => {
  const { decisions, outcome } = scoreOpeningBasket(session, pairs, arm, responses)
  const bars = session.bars.filter((b) => b.final)
  const { sessionDate } = session
  const legs = decisions.map((base, index) => {
    const { symbol, tag, side, catalystBand, excursionBand, redFlagBand, rejectionReason } = base
    const { order } = pairs[index]!
    const { request, requestHash } = pairs[index]![arm]
    const { answers } = Result.getOrThrow(decodeV59JevResponse(request, responses.get(requestHash)))
    const score = (key: string) => {
      const a = answers[key]
      if (a?.type !== 'score') throw new Error('Missing score ' + key)
      return tailShape(a.probabilities)
    }
    const chart = answers[names.chartIdentifiable]
    if (chart?.type !== 'noul') throw new Error('Missing chart readability')
    const conviction = score(names.directionalConviction)
    const corridor = score(names.corridorClarity)
    const tape = score(names.tapeQuality)
    const twoPeaks = conviction.twoPeaks || corridor.twoPeaks || tape.twoPeaks
    const replay = replayOpeningGate(base, 'baseline', twoPeaks)
    if (replay.tier !== base.tier || replay.rejectionReason !== rejectionReason || replay.admitted !== base.admitted)
      throw new Error('Opening gate drift ' + symbol)
    const vetoDecision = replayOpeningGate(base, 'vetoOnly', twoPeaks)
    const shadowDecision = evaluateV59ShadowAdmission({
      request,
      rawResponse: responses.get(requestHash),
      symbol,
      tag,
      side,
    })
    const role = tag === 'F1_MEGA_HEDGE' ? 'hedge' : tag.startsWith('F1_') ? 'direction' : 'pair'
    const detail = openingLegDetail(order, bars, sessionDate)
    const gate = compositeGate(base, 'baseline')
    return {
      symbol,
      role,
      tag,
      side,
      requestHash,
      readability: chart.noul,
      ...conviction,
      corridorTail: corridor.tail,
      tapeTail: tape.tail,
      anyTwoPeaks: twoPeaks,
      catalystBand,
      excursionBand,
      redFlagBand,
      composite: Number(base.compositeQualityMicros) / scale,
      requiredComposite: typeof gate === 'string' ? null : Number(gate.floor) / scale,
      rejectionReason,
      vetoOnlyRejectionReason: vetoDecision.rejectionReason,
      distributionGuardRejectionReason: shadowDecision.rejectionReason as V59ShadowRejectionReason | null,
      netUsd: detail.ok ? detail.netUsd : null,
      netBps: detail.ok ? detail.netBps : null,
      unpricedReason: (detail.ok ? null : detail.reason) as OpeningUnpricedReason | null,
      gapOpenMarkUsd: detail.ok ? null : detail.gapOpenMarkUsd,
    }
  })
  const comparisons = variants.map((variant) => {
    const adjusted = decisions.map((base, i) => {
      if (variant === 'distributionGuard') {
        const leg = legs[i]!
        const shadowReason = leg.distributionGuardRejectionReason
        return {
          ...base,
          admitted: shadowReason === null,
          rejectionReason: shadowReason as Decision['rejectionReason'],
          tier: null,
        }
      }
      return replayOpeningGate(base, variant, legs[i]!.anyTwoPeaks)
    })
    const basket = {
      orders: pairs.map((p) => p.order),
      decisionsBySymbol: Object.fromEntries(adjusted.map((d) => [d.symbol, d])),
    }
    const { admittedOrders, droppedReasons } = applyV59BasketHedgePolicy(basket)
    const report = openingBasketReport(admittedOrders, bars, sessionDate)
    const result =
      variant === 'baseline'
        ? outcome
        : {
            netUsd: report.netUsd,
            trades: report.trades,
            symbols: report.symbols,
            missing: report.missing,
          }
    return {
      variant,
      eligible: adjusted.filter((d) => d.admitted).map((d) => d.symbol),
      admitted: admittedOrders.map((o) => o.symbol),
      droppedReasons,
      outcome: result,
      report,
      stress: openingBasketStress(admittedOrders, bars, sessionDate),
    }
  })
  return { sessionDate, arm, legs, outcome, comparisons }
}

type Row = ReturnType<typeof scoreOpeningConviction>
type Leg = Row['legs'][number]
const mean = (values: number[]) => (values.length === 0 ? null : values.reduce((sum, x) => sum + x, 0) / values.length)
const meanMark = (legs: Leg[]) => mean(legs.flatMap((leg) => (leg.netBps === null ? [] : [leg.netBps])))

const computeMaxDrawdown = (marks: readonly number[]) => {
  let equity = 0
  let peak = 0
  let drawdown = 0
  for (const mark of marks) {
    equity += mark
    peak = Math.max(peak, equity)
    drawdown = Math.max(drawdown, peak - equity)
  }
  return drawdown
}

const summarizeConcentration = (reports: readonly Row['comparisons'][number]['report'][]) => {
  const bySymbol = new Map<string, number>()
  for (const report of reports) {
    for (const [symbol, value] of Object.entries(report.legNetUsdBySymbol)) {
      bySymbol.set(symbol, (bySymbol.get(symbol) ?? 0) + value)
    }
  }
  if (bySymbol.size === 0) {
    return { topSymbol: null, topSymbolNetUsd: null, netExcludingTopSymbolUsd: null }
  }
  const ranked = [...bySymbol.entries()].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const [topSymbol, topSymbolNetUsd] = ranked[0]!
  const totalNet = ranked.reduce((sum, [, value]) => sum + value, 0)
  return {
    topSymbol,
    topSymbolNetUsd,
    netExcludingTopSymbolUsd: totalNet - topSymbolNetUsd,
  }
}

export function summarizeOpeningConviction(rows: readonly Row[]) {
  const legs = rows.flatMap((row) => row.legs)
  const tailVetoes = legs.filter((leg) => leg.rejectionReason === 'BIMODAL_SCORE_RISK')
  const group = (key: (leg: Leg) => string) =>
    Object.fromEntries(
      Object.entries(Object.groupBy(legs, key)).map(([name, group]) => {
        const members = group!
        const priced = members.filter((l) => l.netUsd !== null)
        return [
          name,
          {
            count: members.length,
            unpriced: members.length - priced.length,
            meanNetBps: meanMark(priced),
            rejectedWinnerUsd: priced.reduce(
              (sum, l) => sum + (l.rejectionReason !== null ? Math.max(0, l.netUsd!) : 0),
              0,
            ),
            admittedLoserUsd: priced.reduce(
              (sum, l) => sum + (l.rejectionReason === null ? Math.min(0, l.netUsd!) : 0),
              0,
            ),
          },
        ]
      }),
    )
  const differences = rows.flatMap((row) => {
    const directional = row.legs.filter((l) => l.role !== 'hedge')
    const pass = meanMark(directional.filter((l) => !l.blocked))
    const blocked = meanMark(directional.filter((l) => l.blocked))
    return pass === null || blocked === null ? [] : [pass - blocked]
  })

  const vetoIdx = variants.indexOf('vetoOnly')
  const unfilteredIdx = variants.indexOf('unfiltered')
  let differingDates = 0
  let matchedMarkedDates = 0
  let vetoOnlyMarkedNetUsd = 0
  let unfilteredMarkedNetUsd = 0
  let vetoUnpriced = 0
  let unfilteredUnpriced = 0
  const vetoedLegDetails: Array<{
    readonly sessionDate: string
    readonly symbol: string
    readonly role: Leg['role']
    readonly rejectionReason: Leg['vetoOnlyRejectionReason']
    readonly netUsd: number | null
    readonly unpricedReason: OpeningUnpricedReason | null
    readonly gapOpenMarkUsd: number | null
  }> = []
  for (const row of rows) {
    const veto = row.comparisons[vetoIdx]!
    const unfiltered = row.comparisons[unfilteredIdx]!
    if (veto.report.netUsd === null) vetoUnpriced += 1
    if (unfiltered.report.netUsd === null) unfilteredUnpriced += 1
    if (
      veto.admitted.join(',') !== unfiltered.admitted.join(',') ||
      veto.eligible.join(',') !== unfiltered.eligible.join(',')
    ) {
      differingDates += 1
    }
    const vetoEligible = new Set(veto.eligible)
    for (const leg of row.legs) {
      if (!vetoEligible.has(leg.symbol)) {
        vetoedLegDetails.push({
          sessionDate: row.sessionDate,
          symbol: leg.symbol,
          role: leg.role,
          rejectionReason: leg.vetoOnlyRejectionReason,
          netUsd: leg.netUsd,
          unpricedReason: leg.unpricedReason,
          gapOpenMarkUsd: leg.gapOpenMarkUsd,
        })
      }
    }
    if (veto.report.netUsd !== null && unfiltered.report.netUsd !== null) {
      matchedMarkedDates += 1
      vetoOnlyMarkedNetUsd += veto.report.netUsd
      unfilteredMarkedNetUsd += unfiltered.report.netUsd
    }
  }

  return {
    dates: rows.length,
    legs: legs.length,
    unreadable: legs.filter((l) => l.readability <= Number(policy.chartUnreadableAtMostMicros) / scale).length,
    firstScoreVetoes: {
      count: tailVetoes.length,
      conviction: tailVetoes.filter((leg) => leg.blocked).length,
      corridor: tailVetoes.filter((leg) => leg.corridorTail >= tailLimit / scale).length,
      tape: tailVetoes.filter((leg) => leg.tapeTail >= tailLimit / scale).length,
    },
    pairedNonHedgeDates: differences.length,
    meanPairedNonHedgePassMinusBlockedBps: mean(differences),
    byFirstGate: group((l) => l.rejectionReason ?? 'ADMITTED'),
    byRole: group((l) => l.role),
    byConviction: group((l) => (l.blocked ? 'BLOCK' : 'PASS')),
    byCatalyst: group((l) => String(l.catalystBand)),
    byExcursion: group((l) => String(l.excursionBand)),
    byRedFlag: group((l) => String(l.redFlagBand)),
    byComposite: group((leg) =>
      leg.requiredComposite === null
        ? 'ineligible'
        : leg.composite >= leg.requiredComposite
          ? 'meetsFloor'
          : 'belowFloor',
    ),
    vetoOnlyVsUnfiltered: {
      dates: rows.length,
      totalLegs: legs.length,
      vetoedLegs: vetoedLegDetails.length,
      differingDates,
      vetoedLegDetails,
      matchedMarkedDates,
      vetoOnlyMarkedNetUsd: matchedMarkedDates > 0 ? vetoOnlyMarkedNetUsd : null,
      unfilteredMarkedNetUsd: matchedMarkedDates > 0 ? unfilteredMarkedNetUsd : null,
      netDeltaVetoMinusUnfilteredUsd: matchedMarkedDates > 0 ? vetoOnlyMarkedNetUsd - unfilteredMarkedNetUsd : null,
      unpricedDiff: vetoUnpriced - unfilteredUnpriced,
    },
    variants: variants.map((variant, i) => {
      const attempts = rows.map((r) => r.comparisons[i]!)
      const eligibleLegs = attempts.reduce((sum, x) => sum + x.eligible.length, 0)
      const admittedLegs = attempts.reduce((sum, x) => sum + x.admitted.length, 0)
      const baskets = attempts.filter((x) => x.admitted.length > 0)
      const markedAttempts = baskets.filter((x) => x.report.netUsd !== null)
      const unpricedAttempts = baskets.filter((x) => x.report.netUsd === null)
      const unpriced = unpricedAttempts.length
      const unpricedByReason: Record<string, number> = {}
      let gapThroughBaskets = 0
      const gapOnlyOpenMarks: number[] = []
      for (const attempt of unpricedAttempts) {
        if (attempt.report.gapThroughSymbols.length > 0) gapThroughBaskets += 1
        if (attempt.report.gapThroughOpenMarkUsd !== null) {
          gapOnlyOpenMarks.push(attempt.report.gapThroughOpenMarkUsd)
        }
        const reasons = new Set(Object.values(attempt.report.unpricedReasons))
        for (const reason of reasons) {
          unpricedByReason[reason] = (unpricedByReason[reason] ?? 0) + 1
        }
      }
      const allGapOnlyPriced =
        unpricedAttempts.length > 0 &&
        gapOnlyOpenMarks.length === unpricedAttempts.length &&
        gapThroughBaskets === unpricedAttempts.length
      const complete = baskets.length > 0 && unpriced === 0
      const marks = baskets.map((x) => x.report.netUsd!)
      const netUsd = complete ? marks.reduce((a, b) => a + b, 0) : null
      const drawdown = complete ? computeMaxDrawdown(marks) : null

      let markedOnly: {
        readonly baskets: number
        readonly incompleteSample: boolean
        readonly netUsd: number
        readonly sixBpsNetUsd: number
        readonly resumedTaf2027NetUsd: number
        readonly worstBasketUsd: number
        readonly maxDrawdownUsd: number
        readonly netExcludingBestDateUsd: number | null
        readonly topSymbol: string | null
        readonly topSymbolNetUsd: number | null
        readonly netExcludingTopSymbolUsd: number | null
        readonly unhedgedDirectionalOnlyNetUsd: number
        readonly hedgeContributionNetUsd: number | null
      } | null = null
      if (markedAttempts.length > 0) {
        const markedMarks = markedAttempts.map((x) => x.report.netUsd!)
        const markedNet = markedMarks.reduce((a, b) => a + b, 0)
        const markedSixBps = markedAttempts.reduce((sum, x) => sum + x.report.sixBpsNetUsd!, 0)
        const markedResumedTaf = markedAttempts.reduce((sum, x) => sum + x.report.resumedTaf2027NetUsd!, 0)
        let unhedgedDirectionalOnlyNetUsd = 0
        let f1HedgeDelta = 0
        let hasF1Hedge = false
        for (const attempt of markedAttempts) {
          const hedge = attempt.stress?.hedge
          if (hedge !== null && hedge !== undefined) {
            hasF1Hedge = true
            unhedgedDirectionalOnlyNetUsd += hedge.directionalOnlyMarkUsd
            f1HedgeDelta += attempt.report.netUsd! - hedge.directionalOnlyMarkUsd
          } else {
            unhedgedDirectionalOnlyNetUsd += attempt.report.netUsd!
          }
        }
        markedOnly = {
          baskets: markedAttempts.length,
          incompleteSample: unpriced > 0,
          netUsd: markedNet,
          sixBpsNetUsd: markedSixBps,
          resumedTaf2027NetUsd: markedResumedTaf,
          worstBasketUsd: Math.min(...markedMarks),
          maxDrawdownUsd: computeMaxDrawdown(markedMarks),
          netExcludingBestDateUsd: markedMarks.length < 2 ? null : markedNet - Math.max(...markedMarks),
          ...summarizeConcentration(markedAttempts.map((x) => x.report)),
          unhedgedDirectionalOnlyNetUsd,
          hedgeContributionNetUsd: hasF1Hedge ? f1HedgeDelta : null,
        }
      }

      return {
        variant,
        eligibleLegs,
        admittedLegs,
        baskets: baskets.length,
        noTradeDates: rows.length - baskets.length,
        markedBaskets: markedAttempts.length,
        unpriced,
        unpricedByReason,
        gapThroughBaskets,
        gapThroughOnlyBasketsOpenMarkUsd: allGapOnlyPriced ? gapOnlyOpenMarks.reduce((a, b) => a + b, 0) : null,
        netUsd,
        sixBpsNetUsd: complete ? baskets.reduce((sum, x) => sum + x.report.sixBpsNetUsd!, 0) : null,
        resumedTaf2027NetUsd: complete ? baskets.reduce((sum, x) => sum + x.report.resumedTaf2027NetUsd!, 0) : null,
        worstBasketUsd: complete ? Math.min(...marks) : null,
        maxDrawdownUsd: drawdown,
        netExcludingBestUsd: netUsd === null || marks.length < 2 ? null : netUsd - Math.max(...marks),
        markedOnly,
      }
    }),
  }
}
