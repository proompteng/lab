import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { Result } from 'effect'
import { memoize } from 'effect/Function'
import fc from 'fast-check'
import { initialTransition, transition, type EventFrom, type SnapshotFrom } from 'xstate'

import { orderRequestBody } from '@/src/broker/alpaca-mutations/decisions'
import { MutationOperation } from '@/src/broker/alpaca-mutations/model'
import { brokerConnectionMachine } from '@/src/broker/connection'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '@/src/broker/identity'
import { BrokerAccess, grantedCapitalAuthority, makeExecutionAuthority } from '@/src/execution/authority'
import { brokerStateCacheMachine } from '@/src/execution/broker-state-cache'
import { brokerAssetFixture, cachedBrokerStateFixture } from '@/src/execution/broker-state-cache.fixture'
import {
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderType,
  RiskOutcome,
  TerminalOutcome,
  TimeInForce,
  type Intent,
} from '@/src/execution/contracts'
import { clientOrderIdForIntentId } from '@/src/execution/intents/domain'
import { nextIntentState, type IntentEvent } from '@/src/execution/intents/lifecycle'
import { validateExecutionBrokerSubmitSnapshot } from '@/src/execution/mutation-authority'
import {
  allowsOutcomeEvent,
  decideFinalSubmitAuthorization,
  decideMutationAuthority,
  decideMutationStart,
  decideMutationStartReplay,
} from '@/src/execution/mutations/decisions'
import { MutationEventType, type MutationAuthoritySnapshot, type MutationEvent } from '@/src/execution/mutations/model'
import { submitTransmissionMachine } from '@/src/execution/runtime-program'
import { canonicalHashV1Result } from '@/src/hash'
import { inspectPreparedMutation } from '@/src/observe-composition/mutation-lifecycle'
import { quantityFromDecimal, quantityScale } from '@/src/quantity'

import { checkFiniteModel } from './check-finite-model'
import { account, activeAuthority, at, brokerProbes, hash, mutationAuthorities } from './submission-model-fixtures'

const submit = MutationOperation.Submit
const strategy = {
  name: 'model-check',
  behaviorHash: hash('4'),
  parameterHash: hash('5'),
  parameterSchemaVersion: 'model.v1',
}
const mutationCapability = Result.getOrThrow(
  makeExecutionAuthority({
    brokerIdentity: Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        accountId: account.id,
      }),
    ),
    brokerAccess: BrokerAccess.Mutation,
    capitalAuthority: grantedCapitalAuthority(activeAuthority.generationHash),
    strategy,
    observedAt: at,
  }),
)
if (mutationCapability.brokerAccess !== BrokerAccess.Mutation) throw new Error('fixture requires mutation authority')
const capability = mutationCapability

const intentId = hash('a')
const initialIntent = {
  schemaVersion: 'bayn.execution-intent.v5',
  intentId,
  clientOrderId: clientOrderIdForIntentId(intentId),
  authorityGenerationHash: activeAuthority.generationHash,
  accountId: account.id,
  strategyName: strategy.name,
  symbol: 'AMD',
  riskDecisionId: hash('2'),
  cycleId: hash('3'),
  decisionHash: hash('4'),
  policyHash: hash('5'),
  side: OrderSide.Buy,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.Day,
  quantityAtoms: '1000000000',
  limitPriceMicros: '100000000',
  notionalLimitMicros: '100000000',
  state: IntentState.Planned,
  createdAt: at,
} as const satisfies Intent
const limits = {
  maxOrderNotionalMicros: '200000000',
  maxGrossNotionalMicros: '300000000',
  maxPositionNotionalMicros: '300000000',
  maxDailyLossMicros: '100000000',
  maxOpenOrders: 1,
}
const goodCut = cachedBrokerStateFixture(account)
const newerCut = { ...goodCut, version: { ...goodCut.version, reconciliationId: hash('7') } }
const sendAt = new Date(Date.parse(at) + 1).toISOString()
const riskSnapshot = {
  asset: brokerAssetFixture(initialIntent.symbol, at),
  account,
  positions: [],
  openOrders: [],
  accountObservedAt: at,
  positionsObservedAt: at,
  ordersObservedAt: at,
  positionsConfirmedAt: at,
  ordersConfirmedAt: at,
}
const brokerTerminal = { type: 'RECOVERY_CONFIRMED', terminalOutcome: TerminalOutcome.Filled } as const
const candidates: readonly Intent[] = [
  initialIntent,
  // Same clientOrderId, conflicting request bytes.
  { ...initialIntent, quantityAtoms: '2000000000', notionalLimitMicros: '200000000' },
  { ...initialIntent, quantityAtoms: '4000000000', notionalLimitMicros: '400000000' },
  { ...initialIntent, quantityAtoms: '1000000000000000', notionalLimitMicros: '100000000000000' },
  ...['-1', '0', 'NaN', 'Infinity', '1e999'].map((quantityAtoms) => ({ ...initialIntent, quantityAtoms })),
]
const requestHashes = candidates.map((intent) =>
  Result.map(orderRequestBody(intent), (body) => Result.getOrThrow(canonicalHashV1Result(body))),
)

type Connection = SnapshotFrom<typeof brokerConnectionMachine>
type Cache = SnapshotFrom<typeof brokerStateCacheMachine>
type Transmission = SnapshotFrom<typeof submitTransmissionMachine>
type ActiveReservation = { readonly latest: MutationEvent; readonly candidate: number }
interface State {
  readonly connection: Connection
  readonly cache: Cache
  readonly transmission: Transmission
  readonly authority: MutationAuthoritySnapshot
  readonly intent: IntentState
  readonly reservation?: ActiveReservation
  // Observer-only history: it is never consulted by the order routing decision.
  readonly postedClientIds: readonly string[]
}
type Event =
  | EventFrom<typeof brokerConnectionMachine>
  | { readonly type: 'AUTHORITY'; readonly authority: MutationAuthoritySnapshot }
  | { readonly type: 'RECONCILE'; readonly cut: typeof goodCut }
  | { readonly type: 'INEXACT' | 'RESTART' | 'APPROVE' | 'TIMEOUT' | 'RECOVER' | 'LOOKUP_MISSED' }
  | { readonly type: 'RESERVE'; readonly candidate: number }
  | { readonly type: 'TRANSMIT'; readonly observedAt: string }

const initial: State = {
  connection: initialTransition(brokerConnectionMachine)[0],
  cache: initialTransition(brokerStateCacheMachine)[0],
  transmission: initialTransition(submitTransmissionMachine)[0],
  authority: activeAuthority,
  intent: IntentState.Planned,
  postedClientIds: [],
}
const eventAlphabet: readonly Event[] = [
  ...brokerProbes,
  ...mutationAuthorities.map((authority) => ({ type: 'AUTHORITY' as const, authority })),
  { type: 'RECONCILE', cut: goodCut },
  { type: 'RECONCILE', cut: newerCut },
  { type: 'INEXACT' },
  { type: 'RESTART' },
  { type: 'APPROVE' },
  ...candidates.map((_, candidate) => ({ type: 'RESERVE' as const, candidate })),
  { type: 'TRANSMIT', observedAt: sendAt },
  { type: 'TRANSMIT', observedAt: new Date(Date.parse(at) + 1_000).toISOString() },
  { type: 'TIMEOUT' },
  { type: 'RECOVER' },
  { type: 'LOOKUP_MISSED' },
]
const intentFact = (s: State, intent: Intent) => ({
  ...intent,
  state: s.intent,
  updatedAt: at,
  generationMaximum: Authority.Execution,
  generationAccountId: account.id,
  generationRiskPolicyHash: initialIntent.policyHash,
  generationStrategyName: strategy.name,
})

// The model composes immutable snapshots. Reuse pure decisions only for identical inputs.
const unreserved = { latest: undefined }
const inspectSubmit = memoize(({ latest }: { readonly latest: MutationEvent | undefined }) =>
  inspectPreparedMutation({ type: 'DISPATCH', action: 'SUBMIT', intentId, existing: latest }),
)
const probe = memoize((connection: Connection) =>
  memoize(
    (event: EventFrom<typeof brokerConnectionMachine>) => transition(brokerConnectionMachine, connection, event)[0],
  ),
)
const invalidate = memoize((cache: Cache) => transition(brokerStateCacheMachine, cache, { type: 'INVALIDATE' })[0])

const settle = (s: State, type: MutationEventType, events: readonly IntentEvent[]): State => {
  const { reservation } = s
  if (reservation === undefined || !allowsOutcomeEvent(reservation.latest.eventType, type)) return s
  let intent = s.intent
  for (const event of events) {
    const next = nextIntentState(intent, event)
    if (next === undefined) return s
    intent = next
  }
  return {
    ...s,
    intent,
    reservation: { ...reservation, latest: { ...reservation.latest, eventType: type } },
    cache: invalidate(s.cache),
  }
}

// One immutable intent (the PostgreSQL client-order key scopes deduplication).
// Store decisions are atomic; broker and reconciliation events can interleave
// between that commit and the fresh writer-fenced authorization.
const step = (s: State, event: Event): State => {
  switch (event.type) {
    case 'PROBE': {
      const connection = probe(s.connection)(event)
      return {
        ...s,
        connection,
        cache: connection.matches('Usable') ? s.cache : invalidate(s.cache),
      }
    }
    case 'AUTHORITY':
      return { ...s, authority: event.authority }
    case 'RECONCILE':
      return s.connection.matches('Usable')
        ? { ...s, cache: transition(brokerStateCacheMachine, s.cache, { type: 'RECONCILED', cached: event.cut })[0] }
        : s
    case 'INEXACT':
      return { ...s, cache: transition(brokerStateCacheMachine, s.cache, { type: 'REJECTED', reason: 'inexact' })[0] }
    case 'RESTART':
      return {
        ...s,
        connection: initial.connection,
        cache: initial.cache,
        // A process can lose the local attempt, never the independently committed reservation.
        transmission: transition(submitTransmissionMachine, s.transmission, { type: 'FAILED' })[0],
      }
    case 'APPROVE':
      return {
        ...s,
        intent: nextIntentState(s.intent, { type: 'RISK_DECIDED', outcome: RiskOutcome.Approved }) ?? s.intent,
      }
    case 'RESERVE': {
      const intent = candidates[event.candidate]!
      const requestHash = requestHashes[event.candidate]!
      if (Result.isFailure(requestHash)) return s
      const reservation = s.reservation ?? unreserved
      const disposition = inspectSubmit(reservation)
      const input = {
        intentId,
        requestHash: requestHash.success,
        consistencyDelayMs: 1_000,
        occurredAt: sendAt,
      }
      const replay = decideMutationStartReplay(submit, input, reservation.latest)
      if (disposition !== 'StartSubmit' || Result.isFailure(replay) || replay.success._tag === 'ReplayMutation')
        return s
      const authority = decideMutationAuthority(submit, s.authority)
      if (Result.isFailure(authority)) return s
      const started = decideMutationStart(submit, input, authority.success, intentFact(s, intent), undefined)
      if (Result.isFailure(started)) return s
      return {
        ...s,
        intent: started.success.intentTransition?.to ?? s.intent,
        transmission: initial.transmission,
        reservation: { latest: started.success.event, candidate: event.candidate },
      }
    }
    case 'TRANSMIT': {
      if (s.reservation?.latest.eventType !== MutationEventType.SubmitStarted || !s.transmission.matches('Authorizing'))
        return s
      const intent = { ...candidates[s.reservation.candidate]!, state: s.intent }
      const authority = decideMutationAuthority(submit, s.authority)
      const [cache] = transition(brokerStateCacheMachine, s.cache, {
        type: 'TAKE',
        observedAt: event.observedAt,
        maximumAgeMs: 1_000,
      })
      const brokerConfirmed = s.connection.matches('Usable')
      const authorized =
        Result.isSuccess(authority) &&
        Result.isSuccess(
          decideFinalSubmitAuthorization({ authority: authority.success, intent: intentFact(s, intent) }),
        ) &&
        s.cache.matches('Reconciled') &&
        cache.matches('Consumed') &&
        brokerConfirmed &&
        Result.isSuccess(
          validateExecutionBrokerSubmitSnapshot(capability, limits, intent, riskSnapshot, event.observedAt, {
            closeOnly: false,
            maximumCryptoEntryTakerFeeBps: null,
            maxBrokerStateAgeMs: 1_000,
            maxNetExposureMicros: limits.maxGrossNotionalMicros,
            currentDailyTradedNotionalMicros: '0',
            maxDailyTradedNotionalMicros: limits.maxGrossNotionalMicros,
            dayStartEquityMicros: account.equityMicros,
            peakEquityMicros: account.equityMicros,
            maxDrawdownMicros: '100000000',
          }),
        )
      const [transmission] = transition(submitTransmissionMachine, s.transmission, {
        type: authorized ? 'AUTHORIZED' : 'FAILED',
      })
      if (!transmission.matches('Attempted'))
        return settle({ ...s, transmission, cache }, MutationEventType.SubmitDenied, [{ type: 'SUBMIT_REJECTED' }])

      // Check transmission itself, not whether a model flag says "safe."
      assert.equal(s.connection.value, 'Usable')
      assert.equal(s.cache.value, 'Reconciled')
      assert.equal(s.authority.maximum, Authority.Execution)
      assert.equal(s.authority.effective, Authority.Execution)
      assert.equal(s.authority.killState, KillState.Clear)
      assert.equal(s.authority.generationMaximum, Authority.Execution)
      const request = Result.getOrThrow(orderRequestBody(intent))
      assert.equal(request.client_order_id, intent.clientOrderId)
      assert(!s.postedClientIds.includes(request.client_order_id), 'duplicate broker POST')
      assert('qty' in request && typeof request.qty === 'string')
      const quantity = Result.getOrThrow(quantityFromDecimal(request.qty))
      assert(quantity > 0n && Number.isFinite(Number(request.qty)))
      assert('limit_price' in request && typeof request.limit_price === 'string')
      const price = Result.getOrThrow(quantityFromDecimal(request.limit_price))
      assert(price > 0n && Number.isFinite(Number(request.limit_price)))
      const atMostOneEquity = BigInt(account.equityMicros) * quantityScale * 1000n
      const orderCap = BigInt(limits.maxOrderNotionalMicros) * quantityScale * 1000n
      assert(quantity * price <= orderCap && quantity * price < atMostOneEquity, 'unbounded leverage')
      return { ...s, cache, transmission, postedClientIds: [...s.postedClientIds, request.client_order_id] }
    }
    case 'TIMEOUT':
      return settle(s, MutationEventType.SubmitUnknown, [{ type: 'SUBMIT_UNKNOWN' }])
    case 'LOOKUP_MISSED':
      return s.connection.matches('Usable') ? settle(s, MutationEventType.RecoveryNotFound, []) : s
    case 'RECOVER':
      return s.connection.matches('Usable')
        ? settle(s, MutationEventType.RecoveryFound, [{ type: 'IDENTIFIED' }, brokerTerminal])
        : s
  }
}

test('order routing: fixed-point safety and recovery over composed lifecycles', () => {
  let edges = 0
  const size = checkFiniteModel({
    seeds: [initial],
    key: (s) => {
      // Cut IDs, authority rows and candidate indices identify the immutable fixtures.
      const { evidence } = s.cache.context
      return JSON.stringify([
        s.connection.value,
        s.cache.value,
        'cached' in evidence
          ? evidence.cached.version.reconciliationId
          : [evidence.through?.reconciliationId, evidence.reason],
        s.transmission.value,
        mutationAuthorities.indexOf(s.authority),
        s.intent,
        s.reservation?.candidate,
        s.reservation?.latest.eventType,
        s.postedClientIds,
      ])
    },
    events: () => eventAlphabet,
    step: (state, event) => {
      edges++
      return step(state, event)
    },
    recovered: (s) => s.reservation === undefined || s.intent === IntentState.Terminal,
  })
  assert.equal(size, 12_000)
  assert.equal(edges, 360_000)
}, 15_000)

const healthyRoute: readonly Event[] = [
  brokerProbes[0],
  { type: 'RECONCILE', cut: goodCut },
  { type: 'APPROVE' },
  { type: 'RESERVE', candidate: 0 },
  { type: 'TRANSMIT', observedAt: sendAt },
]
test('order routing: shuffles timeout, stale retry, disconnect and duplicate sequences', () => {
  const routed = healthyRoute.reduce(step, initial)
  assert.deepEqual(routed.postedClientIds, [initialIntent.clientOrderId], 'the safe route must actually submit')
  const hostile = [
    ...eventAlphabet,
    { type: 'RESERVE', candidate: 0 },
    { type: 'TRANSMIT', observedAt: sendAt },
    brokerProbes[1],
  ] satisfies Event[]
  fc.assert(
    fc.property(
      fc.boolean(),
      fc.shuffledSubarray(hostile, { minLength: hostile.length, maxLength: hostile.length }),
      (alreadyPosted, sequence) => {
        const after = sequence.reduce(step, alreadyPosted ? routed : initial)
        assert(after.postedClientIds.length <= 1)
        if (alreadyPosted) assert.deepEqual(after.postedClientIds, routed.postedClientIds)
      },
    ),
    { numRuns: 1_024, seed: 16618 },
  )
})
