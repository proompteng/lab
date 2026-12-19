import { dirname, join } from 'node:path'

import { Clock, Effect, FileSystem } from 'effect'

import { canonicalHashV1Result, canonicalJsonV1Result } from '@/src/hash'
import { utcInstantFromEpochMillis } from '@/src/time'
import { Side, type Alpaca, type OrderRequest } from '@/tools/macro-canary-runner/alpaca'
import { TimeInForce, failure } from '@/tools/macro-canary-runner/contract'
import { assertSubmissionWindow, type Window } from '@/tools/macro-canary-runner/market'
import { cents, type Snapshot } from '@/tools/macro-canary-runner/planner'

export const hashEvidence = (material: unknown) =>
  Effect.fromResult(canonicalHashV1Result(material)).pipe(
    Effect.mapError((cause) => failure('receipt', 'Evidence could not be canonically hashed', cause)),
  )

export const readSnapshot = Effect.fn('macro-rebalance.reconcile')(function* (
  alpaca: Alpaca,
  expectedAccountId?: string,
) {
  const account = yield* alpaca.account()
  if (expectedAccountId !== undefined && account.id !== expectedAccountId)
    return yield* failure('reconcile', 'Paper account ID does not match the expected account', {
      kind: 'AccountMismatch',
    })
  const positions = yield* alpaca.positions()
  const openOrders = yield* alpaca.orders()
  return {
    account,
    positions: positions.toSorted((a, b) => a.symbol.localeCompare(b.symbol)),
    openOrders: openOrders.toSorted((a, b) => a.id.localeCompare(b.id)),
  } satisfies Snapshot
})

export const newPrivateFile = { flag: 'wx', mode: 0o600, noFollow: true } as const
export const submissionJournalPath = (directory: string, prefix: string) =>
  join(directory, `${prefix}submissions.jsonl`)

const encoder = new TextEncoder()
export const writeRecord = Effect.fn('macro-rebalance.persist')(function* (file: FileSystem.File, value: object) {
  const text = yield* Effect.fromResult(canonicalJsonV1Result(value)).pipe(
    Effect.mapError((cause) => failure('receipt', 'Evidence could not be canonically serialized', cause)),
  )
  yield* file.writeAll(encoder.encode(`${text}\n`))
  yield* file.sync
})

const verifyUnoccupiedSession = (alpaca: Alpaca, lastCloseAt: string) =>
  alpaca.orders(utcInstantFromEpochMillis(Date.parse(lastCloseAt) - 1)).pipe(
    Effect.filterOrFail(
      (history) => history.length === 0,
      () => failure('paper-submit', 'Paper account already has an order for this next-open session'),
    ),
  )

const verifyPaperSubmissionWindow = Effect.fn('macro-rebalance.verify-window')(function* (input: {
  readonly alpaca: Alpaca
  readonly snapshot: Snapshot
  readonly window: Window
}) {
  const { alpaca, snapshot, window } = input
  const fresh = yield* readSnapshot(alpaca, snapshot.account.id)
  if ((yield* hashEvidence(fresh)) !== (yield* hashEvidence(snapshot)))
    return yield* failure('paper-submit', 'Broker account or inventory changed after planning; no orders submitted')
  yield* verifyUnoccupiedSession(alpaca, window.lastCloseAt)
  const clock = yield* alpaca.clock()
  const checkedAt = yield* Clock.currentTimeMillis
  yield* Effect.fromResult(assertSubmissionWindow(window, clock, checkedAt))
  return { checkedAt, dispatchDeadline: Math.min(checkedAt + 60_000, window.cutoff) }
})

export type PaperOpeningWindow = Pick<Window, 'executionDate' | 'executionOpenAt' | 'lastCloseAt'>

export const macroOpeningWindowMs = 60_000

const positionAvailability = ({ positions }: Snapshot) =>
  positions.map(({ symbol, side, qty, qty_available }) => [symbol, side, qty, qty_available ?? qty])

const availableCents = (amount: string) => (Number(amount) > 0 ? cents(amount) : 0)

export const verifyPaperOpeningWindow = Effect.fn('macro-rebalance.verify-opening-window')(function* (input: {
  readonly alpaca: Alpaca
  readonly snapshot: Snapshot
  readonly window: PaperOpeningWindow
  readonly orders: readonly OrderRequest[]
  readonly capitalBudgetCents: number
}) {
  const { alpaca, snapshot, window, orders, capitalBudgetCents } = input
  const opensAt = Date.parse(window.executionOpenAt)
  const dispatchDeadline = opensAt + macroOpeningWindowMs
  const now = yield* Clock.currentTimeMillis
  if (!Number.isFinite(opensAt) || now < opensAt || now >= dispatchDeadline)
    return yield* failure('paper-submit', 'Outside the first minute of the planned regular open')
  if (
    orders.some(
      ({ time_in_force }) => time_in_force !== TimeInForce.Day && time_in_force !== TimeInForce.ImmediateOrCancel,
    )
  )
    return yield* failure('paper-submit', 'Opening dispatch requires day or immediate-or-cancel limits')

  const fresh = yield* readSnapshot(alpaca, snapshot.account.id)
  const { account } = fresh
  if (
    account.account_blocked ||
    account.trading_blocked ||
    account.trade_suspended_by_user ||
    fresh.openOrders.length > 0
  )
    return yield* failure('paper-submit', 'Paper account is blocked or has working orders at the open')
  if ((yield* hashEvidence(positionAvailability(fresh))) !== (yield* hashEvidence(positionAvailability(snapshot))))
    return yield* failure('paper-submit', 'Paper positions or available quantities changed since planning')
  yield* verifyUnoccupiedSession(alpaca, window.lastCloseAt)

  let buyCost = 0
  let buyGross = 0
  for (const order of orders) {
    if (order.side !== Side.Buy) continue
    const position = fresh.positions.find(({ symbol }) => symbol === order.symbol)
    const positionUnitMark =
      position === undefined
        ? 0
        : Math.ceil(cents(position.market_value.replace(/^-/, ''), true) / Math.abs(Number(position.qty)))
    const limit = cents(order.limit_price, true)
    const quantity = Number(order.qty)
    buyCost += limit * quantity
    buyGross += Math.max(limit, positionUnitMark) * quantity
  }
  const currentGross = fresh.positions.reduce(
    (total, position) => total + cents(position.market_value.replace(/^-/, ''), true),
    0,
  )
  if (
    !Number.isSafeInteger(buyCost) ||
    !Number.isSafeInteger(buyGross + currentGross) ||
    buyCost > Math.min(availableCents(account.cash), availableCents(account.buying_power)) ||
    (buyGross > 0 && buyGross + currentGross > Math.min(availableCents(account.equity), capitalBudgetCents))
  )
    return yield* failure('paper-submit', 'Current cash, buying power or gross cannot fund the original opening plan')

  const clock = yield* alpaca.clock()
  const observedAt = Date.parse(clock.timestamp)
  const checkedAt = yield* Clock.currentTimeMillis
  if (
    !clock.is_open ||
    observedAt < opensAt ||
    observedAt >= dispatchDeadline ||
    checkedAt < opensAt ||
    checkedAt >= dispatchDeadline ||
    Math.abs(observedAt - checkedAt) > 5_000
  )
    return yield* failure('paper-submit', 'Alpaca has not verified the current regular opening window')
  return { checkedAt, dispatchDeadline: dispatchDeadline - Math.max(0, observedAt - checkedAt) }
})

export const submitVerifiedPaperOrder = Effect.fn('macro-rebalance.submit-order')(function* (input: {
  readonly alpaca: Alpaca
  readonly request: OrderRequest
  readonly dispatchDeadline: number
}) {
  const { alpaca, request, dispatchDeadline } = input
  const dispatchMs = yield* Clock.currentTimeMillis
  if (dispatchMs >= dispatchDeadline)
    return yield* failure('paper-submit', 'Verified submission window expired; reconcile the journal and broker')
  return yield* alpaca
    .submit(request)
    .pipe(
      Effect.mapError((cause) =>
        failure(
          'paper-submit',
          `No verified acknowledgement for ${request.client_order_id}; reconcile before retrying`,
          cause,
        ),
      ),
    )
})

export const submitPaperRebalance = Effect.fn('macro-rebalance.submit')(function* (input: {
  readonly alpaca: Alpaca
  readonly snapshot: Snapshot
  readonly window: Window
  readonly orders: readonly { readonly request: OrderRequest }[]
  readonly planSha256: string
  readonly output: string
  readonly journalPrefix: string
  readonly journalPlan?: object
}) {
  const { alpaca, snapshot, window, orders, planSha256, journalPlan } = input
  const fs = yield* FileSystem.FileSystem
  const { dispatchDeadline } = yield* verifyPaperSubmissionWindow({ alpaca, snapshot, window })
  if (orders.length === 0) return

  const outputDirectory = dirname(input.output)
  const journal = yield* fs.open(submissionJournalPath(outputDirectory, input.journalPrefix), newPrivateFile)
  const directory = yield* fs.open(outputDirectory, { flag: 'r' })
  yield* directory.sync
  if (journalPlan !== undefined) yield* writeRecord(journal, { planSha256, outcome: 'prepared', plan: journalPlan })
  for (const { request } of orders) {
    const dispatchMs = yield* Clock.currentTimeMillis
    if (dispatchMs >= dispatchDeadline)
      return yield* failure('paper-submit', 'Verified submission window expired; reconcile the journal and broker')
    yield* writeRecord(journal, {
      planSha256,
      outcome: 'dispatching',
      at: utcInstantFromEpochMillis(dispatchMs),
      request,
    })
    if ((yield* Clock.currentTimeMillis) >= dispatchDeadline)
      return yield* failure('paper-submit', 'Submission window expired after journaling; reconcile before retrying')

    const ack = yield* submitVerifiedPaperOrder({ alpaca, request, dispatchDeadline })
    yield* writeRecord(journal, {
      planSha256,
      outcome: 'acknowledged',
      at: utcInstantFromEpochMillis(yield* Clock.currentTimeMillis),
      ack,
    })
  }
})
