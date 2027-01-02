import { intentPlanSchemaVersion } from '../execution/contracts'
import { Context, Duration, Effect, Option, Result } from 'effect'
import { withObservedStage } from '../telemetry'

import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerRead } from '../broker/alpaca/model'
import { isAlpacaHeldOrderStatus } from '../broker/alpaca/wire-adapters'
import { decideRecoverySuccess, validateRecovery } from '../execution/coordinator-decisions'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import { CycleState, CycleTerminalReason, type AutonomousCycle } from '../cycle/model'
import { CycleRunnerError } from '../cycle/runner/model'
import { executionCycleRestrictionSubject } from '../execution/mandate'
import { legacyAuthorityStateSchemaVersion } from '../execution/legacy-wire'
import {
  classifyExistingCommit,
  IntentStore,
  planExecutionIntent,
  validateCommitIdentity,
  type StoredIntent,
} from '../execution/intents/domain'
import {
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  ReconciliationStatus,
  TerminalOutcome,
  type AuthorityState,
  type Intent,
  type Position,
} from '../execution/contracts'
import {
  MutationEventType,
  MutationStore,
  type ExpiredEntryCancellationAdmission,
  type MutationEvent,
} from '../execution/mutations/model'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import {
  jevBrokerEvidenceFreshUntilMs,
  jevProfitTargetHoldingDeadlineAt,
  jevProfitTargetLimitFloors,
  jevProfitTargetLimitCeilings,
  jevProfitTargetStopCrossed,
} from '../jev/exit'
import { jevSignalDueAtMs, jevSignalIntervalMs } from '../jev/observation-query'
import { isJevProtocolV62OrNewer } from '../jev/protocol-features'
import { jevPricingQuery } from '../jev/runtime'
import { jevPendingEntryBoundaryCrossed } from '../jev/entry-invalidation'
import { computeV62PartialFillCancelDueAt, computeV62PreSubmitApprovalExpiresAt } from '../jev/v62-risk-policy'
import { isPaperXenonV60OrNewerProtocol } from '../jev/xenon-rolling-flags'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { deriveV62BrokerRestingExpiry } from '../risk/exposure'
import {
  isProtectedEntryTarget,
  protectedEntryBuyPriceCeilings,
  protectedEntrySellPriceFloors,
} from '../strategy/runtime-decision'
import { IntradaySnapshotPurpose, type IntradayMarketDataService } from '../market-data/intraday/model'
import { isIntradaySnapshotPending } from '../market-data/intraday/pending'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { loadIntradaySnapshot } from './intraday-market-data'
import { canonicalHashV1Result } from '../hash'
import type { ReconciliationPassResult } from '../reconciler'
import type { Policy } from '../risk'
import { executionDecisionLimitSlippageBpsForSymbol, type ExecutionDecisionDocument } from '../shadow-decision-contract'
import { TargetPlanStatus } from '../target-planner/index'
import type { CycleExecutionModel } from '../execution-model-contract'
import {
  decideExecutionPhaseCompletion,
  decideExecutionIntentTerminalDisposition,
  countOpenPositions,
  decidePreparedCloseIntentAdmission,
  decidePendingMutationObservation,
  decidePreparedMutationIntent,
  decidePreparedMutationIntentAdmission,
  decidePreparedMutationRecovery,
  expiredExecutionPlanTerminalReason,
  isPreTransmitExpiryDenial,
  mutationRecoveryIsDue,
  executionCycleHasFilledIntent,
  executionSubmitExpiresAt,
  workingCloseOrderCancelDueAt,
  type ExecutionCycleIntentTerminalEvidence,
  type PreparedMutationCycleStep,
} from './mutation-decisions'
import { mutationRunnerError } from './mutation-interpreter'

export type MutationPreparationFacts = {
  readonly snapshot: {
    readonly contentHash: string
    readonly finalizedAt: string
  }
  readonly reconciliation: ReconciliationPassResult
  readonly authority: AuthorityState
  readonly evaluatedAt: string
}

export type MutationIntentInput = {
  readonly accountId: string
  readonly authorityGenerationHash: string
  readonly mutationPhase?: 'ENTRY' | 'CLOSE'
  readonly executionCycleCloseSubmitCutoffAt?: string
  readonly executionCycleCloseExpiresAt?: string
  readonly intradayMarketData?: IntradayMarketDataService
}

export type MutationPreparation = {
  readonly executionModel: CycleExecutionModel
}

export type MutationPreparationFactsRequest<
  R,
  E,
  I extends MutationIntentInput = MutationIntentInput,
  P extends MutationPreparation = MutationPreparation,
> = {
  readonly input: I
  readonly preparation: P
  readonly policy: Policy
  readonly cycle: AutonomousCycle
  readonly document: ExecutionDecisionDocument
  readonly reconcile: Effect.Effect<ReconciliationPassResult, E, R>
}

export type MutationPreparationDependencies<
  R,
  E,
  I extends MutationIntentInput = MutationIntentInput,
  P extends MutationPreparation = MutationPreparation,
> = {
  readonly now: Effect.Effect<string, never, R>
  readonly readFacts: (
    request: MutationPreparationFactsRequest<R, E, I, P>,
  ) => Effect.Effect<MutationPreparationFacts, CycleRunnerError, R>
  readonly restrictAuthority: (subject: string, reason: string) => Effect.Effect<void, CycleRunnerError, R>
}

export const validateBoundMutationDocument = (
  input: MutationIntentInput,
  cycle: AutonomousCycle,
  document: ExecutionDecisionDocument,
): Result.Result<void, CycleRunnerError> =>
  cycle.state !== CycleState.Active ||
  (input.mutationPhase === 'CLOSE'
    ? cycle.bindings.decisionHash === undefined
    : cycle.bindings.decisionHash !== document.contentHash) ||
  cycle.bindings.snapshotId !== document.bindings.snapshotId ||
  cycle.identity.cycleId !== document.bindings.cycleId ||
  cycle.identity.qualificationRunId !== document.bindings.qualificationRunId ||
  cycle.identity.accountId !== document.bindings.accountId ||
  cycle.identity.strategyProtocolHash !== document.bindings.strategyProtocolHash ||
  (input.mutationPhase === 'CLOSE' && input.authorityGenerationHash !== document.bindings.authorityGenerationHash) ||
  input.accountId !== document.bindings.accountId
    ? Result.fail(
        mutationRunnerError({
          message: 'durable shadow plan does not match the mutation cycle account, protocol, and decision binding',
          cause: undefined,
          failure: 'contract',
        }),
      )
    : Result.succeed(undefined)

const validateCurrentMutationPolicy = (
  policy: Policy,
  document: ExecutionDecisionDocument,
): Result.Result<void, CycleRunnerError> => {
  const policyHash = canonicalHashV1Result(policy)
  if (Result.isFailure(policyHash)) {
    return Result.fail(
      mutationRunnerError({ message: 'mutation cycle risk policy is not canonicalizable', cause: policyHash.failure }),
    )
  }
  return policyHash.success !== document.bindings.policyHash
    ? Result.fail(
        mutationRunnerError({
          message: 'current source-controlled execution risk policy changed from the durable decision binding',
          cause: undefined,
          failure: 'contract',
        }),
      )
    : Result.succeed(undefined)
}

const boundExecutionSubmissionCutoff = (
  input: MutationIntentInput,
  cycle: AutonomousCycle,
  document: ExecutionDecisionDocument,
): Result.Result<string, CycleRunnerError> => {
  if (input.mutationPhase === 'CLOSE') {
    if (
      input.executionCycleCloseSubmitCutoffAt === undefined ||
      input.executionCycleCloseExpiresAt === undefined ||
      document.submissionCutoffAt !== input.executionCycleCloseExpiresAt ||
      document.expiresAt !== input.executionCycleCloseExpiresAt ||
      input.executionCycleCloseSubmitCutoffAt > input.executionCycleCloseExpiresAt
    ) {
      return Result.fail(
        mutationRunnerError({
          message: 'durable execution close plan changed from its immutable session close window',
          cause: undefined,
          failure: 'contract',
        }),
      )
    }
    return Result.succeed(input.executionCycleCloseSubmitCutoffAt)
  }
  if (
    document.submissionCutoffAt !== cycle.window.submissionCutoffAt ||
    document.expiresAt !== cycle.window.submissionCutoffAt
  ) {
    return Result.fail(
      mutationRunnerError({
        message: 'durable execution decision changed from its immutable cycle submission window',
        cause: undefined,
        failure: 'contract',
      }),
    )
  }
  return Result.succeed(cycle.window.submissionCutoffAt)
}

const immutableIntentBindingMatches = (stored: Intent, expected: Intent): boolean =>
  stored.schemaVersion === expected.schemaVersion &&
  stored.intentId === expected.intentId &&
  stored.authorityGenerationHash === expected.authorityGenerationHash &&
  stored.strategyName === expected.strategyName &&
  stored.cycleId === expected.cycleId &&
  stored.decisionHash === expected.decisionHash &&
  stored.policyHash === expected.policyHash &&
  stored.accountId === expected.accountId &&
  stored.clientOrderId === expected.clientOrderId &&
  stored.symbol === expected.symbol &&
  stored.side === expected.side &&
  stored.orderType === expected.orderType &&
  stored.timeInForce === expected.timeInForce &&
  stored.quantityAtoms === expected.quantityAtoms &&
  stored.notionalLimitMicros === expected.notionalLimitMicros &&
  stored.limitPriceMicros === expected.limitPriceMicros &&
  stored.createdAt === expected.createdAt

const validateCurrentMutationExecutionTerms = (
  limitSlippageBps: number,
  targetIntent: ExecutionDecisionDocument['targetPlan']['intentTargets'][number],
  target: ExecutionDecisionDocument['targetPlan']['targets'][number],
  riskBinding: ExecutionDecisionDocument['deltaRisk'][number],
  minimumSellPriceMicros: bigint | undefined,
  maximumBuyPriceMicros: bigint | undefined,
): Result.Result<void, CycleRunnerError> => {
  const pricing = deriveExecutionIntentPricing({
    symbol: targetIntent.symbol,
    side: targetIntent.side,
    orderType: targetIntent.orderType,
    timeInForce: targetIntent.timeInForce,
    quantityAtoms: BigInt(targetIntent.quantityAtoms),
    referencePriceMicros: BigInt(target.referencePriceMicros),
    limitSlippageBps: BigInt(limitSlippageBps),
    ...(minimumSellPriceMicros === undefined ? {} : { minimumSellPriceMicros }),
    ...(maximumBuyPriceMicros === undefined ? {} : { maximumBuyPriceMicros }),
  })
  if (Result.isFailure(pricing)) {
    return Result.fail(
      mutationRunnerError({
        message: 'mutation execution terms are invalid',
        cause: pricing.failure,
        failure: 'contract',
      }),
    )
  }
  return pricing.success.notionalLimitMicros.toString() === riskBinding.notionalLimitMicros &&
    pricing.success.expectedExecutionPriceMicros.toString() === riskBinding.limitPriceMicros
    ? Result.succeed(undefined)
    : Result.fail(
        mutationRunnerError({
          message: 'durable mutation notional changed from the current execution model',
          cause: undefined,
          failure: 'contract',
        }),
      )
}

type PreparedExecutionIntent = {
  readonly intent: Intent
  readonly targetIntent: ExecutionDecisionDocument['targetPlan']['intentTargets'][number]
  readonly target: ExecutionDecisionDocument['targetPlan']['targets'][number]
  readonly riskBinding: ExecutionDecisionDocument['deltaRisk'][number]
  readonly stored: StoredIntent | undefined
  readonly latestSubmit: MutationEvent | undefined
  readonly latestCancel: MutationEvent | undefined
}

type ExecutionIntentRecoveryLookup = Omit<PreparedExecutionIntent, 'intent'> & {
  readonly intentId: string
}

const hasBoundSellExposure = (prepared: PreparedExecutionIntent, positions: readonly Position[]): boolean =>
  prepared.intent.side === OrderSide.Sell &&
  prepared.intent.protection?._tag !== 'EquityShortBracket' &&
  positions.some(
    (position) =>
      position.accountId === prepared.intent.accountId &&
      position.symbol === prepared.intent.symbol &&
      BigInt(position.quantityAtoms) !== 0n,
  )

const entryCloseObligationIsUnresolved = (
  preparedIntents: readonly PreparedExecutionIntent[],
  facts: MutationPreparationFacts,
  policy: Policy,
): boolean => {
  if (
    !preparedIntents.some(
      ({ intent }) => intent.side === OrderSide.Sell && intent.protection?._tag !== 'EquityShortBracket',
    )
  )
    return false
  const { brokerState, report, riskContext } = facts.reconciliation
  if (preparedIntents.some((prepared) => hasBoundSellExposure(prepared, brokerState.positions))) return true
  const now = Date.parse(facts.evaluatedAt)
  return (
    brokerState.reconciliation.status !== ReconciliationStatus.Exact ||
    report.reconciliation.status !== ReconciliationStatus.Exact ||
    !report.metrics.accountingExact ||
    riskContext.unknownMutationCount !== 0 ||
    brokerState.unknownOrderCount !== 0 ||
    [
      brokerState.account.observedAt,
      brokerState.positionsObservedAt,
      brokerState.ordersObservedAt,
      brokerState.reconciliation.reconciledAt,
      report.reconciliation.reconciledAt,
    ].some((at) => {
      const observed = Date.parse(at)
      return !Number.isFinite(observed) || observed > now || now - observed >= policy.maxBrokerStateAgeMs
    })
  )
}

export const readPreparedExecutionIntents = (
  document: ExecutionDecisionDocument,
): Effect.Effect<readonly PreparedExecutionIntent[], CycleRunnerError, IntentStore | MutationStore> =>
  Effect.gen(function* () {
    const intentStore = yield* IntentStore
    const mutationStore = yield* MutationStore
    const targets = new Map(document.targetPlan.targets.map((target) => [target.symbol, target]))
    const documentAuthority: AuthorityState = {
      schemaVersion: legacyAuthorityStateSchemaVersion,
      generationHash: document.bindings.authorityGenerationHash,
      maximum: Authority.Execution,
      effective: Authority.Execution,
      kill: KillState.Clear,
      version: 1,
      updatedAt: document.createdAt,
    }
    const recoveryLookups: ExecutionIntentRecoveryLookup[] = []

    for (const [index, targetIntent] of document.targetPlan.intentTargets.entries()) {
      const riskBinding = document.deltaRisk[index]
      const target = targets.get(targetIntent.symbol)
      const intentId = document.orderedIntentIds[index]
      if (riskBinding === undefined || target === undefined || intentId === undefined) {
        return yield* mutationRunnerError({
          message: 'durable mutation target is missing its intent, risk, or final-position binding',
          cause: undefined,
          failure: 'contract',
        })
      }
      const stored = yield* intentStore
        .read(intentId)
        .pipe(
          Effect.mapError((cause) =>
            mutationRunnerError({ message: 'durable execution intent recovery read failed', cause, failure: 'store' }),
          ),
        )
      const existing = Option.getOrUndefined(stored)
      const latestSubmit = yield* mutationStore
        .latest(intentId, MutationOperation.Submit)
        .pipe(
          Effect.mapError((cause) =>
            mutationRunnerError({ message: 'durable submit state read failed', cause, failure: 'store' }),
          ),
        )
      const latestCancel = yield* mutationStore
        .latest(intentId, MutationOperation.Cancel)
        .pipe(
          Effect.mapError((cause) =>
            mutationRunnerError({ message: 'durable cancel state read failed', cause, failure: 'store' }),
          ),
        )
      if (existing === undefined && (latestSubmit !== undefined || latestCancel !== undefined)) {
        return yield* mutationRunnerError({
          message: 'durable mutation exists without its authority-bound intent',
          cause: { latestSubmit, latestCancel },
          failure: 'contract',
        })
      }
      if (existing !== undefined && existing.intent.intentId !== intentId) {
        return yield* mutationRunnerError({
          message: 'durable execution intent recovery returned a different intent identity',
          cause: undefined,
          failure: 'contract',
        })
      }
      recoveryLookups.push({
        intentId,
        targetIntent,
        target,
        riskBinding,
        stored: existing,
        latestSubmit,
        latestCancel,
      })
    }

    const preparedIntents: PreparedExecutionIntent[] = []
    for (const lookup of recoveryLookups) {
      const intent = yield* planExecutionIntent(
        {
          schemaVersion: intentPlanSchemaVersion,
          ...lookup.targetIntent,
          notionalLimitMicros: lookup.riskBinding.notionalLimitMicros,
          limitPriceMicros: lookup.riskBinding.limitPriceMicros,
          ...(lookup.riskBinding.protection === undefined ? {} : { protection: lookup.riskBinding.protection }),
          ...(document.replanGenerationHash === undefined
            ? {}
            : { replanGenerationHash: document.replanGenerationHash }),
          createdAt: document.createdAt,
        },
        { authority: documentAuthority },
      ).pipe(
        Effect.mapError((cause) =>
          mutationRunnerError({
            message: 'durable execution intent reconstruction failed',
            cause,
            failure: 'contract',
          }),
        ),
      )
      if (lookup.intentId !== intent.intentId) {
        return yield* mutationRunnerError({
          message: 'durable execution intent identity or order changed after decision binding',
          cause: undefined,
          failure: 'contract',
        })
      }
      if (lookup.stored !== undefined && !immutableIntentBindingMatches(lookup.stored.intent, intent)) {
        return yield* mutationRunnerError({
          message: 'stored execution intent changed from its durable decision binding',
          cause: undefined,
          failure: 'contract',
        })
      }
      preparedIntents.push({ ...lookup, intent })
    }

    return preparedIntents
  })

type PreparedExpiredEntryRecoveryStep =
  | {
      readonly _tag: 'Execute'
      readonly action: 'CANCEL'
      readonly intentId: string
      readonly observedAt: string
      readonly cancellationAdmission: ExpiredEntryCancellationAdmission
    }
  | Extract<
      PreparedMutationCycleStep,
      { readonly action: 'RECOVER_SUBMIT' | 'RECOVER_CANCEL' } | { readonly _tag: 'Wait' }
    >

const signalWindowRolloverExpiresAt = (document: ExecutionDecisionDocument): string | undefined => {
  const entryTarget = document.strategyDecision
  if (
    !isProtectedEntryTarget(entryTarget) ||
    (!isPaperXenonV60OrNewerProtocol(entryTarget.evidence.observation.protocol) &&
      !isJevProtocolV62OrNewer(entryTarget.evidence.observation.protocol))
  ) {
    return undefined
  }
  const rangeEndMs = Date.parse(String(entryTarget.evidence.observation.manifest['rangeEndAt']))
  if (!Number.isFinite(rangeEndMs)) return undefined
  return utcInstantFromEpochMillis(
    jevSignalDueAtMs(rangeEndMs + jevSignalIntervalMs, entryTarget.evidence.observation.protocol),
  )
}

const isV62EntryDocument = (document: ExecutionDecisionDocument): boolean => {
  const entryTarget = document.strategyDecision
  return isProtectedEntryTarget(entryTarget) && isJevProtocolV62OrNewer(entryTarget.evidence.observation.protocol)
}

export const effectiveEntryOrderExpiresAt = (
  document: ExecutionDecisionDocument,
  submissionCutoffAt: string,
  riskDecisionExpiresAt: string,
): string => {
  const base = executionSubmitExpiresAt(submissionCutoffAt, riskDecisionExpiresAt)
  const rolloverAt = signalWindowRolloverExpiresAt(document)
  if (isV62EntryDocument(document)) {
    return computeV62PreSubmitApprovalExpiresAt({
      evaluatedAt: document.createdAt,
      quoteExpiresAt: base,
      submissionCutoffAt,
      ...(rolloverAt === undefined ? {} : { rolloverAt }),
    })
  }
  return rolloverAt !== undefined && rolloverAt < base ? rolloverAt : base
}

export type V62RestingSubmitAnchor =
  | string
  | {
      readonly latestSubmit?: Pick<MutationEvent, 'eventType' | 'occurredAt'>
      readonly firstTransmitAt?: string
    }

const resolveV62RestingAnchorAt = (
  document: ExecutionDecisionDocument,
  submitAnchor?: V62RestingSubmitAnchor,
): string | undefined => {
  if (submitAnchor === undefined) return undefined
  if (typeof submitAnchor === 'string') return submitAnchor
  const { latestSubmit, firstTransmitAt } = submitAnchor
  if (latestSubmit?.eventType === MutationEventType.RecoveryFound) {
    // A late RecoveryFound timestamp must never extend the broker resting clock; anchor to the
    // earlier of firstTransmitAt or document.createdAt (strictly <= original SubmitStarted).
    return firstTransmitAt ?? document.createdAt
  }
  if (firstTransmitAt !== undefined && latestSubmit !== undefined) {
    return compareIntradayInstants(firstTransmitAt, latestSubmit.occurredAt) <= 0
      ? firstTransmitAt
      : latestSubmit.occurredAt
  }
  return firstTransmitAt ?? latestSubmit?.occurredAt
}

/**
 * Post-acceptance broker resting TTL:
 * - Under `v61` and earlier: identical to `effectiveEntryOrderExpiresAt`.
 * - Under `v62`: decoupled from the `10s` pre-submit quote approval TTL so accepted
 *   resting broker orders live `15–20s` (default `18s`, capped by cutoff and window rollover),
 *   anchored to the earlier of `SubmitAccepted`/`firstTransmitAt` (never extended by late `RecoveryFound`).
 */
export const effectiveRestingEntryOrderExpiresAt = (
  document: ExecutionDecisionDocument,
  submissionCutoffAt: string,
  riskDecisionExpiresAt: string,
  submitAnchor?: V62RestingSubmitAnchor,
  restingTtlMs?: number,
): string => {
  const acceptedAt = resolveV62RestingAnchorAt(document, submitAnchor)
  if (!isV62EntryDocument(document) || acceptedAt === undefined) {
    return effectiveEntryOrderExpiresAt(document, submissionCutoffAt, riskDecisionExpiresAt)
  }
  const rolloverAt = signalWindowRolloverExpiresAt(document)
  return deriveV62BrokerRestingExpiry({
    acceptedAt,
    submissionCutoffAt,
    ...(rolloverAt === undefined ? {} : { rolloverAt }),
    ...(restingTtlMs === undefined ? {} : { restingTtlMs }),
  })
}

const earlierInstant = (left: string, right: string): string =>
  compareIntradayInstants(left, right) <= 0 ? left : right

export interface PartialFillObservationTracker {
  readonly observeFirstPartialFill: (orderKey: string, observedAt: string) => string
  readonly clear: (orderKey: string) => void
}

export const defaultPartialFillObservationTrackerMaxEntries = 1_024

export const makePartialFillObservationTracker = (
  maxEntries = defaultPartialFillObservationTrackerMaxEntries,
): PartialFillObservationTracker => {
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
    throw new RangeError(
      `PartialFillObservationTracker requires a positive integer maxEntries, received ${String(maxEntries)}`,
    )
  }
  const anchors = new Map<string, string>()
  return {
    observeFirstPartialFill: (orderKey, observedAt) => {
      const existing = anchors.get(orderKey)
      if (existing !== undefined) {
        const earliest = earlierInstant(existing, observedAt)
        if (earliest !== existing) anchors.set(orderKey, earliest)
        return earliest
      }
      if (anchors.size >= maxEntries) {
        const oldestKey = anchors.keys().next().value
        if (oldestKey !== undefined) anchors.delete(oldestKey)
      }
      anchors.set(orderKey, observedAt)
      return observedAt
    },
    clear: (orderKey) => {
      anchors.delete(orderKey)
    },
  }
}

export const PartialFillObservationAnchors = Context.Reference<PartialFillObservationTracker | undefined>(
  '@proompteng/bayn/observe-composition/PartialFillObservationAnchors',
  { defaultValue: () => undefined },
)

/**
 * Under `v62`, a partially filled entry order waits `3–5s` (default `4s`, capped by resting expiry)
 * for residual shares to complete before canceling instead of triggering immediate full-basket cancel
 * on a 1-share fill. Under `v61` and earlier, returns `undefined` (immediate cancel preserved).
 *
 * The grace window is always anchored to the earliest observed partial fill (from `sessionFills`
 * or the retained first-partial-fill observation timestamp), never to order submission time.
 */
export const partialFillCancelDueAtForEntry = (input: {
  readonly document: ExecutionDecisionDocument
  readonly brokerOrderId: string
  readonly symbol: string
  readonly orderObservedAt: string
  readonly firstPartialFillObservedAt?: string
  readonly sessionFills?: readonly {
    readonly brokerOrderId: string
    readonly symbol: string
    readonly occurredAt: string
  }[]
  readonly restingExpiresAt: string
  readonly graceMs?: number
}): string | undefined => {
  if (!isV62EntryDocument(input.document)) return undefined
  let earliestFillAt: string | undefined
  if (input.sessionFills !== undefined) {
    for (const fill of input.sessionFills) {
      if (fill.brokerOrderId !== input.brokerOrderId) continue
      earliestFillAt = earliestFillAt === undefined ? fill.occurredAt : earlierInstant(earliestFillAt, fill.occurredAt)
    }
  }
  const anchorObservedAt =
    earliestFillAt !== undefined
      ? input.firstPartialFillObservedAt !== undefined
        ? earlierInstant(earliestFillAt, input.firstPartialFillObservedAt)
        : earliestFillAt
      : input.firstPartialFillObservedAt !== undefined
        ? earlierInstant(input.firstPartialFillObservedAt, input.orderObservedAt)
        : input.orderObservedAt
  return computeV62PartialFillCancelDueAt({
    anchorObservedAt,
    restingExpiresAt: input.restingExpiresAt,
    ...(input.graceMs === undefined ? {} : { graceMs: input.graceMs }),
  })
}

export const prepareExpiredEntryCancellation = (
  input: MutationIntentInput,
  cycle: AutonomousCycle,
  document: ExecutionDecisionDocument,
  observedAt: string,
  maximumBrokerStateAgeMs: number,
  authorityVersion: number,
  options?: {
    readonly skipOrderIds?: ReadonlySet<string>
    readonly onConfirmedTerminal?: (orderKey: string) => void
  },
): Effect.Effect<
  PreparedExpiredEntryRecoveryStep | undefined,
  CycleRunnerError,
  BrokerRead | IntentStore | MutationStore
> =>
  Effect.gen(function* () {
    yield* Effect.fromResult(validateBoundMutationDocument(input, cycle, document))
    if (
      input.mutationPhase === 'CLOSE' ||
      document.riskBlock !== undefined ||
      document.targetPlan.status !== TargetPlanStatus.Planned
    )
      return undefined
    // A superseded generation still needs ordinary lookup recovery and provenance terminalization.
    if (input.authorityGenerationHash !== document.bindings.authorityGenerationHash) return undefined
    const cutoff = yield* Effect.fromResult(boundExecutionSubmissionCutoff(input, cycle, document))
    const preparedIntents = yield* readPreparedExecutionIntents(document)
    let backoffWait: PreparedExpiredEntryRecoveryStep | undefined
    let lookupUnavailable = false
    for (const prepared of preparedIntents) {
      const stored = prepared.stored
      if (
        stored === undefined ||
        (stored.intent.side !== OrderSide.Buy && stored.intent.protection?._tag !== 'EquityShortBracket') ||
        stored.intent.state === IntentState.Terminal ||
        compareIntradayInstants(
          observedAt,
          effectiveRestingEntryOrderExpiresAt(
            document,
            cutoff,
            prepared.riskBinding.evaluation.decision.expiresAt,
            prepared.latestSubmit === undefined ? undefined : { latestSubmit: prepared.latestSubmit },
          ),
        ) < 0
      )
        continue
      const commit = yield* Effect.fromResult(
        validateCommitIdentity(prepared.intent, prepared.riskBinding.evaluation.decision),
      ).pipe(
        Effect.mapError((cause) =>
          mutationRunnerError({ message: 'expired entry risk binding is invalid', cause, failure: 'contract' }),
        ),
      )
      yield* Effect.fromResult(classifyExistingCommit([stored], commit)).pipe(
        Effect.mapError((cause) =>
          mutationRunnerError({
            message: 'expired entry changed from its committed risk decision',
            cause,
            failure: 'contract',
          }),
        ),
      )
      const recovery = yield* Effect.fromResult(
        decidePreparedMutationRecovery(stored.intent, prepared.latestSubmit, prepared.latestCancel),
      ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
      if (recovery._tag === 'NoRecovery') continue
      if (!mutationRecoveryIsDue(recovery.event, observedAt)) {
        backoffWait ??= { _tag: 'Wait', observedAt, waitReason: 'MUTATION_RECOVERY_BACKOFF' }
        continue
      }
      const action: 'RECOVER_CANCEL' | 'RECOVER_SUBMIT' =
        recovery._tag === 'Recover' && recovery.operation === MutationOperation.Cancel
          ? 'RECOVER_CANCEL'
          : 'RECOVER_SUBMIT'
      if (recovery._tag === 'ObservePending') {
        const orderKey =
          recovery.event.brokerOrderId === undefined
            ? undefined
            : `${stored.intent.intentId}:${recovery.event.brokerOrderId}`
        if (orderKey !== undefined && options?.skipOrderIds?.has(orderKey) === true) continue
        yield* Effect.fromResult(validateRecovery(stored.intent, recovery.event, undefined)).pipe(
          Effect.mapError((cause) =>
            mutationRunnerError({
              message: 'expired entry submission identity is invalid',
              cause,
              failure: 'contract',
            }),
          ),
        )
        // This isolated lookup verifies the parent and complete immutable order terms without rebuilding
        // unrelated account history. Uncertain observations cannot authorize a fresh cancellation.
        const broker = yield* BrokerRead
        const lookup = yield* broker.orderByClientId(stored.intent.clientOrderId).pipe(Effect.result)
        // This optional containment lookup cannot prevent ordinary full reconciliation and recovery
        // from handling a missing order or an independently unavailable lookup endpoint, nor block
        // inspecting independent sibling legs in the same cycle.
        if (Result.isFailure(lookup)) {
          lookupUnavailable = true
          continue
        }
        const order = lookup.success
        const checkedAt = Date.parse(yield* currentUtcInstant)
        const orderAt = Date.parse(order.value.observedAt)
        const evidenceAt = Date.parse(order.evidence.observedAt)
        if (
          !Number.isFinite(orderAt) ||
          !Number.isFinite(evidenceAt) ||
          orderAt > checkedAt ||
          evidenceAt > checkedAt ||
          checkedAt - Math.min(orderAt, evidenceAt) >= maximumBrokerStateAgeMs
        ) {
          lookupUnavailable = true
          continue
        }
        const found = decideRecoverySuccess(stored.intent, MutationOperation.Submit, recovery.event, order, undefined)
        if (
          orderKey !== undefined &&
          found._tag === 'RecoveryFound' &&
          found.terminalOutcome !== undefined &&
          order.value.brokerOrderId === recovery.event.brokerOrderId &&
          ((found.terminalOutcome === TerminalOutcome.Filled &&
            order.value.quantityAtoms !== undefined &&
            order.value.filledQuantityAtoms === order.value.quantityAtoms) ||
            order.value.filledQuantityAtoms === '0')
        ) {
          options?.onConfirmedTerminal?.(orderKey)
        }
        // Canceling a native bracket can cancel its remaining exit legs. Only an observed unfilled
        // entry with wholly held exits belongs to this isolated path. Any inventory or activated
        // protection requires the ordinary complete reconciliation and protection lifecycle.
        if (
          order.value.filledQuantityAtoms !== '0' ||
          (order.value.legs ?? []).some(
            (leg) => leg.filledQuantityAtoms !== '0' || !isAlpacaHeldOrderStatus(leg.status),
          )
        )
          continue
        if (
          found._tag === 'RecoveryFound' &&
          found.terminalOutcome === undefined &&
          order.value.parentBrokerOrderId === undefined
        )
          return {
            _tag: 'Execute',
            action: 'CANCEL',
            intentId: prepared.intent.intentId,
            observedAt,
            cancellationAdmission: {
              accountId: stored.intent.accountId,
              authorityGenerationHash: input.authorityGenerationHash,
              authorityVersion,
              intentId: stored.intent.intentId,
              clientOrderId: stored.intent.clientOrderId,
              brokerOrderId: order.value.brokerOrderId,
              observedAt: utcInstantFromEpochMillis(Math.min(orderAt, evidenceAt)),
              validUntil: utcInstantFromEpochMillis(Math.min(orderAt, evidenceAt) + maximumBrokerStateAgeMs),
            },
          }
      }
      return {
        _tag: 'Execute',
        action,
        intentId: prepared.intent.intentId,
        observedAt,
      }
    }
    return lookupUnavailable ? undefined : backoffWait
  })

export const prepareMutationIntent = <R, E, I extends MutationIntentInput, P extends MutationPreparation>(
  input: I,
  preparation: P,
  policy: Policy,
  cycle: AutonomousCycle,
  document: ExecutionDecisionDocument,
  reconcile: Effect.Effect<ReconciliationPassResult, E, R>,
  allowSubmit: boolean,
  drainOpenOrders: boolean,
  dependencies: MutationPreparationDependencies<R, E, I, P>,
  allowCancel = true,
  confirmedReconciledTerminalIntentIds?: ReadonlyMap<string, string>,
): Effect.Effect<PreparedMutationCycleStep, CycleRunnerError, R | IntentStore | MutationStore> =>
  Effect.gen(function* () {
    yield* Effect.fromResult(validateBoundMutationDocument(input, cycle, document))
    const submissionCutoffAt = yield* Effect.fromResult(boundExecutionSubmissionCutoff(input, cycle, document))
    const generationIsSuperseded = input.authorityGenerationHash !== document.bindings.authorityGenerationHash
    if (document.riskBlock !== undefined) {
      return {
        _tag: 'Block',
        reason: CycleTerminalReason.Risk,
        observedAt: yield* dependencies.now,
      }
    }
    if (document.targetPlan.status !== TargetPlanStatus.Planned) return { _tag: 'RunCycle' }

    const intentStore = yield* IntentStore
    const mutationStore = yield* MutationStore
    const partialFillTracker = yield* PartialFillObservationAnchors
    const preparedIntents = yield* readPreparedExecutionIntents(document)

    const recoveryObservedAt = yield* dependencies.now
    let dueRecovery: { readonly intentId: string; readonly action: 'RECOVER_SUBMIT' | 'RECOVER_CANCEL' } | undefined
    let hasBackoffRecovery = false
    let duePendingRecovery: { readonly intentId: string; readonly event: MutationEvent } | undefined
    let hasBackoffPendingRecovery = false
    for (const prepared of preparedIntents) {
      const existing = prepared.stored
      if (existing === undefined) continue
      const recovery = yield* Effect.fromResult(
        decidePreparedMutationRecovery(existing.intent, prepared.latestSubmit, prepared.latestCancel),
      ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
      if (recovery._tag === 'Recover') {
        if (mutationRecoveryIsDue(recovery.event, recoveryObservedAt)) {
          dueRecovery ??= {
            intentId: prepared.intent.intentId,
            action: recovery.operation === MutationOperation.Submit ? 'RECOVER_SUBMIT' : 'RECOVER_CANCEL',
          }
        } else {
          hasBackoffRecovery = true
        }
        continue
      }
      if (recovery._tag === 'ObservePending') {
        if (mutationRecoveryIsDue(recovery.event, recoveryObservedAt)) {
          duePendingRecovery ??= { intentId: prepared.intent.intentId, event: recovery.event }
        } else {
          hasBackoffPendingRecovery = true
        }
      }
    }

    if (dueRecovery !== undefined) {
      return {
        _tag: 'Execute',
        action: dueRecovery.action,
        intentId: dueRecovery.intentId,
        observedAt: recoveryObservedAt,
      }
    }
    if (hasBackoffRecovery) {
      return { _tag: 'Wait', observedAt: recoveryObservedAt, waitReason: 'MUTATION_RECOVERY_BACKOFF' }
    }

    const resolvePendingRecoveryOnGate = (): PreparedMutationCycleStep | undefined => {
      if (duePendingRecovery !== undefined) {
        return {
          _tag: 'Execute',
          action: 'RECOVER_SUBMIT',
          intentId: duePendingRecovery.intentId,
          observedAt: recoveryObservedAt,
        }
      }
      if (hasBackoffPendingRecovery) {
        return { _tag: 'Wait', observedAt: recoveryObservedAt, waitReason: 'MUTATION_RECOVERY_BACKOFF' }
      }
      return undefined
    }

    if (!drainOpenOrders && generationIsSuperseded) {
      const pendingStep = resolvePendingRecoveryOnGate()
      if (pendingStep !== undefined) return pendingStep
      return {
        _tag: 'Block',
        reason: CycleTerminalReason.ProvenanceMismatch,
        observedAt: recoveryObservedAt,
      }
    }

    const policyValidation = validateCurrentMutationPolicy(policy, document)
    if (!drainOpenOrders && Result.isFailure(policyValidation)) {
      const pendingStep = resolvePendingRecoveryOnGate()
      if (pendingStep !== undefined) return pendingStep
      return yield* policyValidation.failure
    }

    if (preparedIntents.some(({ stored }) => stored?.intent.state === IntentState.Planned)) {
      const pendingStep = resolvePendingRecoveryOnGate()
      if (pendingStep !== undefined) return pendingStep
      return yield* mutationRunnerError({
        message: 'durable planned execution intent violates atomic approval persistence',
        cause: undefined,
        failure: 'contract',
      })
    }
    const uncommittedIntents = preparedIntents.filter((prepared) => prepared.stored === undefined)
    if (!drainOpenOrders && uncommittedIntents.length > 0) {
      const pendingStep = resolvePendingRecoveryOnGate()
      if (pendingStep !== undefined) return pendingStep
      if (
        preparedIntents.some((prepared) => prepared.latestSubmit !== undefined || prepared.latestCancel !== undefined)
      ) {
        return yield* mutationRunnerError({
          message: 'broker mutation evidence exists before the complete immutable intent set was committed',
          cause: undefined,
          failure: 'contract',
        })
      }
      const commitObservedAt = yield* dependencies.now
      const intentSubmitExpiresAt = (riskDecisionExpiresAt: string) =>
        input.mutationPhase === 'CLOSE'
          ? executionSubmitExpiresAt(submissionCutoffAt, riskDecisionExpiresAt)
          : effectiveEntryOrderExpiresAt(document, submissionCutoffAt, riskDecisionExpiresAt)
      const commitExpiresAt = preparedIntents.reduce(
        (expiresAt, prepared) =>
          executionSubmitExpiresAt(
            expiresAt,
            intentSubmitExpiresAt(prepared.riskBinding.evaluation.decision.expiresAt),
          ),
        executionSubmitExpiresAt(document.expiresAt, submissionCutoffAt),
      )
      const expirationReason = expiredExecutionPlanTerminalReason(commitObservedAt, commitExpiresAt, submissionCutoffAt)
      if (expirationReason !== undefined && input.mutationPhase !== 'CLOSE') {
        // Only the first unfilled target can justify terminalization under the durable cycle guard.
        const firstUnfilled = preparedIntents.find(
          (prepared) =>
            prepared.stored?.intent.state !== IntentState.Terminal ||
            prepared.stored.intent.terminalOutcome !== TerminalOutcome.Filled,
        )
        if (
          firstUnfilled === undefined ||
          expiredExecutionPlanTerminalReason(
            commitObservedAt,
            intentSubmitExpiresAt(firstUnfilled.riskBinding.evaluation.decision.expiresAt),
            submissionCutoffAt,
          ) === undefined
        ) {
          return { _tag: 'Wait', observedAt: commitObservedAt, waitReason: 'intent-nonterminal' }
        }
        if (preparedIntents.some(({ intent }) => intent.side === OrderSide.Sell)) {
          const facts = yield* dependencies.readFacts({ input, preparation, policy, cycle, document, reconcile })
          if (
            document.bindings.snapshotContentHash !== facts.snapshot.contentHash ||
            document.bindings.snapshotFinalizedAt !== facts.snapshot.finalizedAt
          ) {
            return yield* mutationRunnerError({
              message: 'bound mutation cycle snapshot publication changed after planning',
              cause: undefined,
              failure: 'contract',
            })
          }
          if (entryCloseObligationIsUnresolved(preparedIntents, facts, policy)) {
            return { _tag: 'Wait', observedAt: facts.evaluatedAt, waitReason: 'intent-nonterminal' }
          }
          const latestExpirationReason = expiredExecutionPlanTerminalReason(
            facts.evaluatedAt,
            intentSubmitExpiresAt(firstUnfilled.riskBinding.evaluation.decision.expiresAt),
            submissionCutoffAt,
          )
          return latestExpirationReason === undefined
            ? { _tag: 'Wait', observedAt: facts.evaluatedAt, waitReason: 'intent-nonterminal' }
            : { _tag: 'Block', reason: latestExpirationReason, observedAt: facts.evaluatedAt }
        }
      }
      if (expirationReason !== undefined) {
        return {
          _tag: 'Block',
          reason: expirationReason,
          observedAt: commitObservedAt,
        }
      }
    }
    if (!allowSubmit && !drainOpenOrders && uncommittedIntents.length > 0) {
      return { _tag: 'Wait', observedAt: recoveryObservedAt, waitReason: 'SUBMISSION_NOT_ALLOWED' }
    }
    const profitTarget =
      document.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5' ? document.strategyDecision : undefined
    const profitHoldingDeadlineAt = yield* Effect.fromResult(jevProfitTargetHoldingDeadlineAt(profitTarget)).pipe(
      Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })),
    )
    if (allowSubmit) {
      const coverCeilings = yield* Effect.fromResult(
        jevProfitTargetLimitCeilings(profitTarget, document.createdAt, document.targetPlan.targets),
      ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
      const buyCeilings = { ...protectedEntryBuyPriceCeilings(document.strategyDecision), ...coverCeilings }
      const profitFloors = yield* Effect.fromResult(
        jevProfitTargetLimitFloors(profitTarget, document.createdAt, document.targetPlan.targets),
      ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
      for (const prepared of preparedIntents) {
        const requiresFreshSubmission =
          prepared.stored === undefined ||
          (prepared.stored.intent.state !== IntentState.Terminal && prepared.latestSubmit === undefined)
        if (!requiresFreshSubmission) continue
        yield* Effect.fromResult(
          validateCurrentMutationExecutionTerms(
            executionDecisionLimitSlippageBpsForSymbol(document, prepared.targetIntent.symbol),
            prepared.targetIntent,
            prepared.target,
            prepared.riskBinding,
            profitFloors[prepared.targetIntent.symbol] ??
              protectedEntrySellPriceFloors(document.strategyDecision)[prepared.targetIntent.symbol],
            buyCeilings[prepared.targetIntent.symbol],
          ),
        )
      }
    }

    if (input.mutationPhase === 'CLOSE' && intentStore.commitClosing === undefined) {
      return yield* mutationRunnerError({
        message: 'execution close intent store does not expose the close-only authority port',
        cause: undefined,
        failure: 'store',
      })
    }
    for (const prepared of drainOpenOrders ? [] : preparedIntents) {
      if (prepared.stored?.decision !== undefined) {
        const commit = yield* Effect.fromResult(
          validateCommitIdentity(prepared.intent, prepared.riskBinding.evaluation.decision),
        ).pipe(
          Effect.mapError((cause) =>
            mutationRunnerError({ message: 'durable execution intent identity is invalid', cause, failure: 'store' }),
          ),
        )
        const existing = yield* Effect.fromResult(classifyExistingCommit([prepared.stored], commit)).pipe(
          Effect.mapError((cause) =>
            mutationRunnerError({
              message: 'durable execution intent conflicts with its decision',
              cause,
              failure: 'store',
            }),
          ),
        )
        if (existing._tag === 'ExactReplay') continue
      }
      yield* (
        input.mutationPhase === 'CLOSE' && intentStore.commitClosing !== undefined
          ? intentStore.commitClosing(prepared.intent, prepared.riskBinding.evaluation.decision)
          : intentStore.commit(prepared.intent, prepared.riskBinding.evaluation.decision)
      ).pipe(
        Effect.mapError((cause) =>
          mutationRunnerError({ message: 'durable execution intent-set commit failed', cause, failure: 'store' }),
        ),
        withObservedStage('bayn.execution.intent.commit'),
      )
    }

    const facts = yield* dependencies
      .readFacts({ input, preparation, policy, cycle, document, reconcile })
      .pipe(withObservedStage('bayn.execution.intent.reconcile'))
    if (
      document.bindings.snapshotContentHash !== facts.snapshot.contentHash ||
      document.bindings.snapshotFinalizedAt !== facts.snapshot.finalizedAt
    ) {
      return yield* mutationRunnerError({
        message: 'bound mutation cycle snapshot publication changed after planning',
        cause: undefined,
        failure: 'contract',
      })
    }

    const mutationPhase = input.mutationPhase === 'CLOSE' ? 'CLOSE' : 'ENTRY'
    const entryHasTerminalUnsuccessfulIntent =
      mutationPhase === 'ENTRY' &&
      preparedIntents.some((prepared) => {
        const intent = prepared.stored?.intent
        return (
          intent?.state === IntentState.Terminal &&
          decideExecutionIntentTerminalDisposition({
            phase: mutationPhase,
            intent,
            ...(prepared.latestSubmit?.brokerOrderId === undefined
              ? {}
              : { acceptedBrokerOrderId: prepared.latestSubmit.brokerOrderId }),
            orders: facts.reconciliation.brokerState.orders,
          }) === 'UNSUCCESSFUL'
        )
      })
    const entryHasPartialFillLimit =
      mutationPhase === 'ENTRY' &&
      preparedIntents.some((prepared) => {
        const intent = prepared.stored?.intent
        return (
          intent?.state === IntentState.Terminal &&
          decideExecutionIntentTerminalDisposition({
            phase: mutationPhase,
            intent,
            ...(prepared.latestSubmit?.brokerOrderId === undefined
              ? {}
              : { acceptedBrokerOrderId: prepared.latestSubmit.brokerOrderId }),
            orders: facts.reconciliation.brokerState.orders,
          }) === 'PARTIAL_FILL_LIMIT'
        )
      })

    const terminalEvidence: ExecutionCycleIntentTerminalEvidence[] = []
    let pendingIntentFound = false
    let earliestEntryExpiryDueAt: string | undefined
    let predecessorsFilled = true
    let unsuccessfulIntentFound = entryHasTerminalUnsuccessfulIntent
    let hasNonExemptUnsuccessfulIntent = false
    let exemptUnsuccessfulIntentCount = 0
    let deferredExpiration:
      | {
          readonly reason: CycleTerminalReason.MissedSubmission | CycleTerminalReason.Risk
          readonly observedAt: string
        }
      | undefined
    const preparedIntentsToInspect = drainOpenOrders
      ? preparedIntents.filter((prepared) => prepared.stored !== undefined)
      : preparedIntents
    const hasFilledIntent = executionCycleHasFilledIntent({
      intents: preparedIntentsToInspect.flatMap((prepared) =>
        prepared.stored === undefined ? [] : [prepared.stored.intent],
      ),
      orders: facts.reconciliation.brokerState.orders,
    })
    const scopedSymbols = new Set(document.targetPlan.targets.map((target) => target.symbol))
    const scopedPositions =
      scopedSymbols.size > 0
        ? facts.reconciliation.brokerState.positions.filter((position) => scopedSymbols.has(position.symbol))
        : facts.reconciliation.brokerState.positions
    const hasOpenPosition = countOpenPositions(scopedPositions) > 0
    const hasSubmittedBrokerExposure = preparedIntents.some((prepared) => {
      const submit = prepared.latestSubmit
      if (submit === undefined) return false
      return !(submit.eventType === MutationEventType.SubmitDenied && isPreTransmitExpiryDenial(submit.denialReason))
    })
    const hasZeroBrokerExposure =
      mutationPhase === 'ENTRY' && !hasFilledIntent && !hasOpenPosition && !hasSubmittedBrokerExposure
    const symbolHasOpenPosition = (symbol: string) =>
      facts.reconciliation.brokerState.positions.some(
        (position) => position.symbol === symbol && BigInt(position.quantityAtoms) !== 0n,
      )
    for (const prepared of preparedIntentsToInspect) {
      const stored = yield* intentStore.read(prepared.intent.intentId).pipe(
        Effect.mapError((cause) =>
          mutationRunnerError({ message: 'committed execution intent readback failed', cause, failure: 'store' }),
        ),
        withObservedStage('bayn.execution.intent.read'),
      )
      const record = Option.getOrUndefined(stored)
      if (record === undefined) {
        return yield* mutationRunnerError({
          message: 'committed execution intent disappeared before execution selection',
          cause: undefined,
          failure: 'contract',
        })
      }
      const latest = yield* mutationStore.latest(prepared.intent.intentId, MutationOperation.Submit).pipe(
        Effect.mapError((cause) =>
          mutationRunnerError({ message: 'durable submit state refresh failed', cause, failure: 'store' }),
        ),
        withObservedStage('bayn.execution.mutation.latest'),
      )
      const decision = yield* Effect.fromResult(decidePreparedMutationIntent(record.intent, latest)).pipe(
        Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })),
      )
      switch (decision._tag) {
        case 'SkipTerminal': {
          if (latest?.brokerOrderId !== undefined) {
            partialFillTracker?.clear(`${record.intent.intentId}:${latest.brokerOrderId}`)
          }
          const disposition = decideExecutionIntentTerminalDisposition({
            phase: mutationPhase,
            intent: record.intent,
            ...(latest?.brokerOrderId === undefined ? {} : { acceptedBrokerOrderId: latest.brokerOrderId }),
            orders: facts.reconciliation.brokerState.orders,
          })
          const confirmedBrokerOrderId = confirmedReconciledTerminalIntentIds?.get(prepared.intent.intentId)
          const reconciledAt = facts.reconciliation.brokerState.reconciliation.reconciledAt
          const matchingOrders =
            confirmedBrokerOrderId === undefined
              ? []
              : facts.reconciliation.brokerState.orders.filter(
                  (order) =>
                    order.brokerOrderId === confirmedBrokerOrderId &&
                    order.clientOrderId === record.intent.clientOrderId,
                )
          const matchedOrder = matchingOrders.length === 1 ? matchingOrders[0] : undefined
          const reconciledTerminalRecoveryConfirmed =
            disposition === 'FILLED' &&
            record.intent.state === IntentState.Terminal &&
            record.intent.terminalOutcome === TerminalOutcome.Filled &&
            latest !== undefined &&
            latest.operation === MutationOperation.Submit &&
            latest.eventType === MutationEventType.RecoveryFound &&
            confirmedBrokerOrderId !== undefined &&
            latest.brokerOrderId === confirmedBrokerOrderId &&
            facts.reconciliation.brokerState.reconciliation.status === ReconciliationStatus.Exact &&
            facts.reconciliation.report.reconciliation.status === ReconciliationStatus.Exact &&
            facts.reconciliation.report.metrics.accountingExact &&
            facts.reconciliation.brokerState.unknownOrderCount === 0 &&
            facts.reconciliation.riskContext.unknownMutationCount === 0 &&
            matchedOrder !== undefined &&
            matchedOrder.status === OrderStatus.Filled &&
            matchedOrder.quantityAtoms !== undefined &&
            matchedOrder.filledQuantityAtoms === matchedOrder.quantityAtoms &&
            matchedOrder.observedAt <= reconciledAt
          terminalEvidence.push({
            state: record.intent.state,
            ...(record.intent.terminalOutcome === undefined ? {} : { terminalOutcome: record.intent.terminalOutcome }),
            updatedAt: record.updatedAt,
            ...(latest === undefined ? {} : { latestMutationAt: latest.occurredAt }),
            terminalDisposition: disposition,
            ...(reconciledTerminalRecoveryConfirmed && matchedOrder !== undefined
              ? {
                  reconciledTerminalRecoveryConfirmed: true,
                  reconciledEvidenceAt: matchedOrder.observedAt,
                }
              : {}),
          })
          if (disposition !== 'FILLED') predecessorsFilled = false
          if (disposition === 'UNSUCCESSFUL') {
            if (!drainOpenOrders) {
              unsuccessfulIntentFound = true
              const zeroExposurePreTransmitExpiry =
                hasZeroBrokerExposure &&
                latest?.operation === MutationOperation.Submit &&
                latest.eventType === MutationEventType.SubmitDenied &&
                isPreTransmitExpiryDenial(latest.denialReason)
              if (zeroExposurePreTransmitExpiry) {
                exemptUnsuccessfulIntentCount += 1
              } else {
                hasNonExemptUnsuccessfulIntent = true
                yield* dependencies.restrictAuthority(
                  executionCycleRestrictionSubject,
                  `bound cycle ${cycle.identity.cycleId}: intent ${prepared.intent.intentId} ended ${record.intent.terminalOutcome ?? 'without outcome'}`,
                )
              }
            }
            continue
          }
          break
        }
        case 'Pending': {
          predecessorsFilled = false
          const observation = yield* Effect.fromResult(
            decidePendingMutationObservation(decision.order, facts.reconciliation.brokerState.orders),
          ).pipe(
            Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })),
          )
          if (observation._tag === 'StableOpen') {
            const partialFillObserved =
              symbolHasOpenPosition(record.intent.symbol) || BigInt(observation.order.filledQuantityAtoms) > 0n
            const entryBasketFailed =
              entryHasTerminalUnsuccessfulIntent || (mutationPhase === 'ENTRY' && unsuccessfulIntentFound)
            const entryExpiresAt = effectiveRestingEntryOrderExpiresAt(
              document,
              submissionCutoffAt,
              prepared.riskBinding.evaluation.decision.expiresAt,
              latest === undefined ? undefined : { latestSubmit: latest },
            )
            const orderKey = `${record.intent.intentId}:${observation.order.brokerOrderId}`
            const partialFillCancelDueAt =
              mutationPhase === 'ENTRY' && partialFillObserved && isV62EntryDocument(document)
                ? (() => {
                    const partialFillObservedAt =
                      BigInt(observation.order.filledQuantityAtoms) > 0n
                        ? observation.order.observedAt
                        : (facts.reconciliation.brokerState.positions.find(
                            (position) =>
                              position.symbol === record.intent.symbol && BigInt(position.quantityAtoms) !== 0n,
                          )?.observedAt ?? facts.evaluatedAt)
                    let earliestSessionFillAt: string | undefined
                    if (facts.reconciliation.sessionFills !== undefined) {
                      for (const fill of facts.reconciliation.sessionFills) {
                        if (fill.brokerOrderId !== observation.order.brokerOrderId) continue
                        earliestSessionFillAt =
                          earliestSessionFillAt === undefined
                            ? fill.occurredAt
                            : earlierInstant(earliestSessionFillAt, fill.occurredAt)
                      }
                    }
                    const candidateAnchorAt = earliestSessionFillAt ?? partialFillObservedAt
                    const firstPartialFillObservedAt =
                      partialFillTracker === undefined
                        ? candidateAnchorAt
                        : partialFillTracker.observeFirstPartialFill(orderKey, candidateAnchorAt)
                    return partialFillCancelDueAtForEntry({
                      document,
                      brokerOrderId: observation.order.brokerOrderId,
                      symbol: record.intent.symbol,
                      orderObservedAt: partialFillObservedAt,
                      firstPartialFillObservedAt,
                      ...(facts.reconciliation.sessionFills === undefined
                        ? {}
                        : { sessionFills: facts.reconciliation.sessionFills }),
                      restingExpiresAt: entryExpiresAt,
                    })
                  })()
                : undefined
            const partialFillCancelDue =
              partialFillObserved &&
              (partialFillCancelDueAt === undefined ||
                compareIntradayInstants(facts.evaluatedAt, partialFillCancelDueAt) >= 0)
            const submitExpiresAt = executionSubmitExpiresAt(
              submissionCutoffAt,
              prepared.riskBinding.evaluation.decision.expiresAt,
            )
            const cancelDueAt =
              workingCloseOrderCancelDueAt({
                intent: record.intent,
                mutationPhase,
                submitExpiresAt,
                ...(profitHoldingDeadlineAt === undefined ? {} : { profitHoldingDeadlineAt }),
              }) ?? submitExpiresAt
            const immediateCancel =
              allowCancel &&
              (drainOpenOrders ||
                (profitHoldingDeadlineAt !== undefined &&
                  compareIntradayInstants(facts.evaluatedAt, profitHoldingDeadlineAt) >= 0) ||
                entryBasketFailed ||
                entryHasPartialFillLimit ||
                (mutationPhase === 'ENTRY' &&
                  (record.intent.side === OrderSide.Buy || record.intent.protection?._tag === 'EquityShortBracket') &&
                  partialFillCancelDue) ||
                (mutationPhase === 'ENTRY'
                  ? compareIntradayInstants(facts.evaluatedAt, entryExpiresAt) >= 0
                  : allowSubmit && compareIntradayInstants(facts.evaluatedAt, cancelDueAt) >= 0))
            if (immediateCancel) {
              if (partialFillObserved) partialFillTracker?.clear(orderKey)
              return {
                _tag: 'Execute',
                action: 'CANCEL',
                intentId: prepared.intent.intentId,
                observedAt: facts.evaluatedAt,
              }
            }
            // An unfilled entry must not remain available for a later rebound after a fresh
            // quote reaches its original stop or already-fulfilled target. Only the existing
            // mutation owner cancels; terminal reconciliation still owns every fill race.
            const entryTarget = document.strategyDecision
            const state = facts.reconciliation.brokerState
            if (
              allowCancel &&
              mutationPhase === 'ENTRY' &&
              isProtectedEntryTarget(entryTarget) &&
              entryTarget.selectedSymbols.includes(record.intent.symbol) &&
              !partialFillObserved &&
              input.intradayMarketData !== undefined &&
              document.executionSession !== undefined &&
              state.account.accountId === input.accountId &&
              state.reconciliation.status === ReconciliationStatus.Exact &&
              facts.reconciliation.report.reconciliation.status === ReconciliationStatus.Exact &&
              facts.reconciliation.report.metrics.accountingExact &&
              (latest === undefined || state.reconciliation.reconciledAt >= latest.occurredAt) &&
              state.unknownOrderCount === 0 &&
              facts.reconciliation.riskContext.unknownMutationCount === 0
            ) {
              const observedAt = yield* dependencies.now
              const brokerTimes = [
                state.account.observedAt,
                state.positionsObservedAt,
                state.ordersObservedAt,
                state.reconciliation.reconciledAt,
                facts.reconciliation.report.reconciliation.reconciledAt,
              ]
              const freshUntil = Math.min(
                jevBrokerEvidenceFreshUntilMs(state),
                ...brokerTimes.map((at) => Date.parse(at) + policy.maxBrokerStateAgeMs),
              )
              const expiresAt = entryExpiresAt
              if (observedAt >= expiresAt)
                return { _tag: 'Execute', action: 'CANCEL', intentId: prepared.intent.intentId, observedAt }
              const budgetMs = Math.max(
                0,
                Math.min(
                  entryTarget.evidence.observation.protocol.maximumQuoteAgeMs,
                  Date.parse(expiresAt) - Date.parse(observedAt),
                  freshUntil - Date.parse(observedAt) - 1,
                ),
              )
              if (budgetMs > 0 && brokerTimes.every((at) => at <= observedAt)) {
                const marketData = input.intradayMarketData
                const calendar = document.executionSession.calendar
                const invalidated = yield* Effect.gen(function* () {
                  const query = yield* Effect.fromResult(
                    jevPricingQuery(
                      cycle,
                      entryTarget.evidence.observation.protocol,
                      calendar,
                      observedAt,
                      [record.intent.symbol],
                      IntradaySnapshotPurpose.Liquidation,
                    ),
                  )
                  const pricing = yield* loadIntradaySnapshot(marketData, query)
                  const rows = yield* Effect.fromResult(persistIntradayRecordRows(pricing))
                  const checkedAt = yield* dependencies.now
                  if (Date.parse(checkedAt) >= freshUntil) return undefined
                  const crossed = yield* Effect.fromResult(
                    jevPendingEntryBoundaryCrossed(entryTarget, record.intent.symbol, observedAt, checkedAt, {
                      manifest: pricing.manifest,
                      rows,
                    }),
                  )
                  return crossed ? checkedAt : undefined
                }).pipe(
                  Effect.catchTags({
                    JevAwaitingEvidence: () => Effect.void,
                    OperationalError: (cause) =>
                      isIntradaySnapshotPending(cause.cause) || cause.retryable ? Effect.void : Effect.fail(cause),
                  }),
                  Effect.timeoutOption(Duration.millis(budgetMs)),
                  Effect.mapError((cause) =>
                    mutationRunnerError({
                      message: 'Pending entry boundary evidence could not be verified',
                      cause,
                      failure: 'market-data',
                    }),
                  ),
                )
                const checkedAt = yield* dependencies.now
                if (checkedAt >= expiresAt)
                  return {
                    _tag: 'Execute',
                    action: 'CANCEL',
                    intentId: prepared.intent.intentId,
                    observedAt: checkedAt,
                  }
                if (Option.isSome(invalidated) && invalidated.value !== undefined)
                  return {
                    _tag: 'Execute',
                    action: 'CANCEL',
                    intentId: prepared.intent.intentId,
                    observedAt: invalidated.value,
                  }
              }
            }
            // A resting funded profit limit must release the outstanding order when its
            // entry-bound stop crosses, including recovery where new submissions are forbidden.
            // Cancellation is the only action here; terminal reconciliation still precedes any replan.
            if (
              allowCancel &&
              mutationPhase === 'CLOSE' &&
              profitTarget !== undefined &&
              profitHoldingDeadlineAt !== undefined &&
              profitTarget.symbols[0] === record.intent.symbol &&
              input.intradayMarketData !== undefined &&
              document.executionSession !== undefined &&
              state.account.accountId === input.accountId &&
              state.reconciliation.status === ReconciliationStatus.Exact &&
              facts.reconciliation.report.metrics.accountingExact &&
              (latest === undefined || state.reconciliation.reconciledAt >= latest.occurredAt) &&
              state.unknownOrderCount === 0 &&
              facts.reconciliation.riskContext.unknownMutationCount === 0 &&
              state.positions.some(
                (position) =>
                  position.symbol === record.intent.symbol &&
                  (record.intent.side === OrderSide.Buy
                    ? BigInt(position.quantityAtoms) < 0n
                    : BigInt(position.quantityAtoms) > 0n),
              )
            ) {
              const observedAt = yield* dependencies.now
              if (observedAt >= profitHoldingDeadlineAt) {
                return {
                  _tag: 'Execute',
                  action: 'CANCEL',
                  intentId: prepared.intent.intentId,
                  observedAt,
                }
              }
              const freshUntil = jevBrokerEvidenceFreshUntilMs(state)
              const budgetMs = Math.max(
                0,
                Math.min(
                  profitTarget.evidence.protocol.maximumQuoteAgeMs,
                  Date.parse(profitHoldingDeadlineAt) - Date.parse(observedAt),
                  freshUntil - Date.parse(observedAt) - 1,
                ),
              )
              if (
                budgetMs > 0 &&
                [
                  state.account.observedAt,
                  state.positionsObservedAt,
                  state.ordersObservedAt,
                  state.reconciliation.reconciledAt,
                ].every((at) => at <= observedAt)
              ) {
                const marketData = input.intradayMarketData
                const calendar = document.executionSession.calendar
                const stop = yield* Effect.gen(function* () {
                  const query = yield* Effect.fromResult(
                    jevPricingQuery(
                      cycle,
                      profitTarget.evidence.protocol,
                      calendar,
                      observedAt,
                      [record.intent.symbol],
                      IntradaySnapshotPurpose.Liquidation,
                    ),
                  )
                  const pricing = yield* loadIntradaySnapshot(marketData, query)
                  const rows = yield* Effect.fromResult(persistIntradayRecordRows(pricing))
                  const checkedAt = yield* dependencies.now
                  if (Date.parse(checkedAt) >= freshUntil) return undefined
                  const crossed = yield* Effect.fromResult(
                    jevProfitTargetStopCrossed(profitTarget, observedAt, checkedAt, {
                      manifest: pricing.manifest,
                      rows,
                    }),
                  )
                  return crossed ? checkedAt : undefined
                }).pipe(
                  Effect.catchTags({
                    JevAwaitingEvidence: () => Effect.void,
                    OperationalError: (cause) =>
                      isIntradaySnapshotPending(cause.cause) || cause.retryable ? Effect.void : Effect.fail(cause),
                  }),
                  Effect.timeoutOption(Duration.millis(budgetMs)),
                  Effect.mapError((cause) =>
                    mutationRunnerError({
                      message: 'Pending profit stop evidence could not be verified',
                      cause,
                      failure: 'market-data',
                    }),
                  ),
                )
                const checkedAt = yield* dependencies.now
                if (checkedAt >= profitHoldingDeadlineAt) {
                  return {
                    _tag: 'Execute',
                    action: 'CANCEL',
                    intentId: prepared.intent.intentId,
                    observedAt: checkedAt,
                  }
                }
                if (Option.isSome(stop) && stop.value !== undefined) {
                  return {
                    _tag: 'Execute',
                    action: 'CANCEL',
                    intentId: prepared.intent.intentId,
                    observedAt: stop.value,
                  }
                }
              }
            }
            if (allowCancel && mutationPhase === 'ENTRY') {
              const nextEntryCancelDueAt =
                partialFillCancelDueAt !== undefined &&
                compareIntradayInstants(partialFillCancelDueAt, entryExpiresAt) < 0
                  ? partialFillCancelDueAt
                  : entryExpiresAt
              earliestEntryExpiryDueAt =
                earliestEntryExpiryDueAt === undefined ||
                compareIntradayInstants(nextEntryCancelDueAt, earliestEntryExpiryDueAt) < 0
                  ? nextEntryCancelDueAt
                  : earliestEntryExpiryDueAt
            }
            pendingIntentFound = true
            continue
          }
          const reconciledAt = facts.reconciliation.brokerState.reconciliation.reconciledAt
          const reconciledTerminalObservation =
            observation.reason === 'terminal' &&
            observation.order !== undefined &&
            latest !== undefined &&
            latest.eventType === MutationEventType.SubmitAccepted &&
            latest.brokerOrderId === observation.order.brokerOrderId &&
            facts.reconciliation.brokerState.reconciliation.status === ReconciliationStatus.Exact &&
            facts.reconciliation.report.reconciliation.status === ReconciliationStatus.Exact &&
            facts.reconciliation.report.metrics.accountingExact &&
            facts.reconciliation.brokerState.unknownOrderCount === 0 &&
            facts.reconciliation.riskContext.unknownMutationCount === 0 &&
            reconciledAt >= latest.occurredAt
          const reconciledFullFillAt =
            reconciledTerminalObservation &&
            observation.order !== undefined &&
            observation.order.status === OrderStatus.Filled &&
            observation.order.quantityAtoms !== undefined &&
            observation.order.filledQuantityAtoms === observation.order.quantityAtoms &&
            observation.order.observedAt <= reconciledAt
              ? reconciledAt
              : undefined
          return latest !== undefined && mutationRecoveryIsDue(latest, facts.evaluatedAt)
            ? {
                _tag: 'Execute',
                action: 'RECOVER_SUBMIT',
                intentId: prepared.intent.intentId,
                observedAt: facts.evaluatedAt,
                ...(reconciledTerminalObservation ? { reconciledTerminalObservation: true as const } : {}),
                ...(reconciledFullFillAt === undefined ? {} : { reconciledFullFillAt }),
              }
            : {
                _tag: 'Wait',
                observedAt: facts.evaluatedAt,
                waitReason: latest === undefined ? 'MUTATION_EVIDENCE_PENDING' : 'MUTATION_RECOVERY_BACKOFF',
              }
        }
        case 'Recover':
          return latest !== undefined && mutationRecoveryIsDue(latest, facts.evaluatedAt)
            ? {
                _tag: 'Execute',
                action: 'RECOVER_SUBMIT',
                intentId: prepared.intent.intentId,
                observedAt: facts.evaluatedAt,
              }
            : {
                _tag: 'Wait',
                observedAt: facts.evaluatedAt,
                waitReason: latest === undefined ? 'MUTATION_EVIDENCE_PENDING' : 'MUTATION_RECOVERY_BACKOFF',
              }
        case 'Submit': {
          if (drainOpenOrders) continue
          if (entryHasTerminalUnsuccessfulIntent || (mutationPhase === 'ENTRY' && unsuccessfulIntentFound)) continue
          const submitExpiresAt =
            mutationPhase === 'ENTRY'
              ? effectiveEntryOrderExpiresAt(
                  document,
                  submissionCutoffAt,
                  prepared.riskBinding.evaluation.decision.expiresAt,
                )
              : executionSubmitExpiresAt(submissionCutoffAt, prepared.riskBinding.evaluation.decision.expiresAt)
          const expirationReason = expiredExecutionPlanTerminalReason(
            facts.evaluatedAt,
            submitExpiresAt,
            submissionCutoffAt,
          )
          if (expirationReason !== undefined) {
            if (
              input.mutationPhase !== 'CLOSE' &&
              deferredExpiration === undefined &&
              (!predecessorsFilled || entryCloseObligationIsUnresolved(preparedIntents, facts, policy))
            ) {
              pendingIntentFound = true
            }
            deferredExpiration ??= { reason: expirationReason, observedAt: facts.evaluatedAt }
            predecessorsFilled = false
            continue
          }
          if (deferredExpiration !== undefined) continue
          if (!allowSubmit) return { _tag: 'Wait', observedAt: facts.evaluatedAt, waitReason: 'SUBMISSION_NOT_ALLOWED' }
          yield* Effect.fromResult(
            input.mutationPhase === 'CLOSE'
              ? decidePreparedCloseIntentAdmission(
                  decision,
                  facts.evaluatedAt,
                  submitExpiresAt,
                  facts.reconciliation.riskContext.unknownMutationCount,
                  facts.reconciliation.brokerState.reconciliation.status,
                  facts.reconciliation.report.metrics.accountingExact,
                  facts.reconciliation.brokerState.unknownOrderCount,
                )
              : decidePreparedMutationIntentAdmission(
                  decision,
                  facts.authority.effective,
                  facts.evaluatedAt,
                  submitExpiresAt,
                  facts.reconciliation.riskContext.unknownMutationCount,
                  facts.reconciliation.brokerState.reconciliation.status,
                  facts.reconciliation.report.metrics.accountingExact,
                  facts.reconciliation.brokerState.unknownOrderCount,
                ),
          ).pipe(
            Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })),
          )
          return {
            _tag: 'Execute',
            action: 'SUBMIT',
            intentId: prepared.intent.intentId,
            observedAt: facts.evaluatedAt,
            submitExpiresAt,
            ...(hasZeroBrokerExposure && !pendingIntentFound ? { zeroExposureEntry: true as const } : {}),
          }
        }
      }
    }

    const recoveryDeadline = input.mutationPhase === 'CLOSE' ? input.executionCycleCloseExpiresAt : submissionCutoffAt
    const unsuccessfulAwaitingRecovery =
      unsuccessfulIntentFound &&
      (hasFilledIntent || (input.mutationPhase === 'CLOSE' && hasOpenPosition)) &&
      recoveryDeadline !== undefined &&
      facts.evaluatedAt < recoveryDeadline

    const completion =
      drainOpenOrders || pendingIntentFound || unsuccessfulIntentFound || deferredExpiration !== undefined
        ? undefined
        : decideExecutionPhaseCompletion(mutationPhase, document.createdAt, terminalEvidence, {
            status: facts.reconciliation.brokerState.reconciliation.status,
            reconciledAt: facts.reconciliation.brokerState.reconciliation.reconciledAt,
            accountingExact: facts.reconciliation.report.metrics.accountingExact,
            unknownMutationCount: facts.reconciliation.riskContext.unknownMutationCount,
            unknownOrderCount: facts.reconciliation.brokerState.unknownOrderCount,
            openPositionCount: countOpenPositions(scopedPositions),
          })

    if (drainOpenOrders) return { _tag: 'Complete', observedAt: facts.evaluatedAt }

    if (pendingIntentFound) {
      if (deferredExpiration !== undefined) {
        yield* Effect.logInfo('Bayn execution cutoff terminalization deferred by a nonterminal broker intent').pipe(
          Effect.annotateLogs({
            service: 'bayn',
            cycleId: cycle.identity.cycleId,
            authorityGenerationHash: document.bindings.authorityGenerationHash,
            mutationPhase: input.mutationPhase ?? 'ENTRY',
            terminalReason: deferredExpiration.reason,
            observedAt: facts.evaluatedAt,
          }),
        )
      }
      return {
        _tag: 'Wait',
        observedAt: facts.evaluatedAt,
        waitReason: 'intent-nonterminal',
        ...(earliestEntryExpiryDueAt === undefined ? {} : { entryExpiryDueAt: earliestEntryExpiryDueAt }),
      }
    }

    if (unsuccessfulIntentFound) {
      if (unsuccessfulAwaitingRecovery) {
        return { _tag: 'Wait', observedAt: facts.evaluatedAt, waitReason: 'intent-unsuccessful' }
      }
      const preserveAuthority =
        hasZeroBrokerExposure && !hasNonExemptUnsuccessfulIntent && exemptUnsuccessfulIntentCount > 0
      return {
        _tag: 'Block',
        reason: CycleTerminalReason.Risk,
        observedAt: facts.evaluatedAt,
        ...(preserveAuthority ? { preserveAuthority: true as const } : {}),
      }
    }

    if (deferredExpiration !== undefined) {
      return {
        _tag: 'Block',
        reason: deferredExpiration.reason,
        observedAt: deferredExpiration.observedAt,
      }
    }

    return completion?._tag === 'Complete'
      ? { _tag: 'Complete', observedAt: facts.evaluatedAt }
      : { _tag: 'Wait', observedAt: facts.evaluatedAt, waitReason: completion?.reason ?? 'COMPLETION_EVIDENCE_PENDING' }
  })
