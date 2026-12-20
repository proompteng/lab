import { dirname } from 'node:path'
import { parseArgs } from 'node:util'

import { Clock, Data, Effect, FileSystem, Result, Schema } from 'effect'

import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { withShyCarry } from '@/src/strategy/macro-etf-core/planner'
import { emptyWeights, universe } from '@/src/strategy/macro-etf-core/policy'
import { readF4SignalHistory } from '@/src/strategy/macro-etf-core/signals'
import { utcInstantFromEpochMillis } from '@/src/time'
import { AccountId, makeRunnerAlpaca, Side, type OrderRequest } from '@/tools/macro-canary-runner/alpaca'
import { isQueuedTimeInForce, Mode, TimeInForce } from '@/tools/macro-canary-runner/contract'
import {
  hashEvidence,
  newPrivateFile,
  readSnapshot,
  submitPaperRebalance,
  submitVerifiedPaperOrder,
  writeRecord,
} from '@/tools/macro-canary-runner/paper-rebalance'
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

const isMode = Schema.is(Schema.Enum(Mode))
const isAccountId = Schema.is(AccountId)
const shareScale = 10n ** 18n
const deadbandBps = Math.round(cashV3Rules.driftBand * 10_000)
const defaultF4Share = cashV3Start.f4 / (cashV3Start.f4 + cashV3Start.o1)
const allCarry = withShyCarry(emptyWeights())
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
  '  [--mode shadow|paper-submit] [--confirm-paper-account <uuid>] [--exclude-symbols QQQ,SMH]',
  '  [--capital-budget-usd 10000] [--tif opg|day] [--bootstrap-empty-book]',
  '  [--catchup-unfilled-buys] [--collar-bps 15]',
  '  Use --exclude-symbols "" only with verified isolated paper credentials.',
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
            'confirm-paper-account': { type: 'string' },
            'exclude-symbols': { type: 'string', default: intradaySymbols.join(',') },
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
    const isolatedAccount = values['exclude-symbols'] === ''
    const exclusions = isolatedAccount
      ? []
      : values['exclude-symbols'].split(',').map((symbol) => symbol.trim().toUpperCase())
    if (
      new Set(tokens.map((token) => (token.kind === 'option' ? token.name : ''))).size !== tokens.length ||
      !isMode(mode) ||
      !isQueuedTimeInForce(tif) ||
      output === undefined ||
      output.trim().length === 0 ||
      exclusions.some((symbol) => !/^[A-Z][A-Z0-9.-]{0,14}$/.test(symbol)) ||
      (budget !== undefined && !/^(?:0|[1-9]\d{0,5})(?:\.\d{1,2})?$/.test(budget)) ||
      (collarBpsRaw !== undefined && !/^[1-9]\d{0,2}$/.test(collarBpsRaw))
    )
      return yield* Result.fail(failure('config', usage))

    const capitalBudgetCents = budget === undefined ? overnightCapCents : cents(budget)
    if (capitalBudgetCents <= 0 || capitalBudgetCents > overnightCapCents)
      return yield* Result.fail(failure('config', '--capital-budget-usd must be positive and no more than 150000'))
    const parsedCollarBp = collarBpsRaw === undefined ? undefined : Number(collarBpsRaw)
    if (
      parsedCollarBp !== undefined &&
      (!Number.isInteger(parsedCollarBp) || parsedCollarBp < 1 || parsedCollarBp > 100)
    )
      return yield* Result.fail(failure('config', '--collar-bps must be an integer between 1 and 100'))
    if ((mode === Mode.PaperSubmit && !isAccountId(accountId)) || (mode === Mode.Shadow && accountId !== undefined))
      return yield* Result.fail(
        failure('config', 'Only paper-submit accepts and requires --confirm-paper-account <uuid>'),
      )

    return {
      mode,
      tif,
      output,
      ...(accountId === undefined ? {} : { confirmPaperAccount: accountId }),
      ...(bootstrapEmptyBook ? { bootstrapEmptyBook: true } : {}),
      ...(catchupUnfilledBuys ? { catchupUnfilledBuys: true } : {}),
      ...(parsedCollarBp === undefined ? {} : { collarBp: parsedCollarBp }),
      excludeSymbols: isolatedAccount ? [] : [...new Set([...intradaySymbols, ...exclusions])].sort(),
      capitalBudgetCents,
    }
  })

export type Options = Result.Result.Success<ReturnType<typeof parseOptions>>

const applyExclusions = (weights: readonly number[], excluded: ReadonlySet<string>) => {
  const filtered = universe.map((symbol, i) => (excluded.has(symbol) ? 0 : weights[i]))
  return excluded.has(cashV3Rules.carry) ? filtered : withShyCarry(filtered)
}

const priorO1ReviewLength = (totalCloses: number) => {
  if (totalCloses <= cashV3Rules.firstO1OpenIndex) return null
  const steps = Math.floor((totalCloses - 1 - cashV3Rules.firstO1OpenIndex) / cashV3Rules.reviewSessions)
  return cashV3Rules.firstO1OpenIndex + steps * cashV3Rules.reviewSessions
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

    const totalCloses = closeMarks.length
    const calendarIndex = new Map(history.calendar.map((session, i) => [session.date, i]))
    const observationCloseLength = (signalDate: string) => {
      const index = calendarIndex.get(signalDate)
      return index === undefined ? -1 : index + 1
    }
    const latestF4ObservationAt = (maxCloseLength: number) => {
      for (let i = history.observations.length - 1; i >= 0; i--) {
        const observation = history.observations[i]
        const length = observationCloseLength(observation.signalDate)
        if (length > 0 && length <= maxCloseLength) return { observation, length }
      }
      return undefined
    }

    const computeTargetsAt = (weights: readonly number[], closes: readonly CashV3Marks[]) =>
      Result.try({
        try: () => computeCashV3Targets(weights, closes, defaultF4Share),
        catch: (cause) =>
          failure('signal', cause instanceof Error ? cause.message : 'Failed to compute Macro V3 targets', cause),
      })

    const computed = yield* computeTargetsAt(latestF4.weights, closeMarks)
    const f4ReviewDue = latestF4.signalDate === market.window.lastDate
    const o1ReviewDue =
      totalCloses >= cashV3Rules.firstO1OpenIndex &&
      (totalCloses - cashV3Rules.firstO1OpenIndex) % cashV3Rules.reviewSessions === 0

    const priorF4Entry = latestF4ObservationAt(totalCloses - 1)
    const priorF4Raw =
      priorF4Entry !== undefined && priorF4Entry.length >= cashV3Rules.covarianceSessions + 1
        ? (yield* computeTargetsAt(priorF4Entry.observation.weights, closeMarks.slice(0, priorF4Entry.length))).f4
        : allCarry

    const priorO1Len = priorO1ReviewLength(totalCloses)
    let priorO1Raw: readonly number[] = allCarry
    if (priorO1Len !== null) {
      const f4AtPriorO1 = latestF4ObservationAt(priorO1Len)
      if (f4AtPriorO1 === undefined)
        return yield* Result.fail(failure('signal', 'Missing F4 signal prior to last O1 review'))
      priorO1Raw = (yield* computeTargetsAt(f4AtPriorO1.observation.weights, closeMarks.slice(0, priorO1Len))).o1
    }

    const excluded = new Set([...excludedSymbols, ...market.missingCandidates])
    const priorF4Weights = applyExclusions(priorF4Raw, excluded)
    const priorO1Weights = applyExclusions(priorO1Raw, excluded)
    const f4Weights = f4ReviewDue ? applyExclusions(computed.f4, excluded) : priorF4Weights
    const o1Weights = o1ReviewDue ? applyExclusions(computed.o1, excluded) : priorO1Weights
    const combinedWeights = applyExclusions(
      universe.map((_, i) => defaultF4Share * f4Weights[i] + (1 - defaultF4Share) * o1Weights[i]),
      excluded,
    )
    for (const vector of [priorF4Weights, priorO1Weights, f4Weights, o1Weights, combinedWeights]) {
      if (
        vector.some((weight) => !Number.isFinite(weight) || weight < 0) ||
        vector.reduce((total, weight) => total + weight, 0) > 1 + 1e-12
      )
        return yield* Result.fail(failure('signal', 'Invalid Macro V3 target allocation'))
    }

    return {
      policyHash,
      priorWeights: {
        f4: priorF4Weights,
        o1: priorO1Weights,
      },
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

const splitPriorMicros = (
  priorMicros: bigint,
  priorF4Weight: number,
  priorO1Weight: number,
): { readonly f4: bigint; readonly o1: bigint } => {
  if (priorMicros === 0n) return { f4: 0n, o1: 0n }
  const f4Weighted = defaultF4Share * priorF4Weight
  const o1Weighted = (1 - defaultF4Share) * priorO1Weight
  const totalWeighted = f4Weighted + o1Weighted
  const f4Fraction = totalWeighted > 0 ? f4Weighted / totalWeighted : defaultF4Share
  const f4 = BigInt(Math.round(Number(priorMicros) * f4Fraction))
  const clampedF4 = f4 < 0n ? 0n : f4 > priorMicros ? priorMicros : f4
  return { f4: clampedF4, o1: priorMicros - clampedF4 }
}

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
  options: Pick<Options, 'capitalBudgetCents' | 'bootstrapEmptyBook' | 'catchupUnfilledBuys' | 'collarBp'> & {
    readonly tif: TimeInForce
  },
  allocation: Result.Result.Success<ReturnType<typeof computeMacroV3Allocation>>['allocation'],
  priorWeights: Result.Result.Success<ReturnType<typeof computeMacroV3Allocation>>['priorWeights'],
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
    const f4BudgetMicros = (budgetMicros * BigInt(cashV3Start.f4)) / BigInt(cashV3Start.f4 + cashV3Start.o1)
    const o1BudgetMicros = budgetMicros - f4BudgetMicros
    const blocked =
      openOrders.length > 0
        ? 'Outstanding account orders can change quantities, cash or gross'
        : account.account_blocked || account.trading_blocked || account.trade_suspended_by_user
          ? 'Broker account is blocked for trading'
          : null

    const sleeveRows: {
      readonly symbol: string
      readonly price: number
      readonly position: { held: bigint; available: bigint; gross: number } | undefined
      readonly held: bigint
      readonly priorMicros: bigint
      readonly f4PriorMicros: bigint
      readonly o1PriorMicros: bigint
      readonly f4TargetMicros: bigint
      readonly o1TargetMicros: bigint
    }[] = []
    const f4Drift: { readonly weight: number; readonly priorMicros: bigint }[] = []
    const o1Drift: { readonly weight: number; readonly priorMicros: bigint }[] = []
    let f4HeldMicros = 0n
    let o1HeldMicros = 0n
    for (const [i, symbol] of universe.entries()) {
      if (!managed.has(symbol)) continue
      const price = marks.get(symbol)
      if (price === undefined) return yield* Result.fail(failure('sizing', `Missing raw ETF close for ${symbol}`))
      const position = inventory.get(symbol)
      const held = position?.held ?? 0n
      const priorMicros = (held * BigInt(price)) / shareScale
      const priorSleeve = splitPriorMicros(priorMicros, priorWeights.f4[i], priorWeights.o1[i])
      const f4Weight = allocation.f4Targets[i].weight
      const o1Weight = allocation.o1Targets[i].weight
      f4HeldMicros += priorSleeve.f4
      o1HeldMicros += priorSleeve.o1
      f4Drift.push({ weight: f4Weight, priorMicros: priorSleeve.f4 })
      o1Drift.push({ weight: o1Weight, priorMicros: priorSleeve.o1 })
      sleeveRows.push({
        symbol,
        price,
        position,
        held,
        priorMicros,
        f4PriorMicros: priorSleeve.f4,
        o1PriorMicros: priorSleeve.o1,
        f4TargetMicros: BigInt(Math.floor(f4Weight * Number(f4BudgetMicros))),
        o1TargetMicros: BigInt(Math.floor(o1Weight * Number(o1BudgetMicros))),
      })
    }

    const bootstrap = options.bootstrapEmptyBook === true && managedGrossCents === 0 && budgetCents > 0
    const reviewDue = allocation.f4ReviewDue || allocation.o1ReviewDue
    const effectiveCollarBp = options.collarBp ?? collarBp
    const targetGrossMicros = sleeveRows.reduce((sum, row) => sum + row.f4TargetMicros + row.o1TargetMicros, 0n)
    const idleShortfall =
      options.catchupUnfilledBuys === true &&
      !reviewDue &&
      !bootstrap &&
      budgetCents > 0 &&
      cashCents >= Math.floor(budgetCents * cashV3Rules.driftBand) &&
      Number(targetGrossMicros) / Number(budgetMicros) - managedGrossCents / budgetCents + 1e-12 >=
        cashV3Rules.driftBand
    const f4Rebalance =
      (allocation.f4ReviewDue || bootstrap || idleShortfall) &&
      (f4BudgetMicros === 0n ? f4HeldMicros > 0n : outsideCashV3Band(f4Drift, f4BudgetMicros))
    const o1Rebalance =
      (allocation.o1ReviewDue || bootstrap || idleShortfall) &&
      (o1BudgetMicros === 0n ? o1HeldMicros > 0n : outsideCashV3Band(o1Drift, o1BudgetMicros))
    const rebalance = f4Rebalance || o1Rebalance
    const buyOnlyCatchup = idleShortfall && !allocation.f4ReviewDue && !allocation.o1ReviewDue && !bootstrap

    const candidates = []
    if (rebalance && blocked === null) {
      for (const row of sleeveRows) {
        const f4DeltaMicros = f4Rebalance ? row.f4TargetMicros - row.f4PriorMicros : 0n
        const o1DeltaMicros = o1Rebalance ? row.o1TargetMicros - row.o1PriorMicros : 0n
        const deltaMicros = f4DeltaMicros + o1DeltaMicros
        if (deltaMicros === 0n) continue
        if (buyOnlyCatchup && deltaMicros < 0n) continue
        const targetMicros = row.priorMicros + deltaMicros
        const side = deltaMicros > 0n ? Side.Buy : Side.Sell
        const limit = limitCents(row.price, side, effectiveCollarBp)
        const markedUnitCents =
          row.position === undefined ? 0 : Math.ceil(row.position.gross / (Number(row.held) / Number(shareScale)))
        const unitGross = Math.max(limit, Math.ceil(row.price / microsPerCent), markedUnitCents)
        const quantity =
          side === Side.Buy
            ? Math.floor(Number(deltaMicros) / (unitGross * microsPerCent))
            : Math.min(
                Number((row.position?.available ?? 0n) / shareScale),
                Number(row.held / shareScale) - Number((targetMicros < 0n ? 0n : targetMicros) / BigInt(row.price)),
              )
        if (quantity > 0) candidates.push({ symbol: row.symbol, side, price: row.price, limit, unitGross, quantity })
      }
    }
    const eligible = candidates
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
      collarBps: effectiveCollarBp,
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

export const planMacroV3RebalanceRun = Effect.fn('macro-v3.plan')(function* (
  args: readonly string[],
  openingTimeInForce?: TimeInForce.ImmediateOrCancel,
) {
  const parsed = yield* Effect.fromResult(parseOptions(args))
  const options = openingTimeInForce === undefined ? parsed : { ...parsed, tif: openingTimeInForce }
  const { alpaca, expectedAccountId } = yield* makeRunnerAlpaca(
    'CORE',
    options.mode,
    options.excludeSymbols.length === 0,
    options.confirmPaperAccount,
  )
  const snapshot = yield* readSnapshot(alpaca, expectedAccountId ?? options.confirmPaperAccount)
  const market = yield* readMarket(alpaca)
  const { window } = market
  const { policyHash, priorWeights, allocation } = yield* Effect.fromResult(
    computeMacroV3Allocation(market, options.excludeSymbols),
  )
  const plan = yield* Effect.fromResult(planMacroV3Rebalance(snapshot, options, allocation, priorWeights, market))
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
    mode: options.mode,
    timestamp: utcInstantFromEpochMillis(observedAt),
    planSha256: yield* hashEvidence(retainedMaterial),
  }
  const journalPrefix = macroV3OrderPrefix(snapshot.account.id, window.executionDate)
  return { options, alpaca, receipt, snapshot, window, journalPrefix }
})

export const submitMacroV3Order = Effect.fn('macro-v3.submit-order')(function* (input: {
  readonly confirmPaperAccount: string
  readonly request: OrderRequest
  readonly dispatchDeadline: number
}) {
  const { alpaca } = yield* makeRunnerAlpaca('CORE', Mode.PaperSubmit, true, input.confirmPaperAccount)
  return yield* submitVerifiedPaperOrder({
    alpaca,
    request: input.request,
    dispatchDeadline: input.dispatchDeadline,
  })
})

export const runMacroV3Rebalance = Effect.fn('macro-v3.rebalance')(function* (args: readonly string[]) {
  const { options, alpaca, receipt, snapshot, window, journalPrefix } = yield* planMacroV3RebalanceRun(args)
  const fs = yield* FileSystem.FileSystem
  const receiptFile = yield* fs.open(options.output, newPrivateFile)
  yield* writeRecord(receiptFile, receipt)
  const outputDirectory = dirname(options.output)
  const directory = yield* fs.open(outputDirectory, { flag: 'r' })
  yield* directory.sync

  if (options.mode === Mode.Shadow) return receipt
  if (receipt.plan.blocked !== null) return yield* failure('paper-submit', receipt.plan.blocked)
  yield* submitPaperRebalance({
    alpaca,
    snapshot,
    window,
    orders: receipt.plan.orders,
    planSha256: receipt.planSha256,
    output: options.output,
    journalPrefix,
  })
  return receipt
})

export const runMacroV3Shadow = runMacroV3Rebalance
