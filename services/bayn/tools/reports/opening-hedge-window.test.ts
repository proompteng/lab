import { beforeAll, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'

import { orderRequestBody, prepareCancel } from '@/src/broker/alpaca-mutations/decisions'
import { MutationOperation } from '@/src/broker/alpaca-mutations/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '@/src/broker/identity'
import { OrderSide } from '@/src/execution/contracts'
import { clientOrderIdForIntentId } from '@/src/execution/intents/domain'
import { makeEventResult, mutationIdResult } from '@/src/execution/mutations/decisions'
import { MutationEventType } from '@/src/execution/mutations/model'
import { canonicalHashV1Result } from '@/src/hash'
import { candidateJevProtocolV58Document } from '@/src/jev/protocol'
import { intradayInstantNanos as ns } from '@/src/market-data/intraday/time'
import { quantityScale } from '@/src/quantity'
import { makePersistenceDocumentFixture } from '@/src/system-assessment/decision-persistence.test-support'
import { openingHedgeWindow, summarizeOpeningFeed } from './opening-hedge-window'

const at = (seconds: string) => `2026-09-04T13:32:${seconds}Z`
const brokerOrderId = 'ac280c4a-7814-4e32-9561-97b24f755c52'
const accountId = 'private-account'

const identity = (environment: BrokerEnvironment, account = accountId) =>
  Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment,
      accountId: account,
    }),
  )

async function evidence(hedge: boolean) {
  const decision = await Effect.runPromise(
    makePersistenceDocumentFixture(accountId, 1, hedge, candidateJevProtocolV58Document),
  )
  const { symbol, side, orderType, timeInForce, quantityAtoms } = decision.targetPlan.intentTargets[0]!
  const intentId = decision.orderedIntentIds[0]!
  const risk = decision.deltaRisk[0]!
  const terms = {
    symbol,
    side,
    orderType,
    timeInForce,
    quantityAtoms,
    clientOrderId: clientOrderIdForIntentId(intentId),
    limitPriceMicros: risk.limitPriceMicros,
  }
  const request = Result.getOrThrow(orderRequestBody({ ...risk, ...terms }))
  const submitHash = Result.getOrThrow(canonicalHashV1Result(request))
  const cancelHash = Result.getOrThrow(prepareCancel(brokerOrderId)).requestHash
  const order = (status: 'NEW' | 'CANCELED') => {
    const updated = status === 'NEW' ? '03.700' : '11.000'
    const observedAt = at(status === 'NEW' ? '03.900' : '12.000')
    return {
      _tag: 'Order',
      schemaVersion: 'bayn.paper-broker-event.v1',
      broker: 'ALPACA',
      accountId,
      eventId: (status === 'NEW' ? 'b' : 'c').repeat(64),
      contentHash: 'd'.repeat(64),
      sourceEventId: status,
      sourceSequence: status === 'NEW' ? '1' : '2',
      sourceTimestamp: at(updated + '000000'),
      occurredAt: at(updated),
      observedAt,
      order: {
        schemaVersion: 'bayn.order.v3',
        accountId,
        brokerOrderId,
        intentId,
        ...terms,
        filledQuantityAtoms: '0',
        status,
        observedAt,
      },
    }
  }
  const mutation = (eventType: MutationEventType, seconds: string, hash = submitHash) => {
    const cancel = eventType === MutationEventType.CancelStarted
    const accepted = eventType === MutationEventType.SubmitAccepted
    const operation = cancel ? MutationOperation.Cancel : MutationOperation.Submit
    return Result.getOrThrow(
      makeEventResult('read', {
        eventType,
        intentId,
        operation,
        mutationId: Result.getOrThrow(mutationIdResult(intentId, operation)),
        requestHash: cancel ? cancelHash : hash,
        sequence: accepted ? 2 : 1,
        ...(eventType === MutationEventType.SubmitStarted ? {} : { brokerOrderId }),
        ...(accepted
          ? {
              requestId: 'private-request',
              responseContentHash: '8'.repeat(64),
              responseStatus: 200,
              routing: { startedAt: at('03.100'), requestDispatchedAt: at('03.300'), completedAt: at(seconds) },
            }
          : {}),
        consistencyDelayMs: 100,
        occurredAt: at(seconds),
      }),
    )
  }
  const mutations = (ack = '04.000', cancel = '10.250', hash = submitHash) => [
    mutation(MutationEventType.SubmitStarted, '03.000', hash),
    mutation(MutationEventType.SubmitAccepted, ack, hash),
    mutation(MutationEventType.CancelStarted, cancel),
  ]
  const receipt = {
    identity: identity(BrokerEnvironment.Sandbox),
    decision,
    newOrder: order('NEW'),
    canceledOrder: order('CANCELED'),
    mutations: mutations(),
    quotes: [],
  }
  const shares = Number(BigInt(quantityAtoms) / quantityScale)
  const price = (ticks: number) => (BigInt(terms.limitPriceMicros) + BigInt(ticks) * 10_000n).toString()
  const quote = (seconds: string, bidTicks = 1, bidShares = shares) => ({
    symbol,
    feed: 'sip' as const,
    at: at(seconds),
    ingestedAt: at(seconds),
    bidMicros: price(bidTicks),
    bidShares,
    askMicros: price(2),
    askShares: 100,
  })
  return { receipt, mutations, quote, price, shares }
}

let hedge: Awaited<ReturnType<typeof evidence>>
beforeAll(async () => {
  hedge = await evidence(true)
})

test('binds the actual parent price and separates SIP arrival, NEW, risk, cancel and observation clocks', () => {
  const { receipt, quote, price, shares } = hedge
  const result = openingHedgeWindow({
    ...receipt,
    quotes: [
      quote('02.999'),
      quote('03.000'),
      quote('03.700'),
      quote('04.000000000'),
      quote('04.000000001', 0),
      quote('05.000', -1),
      quote('06.000', 1, shares - 1),
      quote('09.999999999'),
      { ...quote('07.000'), ingestedAt: null },
      { ...quote('08.000'), ingestedAt: at('10.000') },
      quote('10.000'),
      quote('10.250'),
      quote('11.000'),
      quote('11.500'),
      quote('12.000'),
      { ...quote('05.000'), symbol: 'NVDA' },
    ],
  })
  expect(result).toMatchObject({
    side: 'SELL',
    limitPriceMicros: price(0),
    planEntryLimitMicros: price(-4),
    acknowledgedAt: at('04.000'),
    windowMs: 6000,
    submitToDispatchMs: 300,
    submitToAckMs: 1000,
    newUpdateToAckMs: 300,
    quoteRemainingAtAckMs: 6000,
    riskRemainingAtAckMs: 6000,
    cancelStartMinusRiskExpiryMs: 250,
    cancelStartToTerminalMs: 750,
    terminalToObservedMs: 1000,
    sip: {
      eventTime: { quotes: 6, planOnly: 1, atLimit: 1, throughLimit: 4, fullSizeThrough: 3 },
      arrived: {
        quotes: 4,
        planOnly: 1,
        atLimit: 1,
        throughLimit: 2,
        fullSizeThrough: 1,
        maxSharesAtOrBetter: shares,
        firstThroughLeadMs: 4000,
        firstFullSizeThroughLeadMs: 0.000001,
      },
      unknownArrivalAtOrBetter: 1,
      lateArrivalAtOrBetter: 1,
      outsideAtOrBetter: {
        beforeOrAtNew: 2,
        afterNewToAck: 1,
        expiredBeforeCancel: 1,
        cancelPending: 1,
        afterTerminal: 2,
      },
    },
    iex: { eventTime: { quotes: 0 } },
  })
  expect(JSON.stringify(result)).not.toContain('private-')
  expect(JSON.stringify(result)).not.toContain(brokerOrderId)
})

test('the submit response can precede both the NEW update and its observation', () => {
  const { receipt, mutations, quote } = hedge
  const result = openingHedgeWindow({
    ...receipt,
    mutations: mutations('03.500'),
    quotes: [quote('03.600'), quote('03.700'), quote('03.700000001'), quote('03.950')],
  })
  expect(result).toMatchObject({
    newUpdateToAckMs: -200,
    newObservedMinusAckMs: 400,
    windowMs: 6300,
    sip: {
      outsideAtOrBetter: { beforeOrAtNew: 2 },
      eventTime: { quotes: 2, fullSizeThrough: 2 },
      arrived: { quotes: 2, fullSizeThrough: 2 },
    },
  })
})

test('a delayed NEW observation does not move the broker timestamp or the submit response', () => {
  const { receipt, mutations, quote } = hedge
  expect(
    openingHedgeWindow({
      ...receipt,
      mutations: mutations('03.800'),
      quotes: [quote('03.775'), quote('03.800'), quote('03.825')],
    }),
  ).toMatchObject({
    newUpdateToAckMs: 100,
    newObservedMinusAckMs: 100,
    windowMs: 6200,
    sip: { outsideAtOrBetter: { afterNewToAck: 2 }, eventTime: { quotes: 1 } },
  })
})

test('identical snapshots count once with the earliest valid arrival; conflicting, locked and withdrawn books are excluded', () => {
  const { quote, receipt } = hedge
  const quotes = [
    { ...quote('05.000'), ingestedAt: null },
    { ...quote('05.000000000'), ingestedAt: at('05.300') },
    { ...quote('05.0'), ingestedAt: at('13.000') },
    quote('06.000'),
    quote('06.000', 0),
    quote('06.000'),
    quote('07.000', 2),
    { ...quote('08.000'), askMicros: null, askShares: 0 },
    { ...quote('09.000'), ingestedAt: at('08.999') },
  ]
  const report = openingHedgeWindow({ ...receipt, quotes })
  expect(report.sip).toMatchObject({
    observed: { rows: 9, atOrBetterRows: 9, instants: 5 },
    eventTime: { quotes: 2, firstThroughLeadMs: 5000 },
    arrived: { quotes: 1, throughLimit: 1, firstThroughLeadMs: 4700 },
    unknownArrivalAtOrBetter: 1,
    excluded: { conflicting: 1, lockedOrWithdrawn: 2 },
  })
  expect(openingHedgeWindow({ ...receipt, quotes: quotes.toReversed() })).toEqual(report)
})

test('raw at-or-better counts do not imply timely full-size quotes on either feed', () => {
  const { receipt, quote } = hedge
  const late = Array.from({ length: 30 }, (_, i) => ({
    ...quote(`05.${String(i).padStart(3, '0')}`),
    ingestedAt: at('10.200'),
  }))
  const timely = ['05.000', '09.950'].map((second) => ({ ...quote(second), feed: 'iex' }))
  const { sip, iex } = openingHedgeWindow({ ...receipt, quotes: [...late, ...timely] })
  expect(sip).toMatchObject({
    observed: { atOrBetterRows: 30 },
    eventTime: { fullSizeThrough: 30 },
    arrived: { fullSizeThrough: 0 },
    lateArrivalAtOrBetter: 30,
  })
  expect(iex).toMatchObject({
    observed: { atOrBetterRows: 2 },
    arrived: { fullSizeThrough: 2, firstFullSizeThroughLeadMs: 5000 },
  })
})

test('a buy uses ask and single-snapshot ask size, not bid or cumulative displayed depth', () => {
  const { quote, price } = hedge
  const ask = (seconds: string, ticks: number) => ({
    ...quote(seconds, -3, 200),
    feed: 'iex' as const,
    askMicros: price(ticks),
    askShares: 12,
  })
  const summary = summarizeOpeningFeed(
    {
      side: OrderSide.Buy,
      symbol: hedge.receipt.newOrder.order.symbol,
      planEntryLimitMicros: price(1),
      limitPriceMicros: price(0),
      quantityAtoms: '24000000000',
      submit: ns(at('03.000')),
      newAt: ns(at('03.700')),
      ack: ns(at('04.000')),
      expiry: ns(at('10.000')),
      cancel: ns(at('06.000')),
      terminal: ns(at('06.500')),
      observed: ns(at('07.000')),
    },
    'iex',
    [ask('04.001', 0), ask('04.002', 1), ask('04.003', -1), ask('04.004', -1), ask('06.000', -1)],
  )
  expect(summary).toMatchObject({
    arrived: {
      quotes: 4,
      planOnly: 1,
      atLimit: 1,
      throughLimit: 2,
      fullSizeThrough: 0,
      maxSharesAtOrBetter: 12,
      firstFullSizeThroughLeadMs: null,
    },
    outsideAtOrBetter: { cancelPending: 1 },
  })
})

test('an early cancel or an acknowledgement past expiry cannot inflate the working window', () => {
  const { receipt, quote, mutations } = hedge
  expect(
    openingHedgeWindow({ ...receipt, mutations: mutations('04.000', '06.000'), quotes: [quote('06.010')] }),
  ).toMatchObject({
    windowMs: 2000,
    cancelStartMinusRiskExpiryMs: -4000,
    sip: { eventTime: { quotes: 0 }, outsideAtOrBetter: { cancelPending: 1 } },
  })
  expect(openingHedgeWindow({ ...receipt, mutations: mutations('10.100'), quotes: [quote('10.200')] })).toMatchObject({
    windowMs: 0,
    riskRemainingAtAckMs: -100,
    sip: { eventTime: { quotes: 0 }, outsideAtOrBetter: { expiredBeforeCancel: 1 } },
  })
})

test('requires a verified, matching sandbox hedge and the original approved request', async () => {
  const { receipt, mutations, price } = hedge
  const directional = await evidence(false)
  expect(() => openingHedgeWindow(directional.receipt)).toThrow('F1')
  for (const other of [identity(BrokerEnvironment.Live), identity(BrokerEnvironment.Sandbox, 'different')])
    expect(() => openingHedgeWindow({ ...receipt, identity: other })).toThrow('sandbox')
  const decision = { ...receipt.decision, contentHash: '8'.repeat(64) }
  expect(() => openingHedgeWindow({ ...receipt, decision })).toThrow('verification')
  const reprice = (event: typeof receipt.newOrder) => ({
    ...event,
    order: { ...event.order, limitPriceMicros: price(-1) },
  })
  expect(() =>
    openingHedgeWindow({
      ...receipt,
      newOrder: reprice(receipt.newOrder),
      canceledOrder: reprice(receipt.canceledOrder),
    }),
  ).toThrow('approved hedge')
  expect(() => openingHedgeWindow({ ...receipt, mutations: mutations('04.000', '10.250', '9'.repeat(64)) })).toThrow(
    'approved hedge',
  )
})

test('rejects partial, nonterminal or mismatched final parents', () => {
  const { receipt } = hedge
  const canceled = receipt.canceledOrder
  for (const change of [
    { filledQuantityAtoms: '1' },
    { limitPriceMicros: '99990000' },
    { parentBrokerOrderId: 'other' },
    { intentId: '4'.repeat(64) },
    { status: 'PENDING' },
  ]) {
    const canceledOrder = { ...canceled, order: { ...canceled.order, ...change } }
    expect(() => openingHedgeWindow({ ...receipt, canceledOrder })).toThrow('zero-fill')
  }
})

test('rejects missing or ambiguous cancellation, altered mutation clocks and crossed books', () => {
  const { receipt, mutations, quote } = hedge
  const submit = receipt.mutations.slice(0, 2)
  const cancel = receipt.mutations[2]!
  for (const events of [
    submit,
    [...submit, cancel, cancel],
    [...submit, { ...cancel, brokerOrderId: 'other' }],
    [...submit, { ...cancel, occurredAt: at('10.300') }],
  ])
    expect(() => openingHedgeWindow({ ...receipt, mutations: events })).toThrow('CANCEL_STARTED')
  expect(() => openingHedgeWindow({ ...receipt, mutations: mutations('04.000', '03.999') })).toThrow('clocks')
  const canceledOrder = { ...receipt.canceledOrder, sourceTimestamp: at('14.000000000') }
  expect(() => openingHedgeWindow({ ...receipt, canceledOrder })).toThrow('clocks')
  expect(() => openingHedgeWindow({ ...receipt, quotes: [quote('06.000', 3)] })).toThrow('uncrossed quote')
})
