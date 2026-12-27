import { Data, Effect, Result } from 'effect'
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
  resolveIntradayJev,
  type IntradayJevReceipt,
  type IntradayChart,
  type UnavailablePolicy,
} from './jev/jev-decision-improver'
import type { DeterministicIntradayCandidate, IntradaySession, IntradayTape, Series } from './model'
import { catchupExitDeadline } from './sleeves/cross-asset-catchup'
import { openingExitDeadline, openingExitSignals } from './sleeves/opening-hour-momentum'

export { openingGapSlotStart, openingRunnerSlotStart } from './sleeves/opening-hour-momentum'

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
  type IntradayJevReceipt,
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

/**
 * Authoritative split-invariant exit deadline for any strategy slot (0..33).
 * Catch-up slots (0..9) derive directly from `catchupGroups` horizons; opening slots (10..33) derive directly
 * from `opening-hour-momentum` (including the 115 vs 119 W8-2 deadline based on 14-session non-null bar coverage).
 */
export const intradaySlotExitDeadline = (input: {
  readonly slot: number
  readonly symbol: string
  readonly entryMinute: number
  readonly sessionMinutes: IntradayTape['minutes']
  readonly prior: readonly IntradayTape[]
}): number | null =>
  catchupExitDeadline(input.slot, input.entryMinute, input.sessionMinutes) ??
  openingExitDeadline(input.slot, input.symbol, input.prior)

/** For a held ticket, including its hedge. Flatten and unconfirmed scale-out intents persist until reconciliation confirms them. */
export const planIntradayExit = (input: {
  readonly candidate: DeterministicIntradayCandidate
  readonly session: IntradaySession
  readonly throughMinute: number
  readonly entryFillPriceMicros: bigint
  readonly oneMinuteBars: Series
  readonly firstPostFillMinute?: number
  readonly scaledOut?: boolean
}) => {
  const { candidate, session, throughMinute, entryFillPriceMicros, oneMinuteBars } = input
  const firstPostFillMinute = input.firstPostFillMinute ?? candidate.entryMinute
  if (
    candidate.session !== session.session ||
    candidate.sessionFlatMinute !== session.minutes - 5 ||
    candidate.entryMinute !== candidate.decisionMinute + 1 ||
    !Number.isInteger(throughMinute) ||
    throughMinute < candidate.decisionMinute ||
    !Number.isInteger(firstPostFillMinute) ||
    firstPostFillMinute < candidate.entryMinute ||
    firstPostFillMinute > candidate.entryMinute + 1 ||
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
    firstPostFillMinute,
  )
  if (exitDecisionMinute !== null) return 'flatten'
  return scaleOutDecisionMinute !== null && input.scaledOut !== true ? 'reduce_half' : 'hold'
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

const checked = <A>(read: () => A) => Result.try({ try: read, catch: (cause) => new IntradayInputError({ cause }) })

/** Seal the shortlist before reserving the one dispatch for this cut. */
export const prepareIntradayEntries = (input: IntradayEntryInput) =>
  Result.gen(function* () {
    const { account, risk, budgetMs, fallback } = input
    const { empty, eligible } = yield* checked(() => {
      const { empty, fundable } = entryCapacity(risk, account)
      if (account.availableSlots === 0 || empty.grossBps >= account.grossCapBps) return { empty, eligible: [] }
      const eligible = input.candidates.flatMap((candidate) => {
        const screened = screenIntradayCandidate(candidate, input.evidence)
        return screened !== null && fundable(screened) ? [screened] : []
      })
      return { empty, eligible }
    })
    const batch = eligible.length === 0 ? null : yield* prepareIntradayJevRequest(eligible, input.chart)
    return { account, risk, budgetMs, fallback, empty, batch }
  })

export type PreparedIntradayEntries = Result.Result.Success<ReturnType<typeof prepareIntradayEntries>>

const allocate = (
  { risk, account }: PreparedIntradayEntries,
  batch: NonNullable<PreparedIntradayEntries['batch']>,
  judged: Result.Result.Success<ReturnType<typeof resolveIntradayJev>>,
) =>
  checked(() => {
    const proposal = allocateIntradayPortfolio(risk, judged.decisions, account)
    return { ...proposal, assessment: { batch, ...judged } }
  })

export const replayIntradayEntries = (prepared: PreparedIntradayEntries, receipt: IntradayJevReceipt | null) =>
  Result.gen(function* () {
    const { batch, budgetMs, fallback } = prepared
    if (batch === null && receipt === null) return { ...prepared.empty, assessment: null }
    if (batch === null || receipt === null)
      return yield* Result.fail(new IntradayInputError({ cause: 'Jev receipt does not match the shortlist' }))
    const judged = yield* resolveIntradayJev(batch, receipt, budgetMs, fallback)
    return yield* allocate(prepared, batch, judged)
  })

/** One completed-minute cohort. Exits and protection must never wait for this entry-only path. */
export const planIntradayEntries = (input: IntradayEntryInput | PreparedIntradayEntries) =>
  Effect.gen(function* () {
    const prepared = 'batch' in input ? input : yield* Effect.fromResult(prepareIntradayEntries(input))
    if (prepared.batch === null) return { ...prepared.empty, assessment: null }
    const judged = yield* evaluateIntradayJev(prepared.batch, prepared.budgetMs, prepared.fallback)
    return yield* Effect.fromResult(allocate(prepared, prepared.batch, judged))
  })
