import { Clock, Effect, Result, Schema } from 'effect'
import { getNextSnapshot, initialTransition, setup } from 'xstate'

import { OrderCollection, type BrokerReadShape, type Order } from '../broker/alpaca/model'
import { BrokerOrderReadResultSchema, ObservedBrokerStateSchema } from '../broker/alpaca/observed-snapshot'
import { verifyProtectionGroup } from '../broker/alpaca/protection-group'
import {
  alpacaOrderSideToContract,
  alpacaOrderStatusToContract,
  alpacaOrderTypeToContract,
  alpacaTimeInForceToContract,
} from '../broker/alpaca/wire-adapters'
import type { JevExitTarget } from '../jev/exit'
import { JevPurpose } from '../jev/portfolio'
import { parseUtcMillis, utcInstantFromEpochMillis } from '../time'
import { UtcInstantSchema, strictParseOptions } from '../schemas'
import { withObservedStage } from '../telemetry'
import { OrderStatus, isStopProtection, type Intent } from './contracts'
import { NativeProtectionCancelCommandSchema, type NativeProtectionCancelCommand } from './intents/domain'
import { validateStablePositionSnapshot } from './mutation-authority'

const terminalOrderStatuses = new Set([
  OrderStatus.Filled,
  OrderStatus.Canceled,
  OrderStatus.Expired,
  OrderStatus.Rejected,
])

export interface ProtectionReleaseBasis {
  readonly command: NativeProtectionCancelCommand
  readonly acceptedAt: string
  readonly protectionIntent: Intent
  readonly trigger: JevExitTarget
  readonly postedFills: readonly {
    readonly orderId: string
    readonly filledQuantityAtoms: string
    readonly signedQuantityAtoms: string
  }[]
}

type ProtectionReleaseReadback = Pick<BrokerReadShape, 'orderByClientId' | 'orders' | 'positions' | 'account'>

export const VerifiedProtectionReleaseSchema = Schema.TaggedStruct('VerifiedProtectionRelease', {
  command: NativeProtectionCancelCommandSchema,
  acceptedAt: UtcInstantSchema,
  checkedAt: UtcInstantSchema,
  root: BrokerOrderReadResultSchema,
  account: ObservedBrokerStateSchema.fields.snapshot.fields.account,
  openOrders: ObservedBrokerStateSchema.fields.openOrders,
  positions: ObservedBrokerStateSchema.fields.snapshot.fields.positions,
})

const unchanged = (known: JevExitTarget['evidence']['portfolio']['brokerState']['orders'][number], current: Order) =>
  known.brokerOrderId === current.brokerOrderId &&
  known.clientOrderId === current.clientOrderId &&
  known.parentBrokerOrderId === current.parentBrokerOrderId &&
  known.accountId === current.accountId &&
  known.symbol === current.symbol &&
  known.side === alpacaOrderSideToContract(current.side) &&
  known.orderType === alpacaOrderTypeToContract(current.orderType) &&
  known.timeInForce === alpacaTimeInForceToContract(current.timeInForce) &&
  known.quantityAtoms === current.quantityAtoms &&
  known.limitPriceMicros === current.limitPriceMicros &&
  known.stopPriceMicros === current.stopPriceMicros &&
  known.filledQuantityAtoms === current.filledQuantityAtoms

const currentOrder = (order: Order, observedAt: string, command: NativeProtectionCancelCommand) => {
  if (order.observedAt !== observedAt) return false
  const asOf = parseUtcMillis(observedAt)
  if (asOf === undefined) return false
  for (const at of [order.createdAt, order.updatedAt, order.filledAt, order.canceledAt]) {
    if (at !== undefined) {
      const atMs = parseUtcMillis(at)
      if (atMs === undefined || atMs > asOf) return false
    }
  }
  if (order.brokerOrderId !== command.brokerOrderId) return true
  const canceled = order.canceledAt ?? order.updatedAt
  // A partially consumed stop needs positive evidence of a post-request cancellation.
  if (canceled === undefined) return order.filledQuantityAtoms === '0'
  const canceledMs = parseUtcMillis(canceled)
  const requestedMs = parseUtcMillis(command.requestedAt)
  return canceledMs !== undefined && requestedMs !== undefined && canceledMs >= requestedMs
}

type ReleaseEvent =
  | {
      readonly type: 'CHECK_BASIS'
      readonly cancelBound: boolean
      readonly postedInventory: boolean
      readonly knownGroup: boolean
    }
  | { readonly type: 'CHECK_GROUP'; readonly brokerGroup: boolean; readonly unchanged: boolean }
  | { readonly type: 'CHECK_ACCOUNT'; readonly fresh: boolean; readonly unchanged: boolean }
  | { readonly type: 'DECODE_READBACK'; readonly valid: boolean }

export const protectionReleaseMachine = setup({
  types: { events: {} as ReleaseEvent },
  guards: {
    wrongBinding: ({ event }) => event.type === 'CHECK_BASIS' && !event.cancelBound,
    missingInventory: ({ event }) => event.type === 'CHECK_BASIS' && !event.postedInventory,
    unknownGroup: ({ event }) => event.type === 'CHECK_BASIS' && !event.knownGroup,
    wrongBrokerGroup: ({ event }) => event.type === 'CHECK_GROUP' && !event.brokerGroup,
    changedGroup: ({ event }) => event.type === 'CHECK_GROUP' && !event.unchanged,
    staleReadback: ({ event }) => event.type === 'CHECK_ACCOUNT' && !event.fresh,
    changedAccount: ({ event }) => event.type === 'CHECK_ACCOUNT' && !event.unchanged,
    validReadback: ({ event }) => event.type === 'DECODE_READBACK' && event.valid,
  },
}).createMachine({
  id: 'protectionRelease',
  initial: 'CheckBasis',
  states: {
    CheckBasis: {
      on: {
        CHECK_BASIS: [
          { guard: 'wrongBinding', target: 'cancel-binding' },
          { guard: 'missingInventory', target: 'posted-inventory' },
          { guard: 'unknownGroup', target: 'known-group' },
          { target: 'ReadGroup' },
        ],
      },
    },
    ReadGroup: {
      on: {
        CHECK_GROUP: [
          { guard: 'wrongBrokerGroup', target: 'broker-group' },
          { guard: 'changedGroup', target: 'changed-group' },
          { target: 'ReadAccount' },
        ],
      },
    },
    ReadAccount: {
      on: {
        CHECK_ACCOUNT: [
          { guard: 'staleReadback', target: 'stale-readback' },
          { guard: 'changedAccount', target: 'changed-account' },
          { target: 'DecodeReadback' },
        ],
      },
    },
    DecodeReadback: {
      on: { DECODE_READBACK: [{ guard: 'validReadback', target: 'Verified' }, { target: 'readback-shape' }] },
    },
    Verified: { type: 'final' },
    'cancel-binding': { type: 'final' },
    'posted-inventory': { type: 'final' },
    'known-group': { type: 'final' },
    'broker-group': { type: 'final' },
    'changed-group': { type: 'final' },
    'stale-readback': { type: 'final' },
    'changed-account': { type: 'final' },
    'readback-shape': { type: 'final' },
  },
})

/** A release readback proves one residual against prior posted fills; it never establishes a new account reconciliation. */
export const readProtectionRelease = (
  read: ProtectionReleaseReadback,
  basis: ProtectionReleaseBasis,
  maximumObservationAgeMs: number,
) =>
  Effect.gen(function* () {
    const { protectionIntent, command, acceptedAt, trigger, postedFills } = basis
    const portfolio = trigger.evidence.portfolio
    const protection = protectionIntent.protection
    const state = portfolio.purpose === JevPurpose.Manage ? portfolio.brokerState : undefined
    const cancelBound =
      portfolio.purpose === JevPurpose.Manage &&
      protection !== undefined &&
      !isStopProtection(protection) &&
      protectionIntent.intentId === command.intentId &&
      protectionIntent.accountId === command.accountId &&
      portfolio.brokerState.account.accountId === command.accountId &&
      trigger.cycleId === protectionIntent.cycleId &&
      portfolio.protectionIntentIds.includes(command.intentId) &&
      trigger.symbols[0] === protectionIntent.symbol &&
      trigger.observedAt <= command.requestedAt &&
      command.requestedAt < trigger.commitDeadlineAt &&
      acceptedAt >= command.requestedAt
    const position = state?.positions.length === 1 ? state.positions[0] : undefined
    const postedInventory =
      position?.symbol === protectionIntent.symbol &&
      BigInt(position.quantityAtoms) !== 0n &&
      postedFills.reduce((sum, fill) => sum + BigInt(fill.signedQuantityAtoms), 0n) === BigInt(position.quantityAtoms)
    const known = state?.orders.filter(({ intentId }) => intentId === command.intentId) ?? []
    const knownGroup =
      state !== undefined &&
      !state.orders.some(
        (order) =>
          order.intentId !== command.intentId &&
          ![
            OrderStatus.Filled,
            OrderStatus.Canceled,
            OrderStatus.Expired,
            OrderStatus.Rejected,
            OrderStatus.Replaced,
          ].includes(order.status),
      ) &&
      known.some(({ brokerOrderId }) => brokerOrderId === command.brokerOrderId)
    const basisChecked = getNextSnapshot(protectionReleaseMachine, initialTransition(protectionReleaseMachine)[0], {
      type: 'CHECK_BASIS',
      cancelBound,
      postedInventory,
      knownGroup,
    })
    if (
      !basisChecked.matches('ReadGroup') ||
      state === undefined ||
      protection === undefined ||
      isStopProtection(protection)
    )
      return { _tag: 'Unproven', reason: basisChecked.value } as const

    const root = yield* read.orderByClientId(protectionIntent.clientOrderId)
    const legs = verifyProtectionGroup(root.value, {
      symbol: protectionIntent.symbol,
      quantityAtoms: protectionIntent.quantityAtoms,
      protection,
    })
    const brokerGroup =
      Result.isSuccess(legs) &&
      root.value.clientOrderId === protectionIntent.clientOrderId &&
      root.evidence.observedAt >= acceptedAt
    const group = Result.isSuccess(legs) ? [root.value, ...legs.success] : []
    const groupChecked = getNextSnapshot(protectionReleaseMachine, basisChecked, {
      type: 'CHECK_GROUP',
      brokerGroup,
      unchanged:
        known.length === group.length &&
        group.some(
          (order) =>
            order.brokerOrderId === command.brokerOrderId &&
            alpacaOrderStatusToContract(order.status) === OrderStatus.Canceled,
        ) &&
        group.every(
          (order) =>
            terminalOrderStatuses.has(alpacaOrderStatusToContract(order.status)) &&
            currentOrder(order, root.evidence.observedAt, command) &&
            order.replacedBy === undefined &&
            order.replaces === undefined &&
            known.some((member) => unchanged(member, order)) &&
            order.filledQuantityAtoms ===
              (postedFills.find(({ orderId }) => orderId === order.brokerOrderId)?.filledQuantityAtoms ?? '0'),
        ),
    })
    if (!groupChecked.matches('ReadAccount')) return { _tag: 'Unproven', reason: groupChecked.value } as const

    const { account, openOrders, positions } = yield* Effect.all(
      {
        account: read.account,
        openOrders: read.orders({ status: OrderCollection.Open, limit: 1 }),
        positions: read.positions,
      },
      { concurrency: 3 },
    )
    const checkedAtMs = yield* Clock.currentTimeMillis
    const accountChecked = getNextSnapshot(protectionReleaseMachine, groupChecked, {
      type: 'CHECK_ACCOUNT',
      fresh: [root, account, openOrders, positions].every(({ evidence: { observedAt } }) => {
        const observedAtMs = parseUtcMillis(observedAt)
        if (observedAtMs === undefined) return false
        const age = checkedAtMs - observedAtMs
        return Number.isFinite(age) && age >= 0 && age < maximumObservationAgeMs
      }),
      unchanged:
        [account, openOrders, positions].every(({ evidence }) => evidence.observedAt >= root.evidence.observedAt) &&
        account.value.observedAt === account.evidence.observedAt &&
        positions.value.every(
          (p) => p.observedAt === positions.evidence.observedAt && p.accountId === command.accountId,
        ) &&
        account.value.id === command.accountId &&
        account.value.cashMicros === state.account.cashMicros &&
        openOrders.value.length === 0 &&
        Result.isSuccess(validateStablePositionSnapshot(state.positions, positions.value)),
    })
    if (!accountChecked.matches('DecodeReadback')) return { _tag: 'Unproven', reason: accountChecked.value } as const

    const readback = Schema.decodeUnknownResult(
      VerifiedProtectionReleaseSchema,
      strictParseOptions,
    )({
      _tag: 'VerifiedProtectionRelease',
      command,
      acceptedAt,
      checkedAt: utcInstantFromEpochMillis(checkedAtMs),
      root,
      account,
      openOrders,
      positions,
    })
    const result = getNextSnapshot(protectionReleaseMachine, accountChecked, {
      type: 'DECODE_READBACK',
      valid: Result.isSuccess(readback),
    })
    return result.matches('Verified') && Result.isSuccess(readback)
      ? readback.success
      : ({ _tag: 'Unproven', reason: result.value } as const)
  }).pipe(
    Effect.tap((outcome) =>
      Effect.annotateCurrentSpan({
        'bayn.protection_release.outcome': outcome._tag,
        ...(outcome._tag === 'Unproven' ? { 'bayn.protection_release.reason': outcome.reason } : {}),
      }),
    ),
    withObservedStage('bayn.execution.protection-release.readback', { dependency: 'broker' }),
  )
