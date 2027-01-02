import { expect } from 'bun:test'
import { Effect, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { cancellationIdentity } from '../execution/coordinator-decisions'
import { IntentStore } from '../execution/intents/domain'
import {
  DiscrepancyKind,
  IntentState,
  ReconciliationStatus,
  type Order,
  OrderStatus,
  type Position,
} from '../execution/contracts'
import { MutationStore, MutationEventType, type MutationEvent } from '../execution/mutations/model'
import { canonicalHashV1Result } from '../hash'
import type { ExecutionCycleClosure } from '../db/execution-cycle-closure'
import { readPreparedExecutionIntents } from './mutation-intent-interpreter'
import { advancePositionProtection } from './position-protection-interpreter'
import { reconciledStateHash } from '../reconciliation/broker-model'

/** Continue a real bound PostgreSQL closure with isolated broker and mutation observations. */
export const checkResidualClose = (
  request: Parameters<typeof advancePositionProtection>[0],
  closure: ExecutionCycleClosure,
  positions: (filled: bigint) => readonly Position[],
) =>
  Effect.gen(function* () {
    const publishedFacts = request.reconciliation
    const publishedAt = publishedFacts.brokerState.reconciliation.reconciledAt
    const recoveredStore = yield* IntentStore
    const [close] = yield* readPreparedExecutionIntents(closure.document)
    if (close === undefined) throw new Error('Missing residual intent')
    const { intent, riskBinding } = close
    const at = closure.expiresAt
    const delay = Date.parse(at) - Date.parse(publishedAt)
    expect(delay).toBeGreaterThan(1000)
    const material = publishedFacts.brokerState
    const clocked = {
      ...material,
      account: { ...material.account, observedAt: at },
      positionsObservedAt: at,
      ordersObservedAt: at,
      reconciliation: { ...material.reconciliation, reconciledAt: at },
    }
    const remaining = BigInt(intent.quantityAtoms)
    yield* TestClock.setTime(Date.parse(at))
    const base = yield* MutationStore
    const brokerOrderId = '47a07e77-fbba-4906-a55f-a977bc04de8d'
    const command: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: '1'.repeat(64),
      mutationId: '2'.repeat(64),
      intentId: intent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitAccepted,
      requestHash: Result.getOrThrow(canonicalHashV1Result(Result.getOrThrow(orderRequestBody(intent)))),
      consistencyDelayMs: 1000,
      brokerOrderId,
      occurredAt: publishedAt,
    }
    const brokerClose: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: intent.accountId,
      brokerOrderId,
      clientOrderId: intent.clientOrderId,
      intentId: intent.intentId,
      symbol: intent.symbol,
      side: intent.side,
      orderType: intent.orderType,
      timeInForce: intent.timeInForce,
      quantityAtoms: intent.quantityAtoms,
      filledQuantityAtoms: '0',
      limitPriceMicros: intent.limitPriceMicros,
      status: OrderStatus.New,
      observedAt: at,
    }

    const orders = material.orders.map((o) => ({ ...o, observedAt: at }))
    const check = (
      current: readonly Order[],
      filled: bigint,
      unknown?: MutationOperation,
      fault?: 'other' | 'hash' | 'recovery-only' | 'recent',
    ) => {
      const intentId = intent.intentId
      const unresolved = unknown !== undefined
      const snapshot = {
        ...clocked,
        positions: positions(filled),
        orders: [...orders, ...current],
      }
      const hash = Result.getOrThrow(reconciledStateHash(snapshot))
      const reconciliation = { ...snapshot.reconciliation, expectedHash: hash, observedHash: hash }
      const next = {
        ...publishedFacts,
        brokerState: { ...snapshot, reconciliation },
        report: { ...publishedFacts.report, reconciliation },
      }
      const evidence = unresolved
        ? {
            ...next.brokerState.reconciliation,
            status: ReconciliationStatus.Discrepancy,
            expectedHash: '4'.repeat(64),
            discrepancies: [
              {
                discrepancyId: '5'.repeat(64),
                kind: DiscrepancyKind.Mutation,
                identity: fault === 'other' ? '6'.repeat(64) : intentId,
                expected: 'settled',
                observed: 'unknown',
                evidenceHash: '7'.repeat(64),
                firstObservedAt: at,
                lastObservedAt: at,
              },
            ],
          }
        : next.brokerState.reconciliation
      const facts = {
        ...next,
        brokerState: { ...next.brokerState, reconciliation: evidence },
        report: { ...next.report, reconciliation: evidence },
        riskContext: { ...next.riskContext, unknownMutationCount: Number(unresolved) },
      }
      return advancePositionProtection({
        ...request,
        reconciliation: facts,
        capability: fault === 'recovery-only' ? { _tag: 'RecoveryOnly' } : request.capability,
        committedClosure: Effect.succeed(closure),
      }).pipe(
        Effect.provideService(IntentStore, {
          ...recoveredStore,
          read: (id) =>
            id !== intentId
              ? recoveredStore.read(id)
              : Effect.succeed(
                  Option.some({
                    intent: {
                      ...intent,
                      state: unresolved ? IntentState.Unknown : IntentState.Acknowledged,
                      riskDecisionId: riskBinding.evaluation.decision.decisionId,
                    },
                    decision: riskBinding.evaluation.decision,
                    stateVersion: 2,
                    updatedAt: publishedAt,
                  }),
                ),
        }),
        Effect.provideService(MutationStore, {
          ...base,
          latest: (id, op) =>
            id !== intentId
              ? base.latest(id, op)
              : Effect.succeed(
                  op === unknown
                    ? {
                        ...command,
                        operation: op,
                        occurredAt: fault === 'recent' ? at : publishedAt,
                        requestHash:
                          op === MutationOperation.Cancel
                            ? Result.getOrThrow(cancellationIdentity(command)).requestHash
                            : command.requestHash,
                        eventType:
                          op === MutationOperation.Cancel
                            ? MutationEventType.CancelUnknown
                            : MutationEventType.SubmitUnknown,
                      }
                    : op === MutationOperation.Submit
                      ? fault === 'hash'
                        ? { ...command, requestHash: '3'.repeat(64) }
                        : command
                      : undefined,
                ),
        }),
      )
    }
    const part = {
      ...brokerClose,
      status: OrderStatus.PartiallyFilled,
      filledQuantityAtoms: '1000000000',
    }
    const expectExecute = (action: string) => ({
      _tag: 'Step',
      step: { _tag: 'Execute', action, intentId: intent.intentId },
    })
    const wait = {
      _tag: 'Step',
      step: { _tag: 'Wait', waitReason: 'PROTECTION_AWAITING_RECONCILIATION' },
    }
    expect(yield* check([brokerClose], 0n, undefined, 'recovery-only')).toMatchObject({
      _tag: 'Step',
      step: { _tag: 'Wait' },
    })
    expect(yield* check([brokerClose], 0n, MutationOperation.Cancel, 'recent')).toMatchObject({
      _tag: 'Step',
      step: { _tag: 'Wait', waitReason: 'MUTATION_RECOVERY_BACKOFF' },
    })
    // A recent mutation whose broker order is already reconciled as terminal bypasses MUTATION_RECOVERY_BACKOFF.
    expect(
      yield* check([{ ...brokerClose, status: OrderStatus.Canceled }], 0n, MutationOperation.Cancel, 'recent'),
    ).toMatchObject(expectExecute('RECOVER_CANCEL'))
    expect(yield* check([brokerClose], 0n)).toMatchObject(expectExecute('CANCEL'))
    if (remaining > 1000000000n) expect(yield* check([part], 1000000000n)).toMatchObject(expectExecute('CANCEL'))
    expect(yield* check([part], 0n)).toMatchObject(wait)
    expect(yield* check([{ ...brokerClose, observedAt: publishedAt }], 0n)).toMatchObject(wait)
    expect(yield* check([{ ...brokerClose, clientOrderId: 'different' }], 0n)).toMatchObject(wait)
    expect(
      yield* check(
        [
          brokerClose,
          {
            ...brokerClose,
            intentId: 'b'.repeat(64),
            clientOrderId: 'another',
            brokerOrderId: 'another',
          },
        ],
        0n,
      ),
    ).toMatchObject(wait)
    expect(yield* check([], 0n, MutationOperation.Submit)).toMatchObject(expectExecute('RECOVER_SUBMIT'))
    expect(yield* check([brokerClose], 0n, MutationOperation.Cancel)).toMatchObject(expectExecute('RECOVER_CANCEL'))
    expect(yield* check([brokerClose], 0n, MutationOperation.Cancel, 'other')).toMatchObject(wait)
    expect(yield* check([brokerClose], 0n, undefined, 'hash')).toMatchObject(wait)
    expect(
      yield* check(
        [{ ...brokerClose, status: OrderStatus.Filled, filledQuantityAtoms: intent.quantityAtoms }],
        remaining,
        MutationOperation.Submit,
      ),
    ).toMatchObject(expectExecute('RECOVER_SUBMIT'))
  })
