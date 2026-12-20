import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  UnsignedMicrosSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError } from './contract'
import { RiskParitySide, evaluateEffectiveStopFloorGuard } from './risk-parity-sizing'

const BPS = 10_000n
export const portfolioShortCollateralBps = 15_000
const STOP_FLOORS = Object.freeze({ minimumPlanStopBps: 15, minimumEffectiveStopBps: 15 })

// One cluster per symbol in torghut-core-equity-v3. No fallback or caller-defined aliases.
const clusterBySymbol = Object.freeze({
  AMD: 'SEMICONDUCTORS',
  AVGO: 'SEMICONDUCTORS',
  COHR: 'SEMICONDUCTORS',
  CRDO: 'SEMICONDUCTORS',
  INTC: 'SEMICONDUCTORS',
  LITE: 'SEMICONDUCTORS',
  MRVL: 'SEMICONDUCTORS',
  MU: 'SEMICONDUCTORS',
  NVDA: 'SEMICONDUCTORS',
  SMH: 'SEMICONDUCTORS',
  SNDK: 'SEMICONDUCTORS',
  WDC: 'SEMICONDUCTORS',
  AAPL: 'MEGACAP_TECH',
  AMZN: 'MEGACAP_TECH',
  GOOGL: 'MEGACAP_TECH',
  META: 'MEGACAP_TECH',
  MSFT: 'MEGACAP_TECH',
  NFLX: 'MEGACAP_TECH',
  TSLA: 'MEGACAP_TECH',
  IWM: 'BROAD_INDEX',
  QQQ: 'BROAD_INDEX',
  SPY: 'BROAD_INDEX',
} as const)
type PortfolioRiskSymbol = keyof typeof clusterBySymbol
export type PortfolioRiskCluster = (typeof clusterBySymbol)[PortfolioRiskSymbol]
const universeSize = Object.keys(clusterBySymbol).length

export const portfolioRiskClusterForSymbol = (symbol: string): PortfolioRiskCluster | undefined =>
  Object.hasOwn(clusterBySymbol, symbol) ? clusterBySymbol[symbol as PortfolioRiskSymbol] : undefined

export const PortfolioRiskSymbolSchema = Schema.String.pipe(
  Schema.refine((symbol): symbol is PortfolioRiskSymbol => Object.hasOwn(clusterBySymbol, symbol), {
    expected: 'a symbol in the portfolio risk taxonomy',
  }),
)
const SideSchema = Schema.Enum(RiskParitySide)
const PositiveBps = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000))
const PositiveSymbolWeightBps = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(15_000))
const PositiveGrossBps = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(40_000))
const NonNegativeNetBps = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(40_000))

export const PortfolioRiskPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-portfolio-risk-policy.v1'),
  maxConcurrentPositions: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(universeSize)),
  maxPortfolioGrossWeightBps: PositiveGrossBps,
  maxPortfolioNetDirectionalWeightBps: NonNegativeNetBps,
  maxAggregateOpenRiskBps: PositiveBps,
  maxPerPositionWeightBps: PositiveSymbolWeightBps,
  maxSameDirectionPerCluster: Schema.Literals([1, 2, 4]),
  riskBudgetBps: PositiveBps,
  hardHaltDrawdownBps: PositiveBps,
}).check(
  Schema.makeFilter(
    (policy) =>
      policy.maxPerPositionWeightBps <= policy.maxPortfolioGrossWeightBps &&
      policy.maxPortfolioNetDirectionalWeightBps <= policy.maxPortfolioGrossWeightBps,
    { expected: 'position and directional weights bounded by the gross weight cap' },
  ),
)
export type PortfolioRiskPolicy = typeof PortfolioRiskPolicySchema.Type

export const defaultPortfolioRiskPolicy: PortfolioRiskPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-portfolio-risk-policy.v1',
  maxConcurrentPositions: 3,
  maxPortfolioGrossWeightBps: 6_000,
  maxPortfolioNetDirectionalWeightBps: 3_000,
  maxAggregateOpenRiskBps: 36,
  maxPerPositionWeightBps: 2_000,
  maxSameDirectionPerCluster: 1,
  riskBudgetBps: 12,
  hardHaltDrawdownBps: 80,
})

export const PortfolioRiskPositionSchema = Schema.Struct({
  symbol: PortfolioRiskSymbolSchema,
  side: SideSchema,
  cluster: Schema.Literals(['SEMICONDUCTORS', 'MEGACAP_TECH', 'BROAD_INDEX']),
  notionalMicros: PositiveMicrosSchema,
  stopRiskMicros: PositiveMicrosSchema,
}).check(
  Schema.makeFilter((position) => clusterBySymbol[position.symbol] === position.cluster, {
    expected: 'the canonical cluster for the position symbol',
  }),
)
export type PortfolioRiskPosition = typeof PortfolioRiskPositionSchema.Type

export const PortfolioRiskBookSchema = Schema.Struct({
  /** Total ledger cash, including restricted short-sale proceeds. */
  cashMicros: UnsignedMicrosSchema,
  /** Independent remaining entry funding limit, expressed as free-cash consumption (not leveraged order notional). */
  buyingPowerMicros: UnsignedMicrosSchema,
  positions: Schema.Array(PortfolioRiskPositionSchema).check(Schema.isMaxLength(universeSize)),
}).check(
  Schema.makeFilter((book) => new Set(book.positions.map(({ symbol }) => symbol)).size === book.positions.length, {
    expected: 'one open position per symbol',
  }),
)
export type PortfolioRiskBook = typeof PortfolioRiskBookSchema.Type

export const PortfolioRiskCandidateSchema = Schema.Struct({
  symbol: PortfolioRiskSymbolSchema,
  side: SideSchema,
  plannedEntryPriceMicros: PositiveMicrosSchema,
  effectiveEntryPriceMicros: PositiveMicrosSchema,
  stopPriceMicros: PositiveMicrosSchema,
  maximumShares: PositiveMicrosSchema,
})
export type PortfolioRiskCandidate = typeof PortfolioRiskCandidateSchema.Type

export const IntradayDrawdownStateSchema = Schema.Struct({
  highWaterEquityMicros: PositiveMicrosSchema,
  halted: Schema.Boolean,
})
export type IntradayDrawdownState = typeof IntradayDrawdownStateSchema.Type

const decode = <T, E>(schema: Schema.Codec<T, E>, input: unknown, message: string) =>
  Schema.decodeUnknownResult(
    schema,
    strictParseOptions,
  )(input).pipe(Result.mapError((cause) => new JevContractError({ message, cause })))

const hashPolicy = (policy: PortfolioRiskPolicy) =>
  canonicalHashV1Result({
    policy,
    clusterBySymbol,
    shortCollateralBps: portfolioShortCollateralBps,
    stopFloors: STOP_FLOORS,
  }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Unable to hash portfolio risk policy', cause })))

export const portfolioRiskPolicyHash = (input: unknown) =>
  decode(PortfolioRiskPolicySchema, input, 'Invalid portfolio risk policy').pipe(Result.flatMap(hashPolicy))

const collateralBps = BigInt(portfolioShortCollateralBps)
const shortCollateral = (notional: bigint): bigint => (notional * collateralBps + BPS - 1n) / BPS
const min = (left: bigint, right: bigint): bigint => (left < right ? left : right)
const max = (left: bigint, right: bigint): bigint => (left > right ? left : right)
const abs = (value: bigint): bigint => (value < 0n ? -value : value)

const balances = (book: PortfolioRiskBook) => {
  let grossNotionalMicros = 0n
  let netDirectionalNotionalMicros = 0n
  let aggregateOpenRiskMicros = 0n
  let shortCollateralMicros = 0n
  for (const position of book.positions) {
    const notional = BigInt(position.notionalMicros)
    grossNotionalMicros += notional
    aggregateOpenRiskMicros += BigInt(position.stopRiskMicros)
    if (position.side === RiskParitySide.Short) {
      netDirectionalNotionalMicros -= notional
      shortCollateralMicros += shortCollateral(notional)
    } else {
      netDirectionalNotionalMicros += notional
    }
  }
  const cash = BigInt(book.cashMicros)
  return {
    equityMicros: cash + netDirectionalNotionalMicros,
    grossNotionalMicros,
    netDirectionalNotionalMicros,
    aggregateOpenRiskMicros,
    shortCollateralMicros,
    availableCashMicros: cash - shortCollateralMicros,
  }
}

/** Signed equity and available cash expose insolvency and collateral deficits rather than hiding them. */
export const portfolioRiskBalances = (input: unknown) =>
  decode(PortfolioRiskBookSchema, input, 'Invalid portfolio risk book').pipe(Result.map(balances))

const observeDrawdown = (previous: IntradayDrawdownState, equity: bigint, policy: PortfolioRiskPolicy) => {
  const peak = max(equity, BigInt(previous.highWaterEquityMicros))
  const scaledLoss = (peak - equity) * BPS
  const haltLine = peak * BigInt(policy.hardHaltDrawdownBps)
  const halted = previous.halted || scaledLoss >= haltLine
  const remaining = halted ? 0n : haltLine - scaledLoss
  return {
    state: { highWaterEquityMicros: peak.toString(), halted },
    drawdownBpsFloor: (scaledLoss / peak).toString(),
    riskMultiplierBpsFloor: ((BPS * remaining) / haltLine).toString(),
    // Apply the exact fraction, not the display multiplier rounded to whole bps.
    riskBudgetMicros: ((equity * BigInt(policy.riskBudgetBps) * remaining) / (BPS * haltLine)).toString(),
  }
}

/** Feed every observed mark with the previous observation's state. Reset only at a verified new session open. */
export const evaluateIntradayDrawdownThrottle = (
  previousInput: unknown,
  currentEquityMicros: unknown,
  policyInput: unknown = defaultPortfolioRiskPolicy,
) =>
  Result.gen(function* () {
    const policy = yield* decode(PortfolioRiskPolicySchema, policyInput, 'Invalid portfolio risk policy')
    const previous = yield* decode(IntradayDrawdownStateSchema, previousInput, 'Invalid session drawdown state')
    const equity = yield* decode(PositiveMicrosSchema, currentEquityMicros, 'Invalid current equity')
    return observeDrawdown(previous, BigInt(equity), policy)
  })

type AllocationDecision = {
  readonly policyHash: string
  readonly throttle: ReturnType<typeof observeDrawdown>
} & (
  | { readonly admitted: false; readonly reason: AllocationRejection }
  | { readonly admitted: true; readonly shares: string; readonly nextBook: PortfolioRiskBook }
)

type AllocationRejection =
  | 'SESSION_HALTED'
  | 'COLLATERAL_DEFICIT'
  | 'EXISTING_LIMIT_BREACH'
  | 'SLOT_LIMIT'
  | 'SYMBOL_ALREADY_OPEN'
  | 'CLUSTER_LIMIT'
  | 'INVALID_STOP'
  | 'NO_WHOLE_SHARE_CAPACITY'

/**
 * Size and reserve one new whole-share position at its effective entry price. The caller must
 * serialize admissions against the returned book and supply fresh marks, stop-risk bounds and funding
 * evidence before the next decision. This neither places orders nor models outstanding orders or fees.
 */
export const allocatePortfolioRisk = (
  bookInput: unknown,
  candidateInput: unknown,
  drawdownInput: unknown,
  policyInput: unknown = defaultPortfolioRiskPolicy,
): Result.Result<AllocationDecision, JevContractError> =>
  Result.gen(function* () {
    const book = yield* decode(PortfolioRiskBookSchema, bookInput, 'Invalid portfolio risk book')
    const candidate = yield* decode(PortfolioRiskCandidateSchema, candidateInput, 'Invalid portfolio risk candidate')
    const policy = yield* decode(PortfolioRiskPolicySchema, policyInput, 'Invalid portfolio risk policy')
    const previous = yield* decode(IntradayDrawdownStateSchema, drawdownInput, 'Invalid session drawdown state')
    const policyHash = yield* hashPolicy(policy)
    const current = balances(book)
    const equity = current.equityMicros
    if (equity <= 0n) return yield* Result.fail(new JevContractError({ message: 'Portfolio equity must be positive' }))
    const throttle = observeDrawdown(previous, equity, policy)
    const reject = (reason: AllocationRejection): AllocationDecision => ({
      admitted: false,
      reason,
      policyHash,
      throttle,
    })

    if (throttle.state.halted) return reject('SESSION_HALTED')
    if (current.availableCashMicros < 0n) return reject('COLLATERAL_DEFICIT')

    const grossLimit = (equity * BigInt(policy.maxPortfolioGrossWeightBps)) / BPS
    const netLimit = (equity * BigInt(policy.maxPortfolioNetDirectionalWeightBps)) / BPS
    const positionLimit = (equity * BigInt(policy.maxPerPositionWeightBps)) / BPS
    const riskLimit = (equity * BigInt(policy.maxAggregateOpenRiskBps)) / BPS
    const clusterCounts = new Map<string, number>()
    for (const position of book.positions) {
      const key = `${position.cluster}:${position.side}`
      const count = (clusterCounts.get(key) ?? 0) + 1
      if (count > policy.maxSameDirectionPerCluster || BigInt(position.notionalMicros) > positionLimit)
        return reject('EXISTING_LIMIT_BREACH')
      clusterCounts.set(key, count)
    }
    if (
      book.positions.length > policy.maxConcurrentPositions ||
      current.grossNotionalMicros > grossLimit ||
      abs(current.netDirectionalNotionalMicros) > netLimit ||
      current.aggregateOpenRiskMicros > riskLimit
    )
      return reject('EXISTING_LIMIT_BREACH')
    if (book.positions.length === policy.maxConcurrentPositions) return reject('SLOT_LIMIT')
    if (book.positions.some(({ symbol }) => symbol === candidate.symbol)) return reject('SYMBOL_ALREADY_OPEN')
    const cluster = clusterBySymbol[candidate.symbol]
    if ((clusterCounts.get(`${cluster}:${candidate.side}`) ?? 0) >= policy.maxSameDirectionPerCluster)
      return reject('CLUSTER_LIMIT')

    const price = BigInt(candidate.effectiveEntryPriceMicros)
    const stopPrice = BigInt(candidate.stopPriceMicros)
    const plannedPrice = BigInt(candidate.plannedEntryPriceMicros)
    const stop = evaluateEffectiveStopFloorGuard({
      side: candidate.side,
      plannedEntryPriceMicros: plannedPrice,
      effectiveEntryPriceMicros: price,
      stopPriceMicros: stopPrice,
      ...STOP_FLOORS,
    })
    if (!stop.admitted || stop.plannedStopDistanceMicros === null || stop.effectiveStopDistanceMicros === null)
      return reject('INVALID_STOP')
    const riskPerShare = max(BigInt(stop.plannedStopDistanceMicros), BigInt(stop.effectiveStopDistanceMicros))
    const short = candidate.side === RiskParitySide.Short
    const availableFunding = min(current.availableCashMicros, BigInt(book.buyingPowerMicros))
    const fundingNotional = short ? (availableFunding * BPS) / (collateralBps - BPS) : availableFunding
    const shares = [
      BigInt(candidate.maximumShares),
      positionLimit / price,
      (grossLimit - current.grossNotionalMicros) / price,
      (netLimit - (short ? -current.netDirectionalNotionalMicros : current.netDirectionalNotionalMicros)) / price,
      fundingNotional / price,
      min(BigInt(throttle.riskBudgetMicros), riskLimit - current.aggregateOpenRiskMicros) / riskPerShare,
    ].reduce(min)
    if (shares === 0n) return reject('NO_WHOLE_SHARE_CAPACITY')

    const notional = shares * price
    // Short proceeds stay in ledger cash and fund part of this slot's segregated collateral.
    const funding = short ? shortCollateral(notional) - notional : notional
    return {
      admitted: true,
      policyHash,
      throttle,
      shares: shares.toString(),
      nextBook: {
        cashMicros: (BigInt(book.cashMicros) + (short ? notional : -notional)).toString(),
        buyingPowerMicros: (BigInt(book.buyingPowerMicros) - funding).toString(),
        positions: [
          ...book.positions,
          {
            symbol: candidate.symbol,
            side: candidate.side,
            cluster,
            notionalMicros: notional.toString(),
            stopRiskMicros: (shares * riskPerShare).toString(),
          },
        ],
      },
    }
  })
