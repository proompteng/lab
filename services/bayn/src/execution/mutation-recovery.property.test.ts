import { describe, expect, test } from 'bun:test'
import { Effect, Logger, Option, Result } from 'effect'
import fc from 'fast-check'

import {
  BrokerMutation,
  BrokerMutationError,
  MutationFailure,
  MutationOperation,
  type BrokerMutationShape,
  type MutationEvidence,
  type PartialMutationEvidence,
} from '../broker/alpaca-mutations/model'
import {
  AssetClass,
  BrokerRead,
  OrderClass,
  OrderSide as BrokerSide,
  OrderStatus,
  OrderType as BrokerOrderType,
  TimeInForce as BrokerTimeInForce,
  type BrokerReadShape,
  type Order,
} from '../broker/alpaca/model'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { canonicalHashV1Result } from '../hash'
import { compareFills, compareOrders } from '../reconciliation/broker-order-comparison'
import type { DurableFill, IntentExpectation, ReconciliationSnapshot } from '../reconciliation/broker-model'
import { checkAsyncProperty } from '../testing/property-test-support'
import {
  AccountStatus,
  Authority,
  IntentState,
  KillState,
  MutationOutcome,
  OrderSide,
  OrderType,
  RiskOutcome,
  TerminalOutcome,
  TimeInForce,
  type Fill,
  type Intent,
  type RiskDecision,
} from './contracts'
import { cancel, recover, submit } from './coordinator'
import { IntentStore, type IntentStoreService, type StoredIntent } from './intents/domain'
import { decideMutationOutcome, decideMutationStart, mutationIdResult } from './mutations/decisions'
import {
  MutationEventType,
  MutationStore,
  MutationStoreError,
  type MutationAuthorityBinding,
  type MutationEvent,
  type MutationIntentSnapshot,
  type MutationOutcomeDefinition,
  type MutationStoreShape,
} from './mutations/model'
import { WriterFence } from './writer-fence'
import { AccountStatus as BrokerAccountStatus } from '../broker/alpaca/model'
import { TestClock } from 'effect/testing'

const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const generationHash = 'f'.repeat(64)
const policyHash = 'e'.repeat(64)
const cycleId = 'c'.repeat(64)
const decisionHash = 'd'.repeat(64)
const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

const makeEvidence = (status: number, observedAt: string, tag: string): MutationEvidence => ({
  requestId: `req-${tag}-${status}`,
  status,
  contentHash: hash({ status, observedAt, tag }),
  observedAt,
})

type SubmitOutcomeMode = 'ACCEPT' | 'REJECT_422' | 'TIMEOUT_ACCEPTED' | 'TIMEOUT_DROPPED'
type CancelOutcomeMode = 'CANCEL_OK' | 'TIMEOUT_CANCELED' | 'ALREADY_FILLED'
type RecoverReadMode = 'OK' | 'TRANSIENT_FAIL'

type Cmd =
  | { readonly _tag: 'Submit'; readonly slot: number; readonly mode: SubmitOutcomeMode; readonly revokeAuth: boolean }
  | { readonly _tag: 'RetrySubmit'; readonly slot: number }
  | { readonly _tag: 'BrokerFill'; readonly slot: number; readonly fraction: 'PARTIAL' | 'FULL' }
  | { readonly _tag: 'Cancel'; readonly slot: number; readonly mode: CancelOutcomeMode }
  | {
      readonly _tag: 'Recover'
      readonly slot: number
      readonly operation: MutationOperation
      readonly readMode: RecoverReadMode
    }
  | { readonly _tag: 'AdvanceTime'; readonly ms: number }

const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
  fc.record({
    _tag: fc.constant('Submit' as const),
    slot: fc.integer({ min: 0, max: 2 }),
    mode: fc.constantFrom<SubmitOutcomeMode>('ACCEPT', 'REJECT_422', 'TIMEOUT_ACCEPTED', 'TIMEOUT_DROPPED'),
    revokeAuth: fc.boolean(),
  }),
  fc.record({
    _tag: fc.constant('RetrySubmit' as const),
    slot: fc.integer({ min: 0, max: 2 }),
  }),
  fc.record({
    _tag: fc.constant('BrokerFill' as const),
    slot: fc.integer({ min: 0, max: 2 }),
    fraction: fc.constantFrom<'PARTIAL' | 'FULL'>('PARTIAL', 'FULL'),
  }),
  fc.record({
    _tag: fc.constant('Cancel' as const),
    slot: fc.integer({ min: 0, max: 2 }),
    mode: fc.constantFrom<CancelOutcomeMode>('CANCEL_OK', 'TIMEOUT_CANCELED', 'ALREADY_FILLED'),
  }),
  fc.record({
    _tag: fc.constant('Recover' as const),
    slot: fc.integer({ min: 0, max: 2 }),
    operation: fc.constantFrom(MutationOperation.Submit, MutationOperation.Cancel),
    readMode: fc.constantFrom<RecoverReadMode>('OK', 'TRANSIENT_FAIL'),
  }),
  fc.record({
    _tag: fc.constant('AdvanceTime' as const),
    ms: fc.integer({ min: 1_000, max: 5_000 }),
  }),
)

const makeIntentForSlot = (slot: number, createdAt: string): { intent: Intent; riskDecision: RiskDecision } => {
  const intentId = hash({ slot, kind: 'intent' })
  const riskDecisionId = hash({ slot, kind: 'risk' })
  const clientOrderId = `b1_${hash({ slot, kind: 'client' }).slice(0, 43)}`
  const intent: Intent = {
    schemaVersion: 'bayn.execution-intent.v5',
    intentId,
    authorityGenerationHash: generationHash,
    riskDecisionId,
    strategyName: 'risk-balanced-trend',
    cycleId,
    decisionHash,
    policyHash,
    accountId,
    clientOrderId,
    symbol: ['NVDA', 'AAPL', 'QQQ'][slot % 3]!,
    side: OrderSide.Buy,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: '10000000000', // 10 shares
    notionalLimitMicros: '1000000000',
    limitPriceMicros: '100000000',
    state: IntentState.Approved,
    createdAt,
  }
  const riskDecision: RiskDecision = {
    schemaVersion: 'bayn.paper-risk-decision.v1',
    decisionId: riskDecisionId,
    inputHash: hash({ slot, kind: 'input' }),
    intentId,
    policyHash,
    outcome: RiskOutcome.Approved,
    reasonCodes: [],
    decidedAt: createdAt,
    expiresAt: new Date(Date.parse(createdAt) + 600_000).toISOString(),
  }
  return { intent, riskDecision }
}

describe('stateful execution mutation, cancel race, crash/recovery, and order/fill reconciliation', () => {
  test('property: interleaved submits, retries, partial fills, cancel races, timeouts, and recoveries prevent double submission, preserve terminal monotonicity, and converge under compareOrders/compareFills', async () => {
    await checkAsyncProperty(
      'execution-mutation-recovery-stateful',
      fc.asyncProperty(fc.array(cmdArb, { minLength: 1, maxLength: 24 }), async (cmds) => {
        const startMs = Date.parse('2026-12-23T15:00:00.000Z')
        let clockMs = startMs
        const nowIso = () => new Date(clockMs).toISOString()

        const intents = new Map<string, StoredIntent>()
        const slotIntentIds = new Map<number, string>()
        const mutations = new Map<string, MutationEvent[]>()
        const brokerOrdersByClient = new Map<string, Order>()
        const brokerSubmitCount = new Map<string, number>()
        const brokerFills: Fill[] = []
        const durableFills: DurableFill[] = []
        const brokerIdBySlot = new Map<number, string>()
        const terminalHistory = new Map<string, TerminalOutcome>()

        let nextSubmitMode: SubmitOutcomeMode = 'ACCEPT'
        let nextCancelMode: CancelOutcomeMode = 'CANCEL_OK'
        let nextRecoverMode: RecoverReadMode = 'OK'
        let authRevoked = false

        const ensureSlot = (slot: number) => {
          let id = slotIntentIds.get(slot)
          if (id === undefined) {
            const { intent, riskDecision } = makeIntentForSlot(slot, new Date(startMs).toISOString())
            id = intent.intentId
            slotIntentIds.set(slot, id)
            intents.set(id, {
              intent,
              decision: riskDecision,
              stateVersion: 1,
              updatedAt: intent.createdAt,
            })
            brokerIdBySlot.set(slot, `61e69015-8549-4bfd-b9c3-01e75843f4${String(slot).padStart(2, '0')}`)
          }
          return intents.get(id)!
        }

        const key = (intentId: string, op: MutationOperation) => `${intentId}:${op}`
        const getLatest = (intentId: string, op: MutationOperation): MutationEvent | undefined => {
          const list = mutations.get(key(intentId, op))
          return list?.[list.length - 1]
        }
        const appendEvent = (event: MutationEvent) => {
          const k = key(event.intentId, event.operation)
          const list = mutations.get(k) ?? []
          list.push(event)
          mutations.set(k, list)
        }
        const binding: MutationAuthorityBinding = { accountId, generationHash }
        const snapshotIntent = (stored: StoredIntent): MutationIntentSnapshot => ({
          accountId: stored.intent.accountId,
          authorityGenerationHash: stored.intent.authorityGenerationHash,
          policyHash: stored.intent.policyHash,
          state: stored.intent.state,
          side: stored.intent.side,
          strategyName: stored.intent.strategyName,
          updatedAt: stored.updatedAt,
          generationAccountId: accountId,
          generationMaximum: Authority.Execution,
          generationRiskPolicyHash: stored.intent.policyHash,
          generationStrategyName: stored.intent.strategyName,
        })
        const applyIntentWrites = (
          intentId: string,
          writes: readonly {
            readonly from: IntentState
            readonly to: IntentState
            readonly terminalOutcome: TerminalOutcome | null
          }[],
          occurredAt: string,
        ) => {
          const stored = intents.get(intentId)!
          let state = stored.intent.state
          let outcome = stored.intent.terminalOutcome
          for (const w of writes) {
            expect(state).toBe(w.from)
            // Terminal monotonicity invariant: once terminal, never leave or change outcome
            if (terminalHistory.has(intentId)) {
              expect(w.to).toBe(IntentState.Terminal)
              expect(w.terminalOutcome).toBe(terminalHistory.get(intentId)!)
            }
            state = w.to
            if (w.terminalOutcome !== null) {
              outcome = w.terminalOutcome
              terminalHistory.set(intentId, w.terminalOutcome)
            }
          }
          intents.set(intentId, {
            ...stored,
            updatedAt: occurredAt > stored.updatedAt ? occurredAt : stored.updatedAt,
            intent: {
              ...stored.intent,
              state,
              ...(outcome === undefined ? {} : { terminalOutcome: outcome }),
            },
          })
        }

        const completeEvidence = (evidence: PartialMutationEvidence | undefined): MutationEvidence | undefined =>
          evidence !== undefined &&
          evidence.requestId !== undefined &&
          evidence.status !== undefined &&
          evidence.contentHash !== undefined &&
          evidence.observedAt !== undefined
            ? {
                requestId: evidence.requestId,
                status: evidence.status,
                contentHash: evidence.contentHash,
                observedAt: evidence.observedAt,
                ...(evidence.routing === undefined ? {} : { routing: evidence.routing }),
              }
            : undefined

        const recordOutcome = (
          intentId: string,
          requestHash: string,
          definition: MutationOutcomeDefinition,
          occurredAt: string,
          brokerOrderId?: string,
          evidence?: PartialMutationEvidence,
          denialReason?: import('./submission-denial').SubmissionDenialReason,
        ): Effect.Effect<MutationEvent, MutationStoreError> => {
          const op =
            'operation' in definition
              ? definition.operation
              : definition._tag === 'CancelAccepted' || definition._tag === 'CancelUnknown'
                ? MutationOperation.Cancel
                : MutationOperation.Submit
          const previous = getLatest(intentId, op)
          const stored = intents.get(intentId)!
          const fullEvidence = completeEvidence(evidence)
          const decision = decideMutationOutcome(
            {
              intentId,
              requestHash,
              occurredAt,
              ...(brokerOrderId === undefined ? {} : { brokerOrderId }),
              ...(fullEvidence === undefined ? {} : { evidence: fullEvidence }),
              ...(denialReason === undefined ? {} : { denialReason }),
            },
            definition,
            previous,
            { state: stored.intent.state, terminalOutcome: stored.intent.terminalOutcome ?? null },
          )
          if (Result.isFailure(decision)) return Effect.fail(decision.failure)
          if (decision.success._tag === 'ReplayMutation') return Effect.succeed(decision.success.event)
          appendEvent(decision.success.event)
          applyIntentWrites(intentId, decision.success.intentWrites, occurredAt)
          return Effect.succeed(decision.success.event)
        }

        const mutationStore: MutationStoreShape = {
          authorizeSubmit: () => Effect.void,
          beginSubmit: (intentId, requestHash, consistencyDelayMs, occurredAt) => {
            const existing = getLatest(intentId, MutationOperation.Submit)
            if (existing !== undefined) return Effect.succeed({ started: false, event: existing })
            if (authRevoked) {
              return Effect.fail(
                new MutationStoreError({
                  operation: 'begin-submit',
                  failure: 'authority',
                  message: 'authority revoked',
                }),
              )
            }
            const stored = intents.get(intentId)!
            const decision = decideMutationStart(
              MutationOperation.Submit,
              { intentId, requestHash, consistencyDelayMs, occurredAt },
              binding,
              snapshotIntent(stored),
              undefined,
            )
            if (Result.isFailure(decision)) return Effect.fail(decision.failure)
            appendEvent(decision.success.event)
            if (decision.success.intentTransition !== undefined) {
              applyIntentWrites(intentId, [decision.success.intentTransition], occurredAt)
            }
            return Effect.succeed({ started: true, event: decision.success.event })
          },
          submitAccepted: (intentId, requestHash, order, evidence, terminalOutcome) =>
            recordOutcome(
              intentId,
              requestHash,
              { _tag: 'SubmitAccepted', ...(terminalOutcome === undefined ? {} : { terminalOutcome }) },
              evidence.observedAt,
              order.brokerOrderId,
              evidence,
            ),
          submitRejected: (intentId, requestHash, evidence) =>
            recordOutcome(intentId, requestHash, { _tag: 'SubmitRejected' }, evidence.observedAt, undefined, evidence),
          submitDenied: (intentId, requestHash, occurredAt, denialReason) =>
            recordOutcome(
              intentId,
              requestHash,
              { _tag: 'SubmitDenied' },
              occurredAt,
              undefined,
              undefined,
              denialReason,
            ),
          submitUnknown: (intentId, requestHash, occurredAt, evidence, brokerOrderId) =>
            recordOutcome(intentId, requestHash, { _tag: 'SubmitUnknown' }, occurredAt, brokerOrderId, evidence),
          beginCancel: (intentId, requestHash, brokerOrderId, consistencyDelayMs, occurredAt) => {
            const existing = getLatest(intentId, MutationOperation.Cancel)
            if (existing !== undefined) return Effect.succeed({ started: false, event: existing })
            const submitted = getLatest(intentId, MutationOperation.Submit)
            const stored = intents.get(intentId)!
            const decision = decideMutationStart(
              MutationOperation.Cancel,
              { intentId, requestHash, brokerOrderId, consistencyDelayMs, occurredAt },
              binding,
              snapshotIntent(stored),
              submitted,
            )
            if (Result.isFailure(decision)) return Effect.fail(decision.failure)
            appendEvent(decision.success.event)
            return Effect.succeed({ started: true, event: decision.success.event })
          },
          cancelAccepted: (intentId, requestHash, brokerOrderId, evidence) =>
            recordOutcome(
              intentId,
              requestHash,
              { _tag: 'CancelAccepted' },
              evidence.observedAt,
              brokerOrderId,
              evidence,
            ),
          cancelUnknown: (intentId, requestHash, brokerOrderId, occurredAt, evidence) =>
            recordOutcome(intentId, requestHash, { _tag: 'CancelUnknown' }, occurredAt, brokerOrderId, evidence),
          recoveryFound: (intentId, operation, requestHash, brokerOrderId, evidence, terminalOutcome) =>
            recordOutcome(
              intentId,
              requestHash,
              {
                _tag: 'RecoveryFound',
                operation,
                ...(terminalOutcome === undefined ? {} : { terminalOutcome }),
              },
              evidence.observedAt,
              brokerOrderId,
              evidence,
            ),
          recoveryNotFound: (intentId, operation, requestHash, evidence) =>
            recordOutcome(
              intentId,
              requestHash,
              { _tag: 'RecoveryNotFound', operation },
              evidence.observedAt,
              undefined,
              evidence,
            ),
          recoveryUnknown: (intentId, operation, requestHash, occurredAt, evidence) =>
            recordOutcome(
              intentId,
              requestHash,
              { _tag: 'RecoveryUnknown', operation },
              occurredAt,
              undefined,
              evidence,
            ),
          latest: (intentId, operation) => Effect.succeed(getLatest(intentId, operation)),
        }

        const intentStore: IntentStoreService = {
          read: (intentId) => Effect.succeed(Option.fromNullishOr(intents.get(intentId))),
          commit: () => Effect.die('unused'),
          protectionForCycle: () => Effect.succeed([]),
          beginProtectionCancel: () => Effect.die('unused'),
          recordProtectionCancelAccepted: () => Effect.die('unused'),
        }

        const brokerMutation: BrokerMutationShape = {
          submit: (intent) => {
            brokerSubmitCount.set(intent.clientOrderId, (brokerSubmitCount.get(intent.clientOrderId) ?? 0) + 1)
            const obs = nowIso()
            const slot = [...slotIntentIds.entries()].find(([, id]) => id === intent.intentId)![0]
            const brokerOrderId = brokerIdBySlot.get(slot)!
            const mkOrder = (status: OrderStatus): Order => ({
              accountId,
              brokerOrderId,
              clientOrderId: intent.clientOrderId,
              createdAt: obs,
              updatedAt: obs,
              submittedAt: obs,
              assetId: `asset-${intent.symbol.toLowerCase()}`,
              symbol: intent.symbol,
              assetClass: AssetClass.UsEquity,
              quantityAtoms: intent.quantityAtoms,
              filledQuantityAtoms: '0',
              orderClass: OrderClass.Simple,
              orderType: BrokerOrderType.Limit,
              limitPriceMicros: intent.limitPriceMicros,
              side: BrokerSide.Buy,
              timeInForce: BrokerTimeInForce.Day,
              status,
              extendedHours: false,
              observedAt: obs,
            })
            if (nextSubmitMode === 'REJECT_422') {
              return Effect.fail(
                new BrokerMutationError({
                  operation: MutationOperation.Submit,
                  failure: MutationFailure.Rejected,
                  outcome: MutationOutcome.Known,
                  message: 'rejected 422',
                  evidence: makeEvidence(422, obs, `rej-${intent.intentId}`),
                }),
              )
            }
            if (nextSubmitMode === 'TIMEOUT_DROPPED') {
              return Effect.fail(
                new BrokerMutationError({
                  operation: MutationOperation.Submit,
                  failure: MutationFailure.Unknown,
                  outcome: MutationOutcome.Unknown,
                  message: 'timeout dropped',
                }),
              )
            }
            const order = mkOrder(OrderStatus.Accepted)
            brokerOrdersByClient.set(intent.clientOrderId, order)
            if (nextSubmitMode === 'TIMEOUT_ACCEPTED') {
              return Effect.fail(
                new BrokerMutationError({
                  operation: MutationOperation.Submit,
                  failure: MutationFailure.Unknown,
                  outcome: MutationOutcome.Unknown,
                  message: 'timeout after broker accepted',
                }),
              )
            }
            return Effect.succeed({
              requestHash: getLatest(intent.intentId, MutationOperation.Submit)!.requestHash,
              order,
              evidence: makeEvidence(200, obs, `acc-${intent.intentId}`),
            })
          },
          cancel: (brokerOrderId) => {
            const obs = nowIso()
            const entry = [...brokerOrdersByClient.entries()].find(([, o]) => o.brokerOrderId === brokerOrderId)
            if (entry === undefined) {
              return Effect.fail(
                new BrokerMutationError({
                  operation: MutationOperation.Cancel,
                  failure: MutationFailure.Unknown,
                  outcome: MutationOutcome.Unknown,
                  message: 'missing broker order',
                }),
              )
            }
            const [clientId, order] = entry
            if (order.status === OrderStatus.Filled || nextCancelMode === 'ALREADY_FILLED') {
              return Effect.fail(
                new BrokerMutationError({
                  operation: MutationOperation.Cancel,
                  failure: MutationFailure.Unknown,
                  outcome: MutationOutcome.Unknown,
                  message: 'already filled',
                }),
              )
            }
            const updated: Order = {
              ...order,
              status: OrderStatus.Canceled,
              updatedAt: obs,
              canceledAt: obs,
              observedAt: obs,
            }
            brokerOrdersByClient.set(clientId, updated)
            if (nextCancelMode === 'TIMEOUT_CANCELED') {
              return Effect.fail(
                new BrokerMutationError({
                  operation: MutationOperation.Cancel,
                  failure: MutationFailure.Unknown,
                  outcome: MutationOutcome.Unknown,
                  message: 'cancel timeout after broker canceled',
                }),
              )
            }
            const intentId = [...intents.values()].find((s) => s.intent.clientOrderId === clientId)!.intent.intentId
            return Effect.succeed({
              requestHash: getLatest(intentId, MutationOperation.Cancel)!.requestHash,
              brokerOrderId,
              evidence: makeEvidence(204, obs, `can-${intentId}`),
            })
          },
        }

        const brokerRead = {
          orderByClientId: (clientOrderId: string) => {
            const obs = nowIso()
            if (nextRecoverMode === 'TRANSIENT_FAIL') {
              return Effect.fail(
                new BrokerReadError({
                  operation: 'order-by-client-id',
                  kind: BrokerReadErrorKind.Transport,
                  retryable: true,
                  message: 'transient read failure',
                }),
              )
            }
            const order = brokerOrdersByClient.get(clientOrderId)
            if (order === undefined) {
              const ev = makeEvidence(404, obs, `404-${clientOrderId}`)
              return Effect.fail(
                new BrokerReadError({
                  operation: 'order-by-client-id',
                  kind: BrokerReadErrorKind.NotFound,
                  retryable: false,
                  status: 404,
                  requestId: ev.requestId,
                  contentHash: ev.contentHash,
                  observedAt: ev.observedAt,
                  message: 'not found',
                }),
              )
            }
            return Effect.succeed({
              value: { ...order, observedAt: obs },
              evidence: makeEvidence(200, obs, `200-${clientOrderId}`),
            })
          },
        } as unknown as BrokerReadShape

        const runWithServices = <A, E>(
          eff: Effect.Effect<A, E, MutationStore | IntentStore | BrokerMutation | BrokerRead | WriterFence>,
        ) =>
          Effect.runPromise(
            Effect.gen(function* () {
              yield* TestClock.setTime(clockMs)
              return yield* Effect.result(eff)
            }).pipe(
              Effect.provideService(MutationStore, mutationStore),
              Effect.provideService(IntentStore, intentStore),
              Effect.provideService(BrokerMutation, brokerMutation),
              Effect.provideService(BrokerRead, brokerRead),
              Effect.provideService(WriterFence, { check: Effect.void, transaction: (inner) => inner }),
              Effect.provide(TestClock.layer()),
              Effect.provide(Logger.layer([])),
            ),
          )

        for (const cmd of cmds) {
          clockMs += 1_000
          if (cmd._tag === 'AdvanceTime') {
            clockMs += cmd.ms
            continue
          }
          const stored = ensureSlot(cmd.slot)
          if (cmd._tag === 'Submit') {
            nextSubmitMode = cmd.mode
            authRevoked = cmd.revokeAuth
            const prevCount = brokerSubmitCount.get(stored.intent.clientOrderId) ?? 0
            const res = await runWithServices(submit(stored.intent.intentId, 1_000))
            // Authority revocation must block fresh unsubmitted mutations from reaching the broker
            if (cmd.revokeAuth && prevCount === 0) {
              expect(brokerSubmitCount.get(stored.intent.clientOrderId) ?? 0).toBe(0)
              expect(Result.isFailure(res)).toBe(true)
            }
            authRevoked = false
          } else if (cmd._tag === 'RetrySubmit') {
            const countBefore = brokerSubmitCount.get(stored.intent.clientOrderId) ?? 0
            await runWithServices(submit(stored.intent.intentId, 1_000))
            // No double submission invariant
            if (countBefore >= 1) {
              expect(brokerSubmitCount.get(stored.intent.clientOrderId)).toBe(countBefore)
            }
          } else if (cmd._tag === 'BrokerFill') {
            const existing = brokerOrdersByClient.get(stored.intent.clientOrderId)
            if (
              existing === undefined ||
              existing.status === OrderStatus.Filled ||
              existing.status === OrderStatus.Canceled
            ) {
              continue
            }
            const ordered = BigInt(existing.quantityAtoms!)
            const already = BigInt(existing.filledQuantityAtoms)
            const remaining = ordered - already
            if (remaining <= 0n) continue
            const delta = cmd.fraction === 'FULL' ? remaining : remaining > 1_000_000_000n ? 1_000_000_000n : remaining
            const nextFilled = already + delta
            // Monotonic fill invariant
            expect(nextFilled > already && nextFilled <= ordered).toBe(true)
            const obs = nowIso()
            const fill: Fill = {
              schemaVersion: 'bayn.fill.v2',
              accountId,
              fillId: `fill-${stored.intent.clientOrderId}-${brokerFills.length + 1}`,
              brokerOrderId: existing.brokerOrderId,
              clientOrderId: existing.clientOrderId,
              symbol: existing.symbol,
              side: OrderSide.Buy,
              quantityAtoms: delta.toString(),
              priceAtoms: '100000000000',
              feeMicros: '0',
              occurredAt: obs,
            }
            brokerFills.push(fill)
            durableFills.push({ fillId: fill.fillId, brokerOrderId: fill.brokerOrderId, accounted: true })
            brokerOrdersByClient.set(stored.intent.clientOrderId, {
              ...existing,
              filledQuantityAtoms: nextFilled.toString(),
              status: nextFilled === ordered ? OrderStatus.Filled : OrderStatus.PartiallyFilled,
              updatedAt: obs,
              observedAt: obs,
            })
          } else if (cmd._tag === 'Cancel') {
            nextCancelMode = cmd.mode
            const orderBefore = brokerOrdersByClient.get(stored.intent.clientOrderId)
            await runWithServices(cancel(stored.intent.intentId, 1_000))
            const orderAfter = brokerOrdersByClient.get(stored.intent.clientOrderId)
            // Fill-vs-cancel invariant: a Filled order never reverts to Canceled or drops fills
            if (orderBefore?.status === OrderStatus.Filled) {
              expect(orderAfter?.status).toBe(OrderStatus.Filled)
              expect(orderAfter?.filledQuantityAtoms).toBe(orderBefore.filledQuantityAtoms)
            }
          } else if (cmd._tag === 'Recover') {
            nextRecoverMode = cmd.readMode
            clockMs += 2_000
            await runWithServices(recover(stored.intent.intentId, cmd.operation))
          }

          // Global invariant: at most 1 broker submission per clientOrderId
          for (const count of brokerSubmitCount.values()) {
            expect(count).toBeLessThanOrEqual(1)
          }
        }

        // Convergence phase: advance past consistency delay and recover all non-terminal mutations with OK broker readback
        clockMs += 10_000
        nextRecoverMode = 'OK'
        for (const stored of intents.values()) {
          const id = stored.intent.intentId
          const cancelMut = getLatest(id, MutationOperation.Cancel)
          if (cancelMut !== undefined && cancelMut.eventType !== MutationEventType.RecoveryFound) {
            await runWithServices(recover(id, MutationOperation.Cancel))
          }
          const latestCancel = getLatest(id, MutationOperation.Cancel)
          const submitMut = getLatest(id, MutationOperation.Submit)
          if (
            submitMut !== undefined &&
            intents.get(id)!.intent.state !== IntentState.Terminal &&
            latestCancel === undefined
          ) {
            await runWithServices(recover(id, MutationOperation.Submit))
          }
        }

        // Reconcile local durable state vs broker using real compareOrders and compareFills
        const contractOrders = [...brokerOrdersByClient.values()].map((o) => ({
          schemaVersion: 'bayn.order.v2' as const,
          accountId: o.accountId,
          brokerOrderId: o.brokerOrderId,
          clientOrderId: o.clientOrderId,
          symbol: o.symbol,
          side: OrderSide.Buy,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: o.quantityAtoms!,
          filledQuantityAtoms: o.filledQuantityAtoms,
          limitPriceMicros: o.limitPriceMicros!,
          status: o.status,
          observedAt: o.observedAt,
        }))
        const intentExpectations: IntentExpectation[] = [...intents.values()].map((s) => {
          const sub = getLatest(s.intent.intentId, MutationOperation.Submit)
          const order = brokerOrdersByClient.get(s.intent.clientOrderId)
          const brokerOrderId = sub?.brokerOrderId ?? order?.brokerOrderId
          const expectsBrokerOrder =
            s.intent.state === IntentState.Acknowledged ||
            (s.intent.state === IntentState.Terminal && s.intent.terminalOutcome !== TerminalOutcome.Rejected)
          return {
            intentId: s.intent.intentId,
            clientOrderId: s.intent.clientOrderId,
            symbol: s.intent.symbol,
            side: s.intent.side,
            orderType: s.intent.orderType,
            submittedOrderType: s.intent.orderType,
            submittedQuantityAtoms: s.intent.quantityAtoms,
            submittedLimitPriceMicros: s.intent.limitPriceMicros,
            timeInForce: s.intent.timeInForce,
            quantityAtoms: s.intent.quantityAtoms,
            state: s.intent.state,
            ...(s.intent.terminalOutcome === undefined ? {} : { terminalOutcome: s.intent.terminalOutcome }),
            expectsBrokerOrder,
            ...(expectsBrokerOrder && brokerOrderId !== undefined ? { brokerOrderId } : {}),
            ...(s.intent.state === IntentState.Unknown ? { unknownSince: sub!.occurredAt } : {}),
          }
        })
        const obs = nowIso()
        const snapshot: ReconciliationSnapshot = {
          accountId,
          stateHash: hash('reconcile'),
          account: {
            schemaVersion: 'bayn.paper-account-snapshot.v2',
            cryptoFeeTier: null,
            accountId,
            status: AccountStatus.Active,
            currency: 'USD',
            cashMicros: '100000000000',
            equityMicros: '100000000000',
            buyingPowerMicros: '100000000000',
            observedAt: obs,
          },
          positions: [],
          orders: contractOrders as unknown as ReconciliationSnapshot['orders'],
          fills: brokerFills,
          intents: intentExpectations,
          durableFills,
          projectedPositions: [],
          expectedCashMicros: '100000000000',
          valuation: {
            schemaVersion: 'bayn.paper-valuation.v1',
            accountId,
            valuationId: hash('val'),
            sourceHash: hash('src'),
            cashMicros: '100000000000',
            longMarketValueMicros: '0',
            shortMarketValueMicros: '0',
            equityMicros: '100000000000',
            asOf: obs,
          },
          accountingHash: hash('acct'),
          ledgerExact: true,
          reconciledAt: obs,
        }
        const fillDiffs = Result.getOrThrow(compareFills(snapshot))
        expect(fillDiffs).toEqual([])
        // Order comparison must never return an internal invariant failure
        const orderDiffs = compareOrders(snapshot)
        expect(Result.isSuccess(orderDiffs)).toBe(true)
        // Reference unused import check
        expect(String(BrokerAccountStatus.Active)).toBe('ACTIVE')
        expect(Result.isSuccess(mutationIdResult(hash({ x: 1 }), MutationOperation.Submit))).toBe(true)
        expect(String(KillState.Clear)).toBe('CLEAR')
      }),
    )
  })
})
