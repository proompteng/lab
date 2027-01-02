import { advanceBe30Batch } from './be30'
import { hasBreakevenRatchetProtocol } from '../jev/protocol-features'
import { actualAlphaProtectionPrices } from '../strategy/intraday-alpha/exit-plan'
import { pureEtfCheckpointMinutes } from '../market-data/intraday/trailing-baseline'
import { resolveAlphaRegularSession } from '../strategy/intraday-alpha/signals'
import { isIntradaySnapshotPending } from '../market-data/intraday/pending'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { loadIntradaySnapshot } from './intraday-market-data'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { isIntradayAlphaTarget, isBrokerManagedAlphaTarget, isProtectedEntryTarget } from '../strategy/runtime-decision'
import { Cause, Context, Effect, Exit, Option, Result, Schema } from 'effect'
import { JevProtectionExitOriginSchema } from '../cycle/runner/pass-observation'

import { mutationConsistencyDelayMs } from '../broker/alpaca/model'
import { BrokerEnvironment } from '../broker/identity'
import { BrokerMutationError, MutationOperation } from '../broker/alpaca-mutations/model'
import type { AutonomousCycle } from '../cycle/model'
import {
  Authority,
  KillState,
  intentPlanSchemaVersion,
  IntentState,
  OrderSide,
  OrderStatus,
  OrderType,
  RiskOutcome,
  TerminalOutcome,
  TimeInForce,
  isBracketProtection,
  isEquityShortProtection,
  isOcoProtection,
  isStopProtection,
  type Order,
} from '../execution/contracts'
import {
  IntentStore,
  NativeProtectionCancelReceiptSchema,
  planExecutionIntent,
  type NativeProtectionCancelReceipt,
  type StoredIntent,
} from '../execution/intents/domain'
import { MutationStore } from '../execution/mutations/model'
import {
  decidePositionProtection,
  hasExecutableStopLimitGapBreach,
  protectionLookupAllowed,
  selectProtectionCancelOrder,
  type ProtectionOrderState,
} from '../execution/position-protection'
import {
  resolveProtectiveStopLimitPrices,
  type AdaptiveStopCollarContext,
  type AdaptiveStopCollarPolicy,
  type ProtectiveStopLimitResolution,
} from '../execution/exit-pricing'
import { instrumentMarket, MarketKind } from '../instruments'
import { regularEquitySessionCloseAt } from '../market-hours'
import { canonicalHashV1Result } from '../hash'
import {
  executeJevPositionExitConsultation,
  makeJevExitContextLoader,
  makeJevExitConsultationQueue,
} from '../jev/exit-consultation'
import {
  JEV_EXIT_ADVICE_BROKER_SAFETY_RESERVE_MS,
  JEV_EXIT_ADVICE_HOLD_SAFETY_RESERVE_MS,
  JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS,
} from '../jev/exit-advice'
import { JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS } from '../jev/exit-advice-policy'
import type { JevPositionHold } from '../jev/hold'
import { JevPositionStore, JevPurpose } from '../jev/portfolio'
import type { JevProtocol } from '../jev/protocol'
import { protectiveStopLimitSlippageBps } from '../jev/v47-equity-policy'
import { evaluateJevPositionManagement, jevPricingQuery, JevAwaitingEvidence } from '../jev/runtime'
import { isPaperXenonV60OrNewerProtocol } from '../jev/xenon-rolling-flags'
import {
  decideJevExit,
  jevMaximumHoldSchedule,
  oppositeAlphaBandCrossed,
  JevExitReason,
  type JevExitTarget,
} from '../jev/exit'
import { compareIntradayInstants } from '../market-data/intraday/time'
import type { ReconciliationPassResult } from '../reconciler'
import { BrokerMode, evaluate, type Policy, type State } from '../risk'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'
import type { ReconciledProtectionGroup } from '../reconciliation/broker-reconciler-model'
import { currentUtcInstant } from '../time'
import { quantityScale } from '../quantity'
import { isIntradayAlphaExitPlan, isShortExitPlan, type FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import type { CycleWaitReason, CycleWaitingDetails } from '../cycle/runner/readiness'
import { CycleRunnerError } from '../cycle/runner/model'
import {
  decidePreparedMutationRecovery,
  mutationRecoveryIsDue,
  type PreparedMutationCycleStep,
} from './mutation-decisions'
import { mutationRunnerError } from './mutation-interpreter'
import type { ExecutionCapability, ObserveAutonomousCycleInput, PostMutationReconciliation } from './model'

import type { ExecutionCycleClosure } from '../db/execution-cycle-closure'
import { resumeResidualClose, isPartialTarget, terminalOrder as terminal, freshExitEvidence } from './stop-residual'
import {
  classifyApprovedProtectionIntent,
  classifyBracketLegState,
  classifyOcoRawLegState,
  coordinateMultiSymbolProtection,
  liquidationDescriptor,
  observeBracketLegEvidence,
  waitReasonSubRank,
  type ProtectionCoordinatorEnvelope,
} from './multi-symbol-protection-machine'
import { compareCodePoint } from '../compare'

const sameProtectionGroupSiblingLimit = (candidate: Order, stop: Order): boolean =>
  candidate.orderType === OrderType.Limit &&
  stop.orderType === OrderType.StopLimit &&
  stop.parentBrokerOrderId !== undefined &&
  candidate.intentId !== undefined &&
  candidate.intentId === stop.intentId &&
  candidate.accountId === stop.accountId &&
  candidate.symbol === stop.symbol &&
  candidate.side === stop.side &&
  (candidate.parentBrokerOrderId ?? candidate.brokerOrderId) === stop.parentBrokerOrderId

type ExitEvidence = {
  readonly closeDue: boolean
  readonly state: ReconciliationPassResult['brokerState']
  readonly exits: readonly Order[]
  readonly disposals: readonly Order[]
  readonly owned: readonly Order[]
  readonly protective: readonly StoredIntent[]
  readonly symbol: string
  readonly exitSide: OrderSide
  readonly inventory: bigint
  readonly now: number
  readonly maxAgeMs: number
}

const disposalRemainingAtoms = (order: Order, { owned, protective }: ExitEvidence) => {
  const filled = BigInt(order.filledQuantityAtoms)
  const directRemaining = BigInt(order.quantityAtoms ?? '0') - filled
  const profit = owned.find((candidate) => sameProtectionGroupSiblingLimit(candidate, order))
  if (profit === undefined || profit.filledQuantityAtoms === '0') return directRemaining
  // Either leg may already have been resized for its sibling's fills. Only the intent retains the original size.
  const owner = protective.find(({ intent }) => intent.intentId === order.intentId)
  if (owner === undefined) return undefined
  const profitFilled = BigInt(profit.filledQuantityAtoms)
  const residual = BigInt(owner.intent.quantityAtoms) - filled - profitFilled
  if (directRemaining < residual || BigInt(profit.quantityAtoms ?? '0') - profitFilled < residual) return undefined
  return residual
}

// A broker may report an exit fill before it publishes the smaller position.
// "Canceled" releases only the unfilled balance, including during mandatory close.
const canReconcileExit = (input: ExitEvidence) => {
  const { state, exits, disposals, owned, inventory, now, maxAgeMs } = input
  if (disposals.length === 0) return false
  const active = exits.filter((o) => !terminal(o.status))
  if (!freshExitEvidence(state, [...disposals, ...active], now, maxAgeMs)) return false
  const activeDisposals = active.filter((o) => disposals.includes(o))
  const extraActive = active.filter((o) => !disposals.includes(o))
  if (activeDisposals.length > 1 || extraActive.length > 1) return false
  if (extraActive.length === 1) {
    const sibling = extraActive[0]!
    if (!owned.includes(sibling)) return false
    const backingStop =
      activeDisposals.length === 1
        ? activeDisposals[0]
        : disposals.find((o) => o.orderType === OrderType.StopLimit && BigInt(o.filledQuantityAtoms) > 0n)
    if (
      backingStop === undefined ||
      backingStop.orderType !== OrderType.StopLimit ||
      BigInt(backingStop.filledQuantityAtoms) <= 0n ||
      (activeDisposals.length === 1 && backingStop.status !== OrderStatus.PartiallyFilled) ||
      !sameProtectionGroupSiblingLimit(sibling, backingStop)
    )
      return false
  }
  // Once the position is gone or reversed, an outstanding exit can add exposure.
  // Only the original protective order may be canceled. A closing sale is never admitted here.
  if (inventory <= 0n) {
    if (activeDisposals.length === 1) {
      const activeDisposal = activeDisposals[0]!
      return (
        activeDisposal.status === OrderStatus.PartiallyFilled &&
        BigInt(activeDisposal.quantityAtoms ?? '0') > BigInt(activeDisposal.filledQuantityAtoms) &&
        // An unresized stop can still be working after its sibling and its own fills exhaust the last shares.
        (disposals.length === 1 || (inventory === 0n && disposalRemainingAtoms(activeDisposal, input) === 0n))
      )
    }
    if (activeDisposals.length === 0 && extraActive.length === 1) {
      return (
        disposals.length === 1 || (inventory === 0n && disposals.every((d) => disposalRemainingAtoms(d, input) === 0n))
      )
    }
    return false
  }
  return disposals.every((order) => {
    const remaining = disposalRemainingAtoms(order, input)
    if (remaining === undefined) return false
    return terminal(order.status)
      ? inventory <= remaining
      : order.status === OrderStatus.PartiallyFilled && inventory === remaining
  })
}

const hasExactReplacementProtection = (input: ExitEvidence): boolean => {
  const { state, exits, disposals, owned, protective, symbol, exitSide, inventory, now, maxAgeMs } = input
  if (disposals.length === 0 || inventory <= 0n) return false
  const active = exits.filter((order) => !terminal(order.status))
  if (active.length === 0) return false
  if (!freshExitEvidence(state, [...disposals, ...active], now, maxAgeMs)) return false
  const ownerIntentId = active[0]?.intentId
  if (ownerIntentId === undefined || active.some((order) => order.intentId !== ownerIntentId)) return false
  const owner = protective.find((record) => record.intent.intentId === ownerIntentId)
  if (
    owner === undefined ||
    owner.intent.protection === undefined ||
    isBracketProtection(owner.intent.protection) ||
    owner.intent.accountId !== state.account.accountId ||
    owner.intent.symbol !== symbol ||
    owner.intent.side !== exitSide
  ) {
    return false
  }
  const ownerQuantityAtoms = BigInt(owner.intent.quantityAtoms)
  const ownerCreatedAtMs = Date.parse(owner.intent.createdAt)
  if (ownerQuantityAtoms <= 0n || !Number.isFinite(ownerCreatedAtMs)) return false
  for (const disposal of disposals) {
    if (!terminal(disposal.status) || disposal.intentId === undefined || disposal.intentId === ownerIntentId) {
      return false
    }
    const disposalRecord = protective.find((record) => record.intent.intentId === disposal.intentId)
    if (disposalRecord === undefined || disposalRecord.intent.state !== IntentState.Terminal) return false
    const disposalCreatedAtMs = Date.parse(disposalRecord.intent.createdAt)
    if (!Number.isFinite(disposalCreatedAtMs) || ownerCreatedAtMs < disposalCreatedAtMs) return false
    const remaining = disposalRemainingAtoms(disposal, input)
    if (remaining === undefined || remaining <= 0n || inventory > remaining || ownerQuantityAtoms > remaining)
      return false
  }
  if (
    active.some(
      (order) =>
        order.accountId !== owner.intent.accountId ||
        order.symbol !== symbol ||
        order.side !== exitSide ||
        BigInt(order.quantityAtoms ?? '0') - BigInt(order.filledQuantityAtoms) !== inventory,
    )
  ) {
    return false
  }
  if (isOcoProtection(owner.intent.protection)) {
    if (active.length > 2) return false
    const activeLimits = active.filter((order) => order.orderType === OrderType.Limit)
    const activeStops = active.filter((order) => order.orderType === OrderType.StopLimit)
    if (
      activeLimits.length > 1 ||
      activeStops.length > 1 ||
      activeLimits.length + activeStops.length !== active.length
    ) {
      return false
    }
    const [activeLimit] = activeLimits
    const [activeStop] = activeStops
    if (
      activeLimit !== undefined &&
      (activeLimit.parentBrokerOrderId !== undefined || activeLimit.clientOrderId !== owner.intent.clientOrderId)
    ) {
      return false
    }
    if (activeStop !== undefined && activeStop.parentBrokerOrderId === undefined) return false
    if (
      activeLimit !== undefined &&
      activeStop !== undefined &&
      activeStop.parentBrokerOrderId !== activeLimit.brokerOrderId
    ) {
      return false
    }
    if (owner.intent.state === IntentState.Acknowledged) return true
    // A terminal OCO parent does not settle its broker-generated stop. Only a
    // mandatory close can retire that independently verified surviving child.
    if (
      !input.closeDue ||
      owner.intent.state !== IntentState.Terminal ||
      owner.intent.terminalOutcome !== TerminalOutcome.Canceled ||
      activeLimit !== undefined ||
      activeStop === undefined
    )
      return false
    const parent = owned.find((order) => order.brokerOrderId === activeStop.parentBrokerOrderId)
    return (
      parent !== undefined &&
      parent.intentId === ownerIntentId &&
      parent.clientOrderId === owner.intent.clientOrderId &&
      parent.accountId === owner.intent.accountId &&
      parent.parentBrokerOrderId === undefined &&
      parent.orderType === OrderType.Limit &&
      parent.status === OrderStatus.Canceled &&
      parent.quantityAtoms === owner.intent.quantityAtoms &&
      ownerQuantityAtoms - BigInt(parent.filledQuantityAtoms) - BigInt(activeStop.filledQuantityAtoms) === inventory &&
      freshExitEvidence(state, [parent], now, maxAgeMs)
    )
  }
  if (owner.intent.state === IntentState.Acknowledged && isStopProtection(owner.intent.protection)) {
    const [activeStop] = active
    return (
      active.length === 1 &&
      activeStop !== undefined &&
      activeStop.orderType === OrderType.StopLimit &&
      activeStop.parentBrokerOrderId === undefined &&
      activeStop.clientOrderId === owner.intent.clientOrderId
    )
  }
  return false
}

type ProtectionAdvance =
  | { readonly _tag: 'Ready'; readonly exitTarget?: JevExitTarget; readonly liquidationRequired?: true }
  | { readonly _tag: 'Step'; readonly step: PreparedMutationCycleStep }
  | PostMutationReconciliation

export const MAX_CONCURRENT_PROTECTION_RELEASES = 8
export const MAX_PASS_OPTIONAL_EXIT_CONSULTATION_BUDGET_MS = 12_000

export const computePassOptionalExitConsultationCutoffMs = (
  input: Pick<ObserveAutonomousCycleInput, 'reconciliationIntervalMs' | 'reconciliationPassTimeoutMs'>,
  passStartedAtMs: number,
): number => {
  const passTimeoutBudgetMs = Math.min(input.reconciliationPassTimeoutMs, input.reconciliationIntervalMs)
  const windowMs = Math.min(
    MAX_PASS_OPTIONAL_EXIT_CONSULTATION_BUDGET_MS,
    Math.max(0, Math.floor(passTimeoutBudgetMs / 2)),
  )
  return passStartedAtMs + windowMs
}

const CurrentPassOptionalExitConsultationCutoffMs = Context.Reference<number | undefined>(
  '@proompteng/bayn/observe-composition/position-protection-interpreter/CurrentPassOptionalExitConsultationCutoffMs',
  { defaultValue: () => undefined },
)

export const withPassOptionalExitConsultationCutoff = <A, E, R>(
  cutoffMs: number,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => Effect.provideService(effect, CurrentPassOptionalExitConsultationCutoffMs, cutoffMs)

export type ProtectionCancelDispatchOutcome =
  | PostMutationReconciliation
  | { readonly _tag: 'Step'; readonly step: PreparedMutationCycleStep }

export interface DeferredProtectionCancel {
  readonly cycle: AutonomousCycle
  readonly symbol: string
  readonly observedAt: string
  readonly dispatch: Effect.Effect<ProtectionCancelDispatchOutcome, CycleRunnerError>
}

export interface ProtectionCancelBatchCollector {
  readonly enqueue: (entry: DeferredProtectionCancel) => boolean
  readonly hasPending: () => boolean
  readonly count: () => number
  readonly markCycleDeferred: () => void
  readonly resetCycleDeferred: () => void
  readonly wasCycleDeferred: () => boolean
}

const CurrentProtectionCancelBatchCollector = Context.Reference<ProtectionCancelBatchCollector | undefined>(
  '@proompteng/bayn/observe-composition/position-protection-interpreter/CurrentProtectionCancelBatchCollector',
  { defaultValue: () => undefined },
)

export const hasPendingProtectionCancelBatch: Effect.Effect<boolean> = Effect.gen(function* () {
  const collector = yield* CurrentProtectionCancelBatchCollector
  return collector?.hasPending() === true
})

export const deferIfPendingProtectionCancelBatch: Effect.Effect<boolean> = Effect.gen(function* () {
  const collector = yield* CurrentProtectionCancelBatchCollector
  if (collector?.hasPending() !== true) return false
  collector.markCycleDeferred()
  return true
})

export const makeProtectionCancelBatchCollector = (): {
  readonly collector: ProtectionCancelBatchCollector
  readonly entries: () => readonly DeferredProtectionCancel[]
} => {
  const queued: DeferredProtectionCancel[] = []
  const queuedSymbols = new Set<string>()
  let deferredInCycle = false
  return {
    collector: {
      enqueue: (entry) => {
        deferredInCycle = true
        if (queuedSymbols.has(entry.symbol)) return false
        queuedSymbols.add(entry.symbol)
        queued.push(entry)
        return true
      },
      hasPending: () => queued.length > 0,
      count: () => queued.length,
      markCycleDeferred: () => {
        deferredInCycle = true
      },
      resetCycleDeferred: () => {
        deferredInCycle = false
      },
      wasCycleDeferred: () => deferredInCycle,
    },
    entries: () => queued,
  }
}

export const withProtectionCancelBatchCollector = <A, E, R>(
  collector: ProtectionCancelBatchCollector,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => Effect.provideService(effect, CurrentProtectionCancelBatchCollector, collector)

export const dispatchProtectionCancelBatch = (
  entries: readonly DeferredProtectionCancel[],
): Effect.Effect<ProtectionCancelDispatchOutcome, CycleRunnerError> => {
  const first = entries[0]
  if (first === undefined) {
    return Effect.die(new Error('dispatchProtectionCancelBatch requires at least one entry'))
  }
  if (entries.length === 1) {
    return first.dispatch
  }
  return Effect.gen(function* () {
    const outcomes = yield* Effect.forEach(
      entries,
      (entry) =>
        entry.dispatch.pipe(
          Effect.exit,
          Effect.map((exit) => ({ entry, exit })),
        ),
      { concurrency: Math.min(entries.length, MAX_CONCURRENT_PROTECTION_RELEASES) },
    )
    const freshReleases: PostMutationReconciliation[] = []
    const waits: Extract<PreparedMutationCycleStep, { readonly _tag: 'Wait' }>[] = []
    const failures: { readonly entry: DeferredProtectionCancel; readonly error: CycleRunnerError }[] = []
    const unexpectedCauses: {
      readonly entry: DeferredProtectionCancel
      readonly cause: Cause.Cause<CycleRunnerError>
    }[] = []
    for (const { entry, exit } of outcomes) {
      if (Exit.isFailure(exit)) {
        const typedError = Cause.findError(exit.cause)
        if (Result.isSuccess(typedError) && !Cause.hasDies(exit.cause) && !Cause.hasInterrupts(exit.cause)) {
          failures.push({ entry, error: typedError.success })
        } else {
          unexpectedCauses.push({ entry, cause: exit.cause })
        }
        continue
      }
      if (exit.value._tag === 'PostMutationReconciliation') {
        freshReleases.push(exit.value)
      } else if (exit.value.step._tag === 'Wait') {
        waits.push(exit.value.step)
      }
    }
    if (freshReleases.length > 0) {
      for (const { entry, error } of failures) {
        yield* Effect.logWarning(
          'Sibling protection cancellation failed while concurrent releases succeeded; reconciling fresh releases first',
        ).pipe(
          Effect.annotateLogs({
            cycleId: entry.cycle.identity.cycleId,
            symbol: entry.symbol,
            failure: error.failure,
            message: error.message,
          }),
        )
      }
      for (const { entry, cause } of unexpectedCauses) {
        yield* Effect.logWarning(
          'Sibling protection cancellation exited unexpectedly while concurrent releases succeeded; reconciling fresh releases first',
        ).pipe(
          Effect.annotateLogs({
            cycleId: entry.cycle.identity.cycleId,
            symbol: entry.symbol,
            cause: Cause.pretty(cause),
          }),
        )
      }
      const primary = freshReleases[0]!
      if (freshReleases.length === 1) {
        return primary
      }
      // Multiple distinct symbols released in one pass: omit single-cycle fast-probe fields so
      // broker observations reconcile all released brackets together in one capture.
      const { protectionReleaseCycleId: _cycleId, protectionExitOrigin: _origin, ...sharedReconciliation } = primary
      return sharedReconciliation
    }
    const firstFailure = failures[0]
    if (firstFailure !== undefined) {
      return yield* firstFailure.error
    }
    const firstUnexpected = unexpectedCauses[0]
    if (firstUnexpected !== undefined) {
      return yield* Effect.failCause(firstUnexpected.cause)
    }
    const publicationWait = waits.find((item) => item.waitReason === 'PROTECTION_PUBLICATION_PENDING')
    if (publicationWait !== undefined) {
      return { _tag: 'Step', step: publicationWait } as const
    }
    const firstWait = waits[0]
    return {
      _tag: 'Step',
      step:
        firstWait ?? ({ _tag: 'Wait', observedAt: first.observedAt, waitReason: 'PROTECTION_CANCEL_PENDING' } as const),
    } as const
  })
}

const maximumHoldWakeAt = (details: {
  readonly maximumHoldDueAt?: string
  readonly maximumHoldExitAt?: string
}): string | undefined => details.maximumHoldExitAt ?? details.maximumHoldDueAt

type Be30Candidate = {
  readonly group: ReconciledProtectionGroup
  readonly openSymbolStopOrderCount: number
  readonly hold: JevPositionHold
}

type ExitAdviceCandidate = {
  readonly symbol: string
  readonly hold: JevPositionHold
  readonly protectionDecisionInput: Parameters<typeof decidePositionProtection>[0]
  readonly open: readonly Order[]
  readonly holdDeadlineAt?: string
  readonly protectionCancelTarget?: { readonly intentId: string; readonly brokerOrderId: string }
}

type CoordinatorAction =
  | {
      readonly _tag: 'Execute'
      readonly intentId: string
      readonly action: 'CANCEL' | 'RECOVER_SUBMIT' | 'RECOVER_CANCEL' | 'SUBMIT'
      readonly submitExpiresAt?: string
    }
  | { readonly _tag: 'Step'; readonly step: PreparedMutationCycleStep }
  | {
      readonly _tag: 'CancelProtection'
      readonly order: Order & { readonly intentId: string }
      readonly exitTarget?: JevExitTarget
      readonly reanchor: boolean
    }
  | {
      readonly _tag: 'Arm'
      readonly symbol: string
      readonly plan: FundedEntryExitPlan
      readonly prices: FundedEntryExitPlan['levels']
      readonly short: boolean
      readonly exitSide: OrderSide
      readonly fillAnchored: boolean
      readonly method: 'OCO' | 'STOP_LIMIT'
      readonly quantityAtoms: bigint
      readonly resolvedAdaptiveStop?: ProtectiveStopLimitResolution
    }
  | {
      readonly _tag: 'Liquidate'
      readonly exitTarget?: JevExitTarget
      readonly liquidationRequired?: true
    }
  | {
      readonly _tag: 'Wait'
      readonly details: CycleWaitingDetails
      readonly be30Candidate?: Be30Candidate
      readonly exitAdviceCandidate?: ExitAdviceCandidate
    }

const mergeWaitHoldTiming = (
  winner: CycleWaitingDetails,
  earliestWake: CycleWaitingDetails | undefined,
): CycleWaitingDetails => {
  if (earliestWake === undefined || winner === earliestWake) return winner
  const earliestCancelDueAt =
    winner.closeCancelDueAt === undefined
      ? earliestWake.closeCancelDueAt
      : earliestWake.closeCancelDueAt === undefined
        ? winner.closeCancelDueAt
        : earliestWake.closeCancelDueAt < winner.closeCancelDueAt
          ? earliestWake.closeCancelDueAt
          : winner.closeCancelDueAt
  const earliestWakeAt = maximumHoldWakeAt(earliestWake)
  const winnerWakeAt = maximumHoldWakeAt(winner)
  if (earliestWakeAt === undefined || (winnerWakeAt !== undefined && winnerWakeAt <= earliestWakeAt)) {
    return earliestCancelDueAt === winner.closeCancelDueAt
      ? winner
      : { ...winner, ...(earliestCancelDueAt === undefined ? {} : { closeCancelDueAt: earliestCancelDueAt }) }
  }
  const { maximumHoldExitAt: _previousExitAt, ...rest } = winner
  return {
    ...rest,
    ...(earliestCancelDueAt === undefined ? {} : { closeCancelDueAt: earliestCancelDueAt }),
    ...(earliestWake.maximumHoldDueAt === undefined ? {} : { maximumHoldDueAt: earliestWake.maximumHoldDueAt }),
    ...(earliestWake.maximumHoldExitAt === undefined ? {} : { maximumHoldExitAt: earliestWake.maximumHoldExitAt }),
    ...(earliestWake.maximumHoldEvaluatedAt === undefined
      ? {}
      : { maximumHoldEvaluatedAt: earliestWake.maximumHoldEvaluatedAt }),
  }
}

// Only the first verified bracket exit can explain the later release latch. A
// retry, reanchor or sibling cancel cannot stand in for that original command.
const acceptedExitOrigin = (
  { order, exitTarget: target, reanchor }: Extract<CoordinatorAction, { _tag: 'CancelProtection' }>,
  receipt: NativeProtectionCancelReceipt,
  { identity }: AutonomousCycle,
  document: ExecutionDecisionDocument,
) => {
  if (
    reanchor ||
    target === undefined ||
    order.parentBrokerOrderId === undefined ||
    !Schema.is(NativeProtectionCancelReceiptSchema)(receipt)
  )
    return undefined
  const { command, evidence } = receipt
  const { portfolio } = target.evidence
  if (
    evidence.status !== 204 ||
    command.accountId !== order.accountId ||
    command.accountId !== document.bindings.accountId ||
    command.intentId !== order.intentId ||
    command.brokerOrderId !== order.brokerOrderId ||
    target.cycleId !== identity.cycleId ||
    target.cycleId !== document.bindings.cycleId ||
    target.sessionDate !== identity.executionSessionDate ||
    identity.strategyProtocolHash !== document.bindings.strategyProtocolHash ||
    target.entryDecisionHash !== document.contentHash ||
    target.symbols[0] !== order.symbol ||
    target.reason !== target.evidence.trigger.reason ||
    target.observedAt !== target.evidence.observedAt ||
    command.requestedAt >= target.commitDeadlineAt ||
    portfolio.purpose !== JevPurpose.Manage ||
    portfolio.exitRequestedAt !== null ||
    portfolio.entryDecisionHash !== document.contentHash ||
    !portfolio.entryFills.some(
      (f) =>
        f.intentId === order.intentId &&
        f.brokerOrderId === order.parentBrokerOrderId &&
        f.symbol === order.symbol &&
        f.occurredAt <= target.observedAt,
    )
  )
    return undefined
  const origin = {
    strategyProtocolHash: identity.strategyProtocolHash,
    entryDecisionHash: document.contentHash,
    entryId: command.intentId,
    parentId: order.parentBrokerOrderId,
    brokerOrderId: command.brokerOrderId,
    symbol: order.symbol,
    reason: target.reason,
    observedAt: target.observedAt,
    requestedAt: command.requestedAt,
    acceptedAt: evidence.observedAt,
  }
  return Schema.is(JevProtectionExitOriginSchema)(origin) ? origin : undefined
}

/** One account writer owns entry settlement, native coverage, cancellation and residual liquidation. */
export const advancePositionProtection = (request: {
  readonly input: ObserveAutonomousCycleInput
  readonly cycle: AutonomousCycle
  readonly document: ExecutionDecisionDocument
  readonly protocol: JevProtocol
  readonly policy: Policy
  readonly reconciliation: ReconciliationPassResult
  readonly capability: ExecutionCapability
  readonly closeDue: boolean
  readonly closeExpiresAt: string
  readonly closeSubmitCutoffAt?: string
  readonly minimumProtectionQuantityAtoms?: bigint
  readonly fractionalProtectionSupported?: boolean
  readonly committedClosure?: Effect.Effect<ExecutionCycleClosure, CycleRunnerError>
  readonly adaptiveStopCollar?: AdaptiveStopCollarContext
  readonly onUnconfirmedStopLimitGap?: () => void
}): Effect.Effect<ProtectionAdvance, CycleRunnerError, IntentStore | MutationStore | JevPositionStore> =>
  Effect.gen(function* () {
    const { input, cycle, document, protocol, policy, reconciliation, capability } = request
    const target = document.strategyDecision
    if (!isProtectedEntryTarget(target) || Object.keys(target.exitPolicy.plans).length === 0)
      return { _tag: 'Ready' } as const
    const planEntries = Object.entries(target.exitPolicy.plans).toSorted(([a], [b]) => compareCodePoint(a, b))
    const regularCloseAt = regularEquitySessionCloseAt(
      document.executionSession?.calendar,
      cycle.identity.executionSessionDate,
    )
    const observedAt = yield* currentUtcInstant
    const intents = yield* IntentStore
    const mutations = yield* MutationStore
    const protective = yield* intents.protectionForCycle(cycle.identity.cycleId)
    const entries = yield* Effect.forEach(document.orderedIntentIds, (id) => intents.read(id))
    const state = reconciliation.brokerState
    const quantityForSymbol = (symbol: string) =>
      state.positions
        .filter((position) => position.symbol === symbol)
        .reduce((sum, position) => sum + BigInt(position.quantityAtoms), 0n)
    const execute = (
      intentId: string,
      action: 'CANCEL' | 'RECOVER_SUBMIT' | 'RECOVER_CANCEL' | 'SUBMIT',
      submitExpiresAt?: string,
    ): ProtectionAdvance => ({
      _tag: 'Step',
      step: {
        _tag: 'Execute',
        intentId,
        action,
        observedAt,
        ...(submitExpiresAt === undefined ? {} : { submitExpiresAt }),
      } as PreparedMutationCycleStep,
    })
    const wait = (
      reason: CycleWaitReason,
    ): { readonly _tag: 'Step'; readonly step: Extract<PreparedMutationCycleStep, { readonly _tag: 'Wait' }> } => ({
      _tag: 'Step',
      step: { _tag: 'Wait', observedAt, waitReason: reason },
    })

    const envelopes: ProtectionCoordinatorEnvelope<CoordinatorAction>[] = []
    const pendingProtectionSymbols = new Set<string>()
    let envelopeSequence = 0
    const nextId = (prefix: string, symbol: string) => `${prefix}:${symbol}:${++envelopeSequence}`
    const pushWait = (
      symbol: string,
      details: CycleWaitingDetails,
      be30Candidate?: Be30Candidate,
      exitAdviceCandidate?: ExitAdviceCandidate,
    ) => {
      const wakeAt = maximumHoldWakeAt(details)
      const subRank = details.waitReason === undefined ? 0 : waitReasonSubRank(details.waitReason)
      envelopes.push({
        priority: 'WAIT',
        descriptor: {
          id: nextId('wait', symbol),
          symbol,
          subRank,
          ...(wakeAt === undefined ? {} : { deadlineAt: wakeAt }),
        },
        payload: {
          _tag: 'Wait',
          details,
          ...(be30Candidate === undefined ? {} : { be30Candidate }),
          ...(exitAdviceCandidate === undefined ? {} : { exitAdviceCandidate }),
        },
      })
    }

    // Unknown submission/cancellation outcomes are resolved before placing or replacing coverage.
    for (const record of protective) {
      const submit = yield* mutations.latest(record.intent.intentId, MutationOperation.Submit)
      const cancel = yield* mutations.latest(record.intent.intentId, MutationOperation.Cancel)
      const recovery = yield* Effect.fromResult(decidePreparedMutationRecovery(record.intent, submit, cancel))
      if (recovery._tag === 'Recover') {
        if (
          protectionLookupAllowed(
            recovery.operation === MutationOperation.Cancel ? 'Canceling' : 'Unknown',
            mutationRecoveryIsDue(recovery.event, observedAt),
          )
        ) {
          envelopes.push({
            priority: 'RECOVER_MUTATION',
            descriptor: { id: nextId('recover', record.intent.symbol), symbol: record.intent.symbol, subRank: 0 },
            payload: {
              _tag: 'Execute',
              intentId: record.intent.intentId,
              action: recovery.operation === MutationOperation.Submit ? 'RECOVER_SUBMIT' : 'RECOVER_CANCEL',
            },
          })
        } else {
          pendingProtectionSymbols.add(record.intent.symbol)
          pushWait(record.intent.symbol, { waitReason: 'PROTECTION_RECOVERY_BACKOFF' })
        }
        continue
      }
      const rootOrder = state.orders.find((order) => order.clientOrderId === record.intent.clientOrderId)
      if (record.intent.state === IntentState.Acknowledged && rootOrder !== undefined && terminal(rootOrder.status)) {
        if (submit !== undefined && mutationRecoveryIsDue(submit, observedAt)) {
          envelopes.push({
            priority: 'RECOVER_MUTATION',
            descriptor: {
              id: nextId('recover-terminal', record.intent.symbol),
              symbol: record.intent.symbol,
              subRank: 0,
            },
            payload: { _tag: 'Execute', intentId: record.intent.intentId, action: 'RECOVER_SUBMIT' },
          })
        } else {
          pendingProtectionSymbols.add(record.intent.symbol)
          pushWait(record.intent.symbol, {
            waitReason: submit === undefined ? 'PROTECTION_AWAITING_RECONCILIATION' : 'PROTECTION_RECOVERY_BACKOFF',
          })
        }
        continue
      }
      const hasObservedOrder =
        rootOrder !== undefined || state.orders.some((order) => order.intentId === record.intent.intentId)
      if (
        record.intent.state === IntentState.Acknowledged &&
        !isBracketProtection(record.intent.protection) &&
        !hasObservedOrder
      ) {
        if (submit !== undefined && mutationRecoveryIsDue(submit, observedAt)) {
          envelopes.push({
            priority: 'RECOVER_MUTATION',
            descriptor: {
              id: nextId('recover-missing', record.intent.symbol),
              symbol: record.intent.symbol,
              subRank: 0,
            },
            payload: { _tag: 'Execute', intentId: record.intent.intentId, action: 'RECOVER_SUBMIT' },
          })
        } else {
          pendingProtectionSymbols.add(record.intent.symbol)
          pushWait(record.intent.symbol, { waitReason: 'PROTECTION_AWAITING_RECONCILIATION' })
        }
        continue
      }
    }

    const workingEntries = entries.flatMap(Option.toArray).filter(({ intent }) => intent.state !== IntentState.Terminal)
    if (workingEntries.length > 0) {
      let hasActiveWorkingEntry = false
      for (const entry of workingEntries) {
        const submit = yield* mutations.latest(entry.intent.intentId, MutationOperation.Submit)
        const cancel = yield* mutations.latest(entry.intent.intentId, MutationOperation.Cancel)
        const entryRecovery = yield* Effect.fromResult(decidePreparedMutationRecovery(entry.intent, submit, cancel))
        if (entryRecovery._tag === 'NoRecovery') continue
        hasActiveWorkingEntry = true
        if (entryRecovery._tag === 'Recover') {
          if (
            protectionLookupAllowed(
              entryRecovery.operation === MutationOperation.Cancel ? 'Canceling' : 'Unknown',
              mutationRecoveryIsDue(entryRecovery.event, observedAt),
            )
          ) {
            envelopes.push({
              priority: 'RECOVER_MUTATION',
              descriptor: {
                id: nextId('recover-entry', entry.intent.symbol),
                symbol: entry.intent.symbol,
                subRank: 0,
              },
              payload: {
                _tag: 'Execute',
                intentId: entry.intent.intentId,
                action: entryRecovery.operation === MutationOperation.Submit ? 'RECOVER_SUBMIT' : 'RECOVER_CANCEL',
              },
            })
          } else {
            pushWait(entry.intent.symbol, { waitReason: 'PROTECTION_RECOVERY_BACKOFF' })
          }
          continue
        }
        if (request.closeDue || quantityForSymbol(entry.intent.symbol) !== 0n) {
          if (capability._tag === 'RecoveryOnly') {
            pushWait(entry.intent.symbol, { waitReason: 'PROTECTION_RECOVERY_ONLY' })
          } else {
            envelopes.push({
              priority: 'CANCEL_WORKING',
              descriptor: {
                id: nextId('cancel-working', entry.intent.symbol),
                symbol: entry.intent.symbol,
                subRank: 0,
              },
              payload: { _tag: 'Execute', intentId: entry.intent.intentId, action: 'CANCEL' },
            })
          }
        }
      }
      if (hasActiveWorkingEntry) {
        const workingResolution = coordinateMultiSymbolProtection(envelopes)
        if (workingResolution._tag === 'Selected') {
          const winner = workingResolution.winner
          if (winner._tag === 'Execute') return execute(winner.intentId, winner.action, winner.submitExpiresAt)
          if (winner._tag === 'Wait') {
            return { _tag: 'Step', step: { _tag: 'Wait', observedAt, ...winner.details } } as const
          }
        }
        return { _tag: 'Ready' } as const
      }
    }

    // Midday Reversion and Noise Area sleeves exit early through each leg's native orders.
    const brokerManagedExits = isBrokerManagedAlphaTarget(target)

    for (const [symbol, plan] of planEntries) {
      if (pendingProtectionSymbols.has(symbol)) continue
      const short = isShortExitPlan(plan)
      const exitSide = short ? OrderSide.Buy : OrderSide.Sell
      const quantityAtoms = quantityForSymbol(symbol)
      const exits = state.orders.filter((order) => order.symbol === symbol && order.side === exitSide)
      const owned = exits.filter((order) => protective.some((record) => record.intent.intentId === order.intentId))
      const open = owned.filter((order) => !terminal(order.status))
      const consumed = owned.filter((o) => o.orderType === OrderType.StopLimit && BigInt(o.filledQuantityAtoms) > 0n)
      // A partial target may leave a resized stop, or the broker may cancel it immediately.
      // Only the latter shares the partial-stop recovery path.
      const isOwnedOcoParent = (order: Order) =>
        order.parentBrokerOrderId === undefined &&
        protective.some(
          (record) => record.intent.intentId === order.intentId && isOcoProtection(record.intent.protection),
        )
      let partialTargetAwaitingReconciliation = false
      for (const profit of owned.filter((order) => isPartialTarget(order, isOwnedOcoParent(order)))) {
        const siblings = owned.filter(
          (order) => order.status !== OrderStatus.Replaced && sameProtectionGroupSiblingLimit(profit, order),
        )
        const [stop] = siblings
        if (
          siblings.length !== 1 ||
          stop === undefined ||
          !freshExitEvidence(state, [profit, stop], Date.parse(observedAt), policy.maxBrokerStateAgeMs)
        ) {
          partialTargetAwaitingReconciliation = true
          break
        }
        if (
          (stop.status === OrderStatus.Canceled ||
            stop.status === OrderStatus.Expired ||
            stop.status === OrderStatus.Rejected) &&
          stop.filledQuantityAtoms === '0'
        ) {
          consumed.push(profit)
        }
      }
      if (partialTargetAwaitingReconciliation) {
        pushWait(symbol, { waitReason: 'PROTECTION_AWAITING_RECONCILIATION' })
        continue
      }
      const inventory = short ? -quantityAtoms : quantityAtoms
      const workingPartial = consumed.some((o) => !terminal(o.status))
      const exitEvidence = {
        closeDue: request.closeDue,
        state,
        exits,
        disposals: consumed,
        owned,
        protective,
        symbol,
        exitSide,
        inventory,
        now: Date.parse(observedAt),
        maxAgeMs: policy.maxBrokerStateAgeMs,
      }
      const replacementProtected = consumed.length > 0 && hasExactReplacementProtection(exitEvidence)
      if (
        request.closeDue &&
        request.committedClosure !== undefined &&
        consumed.length > 0 &&
        !replacementProtected &&
        (exits.some((o) => !terminal(o.status)) ||
          reconciliation.riskContext.unknownMutationCount > 0 ||
          state.reconciliation.status !== 'EXACT') &&
        consumed.every((order) => terminal(order.status))
      ) {
        const step = yield* resumeResidualClose({
          input,
          cycle,
          closure: yield* request.committedClosure,
          exits: consumed,
          protective,
          facts: reconciliation,
          inventory,
          observedAt,
          maxAgeMs: policy.maxBrokerStateAgeMs,
          canCancel: capability._tag !== 'RecoveryOnly',
          ...(request.closeSubmitCutoffAt === undefined ? {} : { closeSubmitCutoffAt: request.closeSubmitCutoffAt }),
        })
        if (step._tag === 'Execute') {
          envelopes.push({
            priority: step.action === 'CANCEL' ? 'CANCEL_WORKING' : 'RECOVER_MUTATION',
            descriptor: { id: nextId('residual', symbol), symbol, subRank: 0 },
            payload: { _tag: 'Step', step },
          })
        } else if (step._tag === 'Wait') {
          pushWait(
            symbol,
            step.readiness === undefined
              ? {
                  waitReason: step.waitReason,
                  ...(step.closeCancelDueAt === undefined ? {} : { closeCancelDueAt: step.closeCancelDueAt }),
                }
              : { readiness: step.readiness },
          )
        } else {
          envelopes.push({
            priority: 'RECOVER_MUTATION',
            descriptor: { id: nextId('residual-step', symbol), symbol, subRank: 0 },
            payload: { _tag: 'Step', step },
          })
        }
        continue
      }
      if (
        consumed.length > 0 &&
        (quantityAtoms !== 0n || workingPartial) &&
        !replacementProtected &&
        !canReconcileExit(exitEvidence)
      ) {
        pushWait(symbol, { waitReason: 'PROTECTION_AWAITING_RECONCILIATION' })
        continue
      }
      let management: Effect.Success<ReturnType<typeof evaluateJevPositionManagement>> = {
        _tag: 'Wait',
        details: { waitReason: 'JEV_POSITION_HELD' },
      }
      if (
        (quantityAtoms !== 0n || workingPartial) &&
        (!request.closeDue || consumed.length > 0) &&
        (state.reconciliation.status !== 'EXACT' ||
          !reconciliation.report.metrics.accountingExact ||
          reconciliation.riskContext.unknownMutationCount !== 0 ||
          state.unknownOrderCount !== 0)
      ) {
        pushWait(symbol, { waitReason: 'PROTECTION_AWAITING_RECONCILIATION' })
        continue
      }
      const manageOpenPosition = quantityAtoms !== 0n && !request.closeDue && !(workingPartial && inventory < 0n)
      if (manageOpenPosition && !brokerManagedExits) {
        if (input.intradayMarketData === undefined || document.executionSession === undefined)
          return yield* mutationRunnerError({
            message: 'Strategy protection requires its bound market reader and session',
            failure: 'contract',
          })
        management = yield* evaluateJevPositionManagement({
          cycle,
          entryDecisionHash: document.contentHash,
          authorityGenerationHash: input.authorityGenerationHash,
          protocol,
          calendar: document.executionSession.calendar,
          brokerState: state,
          marketData: input.intradayMarketData,
          symbol,
        })
        if (management._tag === 'Wait' && management.details.waitReason === 'JEV_POSITION_AWAITING_RECONCILIATION') {
          pushWait(symbol, management.details)
          continue
        }
      }
      const fillAnchored = isIntradayAlphaExitPlan(plan) && plan.levels.fillAnchored !== undefined
      let prices = plan.levels
      if (fillAnchored && manageOpenPosition) {
        const portfolio = yield* JevPositionStore.pipe(
          Effect.flatMap((store) =>
            store.read({
              cycleId: cycle.identity.cycleId,
              entryDecisionHash: document.contentHash,
              brokerState: state,
              managedSymbol: symbol,
            }),
          ),
        )
        const anchored = yield* Effect.fromResult(actualAlphaProtectionPrices(plan, portfolio.entryFills))
        prices = { ...plan.levels, ...anchored }
        const evidence = {
          cycleId: cycle.identity.cycleId,
          sessionDate: cycle.identity.executionSessionDate,
          protocol,
          portfolio,
          observedAt,
          symbol,
        }
        if (portfolio.exitRequestedAt !== null) {
          management = {
            _tag: 'Exit',
            target: yield* Effect.fromResult(
              decideJevExit({
                ...evidence,
                trigger: { reason: JevExitReason.ProtectionReleased },
              }),
            ),
          }
        } else if (input.intradayMarketData !== undefined && document.executionSession !== undefined) {
          const calendar = document.executionSession.calendar
          const regular = yield* Effect.fromResult(resolveAlphaRegularSession(calendar, evidence.sessionDate))
          const now = Date.parse(observedAt)
          const minuteEnd = Math.floor(now / 60_000) * 60_000
          const checkpoint = (minuteEnd - regular.openMs) / 60_000
          if (
            pureEtfCheckpointMinutes.some((minute) => minute === checkpoint) &&
            minuteEnd > Date.parse(plan.levels.sourceEndAt) &&
            minuteEnd <= regular.closeMs - 30 * 60_000 &&
            now >= minuteEnd + protocol.decisionDelaySeconds * 1000
          ) {
            const marketData = input.intradayMarketData
            const snapshot = yield* Effect.gen(function* () {
              const query = yield* Effect.fromResult(
                jevPricingQuery(
                  cycle,
                  protocol,
                  calendar,
                  observedAt,
                  [symbol],
                  IntradaySnapshotPurpose.PositionCheckpoint,
                ),
              )
              return yield* loadIntradaySnapshot(marketData, query)
            }).pipe(
              Effect.catch((cause) =>
                cause instanceof JevAwaitingEvidence || ('cause' in cause && isIntradaySnapshotPending(cause.cause))
                  ? Effect.void
                  : Effect.fail(cause),
              ),
            )
            if (snapshot !== undefined && (yield* Effect.fromResult(oppositeAlphaBandCrossed(snapshot, plan)))) {
              management = {
                _tag: 'Exit',
                target: yield* Effect.fromResult(
                  decideJevExit({
                    ...evidence,
                    trigger: {
                      reason: JevExitReason.OppositeBandExit,
                      manifest: snapshot.manifest,
                      rows: yield* Effect.fromResult(persistIntradayRecordRows(snapshot)),
                    },
                  }),
                ),
              }
            }
          }
        }
      }
      let protection: ProtectionOrderState = { _tag: 'Absent' }
      const exitRequested = request.closeDue || management._tag === 'Exit'
      if (new Set(open.map(({ intentId }) => intentId)).size > 1) {
        protection = { _tag: 'Overlapping' }
      } else if (open.length > 0) {
        const ownerId = open[0]?.intentId
        const owner =
          ownerId === undefined ? undefined : protective.find((record) => record.intent.intentId === ownerId)
        const stop = open.find((order) => order.orderType === OrderType.StopLimit)
        const stopPartiallyFilled =
          (stop !== undefined &&
            (stop.status === OrderStatus.PartiallyFilled || BigInt(stop.filledQuantityAtoms) > 0n)) ||
          (owner !== undefined &&
            consumed.some(
              (order) => order.orderType === OrderType.StopLimit && order.intentId === owner.intent.intentId,
            ))
        let orphanBracket = false
        let deferredWait: CycleWaitReason | undefined
        if (owner !== undefined && isBracketProtection(owner.intent.protection)) {
          const bracketParent = state.orders.find(
            (order) => order.clientOrderId === owner.intent.clientOrderId && order.parentBrokerOrderId === undefined,
          )
          const rawBracketGroup = reconciliation.protectionGroups?.find(
            (candidate) => candidate.intentId === owner.intent.intentId && candidate.symbol === symbol,
          )
          const rawParent = rawBracketGroup?.parent.value
          const openIds = new Set(open.map((order) => order.brokerOrderId))
          const rawOpenLegs = (rawParent?.legs ?? []).filter((leg) => openIds.has(leg.brokerOrderId))
          const rawProfit = rawOpenLegs.find((leg) => leg.orderType === 'limit')
          const rawStop = rawOpenLegs.find((leg) => leg.orderType === 'stop_limit')
          const openProfit = open.find(
            (order) => order.intentId === owner.intent.intentId && order.orderType === OrderType.Limit,
          )
          const legEvidence = observeBracketLegEvidence({
            open,
            ownerIntentId: owner.intent.intentId,
            bracketParent,
            rawParent,
          })
          const legState = classifyBracketLegState(legEvidence)
          switch (legState) {
            case 'HeldPair':
              yield* Effect.logInfo('Held bracket orders are not active protection coverage').pipe(
                Effect.annotateLogs({
                  cycleId: cycle.identity.cycleId,
                  symbol,
                  intentId: owner.intent.intentId,
                  parentStatus: rawParent?.status ?? bracketParent?.status ?? 'missing',
                  profitStatus: rawProfit?.status ?? openProfit?.status ?? 'missing',
                  exitRequested,
                }),
              )
              if (exitRequested || inventory <= 0n || stopPartiallyFilled) {
                orphanBracket = true
              } else {
                deferredWait = 'PROTECTION_AWAITING_RECONCILIATION'
              }
              break
            case 'ParentUnfilled':
            case 'OrphanLeg':
              orphanBracket = true
              break
            case 'PendingCancel':
              if (exitRequested || inventory <= 0n || stopPartiallyFilled) {
                orphanBracket = true
              } else {
                yield* Effect.logInfo('Bracket protection leg has cancellation pending').pipe(
                  Effect.annotateLogs({
                    cycleId: cycle.identity.cycleId,
                    symbol,
                    intentId: owner.intent.intentId,
                    profitStatus: rawProfit?.status ?? 'missing',
                    stopStatus: rawStop?.status ?? 'missing',
                  }),
                )
                deferredWait = 'PROTECTION_CANCEL_PENDING'
              }
              break
            case 'PendingReplace':
              if (exitRequested || inventory <= 0n || stopPartiallyFilled) {
                orphanBracket = true
              } else {
                yield* Effect.logInfo(
                  !legEvidence.hasRawOpenLegs && legEvidence.normalizedProfitPending
                    ? 'Bracket take-profit has normalized Pending status without raw protection group evidence'
                    : 'Bracket protection leg has pending broker transition',
                ).pipe(
                  Effect.annotateLogs({
                    cycleId: cycle.identity.cycleId,
                    symbol,
                    intentId: owner.intent.intentId,
                    parentStatus: rawParent?.status ?? bracketParent?.status ?? 'missing',
                    profitStatus: rawProfit?.status ?? openProfit?.status ?? 'missing',
                    stopStatus: rawStop?.status ?? 'missing',
                  }),
                )
                deferredWait = 'PROTECTION_AWAITING_RECONCILIATION'
              }
              break
            case 'WorkingPair':
            case 'Settled':
              break
          }
        } else if (owner !== undefined && isOcoProtection(owner.intent.protection)) {
          const rawOcoGroup = reconciliation.protectionGroups?.find(
            (candidate) => candidate.intentId === owner.intent.intentId && candidate.symbol === symbol,
          )
          const rawParent = rawOcoGroup?.parent.value
          const ocoRawState = classifyOcoRawLegState({ open, rawParent })
          switch (ocoRawState) {
            case 'Held':
              yield* Effect.logInfo('Held OCO parent order is not active protection coverage').pipe(
                Effect.annotateLogs({
                  cycleId: cycle.identity.cycleId,
                  symbol,
                  intentId: owner.intent.intentId,
                  parentStatus: rawParent?.status ?? 'missing',
                  exitRequested,
                }),
              )
              if (exitRequested || inventory <= 0n || stopPartiallyFilled) {
                orphanBracket = true
              } else {
                deferredWait = 'PROTECTION_AWAITING_RECONCILIATION'
              }
              break
            case 'PendingCancel':
              if (exitRequested || inventory <= 0n || stopPartiallyFilled) {
                orphanBracket = true
              } else {
                yield* Effect.logInfo('OCO protection order has cancellation pending').pipe(
                  Effect.annotateLogs({
                    cycleId: cycle.identity.cycleId,
                    symbol,
                    intentId: owner.intent.intentId,
                    parentStatus: rawParent?.status ?? 'missing',
                  }),
                )
                deferredWait = 'PROTECTION_CANCEL_PENDING'
              }
              break
            case 'PendingReplace':
              if (exitRequested || inventory <= 0n || stopPartiallyFilled) {
                orphanBracket = true
              } else {
                yield* Effect.logInfo('OCO protection order has pending broker transition').pipe(
                  Effect.annotateLogs({
                    cycleId: cycle.identity.cycleId,
                    symbol,
                    intentId: owner.intent.intentId,
                    parentStatus: rawParent?.status ?? 'missing',
                  }),
                )
                deferredWait = 'PROTECTION_AWAITING_RECONCILIATION'
              }
              break
            case 'Working':
              break
          }
        }
        if (deferredWait !== undefined) {
          pushWait(symbol, { waitReason: deferredWait })
          continue
        }
        if (orphanBracket && owner !== undefined) {
          protection = {
            _tag: 'Orphaned',
            intentId: owner.intent.intentId,
            bracketOwner: isBracketProtection(owner.intent.protection),
            ...(stopPartiallyFilled ? { stopPartiallyFilled: true as const } : {}),
          }
        } else if (stop !== undefined && stop.intentId !== undefined) {
          if (owner !== undefined && owner.intent.protection !== undefined) {
            const method = isBracketProtection(owner.intent.protection)
              ? 'BRACKET'
              : isOcoProtection(owner.intent.protection)
                ? 'OCO'
                : 'STOP_LIMIT'
            const expectedTimeInForce = protectionTimeInForce(method === 'STOP_LIMIT' ? 'STOP_LIMIT' : 'OCO', symbol)
            if (open.every((order) => order.timeInForce === expectedTimeInForce)) {
              protection = {
                _tag: 'Armed',
                intentId: stop.intentId,
                method,
                quantityAtoms: BigInt(stop.quantityAtoms ?? '0') - BigInt(stop.filledQuantityAtoms),
                stopPriceMicros: BigInt(stop.stopPriceMicros ?? '0'),
                stopLimitPriceMicros: BigInt(stop.limitPriceMicros ?? '0'),
                profitLimitPriceMicros: isStopProtection(owner.intent.protection)
                  ? null
                  : BigInt(
                      open.find((order) => order.intentId === stop.intentId && order.orderType === OrderType.Limit)
                        ?.limitPriceMicros ?? '0',
                    ),
                ...(stopPartiallyFilled ? { stopPartiallyFilled: true as const } : {}),
              }
            }
          }
        }
        if (protection._tag === 'Absent') {
          const orphan = open[0]
          if (orphan?.intentId === undefined) {
            pushWait(symbol, { waitReason: 'PROTECTION_CANCEL_PENDING' })
            continue
          }
          protection = {
            _tag: 'Orphaned',
            intentId: orphan.intentId,
            bracketOwner: isBracketProtection(owner?.intent.protection),
            ...(stopPartiallyFilled ? { stopPartiallyFilled: true as const } : {}),
          }
        }
      }
      const group =
        protection._tag === 'Armed'
          ? reconciliation.protectionGroups?.find(
              (candidate) => candidate.intentId === protection.intentId && candidate.symbol === symbol,
            )
          : undefined
      const be30 = target.schemaVersion === 'bayn.jev-entry-target.v7' && hasBreakevenRatchetProtocol(protocol)
      if (be30 && group?.be30?._tag === 'Verified' && group.verifiedRatchet === undefined) {
        // A sibling fill can reduce the stop quantity after replacement. Compare the remaining
        // protection to the verified replacement, never to the looser entry prices.
        prices = {
          ...prices,
          stopPriceMicros: group.be30.stopPriceMicros,
          stopLimitPriceMicros: group.be30.stopLimitPriceMicros,
        }
      } else if (!fillAnchored && protection._tag === 'Armed' && group?.verifiedRatchet === undefined) {
        // Keep armed protection bound to its persisted DB-sealed collar so subsequent spread/range
        // changes or omitted adaptiveStopCollar context never trigger cancel/rearm churn.
        const armedOwner = protective.find((record) => record.intent.intentId === protection.intentId)
        const sealed = armedOwner?.intent.protection
        if (sealed !== undefined && isOcoProtection(sealed) && sealed.entryDecisionHash === document.contentHash) {
          if (
            sealed.stopPriceMicros === prices.stopPriceMicros &&
            sealed.profitLimitPriceMicros === prices.profitLimitPriceMicros
          ) {
            prices = { ...prices, stopLimitPriceMicros: sealed.stopLimitPriceMicros }
          }
        } else if (
          sealed !== undefined &&
          isStopProtection(sealed) &&
          sealed.entryDecisionHash === document.contentHash &&
          sealed.stopPriceMicros === prices.stopPriceMicros
        ) {
          const sealedLimit = BigInt(armedOwner!.intent.limitPriceMicros)
          const stopPrice = BigInt(prices.stopPriceMicros)
          if (sealedLimit > 0n && (short ? sealedLimit >= stopPrice : sealedLimit <= stopPrice)) {
            prices = { ...prices, stopLimitPriceMicros: armedOwner!.intent.limitPriceMicros }
          }
        }
      }
      const protocolAdaptivePolicy =
        'adaptiveStopCollarPolicy' in protocol
          ? (protocol as { readonly adaptiveStopCollarPolicy?: AdaptiveStopCollarPolicy }).adaptiveStopCollarPolicy
          : undefined
      const effectiveAdaptiveCollar =
        request.adaptiveStopCollar === undefined
          ? undefined
          : {
              ...request.adaptiveStopCollar,
              ...(request.adaptiveStopCollar.policy !== undefined
                ? {}
                : protocolAdaptivePolicy !== undefined
                  ? { policy: protocolAdaptivePolicy }
                  : {}),
            }
      let resolvedAdaptiveStop: ProtectiveStopLimitResolution | undefined
      if (
        protection._tag === 'Absent' &&
        !fillAnchored &&
        effectiveAdaptiveCollar !== undefined &&
        instrumentMarket(symbol) === MarketKind.Equity
      ) {
        resolvedAdaptiveStop = yield* Effect.fromResult(
          resolveProtectiveStopLimitPrices({
            symbol,
            positionSide: short ? 'SHORT' : 'LONG',
            stopPriceMicros: prices.stopPriceMicros,
            staticStopLimitPriceMicros: prices.stopLimitPriceMicros,
            adaptive: effectiveAdaptiveCollar,
          }),
        ).pipe(
          Effect.mapError((cause) =>
            mutationRunnerError({
              message: `Adaptive stop-limit collar failed for ${symbol}: ${cause.message}`,
              cause,
              failure: 'contract',
            }),
          ),
        )
        prices = { ...prices, stopLimitPriceMicros: resolvedAdaptiveStop.stopLimitPriceMicros }
      }
      const protectionDecisionInput = {
        ...(!be30 || group?.verifiedRatchet === undefined ? {} : { verifiedRatchet: group.verifiedRatchet }),
        plan,
        prices,
        entry: { _tag: 'Settled' as const },
        quantityAtoms,
        protection,
        exitDue: request.closeDue,
        ...(management._tag === 'Exit' ? { exitTarget: management.target } : {}),
        ...(instrumentMarket(symbol) === MarketKind.Equity
          ? {
              ...(request.minimumProtectionQuantityAtoms !== undefined
                ? { minimumProtectionQuantityAtoms: request.minimumProtectionQuantityAtoms }
                : short
                  ? { minimumProtectionQuantityAtoms: quantityScale }
                  : {}),
              ...(request.fractionalProtectionSupported !== undefined
                ? { fractionalProtectionSupported: request.fractionalProtectionSupported }
                : short
                  ? { fractionalProtectionSupported: false }
                  : {}),
            }
          : {}),
        fillAnchored,
        observedAt,
        ...(regularCloseAt === undefined ? {} : { regularCloseAt }),
      }
      let action = decidePositionProtection(protectionDecisionInput)
      const openSymbolStopOrderCount = open.filter((order) => order.orderType === OrderType.StopLimit).length
      const be30Candidate: Be30Candidate | undefined =
        be30 &&
        !request.closeDue &&
        capability._tag === 'Mutation' &&
        group !== undefined &&
        group.be30 === undefined &&
        action._tag === 'Wait' &&
        action.reason === 'PROTECTED' &&
        management._tag === 'Wait' &&
        management.details.positionHold !== undefined &&
        input.intradayMarketData !== undefined &&
        document.executionSession !== undefined &&
        capability.executionProgram.ratchetProtectionStopOrder !== undefined &&
        openSymbolStopOrderCount === 1
          ? { group, openSymbolStopOrderCount, hold: management.details.positionHold }
          : undefined
      if (action._tag === 'Wait' && action.reason === 'IEX_STOP_UNCONFIRMED' && management._tag === 'Exit') {
        const targetPortfolio = management.target.evidence.portfolio
        const firstFill =
          targetPortfolio.purpose === JevPurpose.Manage
            ? targetPortfolio.entryFills
                .filter((fill) => fill.symbol === symbol)
                .reduce<(typeof targetPortfolio.entryFills)[number] | undefined>(
                  (earliest, fill) =>
                    earliest === undefined || compareIntradayInstants(fill.occurredAt, earliest.occurredAt) < 0
                      ? fill
                      : earliest,
                  undefined,
                )
            : undefined
        const schedule =
          firstFill !== undefined && targetPortfolio.purpose === JevPurpose.Manage
            ? jevMaximumHoldSchedule(firstFill.occurredAt, plan, protocol)
            : undefined
        const exitAt = schedule?.maximumHoldExitAt ?? schedule?.maximumHoldDueAt
        const maximumHoldNowDue = exitAt !== undefined && (yield* currentUtcInstant) >= exitAt
        const gapBreach =
          protection._tag === 'Armed' &&
          hasExecutableStopLimitGapBreach(management.target, plan, protection.stopLimitPriceMicros)
        let suppressDowngrade = false
        if (!maximumHoldNowDue && gapBreach && request.onUnconfirmedStopLimitGap !== undefined) {
          request.onUnconfirmedStopLimitGap()
        } else if (
          manageOpenPosition &&
          !brokerManagedExits &&
          input.intradayMarketData !== undefined &&
          document.executionSession !== undefined
        ) {
          const fallback = yield* evaluateJevPositionManagement({
            cycle,
            entryDecisionHash: document.contentHash,
            authorityGenerationHash: input.authorityGenerationHash,
            protocol,
            calendar: document.executionSession.calendar,
            brokerState: state,
            marketData: input.intradayMarketData,
            symbol,
            suppressProtectiveStop: true,
          })
          if (fallback._tag === 'Exit') {
            management = fallback
            action = decidePositionProtection({ ...protectionDecisionInput, exitTarget: fallback.target })
            suppressDowngrade = true
          } else if (fallback._tag === 'Wait' && fallback.details.waitReason !== 'JEV_POSITION_HELD') {
            management = fallback
            if (fallback.details.waitReason === 'JEV_POSITION_AWAITING_RECONCILIATION') {
              pushWait(symbol, fallback.details)
              continue
            }
            suppressDowngrade = true
          }
        }
        if (!suppressDowngrade && management._tag === 'Exit') {
          yield* Effect.logInfo('Holding armed native protection while IEX opposite quote stays clear of stop').pipe(
            Effect.annotateLogs({
              cycleId: cycle.identity.cycleId,
              symbol: plan.levels.symbol,
              exitSide,
              protectionIntentId: protection._tag === 'Armed' ? protection.intentId : '',
            }),
          )
          management = {
            _tag: 'Wait',
            details: {
              waitReason: 'JEV_POSITION_HELD',
              ...(schedule === undefined ? {} : { ...schedule, maximumHoldEvaluatedAt: management.target.observedAt }),
            },
          }
        }
      }
      // Even a terminal parent can leave children pending. Liquidation requires a new observation
      // proving no working protective child or a verified standalone residual release.
      if (action._tag === 'CancelProtection' || action._tag === 'ReanchorProtection') {
        const order = selectProtectionCancelOrder(open, action.intentId)
        if (order?.intentId === undefined || capability._tag === 'RecoveryOnly') {
          pushWait(symbol, { waitReason: 'PROTECTION_CANCEL_PENDING' })
          continue
        }
        envelopes.push({
          priority: request.closeDue ? 'CANCEL_WORKING' : 'ARM_OR_CANCEL_PROTECTION',
          descriptor: { id: nextId('cancel-protection', symbol), symbol, subRank: 0 },
          payload: {
            _tag: 'CancelProtection',
            order: { ...order, intentId: order.intentId },
            ...(management._tag === 'Exit' ? { exitTarget: management.target } : {}),
            reanchor: action._tag === 'ReanchorProtection',
          },
        })
        continue
      }
      if (action._tag === 'Block')
        return yield* mutationRunnerError({
          message: `Strategy protection blocked: ${action.reason}`,
          failure: 'contract',
        })
      if (action._tag === 'Arm') {
        if (observedAt >= request.closeExpiresAt) {
          pushWait(symbol, { waitReason: 'PROTECTION_AUTHORITY_UNAVAILABLE' })
          continue
        }
        const approvedForSymbol = protective.filter(
          (record) =>
            record.intent.symbol === symbol &&
            record.intent.state === IntentState.Approved &&
            !isBracketProtection(record.intent.protection),
        )
        if (capability._tag === 'RecoveryOnly' && approvedForSymbol.length === 0) {
          pushWait(symbol, { waitReason: 'PROTECTION_AUTHORITY_UNAVAILABLE' })
          continue
        }
        // For midday, an exit on one leg cannot prevent another leg from restoring exact native coverage.
        // The close window still cancels coverage and liquidates any residual inventory.
        if (!brokerManagedExits) {
          const portfolio = yield* JevPositionStore.pipe(
            Effect.flatMap((store) =>
              store.read({
                cycleId: cycle.identity.cycleId,
                entryDecisionHash: document.contentHash,
                brokerState: state,
              }),
            ),
          )
          if (portfolio.exitRequestedAt !== null) {
            pushWait(symbol, { waitReason: 'PROTECTION_EXIT_COMMITTED' })
            continue
          }
        }
        let resumedApproved = false
        for (const record of approvedForSymbol) {
          const shortProtection = isEquityShortProtection(record.intent.protection)
          const methodMatches =
            action.method === 'OCO'
              ? isOcoProtection(record.intent.protection)
              : isStopProtection(record.intent.protection)
          const sideMatches = record.intent.side === exitSide && shortProtection === short
          const hasOpenSymbolExitOrder = exits.some((order) => !terminal(order.status))
          const disposition =
            !methodMatches || !sideMatches
              ? ({ _tag: 'Skip', reason: 'exposure-mismatch' } as const)
              : classifyApprovedProtectionIntent({
                  closeDue: request.closeDue,
                  observedAt,
                  closeExpiresAt: request.closeExpiresAt,
                  decisionExpiresAt: record.decision?.expiresAt,
                  recoveryOnly: capability._tag === 'RecoveryOnly',
                  expectedExposureAtoms: action.quantityAtoms,
                  intentQuantityAtoms: BigInt(record.intent.quantityAtoms),
                  hasOpenSymbolExitOrder,
                })
          if (disposition._tag === 'Skip') {
            yield* Effect.logInfo('Skipping unsubmitted approved protection intent').pipe(
              Effect.annotateLogs({
                cycleId: cycle.identity.cycleId,
                intentId: record.intent.intentId,
                symbol: record.intent.symbol,
                skipReason: disposition.reason,
                closeDue: request.closeDue,
              }),
            )
            continue
          }
          resumedApproved = true
          if (disposition._tag === 'WaitRecoveryOnly') {
            pushWait(record.intent.symbol, { waitReason: 'PROTECTION_RECOVERY_ONLY' })
          } else {
            envelopes.push({
              priority: 'ARM_OR_CANCEL_PROTECTION',
              descriptor: {
                id: nextId('submit-approved', record.intent.symbol),
                symbol: record.intent.symbol,
                subRank: 1,
              },
              payload: {
                _tag: 'Execute',
                intentId: record.intent.intentId,
                action: 'SUBMIT',
                submitExpiresAt: request.closeExpiresAt,
              },
            })
          }
          break
        }
        if (resumedApproved) continue
        if (capability._tag === 'RecoveryOnly') {
          pushWait(symbol, { waitReason: 'PROTECTION_AUTHORITY_UNAVAILABLE' })
          continue
        }
        envelopes.push({
          priority: 'ARM_OR_CANCEL_PROTECTION',
          descriptor: { id: nextId('arm', symbol), symbol, subRank: 2 },
          payload: {
            _tag: 'Arm',
            symbol,
            plan,
            prices,
            short,
            exitSide,
            fillAnchored,
            method: action.method,
            quantityAtoms: action.quantityAtoms,
            ...(resolvedAdaptiveStop === undefined ? {} : { resolvedAdaptiveStop }),
          },
        })
        continue
      }
      if (action._tag === 'Liquidate') {
        const exitTarget = management._tag === 'Exit' ? management.target : undefined
        const liquidationRequired = management._tag !== 'Exit' && !request.closeDue ? (true as const) : undefined
        envelopes.push({
          priority: 'LIQUIDATE',
          descriptor: liquidationDescriptor({
            id: nextId('liquidate', symbol),
            symbol,
            ...(exitTarget === undefined ? {} : { exitTarget }),
            ...(liquidationRequired === undefined ? {} : { liquidationRequired }),
          }),
          payload: {
            _tag: 'Liquidate',
            ...(exitTarget === undefined ? {} : { exitTarget }),
            ...(liquidationRequired === undefined ? {} : { liquidationRequired }),
          },
        })
        continue
      }
      if (action._tag === 'Wait' && management._tag === 'Wait') {
        const holdDeadlineAt = maximumHoldWakeAt(management.details)
        const cancelOrder =
          protection._tag === 'Armed' ? selectProtectionCancelOrder(open, protection.intentId) : undefined
        const protectionCancelTarget =
          cancelOrder?.intentId !== undefined
            ? { intentId: cancelOrder.intentId, brokerOrderId: cancelOrder.brokerOrderId }
            : undefined
        const exitAdviceCandidate: ExitAdviceCandidate | undefined =
          !request.closeDue &&
          !brokerManagedExits &&
          manageOpenPosition &&
          !workingPartial &&
          input.brokerEnvironment === BrokerEnvironment.Sandbox &&
          reconciliation.riskContext.authority?.effective === Authority.Execution &&
          reconciliation.riskContext.authority.kill === KillState.Clear &&
          isPaperXenonV60OrNewerProtocol(protocol) &&
          capability._tag === 'Mutation' &&
          action.reason === 'PROTECTED' &&
          protection._tag === 'Armed' &&
          management.details.waitReason === 'JEV_POSITION_HELD' &&
          management.details.positionHold !== undefined &&
          input.intradayMarketData !== undefined &&
          document.executionSession !== undefined
            ? {
                symbol,
                hold: management.details.positionHold,
                protectionDecisionInput,
                open,
                ...(holdDeadlineAt === undefined ? {} : { holdDeadlineAt }),
                ...(protectionCancelTarget === undefined ? {} : { protectionCancelTarget }),
              }
            : undefined
        pushWait(symbol, management.details, be30Candidate, exitAdviceCandidate)
      }
    }

    const dispatchProtectionCancel = (
      cancel: Extract<CoordinatorAction, { _tag: 'CancelProtection' }>,
      cancelObservedAt: string,
    ): Effect.Effect<ProtectionCancelDispatchOutcome, CycleRunnerError> =>
      Effect.gen(function* () {
        if (capability._tag === 'RecoveryOnly') return wait('PROTECTION_CANCEL_PENDING')
        const advanced = yield* capability.executionProgram
          .cancelProtectionOrder(cancel.order.intentId, cancel.order.brokerOrderId, cancel.exitTarget, cancel.reanchor)
          .pipe(
            Effect.catch((cause) => {
              if (!(cause instanceof BrokerMutationError)) return Effect.fail(cause)
              return Effect.logWarning('Protective cancellation requires broker reconciliation').pipe(
                Effect.annotateLogs({
                  brokerOrderId: cancel.order.brokerOrderId,
                  failure: cause.failure,
                  outcome: cause.outcome,
                }),
                Effect.andThen(Effect.succeed(wait('PROTECTION_CANCEL_PENDING'))),
              )
            }),
          )
        if (advanced._tag === 'Accepted' && advanced.phase === 'Fresh') {
          const origin = acceptedExitOrigin(cancel, advanced.receipt, cycle, document)
          return {
            _tag: 'PostMutationReconciliation',
            cycle,
            delayMs: mutationConsistencyDelayMs,
            observedAt: cancelObservedAt,
            protectionReleaseCycleId: cycle.identity.cycleId,
            ...(origin === undefined ? {} : { protectionExitOrigin: origin }),
            logContext: {
              cycleId: cycle.identity.cycleId,
              intentId: cancel.order.intentId,
              mutationAction: 'CANCEL',
              mutationPhase: 'CLOSE',
            },
          } as const
        }
        if (advanced._tag === 'Accepted') return wait('PROTECTION_PUBLICATION_PENDING')
        return wait('PROTECTION_CANCEL_PENDING')
      }).pipe(
        Effect.mapError((cause) =>
          cause instanceof CycleRunnerError
            ? cause
            : mutationRunnerError({ message: 'Strategy protection could not advance', cause, failure: 'operational' }),
        ),
      )

    const collector = yield* CurrentProtectionCancelBatchCollector
    const resolution = coordinateMultiSymbolProtection(envelopes)
    if (resolution._tag === 'Selected') {
      const winner = resolution.winner
      switch (winner._tag) {
        case 'Execute':
          if (collector?.hasPending() === true) {
            collector.markCycleDeferred()
            return wait('PROTECTION_CANCEL_PENDING')
          }
          return execute(winner.intentId, winner.action, winner.submitExpiresAt)
        case 'Step':
          if (collector?.hasPending() === true && winner.step._tag !== 'Wait') {
            collector.markCycleDeferred()
            return wait('PROTECTION_CANCEL_PENDING')
          }
          return { _tag: 'Step', step: winner.step } as const
        case 'Liquidate':
          if (collector?.hasPending() === true) {
            collector.markCycleDeferred()
            return wait('PROTECTION_CANCEL_PENDING')
          }
          return {
            _tag: 'Ready',
            ...(winner.exitTarget === undefined ? {} : { exitTarget: winner.exitTarget }),
            ...(winner.exitTarget === undefined &&
            (winner.liquidationRequired === true || resolution.anyLiquidationRequired)
              ? { liquidationRequired: true as const }
              : {}),
          } as const
        case 'CancelProtection': {
          if (winner.reanchor && collector?.hasPending() === true) {
            collector.markCycleDeferred()
            return wait('PROTECTION_CANCEL_PENDING')
          }
          const winningPriority =
            resolution.state === 'CancelWorkingSelected' ? 'CANCEL_WORKING' : 'ARM_OR_CANCEL_PROTECTION'
          const cancels: Extract<CoordinatorAction, { _tag: 'CancelProtection' }>[] = [winner]
          if (!winner.reanchor) {
            const seenSymbols = new Set<string>([winner.order.symbol])
            for (const envelope of envelopes) {
              if (
                envelope.priority !== winningPriority ||
                envelope.payload._tag !== 'CancelProtection' ||
                envelope.payload.reanchor ||
                seenSymbols.has(envelope.payload.order.symbol)
              ) {
                continue
              }
              seenSymbols.add(envelope.payload.order.symbol)
              cancels.push(envelope.payload)
            }
          }
          const deferredEntries: readonly DeferredProtectionCancel[] = cancels.map((cancel) => ({
            cycle,
            symbol: cancel.order.symbol,
            observedAt,
            dispatch: dispatchProtectionCancel(cancel, observedAt),
          }))
          if (collector !== undefined && !winner.reanchor) {
            for (const entry of deferredEntries) {
              collector.enqueue(entry)
            }
            return wait('PROTECTION_CANCEL_PENDING')
          }
          return yield* dispatchProtectionCancelBatch(deferredEntries)
        }
        case 'Arm': {
          if (collector?.hasPending() === true) {
            collector.markCycleDeferred()
            return wait('PROTECTION_CANCEL_PENDING')
          }
          const { symbol, plan, prices, short, exitSide, fillAnchored, method, quantityAtoms, resolvedAdaptiveStop } =
            winner
          const targetIndex = document.targetPlan?.intentTargets.findIndex((item) => item.symbol === symbol) ?? -1
          const facts = (targetIndex >= 0 ? document.deltaRisk[targetIndex] : document.deltaRisk[0])?.facts
          if (facts === undefined)
            return yield* mutationRunnerError({
              message: 'Protection is missing its entry-bound risk and session facts',
              failure: 'contract',
            })
          const limit = BigInt(method === 'OCO' ? prices.profitLimitPriceMicros : prices.stopLimitPriceMicros)
          const conditional =
            method === 'OCO'
              ? {
                  _tag: short ? ('EquityShortOco' as const) : ('Oco' as const),
                  ...prices,
                  entryDecisionHash: document.contentHash,
                }
              : {
                  _tag: short ? ('EquityShortStopLimit' as const) : ('StopLimit' as const),
                  stopPriceMicros: prices.stopPriceMicros,
                  entryDecisionHash: document.contentHash,
                }
          const protectionTerms = isOcoProtection(conditional)
            ? {
                _tag: conditional._tag,
                stopPriceMicros: conditional.stopPriceMicros,
                stopLimitPriceMicros: conditional.stopLimitPriceMicros,
                profitLimitPriceMicros: conditional.profitLimitPriceMicros,
                entryDecisionHash: conditional.entryDecisionHash,
              }
            : conditional
          if (reconciliation.riskContext.authority === null || reconciliation.riskContext.authorityObservedAt === null)
            return yield* mutationRunnerError({
              message: 'Conditional protection has no current authority evidence',
              failure: 'contract',
            })
          const generation = yield* Effect.fromResult(
            canonicalHashV1Result({
              entryDecisionHash: document.contentHash,
              reconciliationId: state.reconciliation.reconciliationId,
              protection: protectionTerms,
            }),
          )
          const stopPrice = BigInt(prices.stopPriceMicros)
          const allowedStopCollarBps = BigInt(protectiveStopLimitSlippageBps(protocol))
          const stopCollarAdverseMicros = short ? limit - stopPrice : stopPrice - limit
          const preSealedProtocolStopCollar =
            method === 'STOP_LIMIT' &&
            !fillAnchored &&
            allowedStopCollarBps > BigInt(policy.maxAdverseSlippageBps) &&
            stopPrice > 0n &&
            stopCollarAdverseMicros >= 0n &&
            stopCollarAdverseMicros * 10_000n <= stopPrice * allowedStopCollarBps
          const preSealedAdaptiveStopCollar =
            method === 'STOP_LIMIT' &&
            !fillAnchored &&
            resolvedAdaptiveStop?.effectiveCollarBps != null &&
            limit === BigInt(resolvedAdaptiveStop.stopLimitPriceMicros) &&
            stopPrice > 0n &&
            stopCollarAdverseMicros >= 0n
          const { settledOrderTail: _priorTail, ...baseFactsState } = facts.state
          const riskState: State = {
            ...baseFactsState,
            brokerMode: BrokerMode.Execution,
            account: state.account,
            positions: state.positions,
            positionsObservedAt: state.positionsObservedAt,
            orders: state.orders,
            ordersObservedAt: state.ordersObservedAt,
            ...(state.settledOrderTail === undefined ? {} : { settledOrderTail: state.settledOrderTail }),
            reconciliation: state.reconciliation,
            accountingHash: state.accountingHash,
            authority: reconciliation.riskContext.authority,
            authorityObservedAt: reconciliation.riskContext.authorityObservedAt,
            unknownMutationCount: reconciliation.riskContext.unknownMutationCount,
            dailyTradedNotionalMicros: reconciliation.riskContext.dailyTradedNotionalMicros,
            dayStartEquityMicros: reconciliation.riskContext.dayStartEquityMicros,
            peakEquityMicros: reconciliation.riskContext.peakEquityMicros,
            marketDataHash: generation,
            executionMarketDataHash: generation,
            marketDataObservedAt: state.positionsObservedAt,
            // A conditional sell is priced against its sealed trigger, rather than the present spot price.
            // Protocols whose sealed protective stop-limit collar exceeds the entry slippage cap (v51/v52 20 bps)
            // are validated above against protectiveStopLimitSlippageBps(protocol).
            referencePriceMicros:
              method === 'OCO' || fillAnchored || preSealedProtocolStopCollar || preSealedAdaptiveStopCollar
                ? limit.toString()
                : prices.stopPriceMicros,
            expectedExecutionPriceMicros: limit.toString(),
            marketDataSymbol: plan.levels.symbol,
            reservedBuyingPowerMicros: '0',
            evaluatedAt: observedAt,
            closeOnly: true,
            closeOnlyExpiresAt: request.closeExpiresAt,
          }
          const { entryQuote: _entryQuote, ...conditionalState } = riskState
          const intent = yield* planExecutionIntent(
            {
              schemaVersion: intentPlanSchemaVersion,
              strategyName: 'jev',
              cycleId: cycle.identity.cycleId,
              decisionHash: document.bindings.strategyDecisionHash,
              policyHash: document.bindings.policyHash,
              accountId: state.account.accountId,
              symbol: plan.levels.symbol,
              side: exitSide,
              orderType: method === 'OCO' ? OrderType.Limit : OrderType.StopLimit,
              timeInForce: protectionTimeInForce(method, plan.levels.symbol),
              quantityAtoms: quantityAtoms.toString(),
              limitPriceMicros: limit.toString(),
              notionalLimitMicros: (
                (quantityAtoms * limit + (short ? quantityScale - 1n : 0n)) /
                quantityScale
              ).toString(),
              protection: protectionTerms,
              replanGenerationHash: generation,
              createdAt: observedAt,
            },
            { authority: conditionalState.authority },
          )
          const risk = yield* Effect.fromResult(evaluate({ intent, state: conditionalState, policy }))
          if (risk.decision.outcome !== RiskOutcome.Approved)
            return yield* mutationRunnerError({
              message: `Conditional protection rejected by risk: ${risk.decision.reasonCodes.join(',')}`,
              failure: 'contract',
            })
          if (intents.commitClosing === undefined)
            return yield* mutationRunnerError({
              message: 'Protection requires the close-only intent commit path',
              failure: 'contract',
            })
          yield* intents.commitClosing(intent, risk.decision)
          return execute(intent.intentId, 'SUBMIT', request.closeExpiresAt)
        }
        case 'Wait': {
          const deferOptionalConsultations = collector?.hasPending() === true
          const marketData = input.intradayMarketData
          const calendar = document.executionSession?.calendar
          if (
            !deferOptionalConsultations &&
            winner.details.waitReason === 'JEV_POSITION_HELD' &&
            capability._tag === 'Mutation' &&
            marketData !== undefined &&
            calendar !== undefined &&
            capability.executionProgram.ratchetProtectionStopOrder !== undefined
          ) {
            const be30Candidates = envelopes.flatMap((envelope) =>
              envelope.payload._tag === 'Wait' && envelope.payload.be30Candidate !== undefined
                ? [
                    {
                      ...envelope.payload.be30Candidate,
                      cycle,
                      marketData,
                      calendar,
                    },
                  ]
                : [],
            )
            const afterRatchet = yield* advanceBe30Batch(
              be30Candidates,
              capability.executionProgram.ratchetProtectionStopOrder,
            )
            if (afterRatchet !== undefined) return afterRatchet
          }
          const earliestWakeDetails =
            resolution.earliestWaitWakePayload?._tag === 'Wait' ? resolution.earliestWaitWakePayload.details : undefined
          const mergedDetails = mergeWaitHoldTiming(winner.details, earliestWakeDetails)
          const cycleBeforeMs = Math.min(
            Date.parse(request.closeExpiresAt),
            Date.parse(request.closeSubmitCutoffAt ?? request.closeExpiresAt),
          )
          const earliestHoldDeadlineMs = Math.min(
            cycleBeforeMs,
            Date.parse(maximumHoldWakeAt(mergedDetails) ?? request.closeExpiresAt),
          )
          const inheritedOptionalCutoffMs = yield* CurrentPassOptionalExitConsultationCutoffMs
          const passOptionalCutoffMs =
            inheritedOptionalCutoffMs ?? computePassOptionalExitConsultationCutoffMs(input, Date.parse(observedAt))
          const effectivePassDeadlineMs = Math.min(
            earliestHoldDeadlineMs,
            passOptionalCutoffMs + JEV_EXIT_ADVICE_HOLD_SAFETY_RESERVE_MS,
          )
          const sharedOptionalCutoffMs = effectivePassDeadlineMs - JEV_EXIT_ADVICE_HOLD_SAFETY_RESERVE_MS
          const recoveryHorizonMs = JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS - (protocol.inferenceValidityMs ?? 0)
          if (
            !deferOptionalConsultations &&
            cycleBeforeMs - Date.parse(observedAt) >= recoveryHorizonMs &&
            Date.parse(observedAt) < sharedOptionalCutoffMs &&
            winner.details.waitReason === 'JEV_POSITION_HELD' &&
            !request.closeDue &&
            isPaperXenonV60OrNewerProtocol(protocol) &&
            capability._tag === 'Mutation' &&
            marketData !== undefined &&
            calendar !== undefined
          ) {
            const exitAdviceCandidates = envelopes
              .flatMap((envelope) =>
                envelope.payload._tag === 'Wait' && envelope.payload.exitAdviceCandidate !== undefined
                  ? [envelope.payload.exitAdviceCandidate]
                  : [],
              )
              .toSorted((left, right) => compareCodePoint(left.symbol, right.symbol))
            const loadSharedExitAdviceContext = makeJevExitContextLoader(marketData)
            const prepNowMs = Date.parse(yield* currentUtcInstant)
            const eligibleCandidates =
              prepNowMs >= sharedOptionalCutoffMs
                ? []
                : exitAdviceCandidates.flatMap((candidate) => {
                    const candidateBeforeMs = Math.min(
                      cycleBeforeMs,
                      Date.parse(candidate.holdDeadlineAt ?? request.closeExpiresAt),
                    )
                    return candidateBeforeMs - prepNowMs >= recoveryHorizonMs
                      ? [{ ...candidate, beforeMs: candidateBeforeMs }]
                      : []
                  })
            const consultations = yield* makeJevExitConsultationQueue(eligibleCandidates, (candidate) => ({
              cycle,
              hold: candidate.hold,
              calendar,
              marketData,
              beforeMs: candidate.beforeMs,
              loadContextSnapshot: loadSharedExitAdviceContext,
              passDeadlineMs: effectivePassDeadlineMs,
              ...(candidate.protectionCancelTarget === undefined
                ? {}
                : { protectionCancelTarget: candidate.protectionCancelTarget }),
            }))
            while (true) {
              const next = yield* consultations.next
              if (next === undefined) break
              const { candidate, prepared } = next
              const candidateNowMs = Date.parse(yield* currentUtcInstant)
              if (candidateNowMs >= sharedOptionalCutoffMs) break
              if (
                prepared.mode === 'CONSULT' &&
                (prepared.input.beforeMs - candidateNowMs < JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS ||
                  sharedOptionalCutoffMs - candidateNowMs < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS)
              ) {
                continue
              }
              if (prepared.mode === 'AWAIT_CANCEL_PUBLICATION') {
                return wait('PROTECTION_PUBLICATION_PENDING')
              }
              const advised = yield* executeJevPositionExitConsultation(prepared)
              if (advised === undefined) continue
              const dispatchNowMs = Date.parse(yield* currentUtcInstant)
              if (dispatchNowMs >= sharedOptionalCutoffMs) break
              if (
                dispatchNowMs >= Date.parse(candidate.hold.validUntil) - JEV_EXIT_ADVICE_BROKER_SAFETY_RESERVE_MS ||
                dispatchNowMs >= Date.parse(advised.commitDeadlineAt)
              ) {
                continue
              }
              const advisedObservedAt = advised.observedAt
              const rechecked = decidePositionProtection({
                ...candidate.protectionDecisionInput,
                observedAt: advisedObservedAt,
                exitTarget: advised,
              })
              if (rechecked._tag === 'CancelProtection' || rechecked._tag === 'ReanchorProtection') {
                const order = selectProtectionCancelOrder(candidate.open, rechecked.intentId)
                if (order?.intentId === undefined) return wait('PROTECTION_CANCEL_PENDING')
                return yield* dispatchProtectionCancel(
                  {
                    _tag: 'CancelProtection',
                    order: { ...order, intentId: order.intentId },
                    exitTarget: advised,
                    reanchor: rechecked._tag === 'ReanchorProtection',
                  },
                  advisedObservedAt,
                )
              }
              if (rechecked._tag === 'Liquidate') {
                return { _tag: 'Ready', exitTarget: advised } as const
              }
            }
          }
          return { _tag: 'Step', step: { _tag: 'Wait', observedAt, ...mergedDetails } } as const
        }
      }
    }

    const planSymbols = new Set(planEntries.map(([symbol]) => symbol))
    const allowedUniverse = new Set(protocol.universe)
    const isConcurrentDisjointTarget =
      isIntradayAlphaTarget(target) ||
      (target.schemaVersion === 'bayn.jev-entry-target.v7' &&
        target.evidence?.observation?.protocol.maximumPositions !== undefined &&
        target.evidence.observation.protocol.maximumPositions > 1)
    if (
      state.positions.some(
        (position) =>
          BigInt(position.quantityAtoms) !== 0n &&
          (planSymbols.has(position.symbol) || !isConcurrentDisjointTarget || !allowedUniverse.has(position.symbol)),
      )
    )
      return yield* mutationRunnerError({
        message: 'Native protection cannot complete with inventory outside its entry plan',
        failure: 'contract',
      })
    if (
      state.reconciliation.status !== 'EXACT' ||
      !reconciliation.report.metrics.accountingExact ||
      reconciliation.riskContext.unknownMutationCount !== 0 ||
      state.unknownOrderCount !== 0
    ) {
      if (request.closeDue && request.committedClosure !== undefined) {
        if (collector?.hasPending() === true) {
          collector.markCycleDeferred()
          return wait('PROTECTION_CANCEL_PENDING')
        }
        return { _tag: 'Ready' } as const
      }
      return wait('PROTECTION_AWAITING_RECONCILIATION')
    }
    if (collector?.hasPending() === true) {
      collector.markCycleDeferred()
      return wait('PROTECTION_CANCEL_PENDING')
    }
    return { _tag: 'Step', step: { _tag: 'Complete', observedAt } } as const
  }).pipe(
    Effect.scoped,
    Effect.mapError((cause) =>
      cause instanceof CycleRunnerError
        ? cause
        : mutationRunnerError({ message: 'Strategy protection could not advance', cause, failure: 'operational' }),
    ),
  )

const protectionTimeInForce = (method: 'OCO' | 'STOP_LIMIT', symbol: string): TimeInForce =>
  method === 'STOP_LIMIT' && symbol.includes('/') ? TimeInForce.GoodUntilCanceled : TimeInForce.Day
