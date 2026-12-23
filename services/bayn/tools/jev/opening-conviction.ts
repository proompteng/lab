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
import { openingLegMark, openingOutcome, openingBasketStress } from './opening-outcomes'

const variants = [
  'baseline',
  'noTail',
  'shape',
  'noCatalystGate',
  'noCompositeFloor',
  'neitherFloorNorCatalyst',
] as const
type Variant = (typeof variants)[number]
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

export function replayOpeningGate(base: Decision, variant: Variant, twoPeaks: boolean): Decision {
  const { rejectionReason, compositeQualityMicros } = base
  if (
    rejectionReason === 'FAIL_CLOSED_API_ERROR' ||
    rejectionReason === 'RED_FLAG_VETO' ||
    rejectionReason === 'UNREADABLE_CHART' ||
    rejectionReason === 'REGIME_EXHAUSTION'
  )
    return base
  if (rejectionReason === 'BIMODAL_SCORE_RISK' && variant !== 'noTail' && !(variant === 'shape' && !twoPeaks))
    return base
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
    const role = tag === 'F1_MEGA_HEDGE' ? 'hedge' : tag.startsWith('F1_') ? 'direction' : 'pair'
    const mark = openingLegMark(order, bars, sessionDate)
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
      netUsd: mark?.netUsd ?? null,
      netBps: mark?.netBps ?? null,
    }
  })
  const comparisons = variants.map((variant) => {
    const adjusted = decisions.map((base, i) => replayOpeningGate(base, variant, legs[i]!.anyTwoPeaks))
    const basket = {
      orders: pairs.map((p) => p.order),
      decisionsBySymbol: Object.fromEntries(adjusted.map((d) => [d.symbol, d])),
    }
    const { admittedOrders, droppedReasons } = applyV59BasketHedgePolicy(basket)
    const result = variant === 'baseline' ? outcome : openingOutcome({ ...basket, bars, sessionDate })
    return {
      variant,
      admitted: adjusted.filter((d) => d.admitted).map((d) => d.symbol),
      droppedReasons,
      outcome: result,
      stress: openingBasketStress(admittedOrders, bars, sessionDate),
    }
  })
  return { sessionDate, arm, legs, outcome, comparisons }
}

type Row = ReturnType<typeof scoreOpeningConviction>
type Leg = Row['legs'][number]
const mean = (values: number[]) => (values.length === 0 ? null : values.reduce((sum, x) => sum + x, 0) / values.length)
const meanMark = (legs: Leg[]) => mean(legs.flatMap((leg) => (leg.netBps === null ? [] : [leg.netBps])))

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
    variants: variants.map((variant, i) => {
      const attempts = rows.map((r) => r.comparisons[i]!)
      const admittedLegs = attempts.reduce((sum, x) => sum + x.admitted.length, 0)
      const baskets = attempts.filter((x) => x.outcome.symbols.length > 0)
      const unpriced = baskets.filter((x) => x.outcome.netUsd === null).length
      const complete = baskets.length > 0 && unpriced === 0
      const marks = baskets.map((x) => x.outcome.netUsd!)
      const netUsd = complete ? marks.reduce((a, b) => a + b, 0) : null
      let equity = 0
      let peak = 0
      let drawdown = 0
      if (complete)
        for (const mark of marks) {
          equity += mark
          peak = Math.max(peak, equity)
          drawdown = Math.max(drawdown, peak - equity)
        }
      return {
        variant,
        admittedLegs,
        baskets: baskets.length,
        unpriced,
        netUsd,
        sixBpsNetUsd: complete ? baskets.reduce((sum, x) => sum + x.stress!.sixBpsNetUsd, 0) : null,
        worstBasketUsd: complete ? Math.min(...marks) : null,
        maxDrawdownUsd: complete ? drawdown : null,
        netExcludingBestUsd: netUsd === null || marks.length < 2 ? null : netUsd - Math.max(...marks),
      }
    }),
  }
}
