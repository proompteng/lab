import { Result } from 'effect'
import { allocateMetaPortfolio } from '@/src/compounding/meta-allocator'
import { canonicalHashV1Result } from '@/src/hash'
import { v48EquityMarketProfile } from '@/src/jev/markets'
import { intradayRisk } from '@/src/strategy/deterministic-intraday-core/model'
import { defaultSequentialEProcessConfig, runCohortSequentialEBh } from '@/src/system-assessment/sequential-confidence'
import { entryScreen, shadowSleeves } from './book'
import { preOpenMs } from './data'

const digest = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))
const members = shadowSleeves.flatMap((sleeve) => [
  { sleeve, id: sleeve, spreadBps: null },
  { sleeve, id: sleeve + '-tight', spreadBps: entryScreen.maxSpreadBps },
])
const policy = {
  version: 'bayn.shadow.paired.v3',
  registration: 'first-warmup',
  preOpenMs,
  members,
  market: v48EquityMarketProfile.universeSymbolHash,
  risk: intradayRisk,
  entryScreen,
  indication: 'latest-unambiguous-pre-cut',
  coverage: 'complete-dependencies-by-sleeve',
  control: 'same-sleeve-same-admission',
  sessions: intradayRisk.annualSessions,
  minActive: 20,
  recent: 20,
  maxWeightMicros: 400_000,
  target: 'lower-of-iex-sip-stress5-vs-cash',
  incomplete: 'minimum-test-score-no-pnl',
  config: defaultSequentialEProcessConfig,
  alphaNumerator: 1,
  alphaDenominator: 20,
}
export const challenge = { ...policy, protocol: digest(policy) }
const scale = Number(policy.config.scale)
const bound = Number(policy.config.returnBoundMicros)
type Mark = { trades: number; iexBps: number; sipBps: number }
export interface ChallengeFrame {
  session: string
  previous: string
  marks: Record<string, Mark | null>
}
export interface Track {
  protocol: string
  days: ChallengeFrame[]
}
interface Opening {
  session: string
  previous: string
  openMs: number
  now: number
  revision: string
}
const valid = ({ marks }: ChallengeFrame) =>
  Object.keys(marks).length === members.length &&
  members.every(({ id }) => {
    const mark = marks[id]
    return (
      mark === null ||
      (mark !== undefined &&
        Number.isSafeInteger(mark.trades) &&
        mark.trades >= 0 &&
        Number.isFinite(mark.iexBps) &&
        Number.isFinite(mark.sipBps) &&
        (mark.trades > 0 || (mark.iexBps === 0 && mark.sipBps === 0)))
    )
  })

// One synchronized test step per session, including dormant members. An unavailable pair
// takes the worst test score. It never creates a synthetic mark or a booked loss.
const evaluate = (days: ChallengeFrame[]) => {
  const series = Object.fromEntries(
    members.map(({ id }) => [
      id,
      days.map(({ marks }) => {
        const pair = marks[id]
        const lower = pair == null ? -bound : (Math.min(pair.iexBps, pair.sipBps) * scale) / 10_000
        return { promotionDiffMicros: BigInt(Math.floor(lower)), decayDiffMicros: BigInt(Math.ceil(lower)) }
      }),
    ]),
  )
  const outcome = Result.getOrThrow(
    runCohortSequentialEBh({
      cohort: {
        cohortId: challenge.protocol,
        memberIds: members.map((m) => m.id),
        alphaNumerator: policy.alphaNumerator,
        alphaDenominator: policy.alphaDenominator,
      },
      config: policy.config,
      memberSeriesByStrategyId: series,
    }),
  )
  return outcome.members.map((evidence, i) => {
    const { id, sleeve } = members[i]!
    const activeDays = days.filter((day) => (day.marks[id]?.trades ?? 0) > 0).length
    const missing = days.filter((day) => day.marks[id] === null).length
    const returns = series[id]!.map((day) => Number(day.promotionDiffMicros))
    const recent = returns.slice(-policy.recent)
    const sum = returns.reduce((a, b) => a + b, 0)
    // A recent loss costs twice as much as a gain in the allocation score.
    const score = recent.reduce((a, b) => a + b + Math.min(b, 0), 0)
    const eligible =
      evidence.qualified &&
      !evidence.decayed &&
      activeDays >= policy.minActive &&
      sum > 0 &&
      score > 0 &&
      days.slice(-policy.recent).every((day) => day.marks[id] !== null)
    return { ...evidence, sleeve, activeDays, missing, scoreMicros: eligible ? score : 0 }
  })
}

type Block = 'protocol' | 'early' | 'late' | 'gap' | 'bound' | 'horizon'
const check = (track: Track | null, at: Opening): Block | null => {
  if (at.now < at.openMs - preOpenMs) return 'early'
  if (at.now >= at.openMs) return 'late'
  if (at.previous >= at.session) return 'gap'
  if (track === null) return null
  if (track.protocol !== challenge.protocol) return 'protocol'
  const { days } = track
  if (
    days.at(-1)?.session !== at.previous ||
    days.some(
      (d, i) =>
        !valid(d) ||
        typeof d.previous !== 'string' ||
        d.previous.length !== 10 ||
        d.previous >= d.session ||
        (i > 0 && days[i - 1]!.session !== d.previous),
    )
  )
    return 'gap'
  if (days.length >= policy.sessions) return 'horizon'
  if (
    days.some(({ marks }) =>
      Object.values(marks).some(
        (m) => m !== null && Math.max(Math.abs(m.iexBps), Math.abs(m.sipBps)) * scale > bound * 10_000,
      ),
    )
  )
    return 'bound'
  return null
}

// Only the preceding close can size the next session. These weights have no order interface.
export const openChallenge = (track: Track | null, at: Opening) => {
  const days = track?.days ?? []
  const blocked = check(track, at)
  const evidence = blocked === null ? evaluate(days) : []
  const winners = new Set(
    shadowSleeves.map(
      (sleeve) =>
        evidence
          .filter((m) => m.sleeve === sleeve && m.scoreMicros > 0)
          .sort((a, b) => b.scoreMicros - a.scoreMicros)[0]?.strategyId,
    ),
  )
  const allocation = Result.getOrThrow(
    allocateMetaPortfolio({
      totalCapMicros: String(scale),
      aggregateExperimentCapMicros: '0',
      shadowMicroCapMicros: '0',
      globalKill: blocked !== null,
      sleeves: evidence.map((m) => ({
        sleeveId: m.strategyId,
        scoreMicros: String(m.scoreMicros),
        promoted: winners.has(m.strategyId),
        decayed: m.decayed,
        killed: !winners.has(m.strategyId),
        maxWeightMicros: String(policy.maxWeightMicros),
      })),
    }),
  )
  const weights = Object.fromEntries(
    allocation.allocations.filter((a) => a.weightMicros !== '0').map((a) => [a.sleeveId, Number(a.weightMicros)]),
  )
  return {
    session: at.session,
    previous: at.previous,
    openMs: at.openMs,
    now: at.now,
    revision: at.revision,
    protocol: challenge.protocol,
    priorHash: digest(track),
    sessions: days.length,
    blocked,
    members: evidence,
    weights,
    cashMicros: Number(allocation.residualCarryMicros),
  }
}
export type ChallengePlan = ReturnType<typeof openChallenge>

export const closeChallenge = (track: Track | null, plan: ChallengePlan, frame: ChallengeFrame) => {
  if (
    plan.blocked !== null ||
    plan.session !== frame.session ||
    plan.previous !== frame.previous ||
    plan.protocol !== challenge.protocol ||
    !valid(frame) ||
    digest(openChallenge(track, plan)) !== digest(plan)
  )
    throw new RangeError('Unbound shadow close')
  const booked = (field: 'iexBps' | 'sipBps') => {
    let total = 0
    for (const [id, weight] of Object.entries(plan.weights)) {
      const mark = frame.marks[id]
      if (mark == null) return null
      total += (mark[field] * weight) / scale
    }
    return total
  }
  return {
    close: { ...frame, iexBps: booked('iexBps'), sipBps: booked('sipBps') },
    track: { protocol: challenge.protocol, days: [...(track?.days ?? []), frame] },
  }
}
