import { Clock, Effect, Result, Schema } from 'effect'
import { getNextSnapshot, initialTransition, setup } from 'xstate'

import { compareCodePoint } from '../compare'
import { OrderCollection, type BrokerReadShape, type Order, type ReadResult } from '../broker/alpaca/model'
import { BrokerOrderReadResultSchema, ObservedBrokerStateSchema } from '../broker/alpaca/observed-snapshot'
import { completeOpenOrders } from '../broker/alpaca/snapshot-cache'
import { ordersPageSize } from '../reconciliation/broker-reconciler-model'
import { verifyProtectionGroup } from '../broker/alpaca/protection-group'
import {
  isAlpacaHeldOrderStatus,
  alpacaOrderSideToContract,
  alpacaOrderStatusToContract,
  alpacaOrderTypeToContract,
  alpacaTimeInForceToContract,
} from '../broker/alpaca/wire-adapters'
import type { JevExitTarget } from '../jev/exit'
import { JevPurpose } from '../jev/portfolio'
import { parseUtcMillis, utcInstantFromEpochMillis } from '../time'
import { Sha256Schema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { withObservedStage } from '../telemetry'
import {
  OrderStatus,
  OrderType,
  isBracketProtection,
  isEquityShortProtection,
  isOcoProtection,
  isStopProtection,
  type Intent,
} from './contracts'
import { NativeProtectionCancelCommandSchema, type NativeProtectionCancelCommand } from './intents/domain'
import { maximumRetainedProtections } from './protection-close-basis'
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
  readonly retainedIntents: readonly Intent[]
  readonly trigger: JevExitTarget
  readonly postedFills: readonly {
    readonly orderId: string
    readonly filledQuantityAtoms: string
    readonly signedQuantityAtoms: string
  }[]
}

type ProtectionReleaseReadback = Pick<
  BrokerReadShape,
  'orderByClientId' | 'orderById' | 'orders' | 'positions' | 'account'
>

export const VerifiedProtectionReleaseSchema = Schema.TaggedStruct('VerifiedProtectionRelease', {
  command: NativeProtectionCancelCommandSchema,
  acceptedAt: UtcInstantSchema,
  checkedAt: UtcInstantSchema,
  root: BrokerOrderReadResultSchema,
  retainedBrackets: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        intentId: Sha256Schema,
        root: BrokerOrderReadResultSchema,
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(maximumRetainedProtections)),
  ),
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

const isWorkingStatus = (status: OrderStatus): boolean =>
  status === OrderStatus.New || status === OrderStatus.Pending || status === OrderStatus.PartiallyFilled

const currentOrder = (
  order: Order,
  observedAt: string,
  command: NativeProtectionCancelCommand,
  requirePostRequestCancel: boolean,
) => {
  const status = alpacaOrderStatusToContract(order.status)
  if (
    order.observedAt !== observedAt ||
    order.replaces !== undefined ||
    order.replacedBy !== undefined ||
    order.replacedAt !== undefined ||
    (order.canceledAt !== undefined && status !== OrderStatus.Canceled) ||
    (order.expiredAt !== undefined && status !== OrderStatus.Expired) ||
    (order.failedAt !== undefined && status !== OrderStatus.Rejected) ||
    (order.filledQuantityAtoms === '0' &&
      (order.filledAt !== undefined || order.filledAveragePriceMicros !== undefined))
  )
    return false
  const asOf = parseUtcMillis(observedAt)
  if (asOf === undefined) return false
  for (const at of [
    order.createdAt,
    order.updatedAt,
    order.filledAt,
    order.canceledAt,
    order.failedAt,
    order.expiredAt,
  ]) {
    if (at !== undefined) {
      const atMs = parseUtcMillis(at)
      if (atMs === undefined || atMs > asOf) return false
    }
  }
  if (!requirePostRequestCancel) return true
  const canceled = order.canceledAt ?? order.updatedAt
  // A partially consumed leg needs positive evidence of a post-request cancellation.
  if (canceled === undefined) return order.filledQuantityAtoms === '0'
  const canceledMs = parseUtcMillis(canceled)
  const requestedMs = parseUtcMillis(command.requestedAt)
  return canceledMs !== undefined && requestedMs !== undefined && canceledMs >= requestedMs
}

const verifiedRetainedProtection = (
  basis: ProtectionReleaseBasis,
  intent: Intent,
  read: ReadResult<Order>,
): readonly [string, string] | undefined => {
  const { command, trigger } = basis
  if (intent.protection === undefined) return undefined
  const isBracket = isBracketProtection(intent.protection)
  const isOco = isOcoProtection(intent.protection)
  if (!isBracket && !isOco) return undefined
  const { value: parent } = read
  const state = trigger.evidence.portfolio.brokerState
  const known = state.orders.filter((order) => order.intentId === intent.intentId)
  const signed = isEquityShortProtection(intent.protection) ? `-${intent.quantityAtoms}` : intent.quantityAtoms
  const legs = verifyProtectionGroup(parent, {
    symbol: intent.symbol,
    quantityAtoms: intent.quantityAtoms,
    protection: intent.protection,
  })
  if (Result.isFailure(legs)) return undefined
  const workingLegs = isBracket ? legs.success : [parent, ...legs.success]
  const allOrders = [parent, ...legs.success]
  const valid =
    intent.accountId === command.accountId &&
    intent.symbol !== basis.protectionIntent.symbol &&
    state.positions.some(
      (position) =>
        position.symbol === intent.symbol &&
        position.accountId === command.accountId &&
        position.quantityAtoms === signed,
    ) &&
    parent.clientOrderId === intent.clientOrderId &&
    (isBracket
      ? alpacaOrderStatusToContract(parent.status) === OrderStatus.Filled &&
        parent.filledQuantityAtoms === intent.quantityAtoms &&
        known.length === 3
      : alpacaOrderStatusToContract(parent.status) === OrderStatus.New &&
        parent.filledQuantityAtoms === '0' &&
        known.length === 2) &&
    workingLegs.length === 2 &&
    workingLegs.every(
      (leg) =>
        leg.quantityAtoms === intent.quantityAtoms &&
        leg.filledQuantityAtoms === '0' &&
        (alpacaOrderStatusToContract(leg.status) === OrderStatus.New ||
          (alpacaOrderTypeToContract(leg.orderType) === OrderType.StopLimit && isAlpacaHeldOrderStatus(leg.status))),
    ) &&
    allOrders.every(
      (order) =>
        currentOrder(order, read.evidence.observedAt, command, false) &&
        order.accountId === command.accountId &&
        order.symbol === intent.symbol &&
        known.some((prior) => unchanged(prior, order) && prior.status === alpacaOrderStatusToContract(order.status)),
    )
  if (!valid) return undefined
  const [first, second] = workingLegs.map((leg) => leg.brokerOrderId).sort(compareCodePoint)
  return first !== undefined && second !== undefined && first < second ? [first, second] : undefined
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
    const { protectionIntent, retainedIntents, command, acceptedAt, trigger, postedFills } = basis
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
    const position = state?.positions.find((p) => p.symbol === protectionIntent.symbol)
    const postedInventory =
      retainedIntents.length <= maximumRetainedProtections &&
      state?.positions.length === retainedIntents.length + 1 &&
      (retainedIntents.length === 0 || portfolio.concurrentDisjointPositions === true) &&
      new Set([protectionIntent.symbol, ...retainedIntents.map((intent) => intent.symbol)]).size ===
        state.positions.length &&
      new Set([command.intentId, ...retainedIntents.map((intent) => intent.intentId)]).size ===
        state.positions.length &&
      position?.accountId === command.accountId &&
      BigInt(position.quantityAtoms) !== 0n &&
      postedFills.reduce((sum, fill) => sum + BigInt(fill.signedQuantityAtoms), 0n) === BigInt(position.quantityAtoms)
    const known = state?.orders.filter(({ intentId }) => intentId === command.intentId) ?? []
    const knownGroup =
      state !== undefined &&
      !state.orders.some(
        (order) =>
          order.intentId !== command.intentId &&
          !retainedIntents.some((intent) => intent.intentId === order.intentId) &&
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

    const [root, retained] = yield* Effect.all(
      [
        read.orderByClientId(protectionIntent.clientOrderId),
        Effect.forEach(
          retainedIntents,
          (intent) => read.orderByClientId(intent.clientOrderId).pipe(Effect.map((row) => ({ intent, root: row }))),
          { concurrency: maximumRetainedProtections },
        ),
      ],
      { concurrency: 2 },
    )
    const legs = verifyProtectionGroup(root.value, {
      symbol: protectionIntent.symbol,
      quantityAtoms: protectionIntent.quantityAtoms,
      protection,
    })
    const retainedLegs = new Map<string, string>()
    const roots = [root.value, ...retained.map((item) => item.root.value)]
    const allOrders = roots.flatMap((parent) => [parent, ...(parent.legs ?? [])])
    const brokerGroup =
      Result.isSuccess(legs) &&
      roots.every(
        (parent) => parent.parentBrokerOrderId === undefined && parent.legs?.every((leg) => leg.legs === undefined),
      ) &&
      new Set(allOrders.map((order) => order.brokerOrderId)).size === allOrders.length &&
      new Set(allOrders.map((order) => order.clientOrderId)).size === allOrders.length &&
      root.value.clientOrderId === protectionIntent.clientOrderId &&
      root.evidence.observedAt >= acceptedAt &&
      retained.every(({ intent, root: row }) => {
        if (row.evidence.observedAt < acceptedAt) return false
        const ids = verifiedRetainedProtection(basis, intent, row)
        if (ids === undefined) return false
        for (const id of ids) retainedLegs.set(id, intent.symbol)
        return true
      })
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
        group.every((order) => {
          const member = known.find((candidate) => unchanged(candidate, order))
          if (member === undefined) return false
          const observedStatus = alpacaOrderStatusToContract(order.status)
          const expectedFill =
            postedFills.find(({ orderId }) => orderId === order.brokerOrderId)?.filledQuantityAtoms ?? '0'
          if (order.filledQuantityAtoms !== expectedFill) return false
          if (order.filledQuantityAtoms !== '0' && order.filledAt !== undefined) {
            const filledAtMs = parseUtcMillis(order.filledAt)
            const reconciledAtMs = parseUtcMillis(state.reconciliation.reconciledAt)
            if (filledAtMs === undefined || reconciledAtMs === undefined || filledAtMs > reconciledAtMs) return false
          }
          if (isWorkingStatus(member.status)) {
            return (
              observedStatus === OrderStatus.Canceled &&
              currentOrder(
                order,
                root.evidence.observedAt,
                command,
                order.brokerOrderId === command.brokerOrderId || order.filledQuantityAtoms !== '0',
              )
            )
          }
          return (
            terminalOrderStatuses.has(observedStatus) &&
            observedStatus === member.status &&
            currentOrder(order, root.evidence.observedAt, command, false)
          )
        }),
    })
    if (!groupChecked.matches('ReadAccount')) return { _tag: 'Unproven', reason: groupChecked.value } as const

    const heldStopIds = retained.flatMap(({ intent, root: row }) => {
      if (intent.protection === undefined) return []
      const candidates = isBracketProtection(intent.protection)
        ? (row.value.legs ?? [])
        : [row.value, ...(row.value.legs ?? [])]
      return candidates
        .filter(
          (leg) =>
            alpacaOrderTypeToContract(leg.orderType) === OrderType.StopLimit && isAlpacaHeldOrderStatus(leg.status),
        )
        .map((leg) => leg.brokerOrderId)
    })
    const {
      account,
      openOrders: listed,
      positions,
      prefetchedHeldStops,
    } = yield* Effect.all(
      {
        account: read.account,
        openOrders: read.orders({ status: OrderCollection.Open, limit: retained.length === 0 ? 1 : ordersPageSize }),
        positions: read.positions,
        prefetchedHeldStops: Effect.forEach(
          heldStopIds,
          (id) =>
            read.orderById(id).pipe(
              Effect.result,
              Effect.map((outcome) => [id, outcome] as const),
            ),
          { concurrency: maximumRetainedProtections },
        ),
      },
      { concurrency: 4 },
    )
    const prefetchedById = new Map(prefetchedHeldStops)
    const directObservedAt: string[] = []
    const lookupHeldStop: ProtectionReleaseReadback['orderById'] = (id) => {
      const prefetched = prefetchedById.get(id)
      if (prefetched === undefined) {
        return read.orderById(id).pipe(
          Effect.tap((confirmed) =>
            Effect.sync(() => {
              directObservedAt.push(confirmed.evidence.observedAt)
            }),
          ),
        )
      }
      prefetchedById.delete(id)
      return Effect.fromResult(prefetched).pipe(
        Effect.tap((confirmed) =>
          Effect.sync(() => {
            directObservedAt.push(confirmed.evidence.observedAt)
          }),
        ),
      )
    }
    // Reuse normal reconciliation's exact nested/list comparison, including an
    // independent direct read for a held stop omitted from Alpaca's open filter.
    // Retained held stops are prefetched alongside the account/open/positions hop
    // to keep the release readback within two HTTP round-trips.
    const retainedRoots = retained.map((item) => item.root)
    const lastRoot = retainedRoots.reduce(
      (latest, row) => (row.evidence.observedAt > latest ? row.evidence.observedAt : latest),
      root.evidence.observedAt,
    )
    const openOrders =
      retained.length === 0
        ? listed
        : yield* completeOpenOrders(listed, { rows: retainedRoots, observedAt: lastRoot }, lookupHeldStop)
    const checkedAtMs = yield* Clock.currentTimeMillis
    const openOrdersMatch =
      openOrders.value.length === retainedLegs.size &&
      new Set(openOrders.value.map((order) => order.brokerOrderId)).size === retainedLegs.size &&
      openOrders.value.every(
        (order) => order.accountId === command.accountId && retainedLegs.get(order.brokerOrderId) === order.symbol,
      )
    const accountChecked = getNextSnapshot(protectionReleaseMachine, groupChecked, {
      type: 'CHECK_ACCOUNT',
      fresh: [
        acceptedAt,
        root.evidence.observedAt,
        ...retainedRoots.map((row) => row.evidence.observedAt),
        ...directObservedAt,
        account.evidence.observedAt,
        listed.evidence.observedAt,
        openOrders.evidence.observedAt,
        positions.evidence.observedAt,
      ].every((observedAt) => {
        const observedAtMs = parseUtcMillis(observedAt)
        if (observedAtMs === undefined) return false
        const age = checkedAtMs - observedAtMs
        return Number.isFinite(age) && age >= 0 && age < maximumObservationAgeMs
      }),
      unchanged:
        [account, listed, openOrders, positions].every(({ evidence }) => evidence.observedAt >= lastRoot) &&
        directObservedAt.every((observedAt) => observedAt >= lastRoot) &&
        account.value.observedAt === account.evidence.observedAt &&
        positions.value.every(
          (p) => p.observedAt === positions.evidence.observedAt && p.accountId === command.accountId,
        ) &&
        account.value.id === command.accountId &&
        account.value.cashMicros === state.account.cashMicros &&
        openOrdersMatch &&
        openOrders.value.every(
          (order) => order.observedAt >= lastRoot && Date.parse(order.observedAt) <= checkedAtMs,
        ) &&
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
      ...(retained.length === 0
        ? {}
        : { retainedBrackets: retained.map(({ intent, root }) => ({ intentId: intent.intentId, root })) }),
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
