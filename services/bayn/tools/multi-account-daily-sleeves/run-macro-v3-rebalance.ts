import { dirname } from 'node:path'
import { parseArgs } from 'node:util'

import { NodeFileSystem, NodeRuntime } from '@effect/platform-node'
import { Clock, Console, Data, Effect, FileSystem, Layer, Logger, Result, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'

import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { withShyCarry } from '@/src/strategy/macro-etf-core/planner'
import { universe } from '@/src/strategy/macro-etf-core/policy'
import { readF4SignalHistory } from '@/src/strategy/macro-etf-core/signals'
import { utcInstantFromEpochMillis } from '@/src/time'
import { makeRunnerAlpaca, Side, type OrderRequest } from '@/tools/macro-canary-runner/alpaca'
import { Mode, TimeInForce } from '@/tools/macro-canary-runner/contract'
import { hashEvidence, newPrivateFile, readSnapshot, writeRecord } from '@/tools/macro-canary-runner/paper-rebalance'
import {
  cents,
  collarBp,
  intradayCapCents,
  limitCents,
  microsPerCent,
  overnightCapCents,
  type Snapshot,
} from '@/tools/macro-canary-runner/planner'
import { intradaySymbols } from '@/tools/macro-etf-core-runner/contract'
import { readMarket, type Market } from '@/tools/macro-etf-core-runner/market'
import {
  cashV3Rules,
  cashV3Start,
  computeCashV3Targets,
  type CashV3Marks,
} from '@/tools/multi-account-daily-sleeves/cash-v3-targets'

export class MacroV3RebalanceFailure extends Data.TaggedError('MacroV3RebalanceFailure')<{
  readonly stage: string
  readonly message: string
  readonly cause?: unknown
}> {}

const failure = (stage: string, message: string, cause?: unknown) =>
  new MacroV3RebalanceFailure({ stage, message, ...(cause === undefined ? {} : { cause }) })

const isTif = Schema.is(Schema.Enum(TimeInForce))
const shareScale = 10n ** 18n
const deadbandBps = Math.round(cashV3Rules.driftBand * 10_000)
const defaultF4Share = cashV3Start.f4 / (cashV3Start.f4 + cashV3Start.o1)
const macroV3PolicyDocument = Object.freeze({
  schema: 'bayn.macro-portfolio-v3-policy.v1',
  rules: cashV3Rules,
  split: cashV3Start,
  universe,
})

const abs = (value: bigint) => (value < 0n ? -value : value)
const shares = (decimal: string) => {
  const [whole, fraction = ''] = decimal.replace(/^-/, '').split('.')
  return BigInt(whole + fraction.padEnd(18, '0')) * (decimal.startsWith('-') ? -1n : 1n)
}

export const macroV3OrderPrefix = (accountId: string, session: string) =>
  `bayn-mv3-${session}-${sha256(accountId).slice(0, 12)}-`

export const usage = [
  'Usage: bun services/bayn/tools/multi-account-daily-sleeves/run-macro-v3-rebalance.ts --output <new-receipt.json>',
  '  [--mode shadow] [--exclude-symbols QQQ,SMH] [--capital-budget-usd 10000] [--tif opg|day]',
  '  Macro V3 is shadow-only and never submits broker orders.',
  '  Use --exclude-symbols "" only with verified isolated shadow credentials.',
].join('\n')

export const parseOptions = (args: readonly string[]) =>
  Result.gen(function* () {
    const { values, tokens } = yield* Result.try({
      try: () =>
        parseArgs({
          args: [...args],
          options: {
            output: { type: 'string' },
            mode: { type: 'string', default: Mode.Shadow },
            'exclude-symbols': { type: 'string', default: intradaySymbols.join(',') },
            'capital-budget-usd': { type: 'string' },
            tif: { type: 'string', default: TimeInForce.Open },
          },
          tokens: true,
        }),
      catch: () => failure('config', usage),
    })
    const { mode, tif, output, 'capital-budget-usd': budget } = values
    if (mode !== Mode.Shadow)
      return yield* Result.fail(
        failure('config', 'Macro V3 only supports --mode shadow; broker submission is forbidden'),
      )
    const isolatedShadow = values['exclude-symbols'] === ''
    const exclusions = isolatedShadow
      ? []
      : values['exclude-symbols'].split(',').map((symbol) => symbol.trim().toUpperCase())
    if (
      new Set(tokens.map((token) => (token.kind === 'option' ? token.name : ''))).size !== tokens.length ||
      !isTif(tif) ||
      output === undefined ||
      output.trim().length === 0 ||
      exclusions.some((symbol) => !/^[A-Z][A-Z0-9.-]{0,14}$/.test(symbol)) ||
      (budget !== undefined && !/^(?:0|[1-9]\d{0,5})(?:\.\d{1,2})?$/.test(budget))
    )
      return yield* Result.fail(failure('config', usage))

    const capitalBudgetCents = budget === undefined ? overnightCapCents : cents(budget)
    if (capitalBudgetCents <= 0 || capitalBudgetCents > overnightCapCents)
      return yield* Result.fail(failure('config', '--capital-budget-usd must be positive and no more than 150000'))

    return {
      mode: Mode.Shadow,
      tif,
      output,
      excludeSymbols: isolatedShadow ? [] : [...new Set([...intradaySymbols, ...exclusions])].sort(),
      capitalBudgetCents,
    }
  })

export type Options = Result.Result.Success<ReturnType<typeof parseOptions>>

const applyExclusions = (weights: readonly number[], excluded: ReadonlySet<string>) => {
  const filtered = universe.map((symbol, i) => (excluded.has(symbol) ? 0 : weights[i]))
  return excluded.has(cashV3Rules.carry) ? filtered : withShyCarry(filtered)
}

const computeMacroV3Allocation = (market: Market, excludedSymbols: readonly string[]) =>
  Result.gen(function* () {
    const policyHash = yield* canonicalHashV1Result(macroV3PolicyDocument).pipe(
      Result.mapError((cause) => failure('signal', 'Cannot hash Macro V3 policy', cause)),
    )
    const history = yield* readF4SignalHistory(market.evidence).pipe(
      Result.mapError((cause) => failure('signal', cause.message, cause)),
    )
    const latestF4 = history.observations.at(-1)
    if (latestF4 === undefined)
      return yield* Result.fail(failure('signal', 'No F4 review signal available for Macro V3'))
    if (history.closes.length < cashV3Rules.covarianceSessions + 1)
      return yield* Result.fail(failure('signal', 'Insufficient close history for Macro V3 covariance window'))

    const closeMarks: CashV3Marks[] = history.closes.map((row, i) => ({
      date: history.calendar[i].date,
      prices: row.map((price) => {
        if (price === undefined) return undefined
        const micros = Math.round(price * 1_000_000)
        if (!Number.isSafeInteger(micros) || micros <= 0) return undefined
        return BigInt(micros)
      }),
    }))

    const computed = yield* Result.try({
      try: () => computeCashV3Targets(latestF4.weights, closeMarks, defaultF4Share),
      catch: (cause) =>
        failure('signal', cause instanceof Error ? cause.message : 'Failed to compute Macro V3 targets', cause),
    })

    const excluded = new Set([...excludedSymbols, ...market.missingCandidates])
    const f4Weights = applyExclusions(computed.f4, excluded)
    const o1Weights = applyExclusions(computed.o1, excluded)
    const combinedWeights = applyExclusions(computed.combined, excluded)
    for (const vector of [f4Weights, o1Weights, combinedWeights]) {
      if (
        vector.some((weight) => !Number.isFinite(weight) || weight < 0) ||
        vector.reduce((total, weight) => total + weight, 0) > 1 + 1e-12
      )
        return yield* Result.fail(failure('signal', 'Invalid Macro V3 target allocation'))
    }

    const f4ReviewDue = latestF4.signalDate === market.window.lastDate
    const o1ReviewDue =
      history.closes.length >= cashV3Rules.firstO1OpenIndex &&
      (history.closes.length - cashV3Rules.firstO1OpenIndex) % cashV3Rules.reviewSessions === 0

    return {
      policyHash,
      allocation: {
        f4PolicyHash: latestF4.policyHash,
        f4SignalSession: latestF4.signalDate,
        f4ReviewDue,
        o1ReviewDue,
        f4Share: defaultF4Share,
        volatilityScale: computed.scale,
        targetVolatility: cashV3Rules.targetVolatility,
        covarianceSessionsUsed: computed.covarianceSessionsUsed,
        excludedSymbols: [...excluded].sort(),
        f4Targets: universe.map((symbol, i) => ({ symbol, weight: f4Weights[i] })),
        o1Targets: universe.map((symbol, i) => ({ symbol, weight: o1Weights[i] })),
        targets: universe.map((symbol, i) => ({ symbol, weight: combinedWeights[i] })),
      },
    }
  })

const outsideCashV3Band = (
  rows: readonly { readonly weight: number; readonly priorMicros: bigint }[],
  budgetMicros: bigint,
) => {
  if (budgetMicros <= 0n) return false
  let buys = 0
  let sells = 0
  const nav = Number(budgetMicros)
  for (const { weight, priorMicros } of rows) {
    const drift = weight - Number(priorMicros) / nav
    if (drift > 0) buys += drift
    else sells += -drift
  }
  return Math.max(buys, sells) + 1e-12 >= cashV3Rules.driftBand
}

const planMacroV3Rebalance = (
  snapshot: Snapshot,
  options: Pick<Options, 'capitalBudgetCents' | 'tif'>,
  allocation: Result.Result.Success<ReturnType<typeof computeMacroV3Allocation>>['allocation'],
  market: Market,
) =>
  Result.gen(function* () {
    const { account, positions, openOrders } = snapshot
    const protectedSymbols = new Set(allocation.excludedSymbols)
    const managed = new Set<string>(universe.filter((symbol) => !protectedSymbols.has(symbol)))
    const marks = new Map<string, number>()
    for (const { symbol, bar } of market.rawBars) {
      const price = Math.round(bar.c * 1_000_000)
      if (!(price >= 1_000_000 && price <= 100_000_000_000))
        return yield* Result.fail(failure('sizing', `Unsupported raw ETF close for ${symbol}`))
      marks.set(symbol, price)
    }
    const equityCents = Number(account.equity) > 0 ? cents(account.equity) : 0
    const cashCents = Number(account.cash) > 0 ? cents(account.cash) : 0
    const buyingPowerCents = Number(account.buying_power) > 0 ? cents(account.buying_power) : 0
    if (equityCents <= 0) return yield* Result.fail(failure('reconcile', 'Paper account must have positive equity'))

    const inventory = new Map<string, { held: bigint; available: bigint; gross: number }>()
    let managedGrossCents = 0
    let reservedGrossCents = 0
    for (const position of positions) {
      const { symbol } = position
      const held = shares(position.qty)
      const available = shares(position.qty_available ?? '0')
      const isManaged = managed.has(symbol)
      const sign = position.side === 'long' ? 1n : -1n
      const price = marks.get(symbol)
      if (
        inventory.has(symbol) ||
        held * sign <= 0n ||
        Number(position.market_value) * Number(sign) <= 0 ||
        (isManaged &&
          (sign < 0n ||
            position.qty_available === undefined ||
            available < 0n ||
            available > held ||
            price === undefined))
      )
        return yield* Result.fail(failure('reconcile', `Unsupported or inconsistent paper position for ${symbol}`))

      const divisor = shareScale * BigInt(microsPerCent)
      const markGross = (abs(held) * BigInt(price ?? 0) + divisor - 1n) / divisor
      const gross = Math.max(Number(markGross), cents(position.market_value.replace(/^-/, ''), true))
      inventory.set(symbol, { held, available, gross })
      if (isManaged) managedGrossCents += gross
      else reservedGrossCents += gross
    }
    const currentGrossCents = managedGrossCents + reservedGrossCents
    if (!Number.isSafeInteger(currentGrossCents))
      return yield* Result.fail(failure('reconcile', 'Total account gross is out of range'))
    const budgetCents = Math.max(
      0,
      Math.min(options.capitalBudgetCents, overnightCapCents - reservedGrossCents, equityCents - reservedGrossCents),
    )
    const budgetMicros = BigInt(budgetCents) * BigInt(microsPerCent)
    const blocked =
      openOrders.length > 0
        ? 'Outstanding account orders can change quantities, cash or gross'
        : account.account_blocked || account.trading_blocked || account.trade_suspended_by_user
          ? 'Broker account is blocked for trading'
          : null

    const candidates = []
    const drift = []
    for (const { symbol, weight } of allocation.targets) {
      if (!managed.has(symbol)) continue
      const price = marks.get(symbol)
      if (price === undefined) return yield* Result.fail(failure('sizing', `Missing raw ETF close for ${symbol}`))
      const position = inventory.get(symbol)
      const held = position?.held ?? 0n
      const priorMicros = (held * BigInt(price)) / shareScale
      drift.push({ weight, priorMicros })
      const targetCents = Math.floor(weight * budgetCents)
      const side = BigInt(targetCents) * BigInt(microsPerCent) > priorMicros ? Side.Buy : Side.Sell
      const limit = limitCents(price, side)
      const markedUnitCents =
        position === undefined ? 0 : Math.ceil(position.gross / (Number(held) / Number(shareScale)))
      const unitGross = Math.max(limit, Math.ceil(price / microsPerCent), markedUnitCents)
      const quantity =
        side === Side.Buy
          ? Math.floor(targetCents / unitGross - Number(held) / Number(shareScale))
          : Math.min(
              Number((position?.available ?? 0n) / shareScale),
              Number(held / shareScale) - Math.floor((targetCents * microsPerCent) / price),
            )
      if (quantity > 0) candidates.push({ symbol, side, price, limit, unitGross, quantity })
    }

    const reviewDue = allocation.f4ReviewDue || allocation.o1ReviewDue
    const rebalance =
      reviewDue && (budgetMicros === 0n ? managedGrossCents > 0 : outsideCashV3Band(drift, budgetMicros))
    const eligible = rebalance && blocked === null ? candidates : []
    const buys = eligible.filter(({ side }) => side === Side.Buy)
    const desiredBuyCost = buys.reduce((sum, order) => sum + order.quantity * order.limit, 0)
    const desiredBuyGross = buys.reduce((sum, order) => sum + order.quantity * order.unitGross, 0)
    const spend = Math.min(cashCents, buyingPowerCents)
    const grossRoom = Math.max(0, budgetCents - managedGrossCents)
    const buyScale = desiredBuyCost === 0 ? 1 : Math.min(1, spend / desiredBuyCost, grossRoom / desiredBuyGross)

    const orders: { request: OrderRequest; referenceNotionalMicros: number; limitNotionalCents: number }[] = []
    const prefix = macroV3OrderPrefix(account.id, market.window.executionDate)
    let buyGrossCents = 0
    let buyLimitNotionalCents = 0
    let referenceNotionalMicros = 0
    for (const order of [...eligible.filter(({ side }) => side === Side.Sell), ...buys]) {
      const quantity = order.side === Side.Buy ? Math.floor(order.quantity * buyScale) : order.quantity
      if (quantity <= 0) continue
      const orderRefNotional = quantity * order.price
      const limitNotionalCents = quantity * order.limit
      if (!Number.isSafeInteger(orderRefNotional) || !Number.isSafeInteger(limitNotionalCents))
        return yield* Result.fail(failure('sizing', 'Order notional is out of range'))
      if (order.side === Side.Buy) {
        buyGrossCents += quantity * order.unitGross
        buyLimitNotionalCents += limitNotionalCents
      }
      referenceNotionalMicros += orderRefNotional
      orders.push({
        request: {
          symbol: order.symbol,
          qty: String(quantity),
          side: order.side,
          type: 'limit',
          time_in_force: options.tif,
          limit_price: (order.limit / 100).toFixed(2),
          extended_hours: false,
          client_order_id: prefix + order.symbol,
        },
        referenceNotionalMicros: orderRefNotional,
        limitNotionalCents,
      })
    }
    const maximumProjectedGrossCents = currentGrossCents + buyGrossCents
    if (
      !Number.isSafeInteger(referenceNotionalMicros) ||
      buyLimitNotionalCents > spend ||
      buyGrossCents > grossRoom ||
      (buyGrossCents > 0 && maximumProjectedGrossCents > Math.min(overnightCapCents, intradayCapCents))
    )
      return yield* Result.fail(failure('sizing', 'Pre-trade funding or gross invariant failed'))

    return {
      blocked,
      reviewDue,
      rebalanceDue: rebalance,
      collarBps: collarBp,
      deadbandBps,
      budgetCents,
      cashCents,
      buyingPowerCents,
      equityCents,
      managedGrossCents,
      reservedGrossCents,
      overnightCapCents,
      intradayCapCents,
      maximumProjectedGrossCents,
      remainingIntradayGrossCents: Math.max(0, intradayCapCents - maximumProjectedGrossCents),
      buyLimitNotionalCents,
      referenceNotionalMicros,
      expectedTurnover: referenceNotionalMicros / (2 * equityCents * microsPerCent),
      expectedSleeveTurnover: budgetCents > 0 ? referenceNotionalMicros / (2 * budgetCents * microsPerCent) : null,
      orders,
    }
  })

export const runMacroV3Shadow = Effect.fn('macro-v3.shadow')(function* (args: readonly string[]) {
  const options = yield* Effect.fromResult(parseOptions(args))
  const { alpaca, expectedAccountId } = yield* makeRunnerAlpaca(
    'CORE',
    Mode.Shadow,
    options.excludeSymbols.length === 0,
  )
  const fs = yield* FileSystem.FileSystem
  const snapshot = yield* readSnapshot(alpaca, expectedAccountId)
  const market = yield* readMarket(alpaca)
  const { window } = market
  const { policyHash, allocation } = yield* Effect.fromResult(computeMacroV3Allocation(market, options.excludeSymbols))
  const plan = yield* Effect.fromResult(planMacroV3Rebalance(snapshot, options, allocation, market))
  const observedAt = yield* Clock.currentTimeMillis
  if (observedAt >= window.cutoff)
    return yield* failure('calendar', 'Next-open planning window expired while building the plan')

  const retainedMaterial = {
    schemaVersion: 'bayn.macro-v3-rebalance-receipt.v1' as const,
    broker: 'alpaca-paper' as const,
    profile: 'V3' as const,
    policyHash,
    configuredExclusions: options.excludeSymbols,
    configuredBudgetCents: options.capitalBudgetCents,
    signalSession: window.lastDate,
    signalCloseAt: window.lastCloseAt,
    executionSession: window.executionDate,
    executionOpenAt: window.executionOpenAt,
    tif: options.tif,
    barSha256: market.barSha256,
    signalBars: {
      feed: 'sip' as const,
      timeframe: '1Day' as const,
      adjustment: market.evidence.snapshot.adjustment,
      sessions: market.evidence.snapshot.bars.length,
      snapshotSha256: market.evidence.snapshotHash,
      missingCandidates: market.missingCandidates,
    },
    rawSizingBars: {
      feed: 'sip' as const,
      timeframe: '1Day' as const,
      adjustment: 'raw' as const,
      rows: market.rawBars,
    },
    allocation,
    plan,
    reconciliation: snapshot,
  }
  const receipt = {
    ...retainedMaterial,
    mode: Mode.Shadow,
    timestamp: utcInstantFromEpochMillis(observedAt),
    planSha256: yield* hashEvidence(retainedMaterial),
  }
  const receiptFile = yield* fs.open(options.output, newPrivateFile)
  yield* writeRecord(receiptFile, receipt)
  const outputDirectory = dirname(options.output)
  const directory = yield* fs.open(outputDirectory, { flag: 'r' })
  yield* directory.sync
  return receipt
})

const runtime = Layer.mergeAll(NodeFileSystem.layer, FetchHttpClient.layer, Logger.layer([Logger.consoleJson]))
if (import.meta.main) {
  const args = process.argv.slice(2)
  NodeRuntime.runMain(
    args.length === 1 && args[0] === '--help'
      ? Console.log(usage)
      : runMacroV3Shadow(args).pipe(
          Effect.scoped,
          Effect.flatMap(({ mode, planSha256, plan }) =>
            Effect.logInfo('Macro V3 shadow receipt written', { mode, planSha256, orders: plan.orders.length }),
          ),
          // @effect-diagnostics-next-line strictEffectProvide:off -- entry point owns HTTP and receipt files
          Effect.provide(runtime),
        ),
  )
}
