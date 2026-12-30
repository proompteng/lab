import { json } from 'node:stream/consumers'
import { isDeepStrictEqual } from 'node:util'
import { Result, Schema } from 'effect'

import { prepareCancel, recordedOrderRequestBody } from '@/src/broker/alpaca-mutations/decisions'
import { MutationOperation } from '@/src/broker/alpaca-mutations/model'
import { BrokerEnvironment, BrokerIdentitySchema } from '@/src/broker/identity'
import {
  BrokerEventSchema,
  OrderSide,
  OrderStatus,
  OrderType,
  RiskOutcome,
  TimeInForce,
  type Order,
} from '@/src/execution/contracts'
import { clientOrderIdForIntentId } from '@/src/execution/intents/domain'
import { verifyMutationEventWithExecutionBuild } from '@/src/execution/mutations/decisions'
import { MutationEventSchema, MutationEventType, type MutationEvent } from '@/src/execution/mutations/model'
import { intradayInstantNanos as ns, millisecondsAsNanos } from '@/src/market-data/intraday/time'
import { quantityScale } from '@/src/quantity'
import { entryQuoteExpiresAtMillis } from '@/src/risk/limits'
import { Sha256Schema, strictParseOptions } from '@/src/schemas'
import { decodeRegisteredJevExecutionDecisionDocument } from '@/src/shadow-decision-contract'
import { entryPlanPriceMicros } from '@/src/strategy/funded-exit-plan'
import { MarketEvidence, quoteArrival } from './live-profitability/evidence'
import { jevProgramForHash } from './scorecard/jev-cohort'

const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    identity: BrokerIdentitySchema,
    decision: Schema.Unknown,
    newOrder: BrokerEventSchema,
    canceledOrder: BrokerEventSchema,
    mutations: Schema.Array(MutationEventSchema),
    quotes: MarketEvidence.fields.quotes,
  }),
  strictParseOptions,
)

const ms = (nanos: bigint) => Number(nanos) / 1_000_000

class WindowError extends Error {}

const hasBinding = Schema.is(Schema.Struct({ bindings: Schema.Struct({ strategyProtocolHash: Sha256Schema }) }))

function verifiedHedge(input: unknown, parent: Order, requestHash: string) {
  const program = hasBinding(input) ? jevProgramForHash(input.bindings.strategyProtocolHash) : undefined
  if (program === undefined) throw new WindowError('Unregistered opening decision')
  const decoded = decodeRegisteredJevExecutionDecisionDocument(input, program.protocol)
  if (Result.isFailure(decoded)) throw new WindowError('Opening decision failed verification')
  const document = decoded.success
  const target = document.strategyDecision
  const plan = target?.schemaVersion === 'bayn.jev-entry-target.v7' ? target.exitPolicy.plans[parent.symbol] : undefined
  if (
    !document.dispatchable ||
    plan === undefined ||
    !('setup' in plan.levels.source) ||
    plan.levels.source.setup !== 'XENON_V2D' ||
    plan.levels.source.tag !== 'F1_MEGA_HEDGE' ||
    parent.intentId === undefined
  )
    throw new WindowError('Expected a dispatchable F1 opening hedge')
  const index = document.orderedIntentIds.indexOf(parent.intentId)
  const leg = document.targetPlan.intentTargets[index]
  const delta = document.deltaRisk[index]
  const entryQuote = delta?.facts?.state.entryQuote
  if (
    leg === undefined ||
    delta === undefined ||
    entryQuote === undefined ||
    delta.evaluation.decision.outcome !== RiskOutcome.Approved ||
    leg.accountId !== parent.accountId ||
    leg.symbol !== parent.symbol ||
    leg.side !== parent.side ||
    leg.quantityAtoms !== parent.quantityAtoms ||
    leg.orderType !== parent.orderType ||
    leg.timeInForce !== parent.timeInForce ||
    delta.limitPriceMicros !== parent.limitPriceMicros ||
    clientOrderIdForIntentId(parent.intentId) !== parent.clientOrderId ||
    Result.isFailure(recordedOrderRequestBody({ ...leg, ...delta, clientOrderId: parent.clientOrderId }, requestHash))
  )
    throw new WindowError('Parent or submitted request differs from the approved hedge')
  return {
    cohort: program.cohort,
    planEntryLimitMicros: entryPlanPriceMicros(plan).toString(),
    risk: delta.evaluation.decision,
    entryQuote,
  }
}

function matchingMutations(parent: Order, mutations: readonly MutationEvent[]) {
  const witness = (type: MutationEventType, operation: MutationOperation) => {
    const matches = mutations.filter((event) => event.eventType === type)
    const event = matches[0]
    if (
      matches.length !== 1 ||
      event === undefined ||
      event.operation !== operation ||
      event.intentId !== parent.intentId ||
      event.brokerOrderId !== (type === MutationEventType.SubmitStarted ? undefined : parent.brokerOrderId) ||
      Result.isFailure(verifyMutationEventWithExecutionBuild(event, null, null))
    )
      throw new WindowError(`Expected one matching ${type} mutation`)
    return event
  }
  const started = witness(MutationEventType.SubmitStarted, MutationOperation.Submit)
  const accepted = witness(MutationEventType.SubmitAccepted, MutationOperation.Submit)
  const cancelStarted = witness(MutationEventType.CancelStarted, MutationOperation.Cancel)
  const cancelRequest = prepareCancel(parent.brokerOrderId)
  if (
    Result.isFailure(cancelRequest) ||
    cancelStarted.requestHash !== cancelRequest.success.requestHash ||
    started.mutationId !== accepted.mutationId ||
    started.requestHash !== accepted.requestHash ||
    accepted.sequence !== started.sequence + 1 ||
    accepted.responseStatus !== 200
  )
    throw new WindowError('Submit, acknowledgement or cancel request does not match')
  return { started, accepted, cancelStarted }
}

function readWindow(input: unknown) {
  const { identity, decision, newOrder, canceledOrder, mutations, quotes } = decode(input)
  if (
    identity.environment !== BrokerEnvironment.Sandbox ||
    identity.accountId !== newOrder.accountId ||
    newOrder._tag !== 'Order' ||
    canceledOrder._tag !== 'Order'
  )
    throw new WindowError('Expected two order events for the same sandbox account')
  const parent = newOrder.order
  if (
    parent.parentBrokerOrderId !== undefined ||
    parent.orderType !== OrderType.Limit ||
    parent.timeInForce !== TimeInForce.Day ||
    parent.limitPriceMicros === undefined ||
    parent.quantityAtoms === undefined ||
    parent.status !== OrderStatus.New ||
    !isDeepStrictEqual(canceledOrder.order, {
      ...parent,
      status: OrderStatus.Canceled,
      observedAt: canceledOrder.observedAt,
    })
  )
    throw new WindowError('Expected one NEW to zero-fill CANCELED limit/day parent')

  const { started, accepted, cancelStarted } = matchingMutations(parent, mutations)
  const { cohort, planEntryLimitMicros, risk, entryQuote } = verifiedHedge(decision, parent, started.requestHash)
  const submit = ns(started.occurredAt)
  const newAt = ns(newOrder.sourceTimestamp)
  const newObserved = ns(newOrder.observedAt)
  const routing = accepted.routing
  const dispatch = routing?.requestDispatchedAt
  const ack = ns(accepted.occurredAt)
  const cancel = ns(cancelStarted.occurredAt)
  const terminal = ns(canceledOrder.sourceTimestamp)
  const observed = ns(canceledOrder.observedAt)
  const expiry = ns(risk.expiresAt)
  const quoteExpiry = millisecondsAsNanos(entryQuoteExpiresAtMillis(entryQuote))
  if (
    Date.parse(newOrder.sourceTimestamp) !== Date.parse(newOrder.occurredAt) ||
    Date.parse(canceledOrder.sourceTimestamp) !== Date.parse(canceledOrder.occurredAt) ||
    ns(risk.decidedAt) > submit ||
    submit >= expiry ||
    expiry > quoteExpiry ||
    submit > newAt ||
    newAt > newObserved ||
    newAt > terminal ||
    newObserved > observed ||
    (routing !== undefined && (ns(routing.startedAt) < submit || ns(routing.completedAt) > ack)) ||
    (dispatch != null && ns(dispatch) > newAt) ||
    ack > cancel ||
    cancel > terminal ||
    terminal > observed
  )
    throw new WindowError('Inconsistent opening hedge clocks')

  return {
    quotes,
    cohort,
    quoteExpiry,
    newObservedMinusAckMs: ms(newObserved - ack),
    submitToDispatchMs: dispatch == null ? null : ms(ns(dispatch) - submit),
    acknowledgedAt: accepted.occurredAt,
    window: {
      submit,
      newAt,
      ack,
      cancel,
      terminal,
      observed,
      expiry,
      symbol: parent.symbol,
      side: parent.side,
      planEntryLimitMicros,
      limitPriceMicros: parent.limitPriceMicros,
      quantityAtoms: parent.quantityAtoms,
    },
  }
}

type OpeningWindow = ReturnType<typeof readWindow>['window']
// REST can acknowledge a pending order before the broker publishes its NEW update.
const startAt = ({ newAt, ack }: OpeningWindow) => (newAt > ack ? newAt : ack)
const cutoffAt = ({ cancel, expiry }: OpeningWindow) => (cancel < expiry ? cancel : expiry)

class QuoteCounts {
  quotes = 0
  planOnly = 0
  atLimit = 0
  throughLimit = 0
  fullSizeThrough = 0
  maxSharesAtOrBetter = 0
  firstThroughLeadMs: number | null = null
  firstFullSizeThroughLeadMs: number | null = null

  record(edge: bigint, planEdge: bigint, shares: number, quantity: bigint, lead: number) {
    this.quotes++
    if (edge < 0n) {
      if (edge >= planEdge) this.planOnly++
      return
    }
    this.maxSharesAtOrBetter = Math.max(this.maxSharesAtOrBetter, shares)
    if (edge === 0n) {
      this.atLimit++
      return
    }
    this.throughLimit++
    this.firstThroughLeadMs = Math.max(this.firstThroughLeadMs ?? 0, lead)
    if (BigInt(shares) * quantityScale >= quantity) {
      this.fullSizeThrough++
      this.firstFullSizeThroughLeadMs = Math.max(this.firstFullSizeThroughLeadMs ?? 0, lead)
    }
  }
}

type Quotes = typeof MarketEvidence.fields.quotes.Type

function earliestArrival(rows: Quotes) {
  let first: bigint | undefined
  for (const row of rows) {
    const arrival = quoteArrival(row)
    if (arrival === null) continue
    const time = ns(arrival)
    if (first === undefined || time < first) first = time
  }
  return first
}

export function summarizeOpeningFeed(window: OpeningWindow, feed: 'sip' | 'iex', quotes: Quotes) {
  const { ack, cancel, terminal } = window
  const start = startAt(window)
  const cutoff = cutoffAt(window)
  const sell = window.side === OrderSide.Sell
  const limit = BigInt(window.limitPriceMicros)
  const plan = BigInt(window.planEntryLimitMicros)
  const edgeAt = (price: string) => (sell ? BigInt(price) - limit : limit - BigInt(price))
  const planEdge = sell ? plan - limit : limit - plan
  const quantity = BigInt(window.quantityAtoms)
  const eventTime = new QuoteCounts()
  const arrived = new QuoteCounts()
  const excluded = { conflicting: 0, lockedOrWithdrawn: 0 }
  const outsideAtOrBetter = {
    beforeOrAtNew: 0,
    afterNewToAck: 0,
    expiredBeforeCancel: 0,
    cancelPending: 0,
    afterTerminal: 0,
  }
  let unknownArrivalAtOrBetter = 0
  let lateArrivalAtOrBetter = 0
  const selected = quotes.filter((quote) => {
    if (quote.symbol !== window.symbol || quote.feed !== feed) return false
    const at = ns(quote.at)
    return at >= window.submit && at < window.observed
  })
  const instants = Map.groupBy(selected, (q) => ns(q.at))
  const observed = { rows: selected.length, atOrBetterRows: 0, instants: instants.size }
  for (const [at, rows] of instants) {
    for (const row of rows) {
      const price = sell ? row.bidMicros : row.askMicros
      if (price !== null && edgeAt(price) >= 0n) observed.atOrBetterRows++
    }
    const { bidMicros, askMicros, bidShares, askShares } = rows[0]!
    if (
      rows.some(
        (q) =>
          q.bidMicros !== bidMicros ||
          q.askMicros !== askMicros ||
          q.bidShares !== bidShares ||
          q.askShares !== askShares,
      )
    ) {
      excluded.conflicting++
      continue
    }
    if (bidMicros === null || askMicros === null || bidMicros === askMicros) {
      excluded.lockedOrWithdrawn++
      continue
    }
    const edge = edgeAt(sell ? bidMicros : askMicros)
    if (at <= start || at >= cutoff) {
      if (edge < 0n) continue
      if (at <= window.newAt) outsideAtOrBetter.beforeOrAtNew++
      else if (at <= ack) outsideAtOrBetter.afterNewToAck++
      else if (at >= terminal) outsideAtOrBetter.afterTerminal++
      else if (at >= cancel) outsideAtOrBetter.cancelPending++
      else outsideAtOrBetter.expiredBeforeCancel++
      continue
    }
    const shares = sell ? bidShares : askShares
    eventTime.record(edge, planEdge, shares, quantity, ms(cutoff - at))
    const first = earliestArrival(rows)
    if (first !== undefined && first < cutoff) arrived.record(edge, planEdge, shares, quantity, ms(cutoff - first))
    else if (edge >= 0n) {
      if (first === undefined) unknownArrivalAtOrBetter++
      else lateArrivalAtOrBetter++
    }
  }
  return { observed, eventTime, arrived, unknownArrivalAtOrBetter, lateArrivalAtOrBetter, outsideAtOrBetter, excluded }
}

export function openingHedgeWindow(input: unknown) {
  const { window, quotes, cohort, quoteExpiry, submitToDispatchMs, acknowledgedAt, newObservedMinusAckMs } =
    readWindow(input)
  const { submit, ack, cancel, terminal, expiry } = window
  const start = startAt(window)
  const cutoff = cutoffAt(window)
  return {
    cohort,
    planEntryLimitMicros: window.planEntryLimitMicros,
    symbol: window.symbol,
    side: window.side,
    limitPriceMicros: window.limitPriceMicros,
    quantityAtoms: window.quantityAtoms,
    acknowledgedAt,
    submitToDispatchMs,
    submitToAckMs: ms(ack - submit),
    newUpdateToAckMs: ms(ack - window.newAt),
    newObservedMinusAckMs,
    quoteRemainingAtAckMs: ms(quoteExpiry - ack),
    riskRemainingAtAckMs: ms(expiry - ack),
    cancelStartMinusRiskExpiryMs: ms(cancel - expiry),
    cancelStartToTerminalMs: ms(terminal - cancel),
    terminalToObservedMs: ms(window.observed - terminal),
    windowMs: cutoff > start ? ms(cutoff - start) : 0,
    sip: summarizeOpeningFeed(window, 'sip', quotes),
    iex: summarizeOpeningFeed(window, 'iex', quotes),
    interpretation:
      'Quote instants only. Neither Bayn arrival nor displayed size establishes broker visibility, queue priority or a fill.',
  }
}

const usage = `Build with bun run build:research, then use Node to reproduce the execution runtime.
Usage: node dist/research/opening-hedge-window.js < private-receipt.json
Supply one PAPER opening hedge as a JSON object:
  identity: sandbox BrokerIdentity, not the legacy PAPER wire token
  decision: retained execution decision document for the F1_MEGA_HEDGE entry
  newOrder, canceledOrder: normalized NEW and CANCELED BrokerEvent records for that parent
  mutations: the intent's MutationEvent records including SUBMIT_STARTED, SUBMIT_ACCEPTED and CANCEL_STARTED
  quotes: MarketEvidence.quotes, including ingestedAt when available

observed covers [submit start, cancellation observed). Its row counts precede exclusions and deduplication.
eventTime counts distinct, uncrossed, unlocked two-sided instants strictly after both SUBMIT_ACCEPTED
and the NEW source timestamp, before both risk expiry and CANCEL_STARTED.
newObservedMinusAckMs measures when Bayn observed NEW relative to the submit response.
arrived requires ingestion before that cutoff. Lead times are time left, not time at a price.
planOnly met the plan bound but missed the actual parent limit. Through means strictly better.
`

if (import.meta.main) {
  if (process.argv.length > 2) {
    process.stdout.write(usage)
    if (process.argv.length !== 3 || process.argv[2] !== '--help') process.exitCode = 1
  } else if (process.versions.bun !== undefined) {
    process.stderr.write(usage)
    process.exitCode = 1
  } else {
    try {
      process.stdout.write(JSON.stringify(openingHedgeWindow(await json(process.stdin))) + '\n')
    } catch (error) {
      process.stderr.write(
        (error instanceof WindowError ? error.message : 'Invalid opening hedge receipt. See --help.') + '\n',
      )
      process.exitCode = 1
    }
  }
}
