import { Data, Effect } from 'effect'
import { screenIntradayCandidate, type EntryEvidence } from './allocator/entry-evidence'
import {
  allocateIntradayPortfolio,
  entryCapacity,
  type IntradayAccount,
  type intradaySleeveRisk,
} from './allocator/multi-sleeve-allocator'
import {
  evaluateIntradayJev,
  prepareIntradayJevRequest,
  type IntradayChart,
  type UnavailablePolicy,
} from './jev/jev-decision-improver'
import type { DeterministicIntradayCandidate, IntradaySession, Series } from './model'
import { openingExitSignals } from './sleeves/opening-hour-momentum'

export { screenIntradayCandidate, type EntryEvidence, type ScreenedCandidate } from './allocator/entry-evidence'
export {
  allocateIntradayPortfolio,
  intradaySleeveRisk,
  planIntradayBreakeven,
  type IntradayAccount,
  type IntradayAllocation,
} from './allocator/multi-sleeve-allocator'
export { iexStreams, type IexStreams } from './allocator/streams'
export {
  applyJevDecisionImprovement,
  convictionMultiplierBps,
  evaluateIntradayJev,
  prepareIntradayJevRequest,
  type IntradayDecision,
  type IntradayChart,
  type UnavailablePolicy,
} from './jev/jev-decision-improver'
export {
  intradaySession,
  sleeves,
  type DeterministicIntradayCandidate,
  type IntradayBar,
  type IntradaySession,
  type IntradayTape,
  type Sleeve,
} from './model'
export { replayIntradayCore, settleIntradaySession } from './replay'

/** For a held ticket, including its hedge. A flatten intent persists until reconciliation confirms flat. */
export const planIntradayExit = (input: {
  readonly candidate: DeterministicIntradayCandidate
  readonly session: IntradaySession
  readonly throughMinute: number
  readonly entryFillPriceMicros: bigint
  readonly oneMinuteBars: Series
}) => {
  const { candidate, session, throughMinute, entryFillPriceMicros, oneMinuteBars } = input
  if (
    candidate.session !== session.session ||
    candidate.sessionFlatMinute !== session.minutes - 5 ||
    !Number.isInteger(throughMinute) ||
    throughMinute < candidate.decisionMinute ||
    entryFillPriceMicros <= 0n ||
    throughMinute + 1 >= Math.min(candidate.exitByMinute, session.minutes - 5)
  )
    return 'flatten'
  if (candidate.intentUnits === 'signed_notional') return 'hold'
  if (oneMinuteBars[candidate.decisionMinute] == null) return 'flatten'
  const { exitDecisionMinute, scaleOutDecisionMinute } = openingExitSignals(
    candidate,
    oneMinuteBars,
    Number(entryFillPriceMicros) / 1_000_000,
    throughMinute,
  )
  if (exitDecisionMinute !== null) return 'flatten'
  return scaleOutDecisionMinute === throughMinute ? 'reduce_half' : 'hold'
}

export interface IntradayEntryInput {
  readonly candidates: readonly DeterministicIntradayCandidate[]
  readonly account: IntradayAccount
  readonly risk: ReturnType<typeof intradaySleeveRisk>
  readonly evidence: EntryEvidence
  readonly chart?: IntradayChart
  readonly budgetMs: number
  readonly fallback?: UnavailablePolicy
}

export class IntradayInputError extends Data.TaggedError('IntradayInputError')<{ readonly cause: unknown }> {}

const checked = <A>(read: () => A) => Effect.try({ try: read, catch: (cause) => new IntradayInputError({ cause }) })

/** One completed-minute cohort. Exits and protection must never wait for this entry-only path. */
export const planIntradayEntries = (input: IntradayEntryInput) =>
  Effect.gen(function* () {
    const { account, risk } = input
    const { empty, eligible } = yield* checked(() => {
      const { empty, fundable } = entryCapacity(risk, account)
      if (account.availableSlots === 0 || empty.grossBps >= account.grossCapBps) return { empty, eligible: [] }
      const eligible = input.candidates.flatMap((candidate) => {
        const screened = screenIntradayCandidate(candidate, input.evidence)
        return screened !== null && fundable(screened) ? [screened] : []
      })
      return { empty, eligible }
    })
    if (eligible.length === 0) return { ...empty, assessment: null }
    const batch = yield* Effect.fromResult(prepareIntradayJevRequest(eligible, input.chart))
    const judged = yield* evaluateIntradayJev(batch, input.budgetMs, input.fallback)
    const proposal = yield* checked(() => allocateIntradayPortfolio(risk, judged.decisions, account))
    return { ...proposal, assessment: { batch, ...judged } }
  })
