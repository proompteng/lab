import { advanceBe30 } from './be30'
import { hasBreakevenRatchetProtocol } from '../jev/protocol-features'
import { actualAlphaProtectionPrices } from '../strategy/intraday-alpha/exit-plan'
import { pureEtfCheckpointMinutes } from '../market-data/intraday/trailing-baseline'
import { resolveAlphaRegularSession } from '../strategy/intraday-alpha/signals'
import { isIntradaySnapshotPending } from '../market-data/intraday/pending'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { loadIntradaySnapshot } from './intraday-market-data'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { isIntradayAlphaTarget, isBrokerManagedAlphaTarget, isProtectedEntryTarget } from '../strategy/runtime-decision'
import { Effect, Option } from 'effect'

import { BrokerMutationError, MutationOperation } from '../broker/alpaca-mutations/model'
import { OrderStatus as BrokerOrderStatus, OrderType as BrokerOrderType } from '../broker/alpaca/model'
import type { AutonomousCycle } from '../cycle/model'
import {
  intentPlanSchemaVersion,
  IntentState,
  OrderSide,
  OrderStatus,
  OrderType,
  RiskOutcome,
  TimeInForce,
  isBracketProtection,
  isOcoProtection,
  isStopProtection,
} from '../execution/contracts'
import { IntentStore, planExecutionIntent } from '../execution/intents/domain'
import { MutationStore } from '../execution/mutations/model'
import {
  decidePositionProtection,
  protectionLookupAllowed,
  type ProtectionOrderState,
} from '../execution/position-protection'
import {
  resolveProtectiveStopLimitPrices,
  type AdaptiveStopCollarContext,
  type AdaptiveStopCollarPolicy,
  type ProtectiveStopLimitResolution,
} from '../execution/exit-pricing'
import { instrumentMarket, MarketKind } from '../instruments'
import { canonicalHashV1Result } from '../hash'
import { JevPositionStore, JevPurpose } from '../jev/portfolio'
import type { JevProtocol } from '../jev/protocol'
import { protectiveStopLimitSlippageBps } from '../jev/v47-equity-policy'
import { evaluateJevPositionManagement, jevPricingQuery, JevAwaitingEvidence } from '../jev/runtime'
import {
  decideJevExit,
  oppositeAlphaBandCrossed,
  JevExitReason,
  jevMaximumHoldSchedule,
  type JevExitTarget,
} from '../jev/exit'
import { compareIntradayInstants } from '../market-data/intraday/time'
import type { ReconciliationPassResult } from '../reconciler'
import { BrokerMode, evaluate, type Policy, type State } from '../risk'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'
import { currentUtcInstant } from '../time'
import { quantityScale } from '../quantity'
import { isIntradayAlphaExitPlan, isShortExitPlan } from '../strategy/funded-exit-plan'
import type { CycleWaitReason } from '../cycle/runner/readiness'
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

// A broker may report an exit fill before it publishes the smaller position.
// "Canceled" releases only the unfilled balance, including during mandatory close.
const canReconcileExit = (
  state: ReconciliationPassResult['brokerState'],
  exits: ReconciliationPassResult['brokerState']['orders'],
  disposals: ReconciliationPassResult['brokerState']['orders'],
  inventory: bigint,
  now: number,
  maxAgeMs: number,
) => {
  if (!freshExitEvidence(state, disposals, now, maxAgeMs)) return false
  if (disposals.length === 0) return false
  const active = exits.filter((o) => !terminal(o.status))
  if (active.length > 1 || active.some((o) => !disposals.includes(o))) return false
  // Once the position is gone or reversed, an outstanding exit can add exposure.
  // Only the original protective order may be canceled. A closing sale is never admitted here.
  if (inventory <= 0n)
    return (
      disposals.length === 1 &&
      active.length === 1 &&
      active[0]?.status === OrderStatus.PartiallyFilled &&
      BigInt(active[0].quantityAtoms ?? '0') > BigInt(active[0].filledQuantityAtoms)
    )
  return disposals.every((order) => {
    const remaining = BigInt(order.quantityAtoms ?? '0') - BigInt(order.filledQuantityAtoms)
    return terminal(order.status)
      ? inventory <= remaining
      : order.status === OrderStatus.PartiallyFilled && inventory === remaining
  })
}

type ProtectionAdvance =
  | { readonly _tag: 'Ready'; readonly exitTarget?: JevExitTarget; readonly liquidationRequired?: true }
  | { readonly _tag: 'Step'; readonly step: PreparedMutationCycleStep }
  | PostMutationReconciliation

const maximumHoldWakeAt = (details: {
  readonly maximumHoldDueAt?: string
  readonly maximumHoldExitAt?: string
}): string | undefined => details.maximumHoldExitAt ?? details.maximumHoldDueAt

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
  readonly minimumProtectionQuantityAtoms?: bigint
  readonly fractionalProtectionSupported?: boolean
  readonly committedClosure?: Effect.Effect<ExecutionCycleClosure, CycleRunnerError>
  readonly adaptiveStopCollar?: AdaptiveStopCollarContext
}): Effect.Effect<ProtectionAdvance, CycleRunnerError, IntentStore | MutationStore | JevPositionStore> =>
  Effect.gen(function* () {
    const { input, cycle, document, protocol, policy, reconciliation, capability } = request
    const target = document.strategyDecision
    if (!isProtectedEntryTarget(target) || Object.keys(target.exitPolicy.plans).length === 0)
      return { _tag: 'Ready' } as const
    const planEntries = Object.entries(target.exitPolicy.plans).toSorted(([a], [b]) => a.localeCompare(b))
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
    const wait = (reason: CycleWaitReason): ProtectionAdvance => ({
      _tag: 'Step',
      step: { _tag: 'Wait', observedAt, waitReason: reason },
    })

    // Unknown submission/cancellation outcomes are resolved before placing or replacing coverage.
    for (const record of protective) {
      const submit = yield* mutations.latest(record.intent.intentId, MutationOperation.Submit)
      const cancel = yield* mutations.latest(record.intent.intentId, MutationOperation.Cancel)
      const recovery = yield* Effect.fromResult(decidePreparedMutationRecovery(record.intent, submit, cancel))
      if (recovery._tag === 'Recover')
        return protectionLookupAllowed(
          recovery.operation === MutationOperation.Cancel ? 'Canceling' : 'Unknown',
          mutationRecoveryIsDue(recovery.event, observedAt),
        )
          ? execute(
              record.intent.intentId,
              recovery.operation === MutationOperation.Submit ? 'RECOVER_SUBMIT' : 'RECOVER_CANCEL',
            )
          : wait('PROTECTION_RECOVERY_BACKOFF')
      const rootOrder = state.orders.find((order) => order.clientOrderId === record.intent.clientOrderId)
      if (record.intent.state === IntentState.Acknowledged && rootOrder !== undefined && terminal(rootOrder.status))
        return execute(record.intent.intentId, 'RECOVER_SUBMIT')
      const hasObservedOrder =
        rootOrder !== undefined || state.orders.some((order) => order.intentId === record.intent.intentId)
      if (
        record.intent.state === IntentState.Acknowledged &&
        !isBracketProtection(record.intent.protection) &&
        !hasObservedOrder
      ) {
        return submit !== undefined && mutationRecoveryIsDue(submit, observedAt)
          ? execute(record.intent.intentId, 'RECOVER_SUBMIT')
          : wait('PROTECTION_AWAITING_RECONCILIATION')
      }
      if (record.intent.state === IntentState.Approved && !isBracketProtection(record.intent.protection)) {
        if (request.closeDue || (record.decision !== undefined && observedAt >= record.decision.expiresAt)) continue
        if (capability._tag === 'RecoveryOnly') return wait('PROTECTION_RECOVERY_ONLY')
        return execute(record.intent.intentId, 'SUBMIT', request.closeExpiresAt)
      }
    }
    const workingEntries = entries.flatMap(Option.toArray).filter(({ intent }) => intent.state !== IntentState.Terminal)
    if (workingEntries.length > 0) {
      const cancelable = workingEntries.find(
        ({ intent }) => request.closeDue || quantityForSymbol(intent.symbol) !== 0n,
      )
      if (cancelable !== undefined) return execute(cancelable.intent.intentId, 'CANCEL')
      return { _tag: 'Ready' } as const
    }

    // Midday Reversion and Noise Area sleeves exit early through each leg's native orders.
    const brokerManagedExits = isBrokerManagedAlphaTarget(target)
    let pendingWait: Effect.Success<ReturnType<typeof evaluateJevPositionManagement>> | undefined
    let liquidationReady:
      | { readonly _tag: 'Ready'; readonly exitTarget?: JevExitTarget; readonly liquidationRequired?: true }
      | undefined

    for (const [symbol, plan] of planEntries) {
      const short = isShortExitPlan(plan)
      const exitSide = short ? OrderSide.Buy : OrderSide.Sell
      const quantityAtoms = quantityForSymbol(symbol)
      const exits = state.orders.filter((order) => order.symbol === symbol && order.side === exitSide)
      const owned = exits.filter((order) => protective.some((record) => record.intent.intentId === order.intentId))
      const open = owned.filter((order) => !terminal(order.status))
      const consumed = owned.filter((o) => o.orderType === OrderType.StopLimit && BigInt(o.filledQuantityAtoms) > 0n)
      // A partial target may leave a resized stop, or the broker may cancel it immediately.
      // Only the latter shares the partial-stop recovery path.
      for (const profit of owned.filter(isPartialTarget)) {
        const siblings = owned.filter(
          (o) =>
            o.orderType === OrderType.StopLimit &&
            o.status !== OrderStatus.Replaced &&
            o.accountId === profit.accountId &&
            o.intentId === profit.intentId &&
            o.parentBrokerOrderId === profit.parentBrokerOrderId,
        )
        const [stop] = siblings
        if (
          siblings.length !== 1 ||
          stop === undefined ||
          !freshExitEvidence(state, [profit, stop], Date.parse(observedAt), policy.maxBrokerStateAgeMs)
        )
          return wait('PROTECTION_AWAITING_RECONCILIATION')
        if (stop.status === OrderStatus.Canceled && stop.filledQuantityAtoms === '0') consumed.push(profit)
      }
      const priorExit = consumed[0]
      const inventory = short ? -quantityAtoms : quantityAtoms
      const workingPartial = consumed.some((o) => !terminal(o.status))
      if (
        request.closeDue &&
        request.committedClosure !== undefined &&
        priorExit !== undefined &&
        (exits.some((o) => !terminal(o.status)) ||
          reconciliation.riskContext.unknownMutationCount > 0 ||
          state.reconciliation.status !== 'EXACT') &&
        terminal(priorExit.status)
      ) {
        if (consumed.length !== 1 || planEntries.length !== 1) return wait('PROTECTION_AWAITING_RECONCILIATION')
        const step = yield* resumeResidualClose({
          input,
          cycle,
          closure: yield* request.committedClosure,
          exit: priorExit,
          facts: reconciliation,
          inventory,
          observedAt,
          maxAgeMs: policy.maxBrokerStateAgeMs,
          canCancel: capability._tag !== 'RecoveryOnly',
        })
        return { _tag: 'Step', step } as const
      }
      if (
        consumed.length > 0 &&
        (quantityAtoms !== 0n || workingPartial) &&
        !canReconcileExit(state, exits, consumed, inventory, Date.parse(observedAt), policy.maxBrokerStateAgeMs)
      )
        return wait('PROTECTION_AWAITING_RECONCILIATION')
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
      )
        return wait('PROTECTION_AWAITING_RECONCILIATION')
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
        if (management._tag === 'Wait' && management.details.waitReason === 'JEV_POSITION_AWAITING_RECONCILIATION')
          return { _tag: 'Step', step: { _tag: 'Wait', observedAt, ...management.details } } as const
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
        let orphanBracket = false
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
          const rawProfit = rawOpenLegs.find((leg) => leg.orderType === BrokerOrderType.Limit)
          const rawStop = rawOpenLegs.find((leg) => leg.orderType === BrokerOrderType.StopLimit)
          const openProfit = open.find(
            (order) => order.intentId === owner.intent.intentId && order.orderType === OrderType.Limit,
          )
          const bracketParentNotFilled =
            (bracketParent !== undefined && bracketParent.status !== OrderStatus.Filled) ||
            (rawParent !== undefined && rawParent.status !== BrokerOrderStatus.Filled)
          const hasRawOpenLegs = rawParent !== undefined && rawOpenLegs.length === open.length
          const rawProfitHeld = rawProfit?.status === BrokerOrderStatus.Held
          const rawAllOpenLegsHeld = hasRawOpenLegs && rawOpenLegs.every((leg) => leg.status === BrokerOrderStatus.Held)
          const rawLegPendingCancel = rawOpenLegs.some((leg) => leg.status === BrokerOrderStatus.PendingCancel)
          const rawLegPendingReplace = rawOpenLegs.some((leg) => leg.status === BrokerOrderStatus.PendingReplace)
          const rawProfitNonActivePending =
            rawProfit !== undefined &&
            !rawProfitHeld &&
            rawProfit.status !== BrokerOrderStatus.New &&
            rawProfit.status !== BrokerOrderStatus.PartiallyFilled &&
            rawProfit.status !== BrokerOrderStatus.Accepted
          const rawStopNonActivePending =
            rawStop !== undefined &&
            rawStop.status !== BrokerOrderStatus.Held &&
            rawStop.status !== BrokerOrderStatus.New &&
            rawStop.status !== BrokerOrderStatus.PartiallyFilled &&
            rawStop.status !== BrokerOrderStatus.Accepted
          if (rawProfitHeld || (bracketParentNotFilled && rawAllOpenLegsHeld)) {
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
            if (exitRequested || inventory <= 0n) {
              orphanBracket = true
            } else {
              return wait('PROTECTION_AWAITING_RECONCILIATION')
            }
          } else if (bracketParentNotFilled) {
            orphanBracket = true
          } else if (rawLegPendingCancel) {
            if (exitRequested || inventory <= 0n) {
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
              return wait('PROTECTION_CANCEL_PENDING')
            }
          } else if (rawLegPendingReplace || rawProfitNonActivePending || rawStopNonActivePending) {
            if (exitRequested || inventory <= 0n) {
              orphanBracket = true
            } else {
              yield* Effect.logInfo('Bracket protection leg has pending broker transition').pipe(
                Effect.annotateLogs({
                  cycleId: cycle.identity.cycleId,
                  symbol,
                  intentId: owner.intent.intentId,
                  profitStatus: rawProfit?.status ?? 'missing',
                  stopStatus: rawStop?.status ?? 'missing',
                }),
              )
              return wait('PROTECTION_AWAITING_RECONCILIATION')
            }
          } else if (!hasRawOpenLegs && openProfit?.status === OrderStatus.Pending) {
            if (exitRequested || inventory <= 0n) {
              orphanBracket = true
            } else {
              yield* Effect.logInfo(
                'Bracket take-profit has normalized Pending status without raw protection group evidence',
              ).pipe(
                Effect.annotateLogs({
                  cycleId: cycle.identity.cycleId,
                  symbol,
                  intentId: owner.intent.intentId,
                  parentStatus: rawParent?.status ?? bracketParent?.status ?? 'missing',
                  profitStatus: openProfit.status,
                }),
              )
              return wait('PROTECTION_AWAITING_RECONCILIATION')
            }
          }
        }
        const stop = open.find((order) => order.orderType === OrderType.StopLimit)
        if (orphanBracket && owner !== undefined) {
          protection = {
            _tag: 'Orphaned',
            intentId: owner.intent.intentId,
            bracketOwner: true,
          }
        } else if (stop !== undefined && stop.intentId !== undefined) {
          if (owner !== undefined && owner.intent.protection !== undefined)
            protection = {
              _tag: 'Armed',
              intentId: stop.intentId,
              method: isBracketProtection(owner.intent.protection)
                ? 'BRACKET'
                : isOcoProtection(owner.intent.protection)
                  ? 'OCO'
                  : 'STOP_LIMIT',
              quantityAtoms: BigInt(stop.quantityAtoms ?? '0') - BigInt(stop.filledQuantityAtoms),
              stopPriceMicros: BigInt(stop.stopPriceMicros ?? '0'),
              stopLimitPriceMicros: BigInt(stop.limitPriceMicros ?? '0'),
              profitLimitPriceMicros: isStopProtection(owner.intent.protection)
                ? null
                : BigInt(
                    open.find((order) => order.intentId === stop.intentId && order.orderType === OrderType.Limit)
                      ?.limitPriceMicros ?? '0',
                  ),
            }
        }
        if (protection._tag === 'Absent') {
          const orphan = open[0]
          if (orphan?.intentId === undefined) return wait('PROTECTION_CANCEL_PENDING')
          protection = {
            _tag: 'Orphaned',
            intentId: orphan.intentId,
            bracketOwner: isBracketProtection(owner?.intent.protection),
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
      const action = decidePositionProtection({
        ...(!be30 || group?.verifiedRatchet === undefined ? {} : { verifiedRatchet: group.verifiedRatchet }),
        plan,
        prices,
        entry: { _tag: 'Settled' },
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
      })
      const openSymbolStopOrderCount = open.filter((order) => order.orderType === OrderType.StopLimit).length
      if (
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
      ) {
        const advanced = yield* advanceBe30({
          cycle,
          group,
          openSymbolStopOrderCount,
          hold: management.details.positionHold,
          marketData: input.intradayMarketData,
          calendar: document.executionSession.calendar,
          replace: capability.executionProgram.ratchetProtectionStopOrder,
        })
        if (advanced !== undefined) return advanced
      }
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
      // Even a terminal parent can leave children pending. Liquidation requires a new observation
      // proving no working protective child or a verified standalone residual release.
      if (action._tag === 'CancelProtection' || action._tag === 'ReanchorProtection') {
        const order = open.find((candidate) => candidate.intentId === action.intentId)
        if (order?.intentId === undefined || capability._tag === 'RecoveryOnly')
          return wait('PROTECTION_CANCEL_PENDING')
        const advanced = yield* capability.executionProgram
          .cancelProtectionOrder(
            order.intentId,
            order.brokerOrderId,
            management._tag === 'Exit' ? management.target : undefined,
            action._tag === 'ReanchorProtection',
          )
          .pipe(
            Effect.catch((cause) => {
              if (!(cause instanceof BrokerMutationError)) return Effect.fail(cause)
              return Effect.logWarning('Protective cancellation requires broker reconciliation').pipe(
                Effect.annotateLogs({
                  brokerOrderId: order.brokerOrderId,
                  failure: cause.failure,
                  outcome: cause.outcome,
                }),
                Effect.andThen(Effect.succeed(wait('PROTECTION_CANCEL_PENDING'))),
              )
            }),
          )
        if (advanced._tag === 'Accepted' && advanced.phase === 'Fresh')
          return {
            _tag: 'PostMutationReconciliation',
            cycle,
            delayMs: 5_000,
            observedAt,
            protectionReleaseCycleId: cycle.identity.cycleId,
            logContext: {
              cycleId: cycle.identity.cycleId,
              intentId: order.intentId,
              mutationAction: 'CANCEL',
              mutationPhase: 'CLOSE',
            },
          } as const
        if (advanced._tag === 'Accepted') return wait('PROTECTION_PUBLICATION_PENDING')
        return wait('PROTECTION_CANCEL_PENDING')
      }
      if (action._tag === 'Block')
        return yield* mutationRunnerError({
          message: `Strategy protection blocked: ${action.reason}`,
          failure: 'contract',
        })
      if (action._tag === 'Arm') {
        if (capability._tag === 'RecoveryOnly' || observedAt >= request.closeExpiresAt)
          return wait('PROTECTION_AUTHORITY_UNAVAILABLE')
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
          if (portfolio.exitRequestedAt !== null) return wait('PROTECTION_EXIT_COMMITTED')
        }
        const targetIndex = document.targetPlan?.intentTargets.findIndex((item) => item.symbol === symbol) ?? -1
        const facts = (targetIndex >= 0 ? document.deltaRisk[targetIndex] : document.deltaRisk[0])?.facts
        if (facts === undefined)
          return yield* mutationRunnerError({
            message: 'Protection is missing its entry-bound risk and session facts',
            failure: 'contract',
          })
        const limit = BigInt(action.method === 'OCO' ? prices.profitLimitPriceMicros : prices.stopLimitPriceMicros)
        const conditional =
          action.method === 'OCO'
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
          action.method === 'STOP_LIMIT' &&
          !fillAnchored &&
          allowedStopCollarBps > BigInt(policy.maxAdverseSlippageBps) &&
          stopPrice > 0n &&
          stopCollarAdverseMicros >= 0n &&
          stopCollarAdverseMicros * 10_000n <= stopPrice * allowedStopCollarBps
        const preSealedAdaptiveStopCollar =
          action.method === 'STOP_LIMIT' &&
          !fillAnchored &&
          resolvedAdaptiveStop?.effectiveCollarBps != null &&
          limit === BigInt(resolvedAdaptiveStop.stopLimitPriceMicros) &&
          stopPrice > 0n &&
          stopCollarAdverseMicros >= 0n
        const riskState: State = {
          ...facts.state,
          brokerMode: BrokerMode.Execution,
          account: state.account,
          positions: state.positions,
          positionsObservedAt: state.positionsObservedAt,
          orders: state.orders,
          ordersObservedAt: state.ordersObservedAt,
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
            action.method === 'OCO' || fillAnchored || preSealedProtocolStopCollar || preSealedAdaptiveStopCollar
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
            orderType: action.method === 'OCO' ? OrderType.Limit : OrderType.StopLimit,
            timeInForce: protectionTimeInForce(action.method, plan.levels.symbol),
            quantityAtoms: action.quantityAtoms.toString(),
            limitPriceMicros: limit.toString(),
            notionalLimitMicros: (
              (action.quantityAtoms * limit + (short ? quantityScale - 1n : 0n)) /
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
      if (action._tag === 'Liquidate') {
        liquidationReady = {
          _tag: 'Ready',
          ...(management._tag === 'Exit'
            ? { exitTarget: management.target }
            : request.closeDue
              ? {}
              : { liquidationRequired: true as const }),
        }
        continue
      }
      if (action._tag === 'Wait' && management._tag === 'Wait') {
        if (pendingWait === undefined) {
          pendingWait = management
        } else if (pendingWait._tag === 'Wait') {
          const candidateWakeAt = maximumHoldWakeAt(management.details)
          const currentWakeAt = maximumHoldWakeAt(pendingWait.details)
          if (candidateWakeAt !== undefined && (currentWakeAt === undefined || candidateWakeAt < currentWakeAt)) {
            pendingWait = management
          }
        }
      }
    }

    if (liquidationReady !== undefined) return liquidationReady
    if (pendingWait !== undefined && pendingWait._tag === 'Wait')
      return { _tag: 'Step', step: { _tag: 'Wait', observedAt, ...pendingWait.details } } as const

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
    )
      return wait('PROTECTION_AWAITING_RECONCILIATION')
    return { _tag: 'Step', step: { _tag: 'Complete', observedAt } } as const
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof CycleRunnerError
        ? cause
        : mutationRunnerError({ message: 'Strategy protection could not advance', cause, failure: 'operational' }),
    ),
  )

const protectionTimeInForce = (method: 'OCO' | 'STOP_LIMIT', symbol: string): TimeInForce =>
  method === 'STOP_LIMIT' && symbol.includes('/') ? TimeInForce.GoodUntilCanceled : TimeInForce.Day
