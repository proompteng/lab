import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'

import { Clock, Effect, FileSystem, Result, Schema } from 'effect'

import { canonicalHashV1Result, canonicalJsonV1Result } from '@/src/hash'
import { utcInstantFromEpochMillis } from '@/src/time'
import { AccountId, makeRunnerAlpaca, type OrderRequest } from '@/tools/macro-canary-runner/alpaca'
import { failure, isQueuedTimeInForce, Mode, TimeInForce, type Options } from '@/tools/macro-canary-runner/contract'
import { assertSubmissionWindow, readMarket, readWindow } from '@/tools/macro-canary-runner/market'
import { readSnapshot, submitVerifiedPaperOrder } from '@/tools/macro-canary-runner/paper-rebalance'
import { cents, orderPrefix, overnightCapCents, planRebalance } from '@/tools/macro-canary-runner/planner'
import { computeSignals, historyLength, wave5dRevision } from '@/tools/macro-canary-runner/signals'

export const usage =
  'Usage: bun services/bayn/tools/macro-canary-runner/run-macro-canary-etf-rebalance.ts --output <new-receipt.json>\n' +
  '  [--mode shadow|paper-submit] [--confirm-paper-account <uuid>] [--tif day|opg]\n' +
  '  [--exclude-symbols QQQ,SMH] [--capital-budget-usd 50000] [--bootstrap-empty-book]\n' +
  '  [--catchup-unfilled-buys] [--collar-bps 15]'

export const parseOptions = (args: readonly string[]) =>
  Result.gen(function* () {
    const { values, tokens } = yield* Result.try({
      try: () =>
        parseArgs({
          args: [...args],
          options: {
            output: { type: 'string' },
            mode: { type: 'string', default: Mode.Shadow },
            'confirm-paper-account': { type: 'string' },
            'exclude-symbols': { type: 'string' },
            'capital-budget-usd': { type: 'string' },
            tif: { type: 'string', default: TimeInForce.Open },
            'bootstrap-empty-book': { type: 'boolean', default: false },
            'catchup-unfilled-buys': { type: 'boolean', default: false },
            'collar-bps': { type: 'string' },
          },
          tokens: true,
        }),
      catch: () => failure('config', usage),
    })
    const {
      mode,
      tif,
      output,
      'confirm-paper-account': accountId,
      'capital-budget-usd': budget,
      'bootstrap-empty-book': bootstrapEmptyBook,
      'catchup-unfilled-buys': catchupUnfilledBuys,
      'collar-bps': collarBpsRaw,
    } = values
    const excludeSymbols = values['exclude-symbols']?.split(',').map((symbol) => symbol.trim().toUpperCase()) ?? []
    if (
      new Set(tokens.map((token) => (token.kind === 'option' ? token.name : ''))).size !== tokens.length ||
      (mode !== Mode.Shadow && mode !== Mode.PaperSubmit) ||
      !isQueuedTimeInForce(tif) ||
      output === undefined ||
      output.trim().length === 0 ||
      excludeSymbols.some((symbol) => !/^[A-Z][A-Z0-9.-]{0,14}$/.test(symbol)) ||
      (budget !== undefined && !/^(?:0|[1-9]\d{0,5})(?:\.\d{1,2})?$/.test(budget)) ||
      (collarBpsRaw !== undefined && !/^[1-9]\d{0,2}$/.test(collarBpsRaw))
    )
      return yield* Result.fail(failure('config', usage))
    const capitalBudgetCents = budget === undefined ? undefined : cents(budget)
    if (capitalBudgetCents !== undefined && (capitalBudgetCents <= 0 || capitalBudgetCents > overnightCapCents))
      return yield* Result.fail(failure('config', '--capital-budget-usd must be positive and no more than 150000'))
    const parsedCollarBp = collarBpsRaw === undefined ? undefined : Number(collarBpsRaw)
    if (
      parsedCollarBp !== undefined &&
      (!Number.isInteger(parsedCollarBp) || parsedCollarBp < 1 || parsedCollarBp > 100)
    )
      return yield* Result.fail(failure('config', '--collar-bps must be an integer between 1 and 100'))
    if (
      (mode === Mode.PaperSubmit && !Schema.is(AccountId)(accountId)) ||
      (mode === Mode.Shadow && accountId !== undefined)
    )
      return yield* Result.fail(
        failure('config', 'Only paper-submit accepts and requires --confirm-paper-account <uuid>'),
      )
    return {
      mode,
      tif,
      output,
      excludeSymbols: [...new Set(excludeSymbols)].sort(),
      ...(accountId === undefined ? {} : { confirmPaperAccount: accountId }),
      ...(capitalBudgetCents === undefined ? {} : { capitalBudgetCents }),
      ...(bootstrapEmptyBook ? { bootstrapEmptyBook: true } : {}),
      ...(catchupUnfilledBuys ? { catchupUnfilledBuys: true } : {}),
      ...(parsedCollarBp === undefined ? {} : { collarBp: parsedCollarBp }),
    } satisfies Options
  })

const hash = (material: unknown) =>
  Effect.fromResult(canonicalHashV1Result(material)).pipe(
    Effect.mapError((cause) => failure('receipt', 'Evidence could not be canonically hashed', cause)),
  )
const canonicalText = (material: unknown) =>
  Effect.fromResult(canonicalJsonV1Result(material)).pipe(
    Effect.mapError((cause) => failure('receipt', 'Evidence could not be canonically serialized', cause)),
  )

const fileMode = { flag: 'wx', mode: 0o600, noFollow: true } as const

export const planMacroCanaryRebalance = Effect.fn('macro-canary.plan')(function* (
  args: readonly string[],
  openingTimeInForce?: TimeInForce.ImmediateOrCancel,
) {
  const parsed = yield* Effect.fromResult(parseOptions(args))
  const options = openingTimeInForce === undefined ? parsed : { ...parsed, tif: openingTimeInForce }
  const { alpaca, expectedAccountId } = yield* makeRunnerAlpaca(
    'CANARY',
    options.mode,
    false,
    options.confirmPaperAccount,
  )
  const now = yield* Clock.currentTimeMillis
  const window = yield* readWindow(alpaca, now)
  const market = yield* readMarket(alpaca, window)
  const signals = yield* Effect.fromResult(computeSignals(market.older, market.recent))
  const snapshot = yield* readSnapshot(alpaca, expectedAccountId ?? options.confirmPaperAccount)
  const plan = yield* Effect.fromResult(
    planRebalance(snapshot, options, window.executionDate, signals.reviewDue, signals.targetWeights, market.rawBars),
  )
  const observedAt = yield* Clock.currentTimeMillis
  if (observedAt >= window.cutoff)
    return yield* failure('calendar', 'Next-open planning window expired while reconciling inputs')
  const material = {
    schemaVersion: 'bayn.macro-canary-rebalance-receipt.v1',
    strategyRevision: wave5dRevision,
    broker: 'alpaca-paper',
    signalSession: window.lastDate,
    signalCloseAt: window.lastCloseAt,
    executionSession: window.executionDate,
    executionOpenAt: window.executionOpenAt,
    tif: options.tif,
    barSha256: yield* hash(market.material),
    signalBars: {
      feed: market.material.feed,
      timeframe: market.material.timeframe,
      adjustment: market.material.adjustment,
      sessions: historyLength,
      firstSession: market.recent[0]?.date,
      macroSeedSessions: market.older.length,
    },
    rawSizingBars: { feed: 'sip', timeframe: '1Day', adjustment: 'raw', rows: market.rawBars },
    signals,
    reconciliation: snapshot,
    plan,
  }
  const receipt = {
    ...material,
    mode: options.mode,
    timestamp: utcInstantFromEpochMillis(observedAt),
    planSha256: yield* hash(material),
  }
  const journalPrefix = orderPrefix(snapshot.account.id, window.executionDate)
  return { options, alpaca, receipt, snapshot, window, journalPrefix }
})

export const submitMacroCanaryOrder = Effect.fn('macro-canary.submit-order')(function* (input: {
  readonly confirmPaperAccount: string
  readonly request: OrderRequest
  readonly dispatchDeadline: number
}) {
  const { alpaca } = yield* makeRunnerAlpaca('CANARY', Mode.PaperSubmit, false, input.confirmPaperAccount)
  return yield* submitVerifiedPaperOrder({
    alpaca,
    request: input.request,
    dispatchDeadline: input.dispatchDeadline,
  })
})

export const runRebalance = Effect.fn('macro-canary.rebalance')(function* (args: readonly string[]) {
  const { options, alpaca, receipt, snapshot, window, journalPrefix } = yield* planMacroCanaryRebalance(args)
  const fs = yield* FileSystem.FileSystem
  const encoder = new TextEncoder()
  const receiptFile = yield* fs.open(options.output, fileMode)
  yield* receiptFile.writeAll(encoder.encode(`${yield* canonicalText(receipt)}\n`))
  yield* receiptFile.sync

  if (options.mode === Mode.Shadow) return receipt
  if (receipt.plan.blocked !== null) return yield* failure('paper-submit', receipt.plan.blocked)
  if (receipt.plan.orders.length === 0) return receipt

  // Terminal orders also fence a rerun with a different receipt path, even if no order is still open.
  const history = yield* alpaca.orders(window.lastCloseAt)
  if (history.some(({ client_order_id }) => client_order_id.startsWith(journalPrefix)))
    return yield* failure('paper-submit', 'This account already has a runner order for the execution session')
  const fresh = yield* readSnapshot(alpaca, options.confirmPaperAccount)
  if ((yield* hash(fresh)) !== (yield* hash(snapshot)))
    return yield* failure('paper-submit', 'Broker state changed after planning; no orders submitted')

  const clock = yield* alpaca.clock()
  const checkedAt = yield* Clock.currentTimeMillis
  yield* Effect.fromResult(assertSubmissionWindow(window, clock, checkedAt))
  const outputDirectory = dirname(options.output)
  const journal = yield* fs.open(join(outputDirectory, `${journalPrefix}submissions.jsonl`), fileMode)
  // Persist the receipt and journal directory entries before the first broker mutation.
  const directory = yield* fs.open(outputDirectory, { flag: 'r' })
  yield* directory.sync
  const record = (entry: object) =>
    Effect.gen(function* () {
      yield* journal.writeAll(encoder.encode(`${yield* canonicalText({ planSha256: receipt.planSha256, ...entry })}\n`))
      yield* journal.sync
    })
  for (const { request } of receipt.plan.orders) {
    const dispatchMs = yield* Clock.currentTimeMillis
    if (dispatchMs >= Math.min(checkedAt + 60_000, window.cutoff))
      return yield* failure('paper-submit', 'Verified submission window expired; reconcile the journal and broker')
    const at = utcInstantFromEpochMillis(dispatchMs)
    yield* record({ outcome: 'dispatching', at, clientOrderId: request.client_order_id })
    // If interrupted or the response is uncertain, the durable dispatch record has no matching acknowledgement.
    const ack = yield* alpaca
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
    yield* record({
      outcome: 'acknowledged',
      at: yield* Clock.currentTimeMillis.pipe(Effect.map(utcInstantFromEpochMillis)),
      ack,
    })
  }
  return receipt
})
