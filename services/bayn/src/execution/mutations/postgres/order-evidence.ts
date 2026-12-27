import { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'

import { OrderClass, type Order } from '../../../broker/alpaca/model'
import { verifyProtectionGroup } from '../../../broker/alpaca/protection-group'
import { orderObservation } from '../../../broker/observations'
import { makeBrokerEventInterpreter } from '../../../db/execution-store/broker-events'
import { strictParseOptions, UtcInstantSchema } from '../../../schemas'
import { parseUtcMillis } from '../../../time'
import { isStopProtection, NativeProtectionSchema } from '../../contracts'
import type { WriterFenceService } from '../../writer-fence'
import { storeError } from '../decisions'
import { MutationStoreError, type MutationOutcomeInput, type OutcomeStoreOperation } from '../model'

const ProtectionRows = Schema.Tuple([Schema.Struct({ protection: Schema.NullOr(NativeProtectionSchema) })])

/** Retain broker identities with the acknowledgement; only financial reconciliation may post money. */
export const retainMutationOrder = (
  sql: PgClient.PgClient,
  fence: WriterFenceService,
  operation: OutcomeStoreOperation,
  input: MutationOutcomeInput,
  order: Order,
): Effect.Effect<{ readonly allDeduplicated: boolean }, MutationStoreError> =>
  Effect.gen(function* () {
    const invalid = (message: string, cause?: unknown) =>
      storeError({ operation, failure: 'invariant', message, ...(cause === undefined ? {} : { cause }) })
    const evidence = input.evidence
    if (
      evidence === undefined ||
      input.brokerOrderId !== order.brokerOrderId ||
      order.parentBrokerOrderId !== undefined
    )
      return yield* invalid('mutation order requires its exact root identity and response evidence')
    const responseChildren = order.legs ?? []
    // A known acceptance can precede the provider's first versioned order observation. Keep the acknowledgement
    // durable, while canonical reconciliation owns any group whose actual provider version is still absent.
    if (order.updatedAt === undefined || responseChildren.some((child) => child.updatedAt === undefined))
      return { allDeduplicated: false }
    const orderObservedMs = parseUtcMillis(order.observedAt)
    const evidenceObservedMs = parseUtcMillis(evidence.observedAt)
    if (
      !Schema.is(UtcInstantSchema)(order.observedAt) ||
      orderObservedMs === undefined ||
      evidenceObservedMs === undefined ||
      orderObservedMs > evidenceObservedMs ||
      responseChildren.some((child) => child.observedAt !== order.observedAt)
    )
      return yield* invalid('mutation order observation must precede completion and share its nested response clock')
    // The mutation adapter records completion after normalization. Preserve the response's earlier observation
    // clock on order events, and the original completion/routing evidence on the mutation acknowledgement.
    const observationEvidence = { ...evidence, observedAt: order.observedAt }
    const parent = yield* Effect.fromResult(orderObservation(order, observationEvidence, input.intentId)).pipe(
      Effect.mapError((cause) => invalid('mutation parent order failed normalization', cause)),
    )
    if (parent._tag !== 'Order') return yield* invalid('mutation response did not normalize to an order')
    const terms = parent.order
    const [binding] = yield* sql`SELECT protection FROM intents
      WHERE intent_id = ${input.intentId} AND account_id = ${terms.accountId}
        AND client_order_id = ${terms.clientOrderId} AND symbol = ${terms.symbol}
        AND side = ${terms.side} AND order_type = ${terms.orderType} AND time_in_force = ${terms.timeInForce}
        AND quantity_atoms = ${terms.quantityAtoms ?? null}::numeric
        AND limit_price_micros IS NOT DISTINCT FROM ${terms.limitPriceMicros ?? null}::numeric`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ProtectionRows, strictParseOptions)),
      Effect.mapError((cause) => invalid('mutation order differs from its retained immutable intent', cause)),
    )
    const protection = binding.protection
    if (
      terms.notionalMicros !== undefined ||
      order.stopPriceMicros !==
        (protection !== null && isStopProtection(protection) ? protection.stopPriceMicros : undefined)
    )
      return yield* invalid('mutation order differs from its retained quantity or stop terms')
    let children: readonly Order[] = []
    if (protection !== null && !isStopProtection(protection)) {
      if (terms.quantityAtoms === undefined) return yield* invalid('protected mutation order has no quantity')
      children = yield* Effect.fromResult(
        verifyProtectionGroup(order, { symbol: terms.symbol, quantityAtoms: terms.quantityAtoms, protection }),
      ).pipe(Effect.mapError((cause) => invalid('mutation protection group differs from its immutable intent', cause)))
    } else if (order.orderClass !== OrderClass.Simple || (order.legs?.length ?? 0) !== 0) {
      return yield* invalid('unprotected mutation order contains unexpected broker children')
    }
    const events = makeBrokerEventInterpreter(sql, fence)
    let allDeduplicated = (yield* events.ingest(parent)).deduplicated
    for (const child of children) {
      const observed = yield* Effect.fromResult(orderObservation(child, observationEvidence, input.intentId)).pipe(
        Effect.mapError((cause) => invalid('mutation protection child failed normalization', cause)),
      )
      if (observed._tag !== 'Order') return yield* invalid('mutation child did not normalize to an order')
      if (!(yield* events.ingest(observed)).deduplicated) allDeduplicated = false
    }
    return { allDeduplicated }
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof MutationStoreError
        ? cause
        : storeError({
            operation,
            failure: 'query',
            message: 'mutation order evidence could not be retained atomically',
            cause,
          }),
    ),
  )
