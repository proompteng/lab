import type { ReplayOpeningEquity } from './risk-valuation-query'
import { PgClient } from '@effect/sql-pg'
import { Cause, Clock, Context, Effect, Option, Result, Schema } from 'effect'

import { matchesUnfilledBracketCancel } from '../broker/alpaca/snapshot-cache'
import {
  decodeFillFreeCancelTradeUpdate,
  type DecodedFillFreeCancelTradeUpdate,
} from '../broker/trade-update-projection'
import { IntentStore, NativeProtectionCancelCommandSchema } from '../execution/intents/domain'
import {
  IntentState,
  NativeProtectionSchema,
  isBracketProtection,
  isOcoProtection,
  OrderSide,
  OrderStatus,
  OrderType,
} from '../execution/contracts'
import { VerifiedProtectionReleaseSchema, type ProtectionReleaseBasis } from '../execution/protection-release'
import { ProtectionReleaseReferenceSchema, type ProtectionReleaseReference } from '../execution/events'
import {
  maximumRetainedProtections,
  ProtectionCloseBasisSchema,
  protectionCloseReducesPosition,
  protectionReleaseCommitDeadlineAt,
} from '../execution/protection-close-basis'
import { protectionWrite, WriterFence, withWriterFence } from '../execution/writer-fence'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import { createBoundedLruMap } from '../lru'
import { JevExitTargetSchema, makeJevExitTargetSchema, type JevExitTarget } from '../jev/exit'
import { incumbentXenonPolicyDescriptor } from '../jev/setups/incumbent-policy'
import type { AnySetupDefinition, CompiledServingPolicy } from '../jev/setups/types'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { currentAccountPostingBasis, readReconciliationRiskContext } from './reconciliation'
import { ClosureDocumentPaths, jsonbInteger, jsonbText, jsonbValue } from './jsonb-paths'
import { currentUtcInstant, parseUtcMillis } from '../time'
import {
  Sha256Schema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
  isUtcSourceTimestamp,
  strictParseOptions,
} from '../schemas'

export interface ProtectionReleasePolicyOptions {
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}

const policyVersionHashOf = (options?: ProtectionReleasePolicyOptions): string =>
  (options?.servingPolicy ?? incumbentXenonPolicyDescriptor).policyVersionHash

const hasCustomServingPolicy = (options?: ProtectionReleasePolicyOptions): boolean =>
  options?.servingPolicy !== undefined &&
  options.servingPolicy.policyVersionHash !== incumbentXenonPolicyDescriptor.policyVersionHash

const exitTargetSchemaFor = (options?: ProtectionReleasePolicyOptions) =>
  hasCustomServingPolicy(options) ? makeJevExitTargetSchema(options) : JevExitTargetSchema

const makeLatchRowsSchema = (options?: ProtectionReleasePolicyOptions) =>
  Schema.Array(
    Schema.Struct({
      command: NativeProtectionCancelCommandSchema,
      acceptedAt: UtcInstantSchema,
      trigger: exitTargetSchemaFor(options),
    }),
  )

const LatchRows = makeLatchRowsSchema()

const FillRows = Schema.Array(
  Schema.Struct({
    orderId: StrictNonEmptyStringSchema,
    filledQuantityAtoms: UnsignedMicrosSchema,
    signedQuantityAtoms: SignedMicrosSchema,
    allPosted: Schema.Boolean,
  }),
)

const FrontierRows = Schema.Array(
  Schema.Struct({
    authorityGenerationHash: Sha256Schema,
    authorityVersion: StrictNonEmptyStringSchema,
    cycleVersion: StrictNonEmptyStringSchema,
    reconciliationId: Schema.NullOr(Sha256Schema),
    observationSourceRevision: Schema.NullOr(StrictNonEmptyStringSchema),
    observationQuotaGeneration: Schema.NullOr(StrictNonEmptyStringSchema),
    mutations: StrictNonEmptyStringSchema,
    protectionCommands: StrictNonEmptyStringSchema,
    latestCommand: Schema.NullOr(NativeProtectionCancelCommandSchema),
  }),
)

type ReleaseFrontier = typeof FrontierRows.value.Type

const frontierReasons = [
  ['authorityGenerationHash', 'frontier-authority-generation'],
  ['authorityVersion', 'frontier-authority-version'],
  ['cycleVersion', 'frontier-cycle-version'],
  ['reconciliationId', 'frontier-reconciliation'],
  ['observationSourceRevision', 'frontier-observation-source-revision'],
  ['observationQuotaGeneration', 'frontier-observation-quota-generation'],
  ['mutations', 'frontier-mutations'],
  ['protectionCommands', 'frontier-protection-commands'],
  ['latestCommand', 'frontier-latest-command'],
] as const

const readbackRejectionReason = (
  nowMs: number,
  maximumObservationAgeMs: number,
  basis: RetainedReleaseBasis,
  verified: typeof VerifiedProtectionReleaseSchema.Type,
) => {
  const age = nowMs - Date.parse(verified.root.evidence.observedAt)
  if (!Number.isFinite(age)) return 'invalid-age'
  if (age < 0) return 'clock-skew'
  if (age >= maximumObservationAgeMs) return 'stale-readback'
  const acceptedSpan = Date.parse(verified.checkedAt) - Date.parse(verified.acceptedAt)
  if (!Number.isFinite(acceptedSpan)) return 'invalid-age'
  if (acceptedSpan < 0) return 'clock-skew'
  if (acceptedSpan >= maximumObservationAgeMs) return 'expired-acceptance'
  if (!canonicalJsonEqualV1(basis.command, verified.command)) return 'command-mismatch'
  if (basis.acceptedAt !== verified.acceptedAt) return 'accepted-at-mismatch'
  return undefined
}

const firstFrontierMismatchReason = (expected: ReleaseFrontier, current: ReleaseFrontier) => {
  for (const [field, reason] of frontierReasons) {
    const equal =
      field === 'latestCommand'
        ? canonicalJsonEqualV1(expected.latestCommand, current.latestCommand)
        : expected[field] === current[field]
    if (!equal) return reason
  }
  return 'frontier-canonical'
}

const annotateRelease = (attributes: Readonly<Record<string, string>>) =>
  Effect.suspend(() => Effect.annotateCurrentSpan(attributes)).pipe(
    Effect.catchCause((cause) => (Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.void)),
  )

const annotateProtectionReleaseRecord = (outcome: 'recorded' | 'replayed' | 'rejected', reason?: string) =>
  annotateRelease({
    'bayn.protection_release.record.outcome': outcome,
    ...(reason === undefined ? {} : { 'bayn.protection_release.record.reason': reason }),
  })

// Only the pre-read probe owns this diagnostic. Replay and proof revalidation remain silent.
export const rejectProtectionProbe = (reason: string, active = true) =>
  Effect.as(active ? annotateRelease({ 'bayn.protection_release.probe.rejection': reason }) : Effect.void, undefined)

const ProtectionReleaseEvidence = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.protection-release-proof.v1'),
  cycleId: Sha256Schema,
  entryDecisionHash: Sha256Schema,
  baselineReconciliationId: Sha256Schema,
  baselineReconciledAt: UtcInstantSchema,
  postedFills: FillRows,
  frontier: FrontierRows.value,
  readback: VerifiedProtectionReleaseSchema,
})

export const deriveProtectionCloseBasis = (proofId: string, evidence: typeof ProtectionReleaseEvidence.Type) => {
  const { readback } = evidence
  const retained = readback.retainedBrackets
  return Schema.decodeUnknownResult(
    ProtectionCloseBasisSchema,
    strictParseOptions,
  )({
    proofId,
    accountId: readback.command.accountId,
    cycleId: evidence.cycleId,
    reconciliationId: evidence.baselineReconciliationId,
    authorityGenerationHash: evidence.frontier.authorityGenerationHash,
    protectionIntentId: readback.command.intentId,
    symbol: readback.root.value.symbol,
    ...(retained === undefined
      ? {}
      : {
          retainedBrackets: retained.map(({ intentId, root }) => ({
            intentId,
            symbol: root.value.symbol,
            signedQuantityAtoms: readback.positions.value.find((p) => p.symbol === root.value.symbol)?.quantityAtoms,
            orderIds: readback.openOrders.value
              .filter((o) => o.symbol === root.value.symbol)
              .map(({ brokerOrderId }) => brokerOrderId)
              .sort(),
          })),
        }),
    signedQuantityAtoms: evidence.postedFills
      .reduce((sum, fill) => sum + BigInt(fill.signedQuantityAtoms), 0n)
      .toString(),
    checkedAt: readback.checkedAt,
    releasedOrderIds: [readback.root.value, ...(readback.root.value.legs ?? [])]
      .map(({ brokerOrderId }) => brokerOrderId)
      .sort(),
  })
}

const readReleaseFrontier = (
  sql: PgClient.PgClient,
  accountId: string,
  cycleId: string,
  reconciledAt: string,
  admittedIntentId?: string,
) =>
  sql`
    SELECT a.generation_hash AS "authorityGenerationHash", a.version::text AS "authorityVersion",
      c.state_version::text AS "cycleVersion",
      (SELECT reconciliation_id FROM reconciliations WHERE account_id = ${accountId}
        ORDER BY reconciled_at DESC, reconciliation_id COLLATE "C" DESC LIMIT 1) AS "reconciliationId",
      (SELECT source_revision FROM broker_observations WHERE account_id = ${accountId}) AS "observationSourceRevision",
      (SELECT quota_generation::text FROM broker_observations WHERE account_id = ${accountId}) AS "observationQuotaGeneration",
      (SELECT count(*)::text FROM mutation_events m JOIN intents i USING (intent_id) WHERE i.account_id = ${accountId}
        AND m.occurred_at >= ${reconciledAt}::timestamptz
        AND NOT (m.intent_id IS NOT DISTINCT FROM ${admittedIntentId ?? null} AND m.event_type = 'SUBMIT_STARTED')) AS mutations,
      (SELECT count(*)::text FROM native_protection_cancel_commands WHERE account_id = ${accountId}
        AND requested_at >= ${reconciledAt}::timestamptz) AS "protectionCommands",
      (SELECT jsonb_build_object('intentId', x.intent_id, 'accountId', x.account_id, 'brokerOrderId', x.broker_order_id,
               'requestedAt', to_char(x.requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
       FROM native_protection_cancel_commands x JOIN intents i USING (intent_id, account_id)
       WHERE x.account_id = ${accountId} AND i.cycle_id = ${cycleId} AND NOT x.reanchor
       ORDER BY x.requested_at DESC, x.intent_id, x.broker_order_id LIMIT 1) AS "latestCommand"
    FROM authority_state a CROSS JOIN autonomous_cycles c
    WHERE a.singleton AND c.account_id = ${accountId} AND c.cycle_id = ${cycleId} AND c.state = 'ACTIVE'
      AND (${currentAccountPostingBasis(sql, accountId, reconciledAt)})
  `.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(FrontierRows, strictParseOptions)),
    Effect.map(([row]) => row),
  )

const PostReconciliationBrokerEventRows = Schema.Array(
  Schema.Struct({
    eventId: Sha256Schema,
    broker: Schema.String,
    eventKind: Schema.String,
    occurredAfterRequest: Schema.Boolean,
    updatedAfterRequest: Schema.NullOr(Schema.Boolean),
    observedInRange: Schema.Boolean,
    intentId: Schema.NullOr(Schema.String),
    brokerOrderId: Schema.NullOr(Schema.String),
    clientOrderId: Schema.NullOr(Schema.String),
    parentBrokerOrderId: Schema.NullOr(Schema.String),
    symbol: Schema.NullOr(Schema.String),
    side: Schema.NullOr(Schema.String),
    orderType: Schema.NullOr(Schema.String),
    timeInForce: Schema.NullOr(Schema.String),
    quantityAtoms: Schema.NullOr(Schema.String),
    filledQuantityAtoms: Schema.NullOr(Schema.String),
    limitPriceMicros: Schema.NullOr(Schema.String),
    stopPriceMicros: Schema.NullOr(Schema.String),
    status: Schema.NullOr(Schema.String),
  }),
)

const PostReconciliationNotificationRows = Schema.Array(
  Schema.Struct({
    eventKind: Schema.String,
    notification: Schema.NullOr(Schema.String),
    projectionOutcome: Schema.NullOr(Schema.String),
    orderEventId: Schema.NullOr(Schema.String),
    fillEventId: Schema.NullOr(Schema.String),
  }),
)

type CancelVerificationIntent = Pick<
  ProtectionReleaseBasis['protectionIntent'],
  'clientOrderId' | 'symbol' | 'quantityAtoms' | 'protection'
>

const isWorkingOrderStatus = (status: OrderStatus): boolean =>
  status === OrderStatus.New || status === OrderStatus.Pending || status === OrderStatus.PartiallyFilled

const isBoundedLegQuantity = (legQuantityAtoms: string | undefined, intentQuantityAtoms: string): boolean => {
  if (legQuantityAtoms === undefined) return false
  const leg = BigInt(legQuantityAtoms)
  return leg > 0n && leg <= BigInt(intentQuantityAtoms)
}

// Verify every post-reconciliation broker event and TradeUpdate semantically instead of freezing
// mutable arrival counters or broker_observations.generation. Any fill, reject, unrelated order,
// retained-leg update, SessionReady, or malformed frame immediately invalidates the release proof.
const verifyPostReconciliationCancelEvents = (
  sql: PgClient.PgClient,
  input: {
    readonly command: typeof NativeProtectionCancelCommandSchema.Type
    readonly protectionIntent: CancelVerificationIntent
    readonly trigger: JevExitTarget
    readonly readback?: typeof VerifiedProtectionReleaseSchema.Type
    readonly allowPendingCancelPair?: boolean
  },
) =>
  Effect.gen(function* () {
    const brokerEvent = (reason: string) => Result.fail({ category: 'frontier-broker-events' as const, reason })
    const notification = (reason: string) => Result.fail({ category: 'frontier-notifications' as const, reason })
    const { command, protectionIntent, trigger } = input
    const state = trigger.evidence.portfolio.brokerState
    const group = state.orders.filter((order) => order.intentId === command.intentId)
    const target = group.find((order) => order.brokerOrderId === command.brokerOrderId)
    if (target === undefined || target.accountId !== command.accountId || target.symbol !== protectionIntent.symbol)
      return brokerEvent('target')
    const isBracket = isBracketProtection(protectionIntent.protection)
    const isOco = isOcoProtection(protectionIntent.protection)
    if (isBracket) {
      const parent = group.find((order) => order.parentBrokerOrderId === undefined)
      const profit = group.find(
        (order) => order.parentBrokerOrderId === parent?.brokerOrderId && order.orderType === OrderType.Limit,
      )
      const stop = group.find(
        (order) => order.parentBrokerOrderId === parent?.brokerOrderId && order.orderType === OrderType.StopLimit,
      )
      if (
        group.length !== 3 ||
        !group.every((order) => order.accountId === command.accountId && order.symbol === protectionIntent.symbol) ||
        parent?.quantityAtoms !== protectionIntent.quantityAtoms ||
        parent.status !== OrderStatus.Filled ||
        parent.clientOrderId !== protectionIntent.clientOrderId ||
        parent.filledQuantityAtoms !== protectionIntent.quantityAtoms ||
        profit === undefined ||
        stop === undefined ||
        !isBoundedLegQuantity(profit.quantityAtoms, protectionIntent.quantityAtoms) ||
        !isBoundedLegQuantity(stop.quantityAtoms, protectionIntent.quantityAtoms) ||
        profit.brokerOrderId === stop.brokerOrderId ||
        profit.side !== stop.side
      )
        return brokerEvent('bracket-group')
      if (
        target.status === OrderStatus.Pending &&
        (target.orderType !== OrderType.StopLimit ||
          target.filledQuantityAtoms !== '0' ||
          (profit.status !== OrderStatus.New && profit.status !== OrderStatus.PartiallyFilled))
      )
        return brokerEvent('bracket-pending')
    } else if (isOco) {
      const parent = group.find(
        (order) => order.parentBrokerOrderId === undefined && order.orderType === OrderType.Limit,
      )
      const stop = group.find(
        (order) => order.parentBrokerOrderId === parent?.brokerOrderId && order.orderType === OrderType.StopLimit,
      )
      if (
        group.length !== 2 ||
        !group.every((order) => order.accountId === command.accountId && order.symbol === protectionIntent.symbol) ||
        parent?.quantityAtoms !== protectionIntent.quantityAtoms ||
        parent.clientOrderId !== protectionIntent.clientOrderId ||
        stop === undefined ||
        !isBoundedLegQuantity(stop.quantityAtoms, protectionIntent.quantityAtoms) ||
        parent.brokerOrderId === stop.brokerOrderId ||
        parent.side !== stop.side
      )
        return brokerEvent('oco-group')
      if (
        target.status === OrderStatus.Pending &&
        (target.orderType !== OrderType.StopLimit ||
          target.filledQuantityAtoms !== '0' ||
          (parent.status !== OrderStatus.New && parent.status !== OrderStatus.PartiallyFilled))
      )
        return brokerEvent('oco-pending')
    } else return brokerEvent('unsupported-protection')

    const allowedLegs = group.filter((order) => isWorkingOrderStatus(order.status))
    if (
      !allowedLegs.some((leg) => leg.brokerOrderId === target.brokerOrderId) ||
      allowedLegs.some((leg) => leg.quantityAtoms === undefined)
    )
      return brokerEvent('working-legs')
    const allowedById = new Map(allowedLegs.map((leg) => [leg.brokerOrderId, leg]))
    const now = yield* currentUtcInstant
    const nowMs = parseUtcMillis(now)
    const requestedMs = parseUtcMillis(command.requestedAt)
    if (nowMs === undefined || requestedMs === undefined) return brokerEvent('clock')

    const brokerEventRows = yield* sql`
      SELECT e.event_id AS "eventId",
             e.broker,
             e.event_kind AS "eventKind",
             e.occurred_at >= ${command.requestedAt}::timestamptz AS "occurredAfterRequest",
             o.broker_updated_at::timestamptz >= ${command.requestedAt}::timestamptz AS "updatedAfterRequest",
             e.observed_at BETWEEN e.occurred_at AND ${now}::timestamptz AS "observedInRange",
             o.intent_id AS "intentId",
             o.broker_order_id AS "brokerOrderId",
             o.client_order_id AS "clientOrderId",
             o.parent_broker_order_id AS "parentBrokerOrderId",
             o.symbol,
             o.side,
             o.order_type AS "orderType",
             o.time_in_force AS "timeInForce",
             o.quantity_atoms::text AS "quantityAtoms",
             o.filled_quantity_atoms::text AS "filledQuantityAtoms",
             o.limit_price_micros::text AS "limitPriceMicros",
             o.stop_price_micros::text AS "stopPriceMicros",
             o.status
      FROM broker_events e
      LEFT JOIN orders o USING (account_id, event_id)
      WHERE e.account_id = ${command.accountId}
        AND e.observed_at > ${state.reconciliation.reconciledAt}::timestamptz
    `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(PostReconciliationBrokerEventRows, strictParseOptions)))

    const verifiedOrderEventBrokerId = new Map<string, string>()
    const pendingOrderEventIds = new Set<string>()
    const canceledLegIds = new Set<string>()
    for (const row of brokerEventRows) {
      if (row.broker !== 'ALPACA' || row.eventKind !== 'ORDER') return brokerEvent('broker-event-kind')
      if (!row.occurredAfterRequest) return brokerEvent('broker-event-before-request')
      if (row.updatedAfterRequest !== true) return brokerEvent('broker-order-before-request')
      if (!row.observedInRange) return brokerEvent('broker-observation-time')
      if (row.intentId !== command.intentId || row.brokerOrderId === null) return brokerEvent('broker-order-binding')
      const prior = allowedById.get(row.brokerOrderId)
      if (
        prior === undefined ||
        row.clientOrderId !== prior.clientOrderId ||
        (row.parentBrokerOrderId ?? null) !== (prior.parentBrokerOrderId ?? null) ||
        row.symbol !== prior.symbol ||
        row.side !== prior.side ||
        row.orderType !== prior.orderType ||
        row.timeInForce !== prior.timeInForce ||
        row.quantityAtoms !== prior.quantityAtoms ||
        row.filledQuantityAtoms !== prior.filledQuantityAtoms ||
        (row.limitPriceMicros ?? null) !== (prior.limitPriceMicros ?? null) ||
        (row.stopPriceMicros ?? null) !== (prior.stopPriceMicros ?? null)
      )
        return brokerEvent('broker-order')
      verifiedOrderEventBrokerId.set(row.eventId, row.brokerOrderId)
      if (row.status === OrderStatus.Canceled) {
        canceledLegIds.add(row.brokerOrderId)
        continue
      }
      // orderObservation projects pending_cancel with an existing fill as PARTIALLY_FILLED.
      // Neither representation is terminal; both need the exact fill-free source projection below.
      const pending =
        prior.filledQuantityAtoms === '0'
          ? row.status === OrderStatus.Pending
          : prior.status === OrderStatus.PartiallyFilled &&
            row.status === OrderStatus.PartiallyFilled &&
            BigInt(prior.filledQuantityAtoms) < BigInt(prior.quantityAtoms ?? '0')
      if (!pending) return brokerEvent('broker-order')
      pendingOrderEventIds.add(row.eventId)
    }

    const [fillViolation] = yield* sql`
      SELECT 1 AS hit
      FROM broker_events e
      JOIN fills f ON f.event_id = e.event_id AND f.account_id = e.account_id
      LEFT JOIN accounting_receipts r ON r.broker_event_id = f.event_id AND r.intent_id = f.intent_id
      WHERE e.account_id = ${command.accountId}
        AND e.observed_at >= ${state.reconciliation.reconciledAt}::timestamptz
        AND (
          e.observed_at > ${state.reconciliation.reconciledAt}::timestamptz
          OR e.occurred_at > ${state.reconciliation.reconciledAt}::timestamptz
          OR r.recorded_at IS NULL
          OR r.recorded_at > ${command.requestedAt}::timestamptz
          ${
            input.readback === undefined
              ? sql``
              : sql`
                OR e.occurred_at > ${input.readback.checkedAt}::timestamptz
                OR e.observed_at > ${input.readback.checkedAt}::timestamptz
                OR e.occurred_at > ${input.readback.root.evidence.observedAt}::timestamptz
              `
          }
        )
      LIMIT 1
    `
    if (fillViolation !== undefined) return brokerEvent('broker-fill')

    const notificationRows = yield* sql`
      SELECT s.event_kind AS "eventKind",
             s.notification::text AS notification,
             p.outcome AS "projectionOutcome",
             p.order_event_id AS "orderEventId",
             p.fill_event_id AS "fillEventId"
      FROM broker_source_events s
      LEFT JOIN broker_source_event_projections p USING (account_id, event_id)
      WHERE s.account_id = ${command.accountId}
        AND s.recorded_at >= ${state.reconciliation.reconciledAt}::timestamptz
    `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(PostReconciliationNotificationRows, strictParseOptions)))

    const terminalCancels: DecodedFillFreeCancelTradeUpdate[] = []
    const verifyDecodedCancel = (notificationText: string | null) => {
      if (notificationText === null) return notification('notification-missing')
      const result = decodeFillFreeCancelTradeUpdate(notificationText, command.accountId)
      if (Result.isFailure(result)) return notification(result.failure)
      const decoded = result.success
      const prior = allowedById.get(decoded.order.brokerOrderId)
      if (prior === undefined) return notification('cancel-leg')
      if (
        decoded.order.accountId !== command.accountId ||
        decoded.order.clientOrderId !== prior.clientOrderId ||
        decoded.order.symbol !== prior.symbol ||
        decoded.order.side !== prior.side ||
        decoded.order.orderType !== prior.orderType ||
        decoded.order.timeInForce !== prior.timeInForce ||
        decoded.order.quantityAtoms !== prior.quantityAtoms ||
        decoded.order.filledQuantityAtoms !== prior.filledQuantityAtoms ||
        (decoded.order.limitPriceMicros ?? null) !== (prior.limitPriceMicros ?? null) ||
        (decoded.order.stopPriceMicros ?? null) !== (prior.stopPriceMicros ?? null) ||
        decoded.order.replaces !== undefined ||
        decoded.order.replacedBy !== undefined
      )
        return notification('cancel-order-mismatch')
      const eventAt = decoded.order.canceledAt ?? decoded.order.updatedAt ?? decoded.eventTimestamp
      const eventAtMs = parseUtcMillis(eventAt)
      if (eventAtMs === undefined || eventAtMs < requestedMs || eventAtMs > nowMs) return notification('cancel-time')
      if (decoded.brokerEvent === 'canceled') {
        terminalCancels.push(decoded)
      } else if (input.readback !== undefined) {
        // A pending update may arrive late, but it cannot supersede the broker's terminal observation.
        const { root } = input.readback
        const leg =
          root.value.brokerOrderId === prior.brokerOrderId
            ? root.value
            : root.value.legs?.find((order) => order.brokerOrderId === prior.brokerOrderId)
        const terminalAt = leg?.canceledAt ?? leg?.updatedAt ?? root.evidence.observedAt
        if (
          leg === undefined ||
          decoded.order.canceledAt !== undefined ||
          !isUtcSourceTimestamp(eventAt) ||
          !isUtcSourceTimestamp(terminalAt) ||
          compareIntradayInstants(eventAt, terminalAt) > 0
        )
          return notification('cancel-time')
      }
      return Result.succeed(decoded)
    }

    const backedPendingOrderEventIds = new Set<string>()
    for (const row of notificationRows) {
      if (row.eventKind !== 'TradeUpdate') return notification('notification-kind')
      if (row.projectionOutcome !== null) {
        if (row.projectionOutcome !== 'PROJECTED') return notification('notification-projection')
        if (row.fillEventId !== null) return notification('projected-fill')
        if (row.orderEventId === null || !verifiedOrderEventBrokerId.has(row.orderEventId))
          return notification('projected-order')
        const expectedBrokerId = verifiedOrderEventBrokerId.get(row.orderEventId)
        if (pendingOrderEventIds.has(row.orderEventId)) {
          const check = verifyDecodedCancel(row.notification)
          if (check._tag === 'Failure') return check
          const decoded = check.success
          if (decoded.brokerEvent !== 'pending_cancel' || decoded.order.brokerOrderId !== expectedBrokerId)
            return notification('pending-projection')
          backedPendingOrderEventIds.add(row.orderEventId)
        } else if (row.notification !== null && row.notification.trim() !== '{}') {
          const check = verifyDecodedCancel(row.notification)
          if (check._tag === 'Failure') return check
          const decoded = check.success
          if (decoded.brokerEvent !== 'canceled' || decoded.order.brokerOrderId !== expectedBrokerId)
            return notification('canceled-projection')
        }
      } else {
        const check = verifyDecodedCancel(row.notification)
        if (check._tag === 'Failure') return check
        const decoded = check.success
        if (decoded.brokerEvent === 'canceled') canceledLegIds.add(decoded.order.brokerOrderId)
      }
    }

    for (const pendingEventId of pendingOrderEventIds) {
      if (!backedPendingOrderEventIds.has(pendingEventId)) return brokerEvent('pending-unbacked')
    }
    // An execution ID is ambiguous unless the exact commanded take-profit and its unfilled
    // stop were both canceled in the same group. Recheck the broker read at record and use.
    const reported = terminalCancels.find((event) => event.bracketCancel?.executionId !== undefined)
    if (reported?.bracketCancel !== undefined) {
      const stop = allowedLegs.find((leg) => leg.orderType === OrderType.StopLimit)
      if (
        !isBracket ||
        target.brokerOrderId !== reported.order.brokerOrderId ||
        target.orderType !== OrderType.Limit ||
        target.status !== OrderStatus.New ||
        stop?.status !== OrderStatus.Pending ||
        allowedLegs.length !== 2 ||
        allowedLegs.some(
          (leg) => leg.filledQuantityAtoms !== '0' || leg.quantityAtoms !== protectionIntent.quantityAtoms,
        )
      )
        return notification('cancel-target')
      const sibling = terminalCancels.find((event) => event.order.brokerOrderId === stop.brokerOrderId)
      if (sibling === undefined && input.allowPendingCancelPair === true && input.readback === undefined) {
        return Result.succeed(false)
      }
      if (sibling?.bracketCancel === undefined) return notification('cancel-pair')
      for (const event of terminalCancels) {
        const cancel = event.bracketCancel
        const expected =
          event.order.brokerOrderId === stop.brokerOrderId ? sibling.bracketCancel : reported.bracketCancel
        if (cancel?.groupId !== reported.bracketCancel.groupId) return notification('cancel-group')
        if (cancel.executionId !== expected.executionId || cancel.canceledAt !== expected.canceledAt)
          return notification('cancel-conflict')
        if (input.readback !== undefined) {
          const leg = input.readback.root.value.legs?.find((row) => row.brokerOrderId === event.order.brokerOrderId)
          if (leg === undefined || !matchesUnfilledBracketCancel(leg, cancel.canceledAt))
            return notification('cancel-readback')
        }
      }
    }
    return Result.succeed(allowedLegs.every((leg) => canceledLegIds.has(leg.brokerOrderId)))
  })

const PendingProtectionCycleRows = Schema.Array(Schema.Struct({ cycleId: Sha256Schema }))

/** Return the active cycle waiting on an acknowledged, unproved cancel on the latest EXACT reconciliation. */
export const readPendingProtectionReleaseCycleId = (accountId: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const [row] = yield* sql`
      WITH latest_reconciliation AS (
        SELECT reconciliation_id
        FROM reconciliations
        WHERE account_id = ${accountId}
        ORDER BY reconciled_at DESC, reconciliation_id COLLATE "C" DESC
        LIMIT 1
      ), latest_cancel AS (
        SELECT c.intent_id, c.account_id, c.broker_order_id, c.requested_at, c.exit_target, i.cycle_id
        FROM native_protection_cancel_commands c
        JOIN intents i USING (intent_id, account_id)
        JOIN autonomous_cycles ac ON ac.cycle_id = i.cycle_id AND ac.account_id = i.account_id AND ac.state = 'ACTIVE'
        WHERE c.account_id = ${accountId} AND NOT c.reanchor
        ORDER BY c.requested_at DESC, c.intent_id, c.broker_order_id
        LIMIT 1
      )
      SELECT lc.cycle_id AS "cycleId"
      FROM latest_cancel lc
      JOIN native_protection_cancel_receipts r
        USING (intent_id, account_id, broker_order_id, requested_at)
      JOIN latest_reconciliation lr
        ON lr.reconciliation_id = lc.exit_target #>> '{evidence,portfolio,brokerState,reconciliation,reconciliationId}'
      JOIN reconciliations e
        ON e.account_id = lc.account_id
        AND e.status = 'EXACT'
        AND e.reconciliation_id = lr.reconciliation_id
        AND e.content_hash = lc.exit_target #>> '{evidence,portfolio,brokerState,reconciliation,contentHash}'
      WHERE lc.exit_target IS NOT NULL
        AND lc.requested_at < (lc.exit_target ->> 'commitDeadlineAt')::timestamptz
        AND NOT EXISTS (
          SELECT 1 FROM protection_release_proofs p
          WHERE p.intent_id = lc.intent_id
            AND p.broker_order_id = lc.broker_order_id
            AND p.requested_at = lc.requested_at
        )
        AND NOT EXISTS (
          SELECT 1 FROM autonomous_cycle_paper_closures closure
          WHERE closure.cycle_id = lc.cycle_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM broker_events be
          WHERE be.account_id = lc.account_id
            AND be.observed_at >= e.reconciled_at
            AND (
              (be.event_kind <> 'ORDER' AND (be.observed_at > e.reconciled_at OR be.occurred_at > e.reconciled_at))
              OR EXISTS (
                SELECT 1 FROM fills f
                LEFT JOIN accounting_receipts ar ON ar.broker_event_id = f.event_id AND ar.intent_id = f.intent_id
                WHERE f.event_id = be.event_id
                  AND f.account_id = be.account_id
                  AND (
                    be.observed_at > e.reconciled_at
                    OR be.occurred_at > e.reconciled_at
                    OR ar.recorded_at IS NULL
                    OR ar.recorded_at > lc.requested_at
                  )
              )
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM broker_activity_events bae
          WHERE bae.account_id = lc.account_id
            AND bae.recorded_at > e.reconciled_at
        )
        AND NOT EXISTS (
          SELECT 1 FROM mutation_events me
          JOIN intents mi USING (intent_id)
          WHERE mi.account_id = lc.account_id
            AND me.occurred_at >= e.reconciled_at
        )
        AND NOT EXISTS (
          SELECT 1 FROM broker_source_events bse
          LEFT JOIN broker_source_event_projections bsep USING (account_id, event_id)
          WHERE bse.account_id = lc.account_id
            AND bse.recorded_at >= e.reconciled_at
            AND (
              bse.event_kind <> 'TradeUpdate'
              OR bsep.fill_event_id IS NOT NULL
              OR (bsep.outcome IS NOT NULL AND bsep.outcome <> 'PROJECTED')
              OR (
                bsep.outcome IS NULL
                AND COALESCE(bse.notification ->> 'frameJson', '') !~ '"event"[[:space:]]*:[[:space:]]*"(canceled|pending_cancel)"'
              )
            )
        )
    `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(PendingProtectionCycleRows, strictParseOptions)))
    return row?.cycleId
  })

/** Read the latest accepted cancellation and the signed fill basis that was already posted at that command. */
export const readProtectionReleaseBasis = (
  accountId: string,
  cycleId: string,
  probe?: {
    readonly coalescingDelayMs: number
    readonly maximumReadMs: number
    readonly maximumAgeMs: number
    readonly onRejection?: (reason: string) => void
  },
  options?: ProtectionReleasePolicyOptions,
) =>
  Effect.gen(function* () {
    const reject = (reason: string) => {
      probe?.onRejection?.(reason)
      return rejectProtectionProbe(reason, probe !== undefined)
    }
    const sql = yield* PgClient.PgClient
    const latchSchema = hasCustomServingPolicy(options) ? makeLatchRowsSchema(options) : LatchRows
    const [latch] = yield* sql`
      WITH latest AS (
        SELECT c.* FROM native_protection_cancel_commands c JOIN intents i USING (intent_id, account_id)
        WHERE c.account_id = ${accountId} AND i.cycle_id = ${cycleId} AND NOT c.reanchor
        ORDER BY c.requested_at DESC, c.intent_id, c.broker_order_id
        LIMIT 1
      )
      SELECT jsonb_build_object(
               'intentId', c.intent_id, 'accountId', c.account_id, 'brokerOrderId', c.broker_order_id,
               'requestedAt', to_char(c.requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
             ) AS command,
             to_char(r.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "acceptedAt",
             c.exit_target AS trigger
      FROM latest c
      JOIN native_protection_cancel_receipts r USING (intent_id, account_id, broker_order_id, requested_at)
      JOIN reconciliations e ON e.account_id = c.account_id AND e.status = 'EXACT'
        AND e.reconciliation_id = c.exit_target #>> '{evidence,portfolio,brokerState,reconciliation,reconciliationId}'
        AND e.content_hash = c.exit_target #>> '{evidence,portfolio,brokerState,reconciliation,contentHash}'
      WHERE c.exit_target IS NOT NULL
    `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(latchSchema, strictParseOptions)))
    if (latch === undefined) return yield* reject('no-latch')
    if (latch.command.requestedAt >= latch.trigger.commitDeadlineAt) return yield* reject('commit-deadline')

    const intents = yield* IntentStore
    const stored = yield* intents.read(latch.command.intentId)
    if (Option.isNone(stored)) return yield* reject('missing-intent')
    const reconciliation = latch.trigger.evidence.portfolio.brokerState.reconciliation
    const load = readReleaseFrontier(sql, accountId, cycleId, reconciliation.reconciledAt)
    const checkFrontier = (allowPendingCancelPair: boolean) =>
      Effect.gen(function* () {
        const candidate = yield* load
        if (candidate === undefined) return yield* reject('frontier-unavailable')
        if (candidate.authorityGenerationHash !== stored.value.intent.authorityGenerationHash)
          return yield* reject('frontier-authority-generation')
        if (candidate.reconciliationId !== reconciliation.reconciliationId)
          return yield* reject('frontier-reconciliation')
        if (candidate.mutations !== '0') return yield* reject('frontier-mutations')
        if (candidate.protectionCommands !== '1') return yield* reject('frontier-protection-commands')
        if (!canonicalJsonEqualV1(candidate.latestCommand, latch.command))
          return yield* reject('frontier-latest-command')
        const cancelCheck = yield* verifyPostReconciliationCancelEvents(sql, {
          command: latch.command,
          protectionIntent: stored.value.intent,
          trigger: latch.trigger,
          allowPendingCancelPair,
        })
        if (cancelCheck._tag === 'Failure') return yield* reject(cancelCheck.failure.reason)
        return { frontier: candidate, allCanceled: cancelCheck.success }
      })
    let initialWaitMs = 0
    if (probe !== undefined && probe.coalescingDelayMs > 0) {
      const now = yield* Clock.currentTimeMillis
      const accepted = Date.parse(latch.acceptedAt)
      const deadline = accepted + probe.maximumAgeMs
      const waitMs = Math.max(0, accepted + probe.coalescingDelayMs - now)
      if (now >= accepted && waitMs > 0 && now + waitMs + probe.maximumReadMs < deadline) {
        initialWaitMs = waitMs
      }
    }
    let checked = yield* checkFrontier(initialWaitMs > 0)
    if (checked === undefined) return undefined
    // If Alpaca has not yet emitted canceled for every working leg, give it at most one
    // coalescing interval from acceptance so readback avoids an unnecessary premature miss.
    if (probe !== undefined && !checked.allCanceled) {
      const now = yield* Clock.currentTimeMillis
      const accepted = Date.parse(latch.acceptedAt)
      const deadline = accepted + probe.maximumAgeMs
      const waitMs = Math.max(0, accepted + probe.coalescingDelayMs - now)
      if (now >= accepted && waitMs > 0 && now + waitMs + probe.maximumReadMs < deadline) {
        yield* Effect.sleep(waitMs)
        checked = yield* checkFrontier(false)
        if (checked === undefined) return undefined
      } else if (initialWaitMs > 0) {
        checked = yield* checkFrontier(false)
        if (checked === undefined) return undefined
      }
    }
    const book = latch.trigger.evidence.portfolio.brokerState
    const openPositions = book.positions.filter((position) => BigInt(position.quantityAtoms) !== 0n)
    if (
      openPositions.length < 1 ||
      openPositions.length > 1 + maximumRetainedProtections ||
      openPositions.length !== book.positions.length
    )
      return yield* reject('position-count')
    if (
      new Set(openPositions.map((position) => position.symbol)).size !== openPositions.length ||
      !openPositions.some((position) => position.symbol === stored.value.intent.symbol)
    )
      return yield* reject('sibling-position')
    const retainedIntents: ProtectionReleaseBasis['retainedIntents'][number][] = []
    for (const otherPosition of openPositions) {
      if (otherPosition.symbol === stored.value.intent.symbol) continue
      const otherWorking = book.orders.filter(
        (order) => order.symbol === otherPosition.symbol && isWorkingOrderStatus(order.status),
      )
      // Avoid charging the broker for any group that cannot pass the independent readback.
      const otherId = otherWorking[0]?.intentId
      if (
        otherWorking.length !== 2 ||
        otherId === undefined ||
        otherWorking.some((order) => order.intentId !== otherId || order.status === OrderStatus.PartiallyFilled)
      )
        return yield* reject('sibling-legs')
      const other = yield* intents.read(otherId)
      if (
        Option.isNone(other) ||
        other.value.intent.intentId !== otherId ||
        other.value.intent.symbol !== otherPosition.symbol ||
        other.value.intent.accountId !== accountId ||
        (!isBracketProtection(other.value.intent.protection) && !isOcoProtection(other.value.intent.protection))
      )
        return yield* reject('sibling-intent')
      retainedIntents.push(other.value.intent)
    }
    const postedFills = yield* sql`
      SELECT f.broker_order_id AS "orderId",
             sum(abs(t.quantity_delta_atoms))::text AS "filledQuantityAtoms",
             sum(t.quantity_delta_atoms)::text AS "signedQuantityAtoms",
             bool_and(r.recorded_at IS NOT NULL AND r.recorded_at <= ${latch.command.requestedAt}::timestamptz) AS "allPosted"
      FROM accounting_transactions t
      JOIN intents i ON i.intent_id = t.intent_id AND i.account_id = t.account_id
      JOIN fills f ON f.event_id = t.broker_event_id AND f.account_id = t.account_id AND f.symbol = t.symbol
      LEFT JOIN accounting_receipts r ON r.broker_event_id = t.broker_event_id AND r.intent_id = t.intent_id
      WHERE t.account_id = ${accountId} AND i.cycle_id = ${cycleId} AND t.symbol = ${stored.value.intent.symbol}
        AND t.occurred_at <= ${latch.command.requestedAt}::timestamptz
      GROUP BY f.broker_order_id
      ORDER BY f.broker_order_id
    `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(FillRows, strictParseOptions)))
    if (postedFills.some((fill) => !fill.allPosted)) return yield* reject('unposted-fills')
    return {
      ...latch,
      protectionIntent: stored.value.intent,
      retainedIntents,
      postedFills,
      frontier: checked.frontier,
    } satisfies ProtectionReleaseBasis & { readonly frontier: ReleaseFrontier }
  })

type RetainedReleaseBasis = NonNullable<Effect.Success<ReturnType<typeof readProtectionReleaseBasis>>>

/** Recover an already-committed release proof bound to this exact account and single-use read claim. */
export const readProtectionReleaseReferenceByClaim = (accountId: string, claimId: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const [reference] = yield* sql`
      SELECT p.proof_id AS "proofId", i.cycle_id AS "cycleId", p.evidence #>> '{readback,checkedAt}' AS "checkedAt"
      FROM protection_release_proofs p
      JOIN protection_release_read_claims rc
        ON rc.claim_id = p.read_claim_id
        AND rc.intent_id = p.intent_id
        AND rc.broker_order_id = p.broker_order_id
        AND rc.requested_at = p.requested_at
      JOIN native_protection_cancel_commands c
        ON c.intent_id = p.intent_id
        AND c.account_id = ${accountId}
        AND c.broker_order_id = p.broker_order_id
        AND c.requested_at = p.requested_at
      JOIN intents i
        ON i.intent_id = p.intent_id
        AND i.account_id = c.account_id
      JOIN autonomous_cycles ac
        ON ac.cycle_id = i.cycle_id
        AND ac.account_id = i.account_id
      WHERE p.read_claim_id = ${claimId}
        AND NOT c.reanchor
        AND c.exit_target IS NOT NULL
        AND p.evidence->>'cycleId' = i.cycle_id
        AND p.evidence #>> '{readback,command,accountId}' = ${accountId}
    `.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ProtectionReleaseReferenceSchema), strictParseOptions)),
    )
    return reference
  })

export const readProtectionReleaseReference = (accountId: string, cycleId: string, claimId: string) =>
  readProtectionReleaseReferenceByClaim(accountId, claimId).pipe(
    Effect.map((reference) => (reference?.cycleId === cycleId ? reference : undefined)),
  )

const withProtectionWriter = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.flatMap(WriterFence, (fence) => protectionWrite(fence, work))

/** Store readback evidence. The later order admission still needs to check its current frontier under the writer fence. */
export const recordProtectionReleaseProof = (
  basis: RetainedReleaseBasis,
  verified: typeof VerifiedProtectionReleaseSchema.Type,
  maximumObservationAgeMs: number,
  claimId: string,
) =>
  withProtectionWriter(
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const { command, trigger, frontier } = basis
      const nowMs = yield* Clock.currentTimeMillis
      const rejection = readbackRejectionReason(nowMs, maximumObservationAgeMs, basis, verified)
      if (rejection !== undefined) {
        yield* annotateProtectionReleaseRecord('rejected', rejection)
        return undefined
      }
      const reconciliation = trigger.evidence.portfolio.brokerState.reconciliation
      const current = yield* readReleaseFrontier(sql, command.accountId, trigger.cycleId, reconciliation.reconciledAt)
      if (current === undefined) {
        yield* annotateProtectionReleaseRecord('rejected', 'frontier-unavailable')
        return undefined
      }
      if (!canonicalJsonEqualV1(frontier, current)) {
        yield* annotateProtectionReleaseRecord('rejected', firstFrontierMismatchReason(frontier, current))
        return undefined
      }
      const cancelCheck = yield* verifyPostReconciliationCancelEvents(sql, {
        command,
        protectionIntent: basis.protectionIntent,
        trigger,
        readback: verified,
      })
      if (cancelCheck._tag === 'Failure') {
        yield* annotateProtectionReleaseRecord('rejected', cancelCheck.failure.category)
        return undefined
      }
      const evidence = {
        schemaVersion: 'bayn.protection-release-proof.v1',
        cycleId: trigger.cycleId,
        entryDecisionHash: trigger.entryDecisionHash,
        baselineReconciliationId: reconciliation.reconciliationId,
        baselineReconciledAt: reconciliation.reconciledAt,
        postedFills: basis.postedFills,
        frontier,
        readback: verified,
      } satisfies typeof ProtectionReleaseEvidence.Type
      const proofId = yield* Effect.fromResult(canonicalHashV1Result(evidence))
      const [inserted] = yield* sql`
        INSERT INTO protection_release_proofs (proof_id, intent_id, broker_order_id, requested_at, evidence, read_claim_id)
        SELECT ${proofId}, intent_id, broker_order_id, requested_at, ${sql.json(evidence)}, claim_id
        FROM protection_release_read_claims WHERE claim_id = ${claimId}
          AND intent_id = ${command.intentId} AND broker_order_id = ${command.brokerOrderId}
          AND requested_at = ${command.requestedAt}::timestamptz
        ON CONFLICT DO NOTHING
        RETURNING proof_id
      `
      if (inserted !== undefined) {
        yield* annotateProtectionReleaseRecord('recorded')
        return proofId
      }
      const existing = yield* readProtectionReleaseReference(command.accountId, trigger.cycleId, claimId)
      if (existing?.proofId === proofId) {
        yield* annotateProtectionReleaseRecord('replayed')
        return proofId
      }
      yield* annotateProtectionReleaseRecord(
        'rejected',
        existing === undefined ? 'claim-unavailable' : 'claim-conflict',
      )
      return undefined
    }),
  )

const makeCachedProtectionReleaseProofRowsSchema = (options?: ProtectionReleasePolicyOptions) =>
  Schema.Array(
    Schema.Struct({
      tupleVersion: StrictNonEmptyStringSchema,
      evidence: Schema.NullOr(ProtectionReleaseEvidence),
      trigger: Schema.NullOr(exitTargetSchemaFor(options)),
      clientOrderId: StrictNonEmptyStringSchema,
      symbol: StrictNonEmptyStringSchema,
      quantityAtoms: UnsignedMicrosSchema,
      protection: Schema.NullOr(NativeProtectionSchema),
    }),
  )

const CachedProtectionReleaseProofRows = makeCachedProtectionReleaseProofRowsSchema()

interface CachedProtectionReleaseProof {
  readonly tupleVersion: string
  readonly evidence: typeof ProtectionReleaseEvidence.Type
  readonly trigger: JevExitTarget
}

const verifiedProtectionReleaseProofCache = createBoundedLruMap<string, CachedProtectionReleaseProof>(16)

export interface DeferredProtectionReleaseProofBinding {
  readonly proofId: string
  readonly cycleId: string
  readonly accountId: string
  readonly entryDecisionHash: string
  readonly maximumInputAgeMs: number
  readonly policyVersionHash?: string
}

interface DeferredProtectionReleaseProofScope {
  readonly transaction: unknown
  readonly proofId: string
  deferred: DeferredProtectionReleaseProofBinding | undefined
}

const CurrentDeferredProtectionReleaseProof = Context.Reference<DeferredProtectionReleaseProofScope | undefined>(
  '@proompteng/bayn/db/protection-release/CurrentDeferredProtectionReleaseProof',
  { defaultValue: () => undefined },
)

/**
 * Defer the duplicate `withCurrentProtectionReleaseProof` check in `store.bind` during TX #3 (`beginSubmit`)
 * so the single live frontier + cancel-event verification runs inside `readProtectionSubmit('admission')` right
 * before `SUBMIT_STARTED` commits. Any racing broker notification committed after `store.bind` still fails
 * admission and rolls back the entire transaction (closure + intent + mutation).
 */
export const withDeferredProtectionReleaseProofAdmission = <A, E, R>(proofId: string, work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const tx = yield* Effect.serviceOption(sql.transactionService)
    if (Option.isNone(tx)) return yield* work
    const scope: DeferredProtectionReleaseProofScope = {
      transaction: tx.value,
      proofId,
      deferred: undefined,
    }
    const result = yield* work.pipe(Effect.provideService(CurrentDeferredProtectionReleaseProof, scope))
    if (scope.deferred !== undefined) {
      return yield* Effect.die(
        new Error('deferred protection release proof verification was not completed before transaction exit'),
      )
    }
    return result
  })

/**
 * Record that `store.bind` deferred live proof verification to the caller's `readProtectionSubmit('admission')`
 * within the exact same writer-fence transaction. Returns `true` only when an active admission scope matches.
 */
export const deferProtectionReleaseProofToAdmission = (binding: DeferredProtectionReleaseProofBinding) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const tx = yield* Effect.serviceOption(sql.transactionService)
    const scope = yield* CurrentDeferredProtectionReleaseProof
    if (scope === undefined || Option.isNone(tx) || scope.transaction !== tx.value || scope.proofId !== binding.proofId)
      return false
    scope.deferred = binding
    return true
  })

const withReadOnlySnapshot = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
      return yield* effect
    }
    return yield* sql.withTransaction(
      sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`.pipe(Effect.andThen(effect)),
    )
  })

const isProtectionReleaseProofTimingValid = (
  evidence: typeof ProtectionReleaseEvidence.Type,
  trigger: JevExitTarget,
  scope: { readonly cycleId: string; readonly accountId: string },
  maximumObservationAgeMs: number,
  nowMs: number,
): boolean => {
  const age = nowMs - Date.parse(evidence.readback.root.evidence.observedAt)
  const acceptedSpan = Date.parse(evidence.readback.checkedAt) - Date.parse(evidence.readback.acceptedAt)
  return (
    evidence.cycleId === scope.cycleId &&
    evidence.readback.command.accountId === scope.accountId &&
    evidence.readback.command.requestedAt < trigger.commitDeadlineAt &&
    Number.isFinite(age) &&
    age >= 0 &&
    age < maximumObservationAgeMs &&
    Number.isFinite(acceptedSpan) &&
    acceptedSpan >= 0 &&
    acceptedSpan < maximumObservationAgeMs
  )
}

const verifyAndConsumeProtectionReleaseProof = <A, E, R>(
  scope: {
    readonly proofId: string
    readonly cycleId: string
    readonly accountId: string
    readonly admittedIntentId?: string
  },
  maximumObservationAgeMs: number,
  consume: (evidence: typeof ProtectionReleaseEvidence.Type, trigger: JevExitTarget) => Effect.Effect<A, E, R>,
  options?: ProtectionReleasePolicyOptions,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const policyVersionHash = policyVersionHashOf(options)
    const cacheKey = `${policyVersionHash}:${scope.accountId}:${scope.cycleId}:${scope.proofId}`
    const cached = verifiedProtectionReleaseProofCache.get(cacheKey)
    const retainedTupleVersion = cached?.tupleVersion ?? null
    const proofRowsSchema = hasCustomServingPolicy(options)
      ? makeCachedProtectionReleaseProofRowsSchema(options)
      : CachedProtectionReleaseProofRows
    const [row] = yield* sql`
      WITH proof_read AS MATERIALIZED (
        SELECT
          concat_ws(':',
            current_database(),
            proof.tableoid::text,
            pg_relation_filenode(proof.tableoid)::text,
            proof.ctid::text,
            proof.xmin::text,
            proof.cmin::text,
            c.tableoid::text,
            pg_relation_filenode(c.tableoid)::text,
            c.ctid::text,
            c.xmin::text,
            c.cmin::text
          ) AS "tupleVersion",
          proof.evidence,
          c.exit_target AS trigger,
          i.client_order_id AS "clientOrderId",
          i.symbol,
          i.quantity_atoms::text AS "quantityAtoms",
          i.protection
        FROM protection_release_proofs AS proof
        JOIN native_protection_cancel_commands c USING (intent_id, broker_order_id, requested_at)
        JOIN intents i USING (intent_id, account_id)
        WHERE proof.proof_id = ${scope.proofId} AND i.cycle_id = ${scope.cycleId} AND i.account_id = ${scope.accountId}
      )
      SELECT "tupleVersion",
        CASE WHEN "tupleVersion" IS NOT DISTINCT FROM ${retainedTupleVersion}::text THEN NULL ELSE evidence END AS evidence,
        CASE WHEN "tupleVersion" IS NOT DISTINCT FROM ${retainedTupleVersion}::text THEN NULL ELSE trigger END AS trigger,
        "clientOrderId", symbol, "quantityAtoms", protection
      FROM proof_read
    `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(proofRowsSchema, strictParseOptions)))
    if (row === undefined || row.protection === null) return undefined
    let evidence: typeof ProtectionReleaseEvidence.Type
    let trigger: JevExitTarget
    if (
      row.evidence === null &&
      row.trigger === null &&
      cached !== undefined &&
      cached.tupleVersion === row.tupleVersion
    ) {
      evidence = cached.evidence
      trigger = cached.trigger
    } else {
      if (row.evidence === null || row.trigger === null) return undefined
      evidence = row.evidence
      trigger = row.trigger
      const hash = canonicalHashV1Result(evidence)
      if (
        Result.isFailure(hash) ||
        hash.success !== scope.proofId ||
        evidence.cycleId !== scope.cycleId ||
        evidence.readback.command.accountId !== scope.accountId
      )
        return undefined
      verifiedProtectionReleaseProofCache.set(cacheKey, {
        tupleVersion: row.tupleVersion,
        evidence,
        trigger,
      })
    }
    const nowMs = yield* Clock.currentTimeMillis
    if (!isProtectionReleaseProofTimingValid(evidence, trigger, scope, maximumObservationAgeMs, nowMs)) return undefined
    const current = yield* readReleaseFrontier(
      sql,
      scope.accountId,
      scope.cycleId,
      evidence.baselineReconciledAt,
      scope.admittedIntentId,
    )
    if (current === undefined || !canonicalJsonEqualV1(evidence.frontier, current)) return undefined
    const cancelCheck = yield* verifyPostReconciliationCancelEvents(sql, {
      command: evidence.readback.command,
      protectionIntent: {
        clientOrderId: row.clientOrderId,
        symbol: row.symbol,
        quantityAtoms: row.quantityAtoms,
        protection: row.protection,
      },
      trigger,
      readback: evidence.readback,
    })
    if (cancelCheck._tag === 'Failure') return undefined
    return yield* consume(evidence, trigger)
  })

/** Reopen the immutable proof under the same fence used by its consumer. */
export const withCurrentProtectionReleaseProof = <A, E, R>(
  scope: {
    readonly proofId: string
    readonly cycleId: string
    readonly accountId: string
    readonly admittedIntentId?: string
  },
  maximumObservationAgeMs: number,
  consume: (evidence: typeof ProtectionReleaseEvidence.Type, trigger: JevExitTarget) => Effect.Effect<A, E, R>,
  options?: ProtectionReleasePolicyOptions,
) => withWriterFence(verifyAndConsumeProtectionReleaseProof(scope, maximumObservationAgeMs, consume, options))

const ProtectionSubmitRows = Schema.Array(
  Schema.Struct({
    accountId: StrictNonEmptyStringSchema,
    cycleId: Sha256Schema,
    authorityGenerationHash: Sha256Schema,
    symbol: StrictNonEmptyStringSchema,
    side: Schema.Enum(OrderSide),
    orderType: Schema.Literal(OrderType.Limit),
    quantityAtoms: UnsignedMicrosSchema,
    protectionClose: ProtectionCloseBasisSchema,
    maximumAgeMs: Schema.Int.check(Schema.isGreaterThan(0)),
    expiresAt: UtcInstantSchema,
    databaseAt: UtcInstantSchema,
  }),
)

/** Reopen the already bound close under the current mutation transaction. */
export const readProtectionSubmit = (
  intentId: string,
  proofId: string,
  phase: 'admission' | 'transmission',
  submitExpiresAt?: string,
  options?: ProtectionReleasePolicyOptions,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const [row] = yield* sql`
      SELECT i.account_id AS "accountId", i.cycle_id AS "cycleId",
        i.authority_generation_hash AS "authorityGenerationHash",
        i.symbol, i.side, i.order_type AS "orderType", i.quantity_atoms::text AS "quantityAtoms",
        CASE WHEN cm.cycle_id IS NOT NULL THEN cm.protection_close ELSE fb.protection_close END AS "protectionClose",
        CASE WHEN cm.cycle_id IS NOT NULL THEN cm.maximum_input_age_ms::integer ELSE fb.maximum_age_ms END AS "maximumAgeMs",
        CASE WHEN cm.cycle_id IS NOT NULL THEN to_char(cm.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE fb.expires_at END AS "expiresAt",
        to_char(execution_account_commit_now(i.account_id) AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "databaseAt"
      FROM intents i
      JOIN autonomous_cycle_paper_closures c USING (cycle_id)
      LEFT JOIN execution_cycle_closure_metadata cm
        ON cm.cycle_id = c.cycle_id
      LEFT JOIN LATERAL (
        SELECT
          ${jsonbValue('c.document', ClosureDocumentPaths.protectionClose)} AS protection_close,
          ${jsonbInteger('c.document', ClosureDocumentPaths.maximumInputAgeMs)} AS maximum_age_ms,
          ${jsonbText('c.document', ClosureDocumentPaths.expiresAt)} AS expires_at,
          ${jsonbValue('c.document', ClosureDocumentPaths.orderedIntentIds)} AS ordered_intent_ids,
          ${jsonbText('c.document', ClosureDocumentPaths.strategyDecisionHash)} AS strategy_decision_hash,
          ${jsonbText('c.document', ClosureDocumentPaths.firstDeltaRiskDecisionId)} AS first_delta_risk_decision_id,
          ${jsonbText('c.document', ClosureDocumentPaths.protectionCloseProofId)} AS protection_close_proof_id,
          ${jsonbText('c.document', ClosureDocumentPaths.contentHash)} AS content_hash
        WHERE cm.cycle_id IS NULL
        OFFSET 0
      ) fb ON cm.cycle_id IS NULL
      WHERE i.intent_id = ${intentId} AND i.protection IS NULL AND i.order_type = 'LIMIT'
        AND i.state = ${phase === 'admission' ? IntentState.Approved : IntentState.IoStarted}
        AND (CASE WHEN cm.cycle_id IS NOT NULL THEN cm.ordered_intent_ids ELSE fb.ordered_intent_ids END) = jsonb_build_array(i.intent_id)
        AND (CASE WHEN cm.cycle_id IS NOT NULL THEN cm.strategy_decision_hash ELSE fb.strategy_decision_hash END) = i.decision_hash
        AND (CASE WHEN cm.cycle_id IS NOT NULL THEN cm.first_delta_risk_decision_id ELSE fb.first_delta_risk_decision_id END) = i.risk_decision_id
        AND (CASE WHEN cm.cycle_id IS NOT NULL THEN cm.protection_proof_id ELSE fb.protection_close_proof_id END) = ${proofId}
        AND (${phase === 'admission'} OR EXISTS (
          SELECT 1 FROM mutation_events m JOIN execution_decision_admissions a USING (event_id)
          WHERE m.intent_id = i.intent_id AND m.event_type = 'SUBMIT_STARTED'
            AND a.decision_id = (CASE WHEN cm.cycle_id IS NOT NULL THEN cm.close_decision_hash ELSE fb.content_hash END)
        ))
    `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(ProtectionSubmitRows, strictParseOptions)))
    if (
      row === undefined ||
      !protectionCloseReducesPosition(row.protectionClose, row) ||
      (submitExpiresAt !== undefined && row.databaseAt >= submitExpiresAt)
    )
      return undefined
    if (phase === 'admission') {
      // Serialize the scoped start with capture reservation until the intent becomes durably IO_STARTED.
      yield* sql`SELECT account_id FROM broker_observations WHERE account_id = ${row.accountId} FOR UPDATE`
    }
    const tx = yield* Effect.serviceOption(sql.transactionService)
    const deferredScope = yield* CurrentDeferredProtectionReleaseProof
    const deferredBinding =
      phase === 'admission' &&
      deferredScope !== undefined &&
      Option.isSome(tx) &&
      deferredScope.transaction === tx.value
        ? deferredScope.deferred
        : undefined
    const maximumAgeMs =
      deferredBinding === undefined ? row.maximumAgeMs : Math.min(row.maximumAgeMs, deferredBinding.maximumInputAgeMs)
    const expectedPolicyVersionHash = policyVersionHashOf(options)
    return yield* withCurrentProtectionReleaseProof(
      {
        proofId,
        accountId: row.accountId,
        cycleId: row.cycleId,
        ...(phase === 'admission' ? {} : { admittedIntentId: intentId }),
      },
      maximumAgeMs,
      (evidence, trigger) =>
        Effect.gen(function* () {
          if (
            deferredBinding !== undefined &&
            (deferredBinding.proofId !== proofId ||
              deferredBinding.cycleId !== row.cycleId ||
              deferredBinding.accountId !== row.accountId ||
              evidence.entryDecisionHash !== deferredBinding.entryDecisionHash ||
              (deferredBinding.policyVersionHash ?? incumbentXenonPolicyDescriptor.policyVersionHash) !==
                expectedPolicyVersionHash)
          )
            return undefined
          const proven = deriveProtectionCloseBasis(proofId, evidence)
          const commitDeadlineAt = Result.isSuccess(proven)
            ? protectionReleaseCommitDeadlineAt(trigger, proven.success.checkedAt)
            : undefined
          const now = yield* currentUtcInstant
          if (
            Result.isFailure(proven) ||
            commitDeadlineAt === undefined ||
            !canonicalJsonEqualV1(proven.success, row.protectionClose) ||
            now >= row.expiresAt ||
            now >= commitDeadlineAt ||
            row.databaseAt >= commitDeadlineAt ||
            (submitExpiresAt !== undefined && now >= submitExpiresAt)
          )
            return undefined
          if (deferredScope !== undefined && deferredBinding !== undefined) {
            deferredScope.deferred = undefined
          }
          return evidence.readback
        }),
      options,
    )
  })

export const readCurrentProtectionClose = (
  reference: ProtectionReleaseReference,
  accountId: string,
  maximumObservationAgeMs: number,
  replayOpening?: ReplayOpeningEquity,
  options?: ProtectionReleasePolicyOptions,
) =>
  withReadOnlySnapshot(
    verifyAndConsumeProtectionReleaseProof(
      { ...reference, accountId },
      maximumObservationAgeMs,
      (evidence, trigger) =>
        Effect.gen(function* () {
          const basis = deriveProtectionCloseBasis(reference.proofId, evidence)
          const commitDeadlineAt = Result.isSuccess(basis)
            ? protectionReleaseCommitDeadlineAt(trigger, basis.success.checkedAt)
            : undefined
          const brokerState = trigger.evidence.portfolio.brokerState
          const now = yield* currentUtcInstant
          if (
            Result.isFailure(basis) ||
            commitDeadlineAt === undefined ||
            reference.checkedAt !== basis.success.checkedAt ||
            trigger.entryDecisionHash !== evidence.entryDecisionHash ||
            brokerState.reconciliation.reconciliationId !== evidence.baselineReconciliationId ||
            now >= commitDeadlineAt
          )
            return undefined
          const sql = yield* PgClient.PgClient
          const riskContext = yield* readReconciliationRiskContext(
            sql,
            { now: sql`${now}::timestamptz` },
            accountId,
            evidence.baselineReconciledAt,
            0,
            replayOpening,
          )
          if (
            riskContext.authority?.generationHash !== basis.success.authorityGenerationHash ||
            String(riskContext.authority.version) !== evidence.frontier.authorityVersion
          )
            return undefined
          return {
            _tag: 'ProtectionRelease' as const,
            trigger,
            protectionClose: basis.success,
            reconciliation: { brokerState, riskContext },
          }
        }),
      options,
    ),
  )
