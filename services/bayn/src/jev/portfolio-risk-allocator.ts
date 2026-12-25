import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { freezeEvidence } from '../immutable-evidence'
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
const PositiveGrossBps = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(20_000))
const LeveragedWeightBps = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(40_000))
const LeveragedNetBps = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(40_000))

const portfolioWeightBoundsFilter = Schema.makeFilter(
  (policy: {
    readonly maxPerPositionWeightBps: number
    readonly maxPortfolioGrossWeightBps: number
    readonly maxPortfolioNetDirectionalWeightBps: number
  }) =>
    policy.maxPerPositionWeightBps <= policy.maxPortfolioGrossWeightBps &&
    policy.maxPortfolioNetDirectionalWeightBps <= policy.maxPortfolioGrossWeightBps,
  { expected: 'position and directional weights bounded by the gross weight cap' },
)

export const PortfolioRiskPolicyV1Schema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-portfolio-risk-policy.v1'),
  maxConcurrentPositions: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(universeSize)),
  maxPortfolioGrossWeightBps: PositiveGrossBps,
  maxPortfolioNetDirectionalWeightBps: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
  maxAggregateOpenRiskBps: PositiveBps,
  maxPerPositionWeightBps: PositiveBps,
  // The relaxed research cap may allow a pair, but no policy permits stacking three.
  maxSameDirectionPerCluster: Schema.Literals([1, 2]),
  riskBudgetBps: PositiveBps,
  hardHaltDrawdownBps: PositiveBps,
}).check(portfolioWeightBoundsFilter)

/** Versioned leveraged portfolio risk envelope (`bayn.jev-portfolio-risk-policy.v2`, up to 4x Reg-T DTBP). */
export const PortfolioRiskPolicyV2Schema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-portfolio-risk-policy.v2'),
  maxConcurrentPositions: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(universeSize)),
  maxPortfolioGrossWeightBps: LeveragedWeightBps,
  maxPortfolioNetDirectionalWeightBps: LeveragedNetBps,
  maxAggregateOpenRiskBps: PositiveBps,
  maxPerPositionWeightBps: LeveragedWeightBps,
  maxSameDirectionPerCluster: Schema.Literals([1, 2]),
  riskBudgetBps: PositiveBps,
  hardHaltDrawdownBps: PositiveBps,
}).check(portfolioWeightBoundsFilter)

export const PortfolioRiskPolicySchema = Schema.Union([PortfolioRiskPolicyV1Schema, PortfolioRiskPolicyV2Schema])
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

type AllocationEvidence = {
  readonly policyHash: string
  readonly throttle: ReturnType<typeof observeDrawdown>
}

type AllocationDecision = AllocationEvidence &
  (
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

type PositionDecision =
  | { readonly admitted: false; readonly reason: AllocationRejection }
  | { readonly admitted: true; readonly shares: string; readonly position: PortfolioRiskPosition }

const allocationCut = (book: PortfolioRiskBook, previous: IntradayDrawdownState, policy: PortfolioRiskPolicy) =>
  Result.gen(function* () {
    const policyHash = yield* hashPolicy(policy)
    const current = balances(book)
    if (current.equityMicros <= 0n)
      return yield* Result.fail(new JevContractError({ message: 'Portfolio equity must be positive' }))
    const throttle = observeDrawdown(previous, current.equityMicros, policy)
    return { book, policy, policyHash, current, throttle }
  })

type AllocationMode =
  | { readonly kind: 'filled' }
  | { readonly kind: 'pending'; readonly reservations: readonly PortfolioRiskPosition[] }

const sizePosition = (
  { book, policy, current, throttle }: Result.Result.Success<ReturnType<typeof allocationCut>>,
  candidate: PortfolioRiskCandidate,
  mode: AllocationMode,
): PositionDecision => {
  const reject = (reason: AllocationRejection): PositionDecision => ({ admitted: false, reason })
  if (throttle.state.halted) return reject('SESSION_HALTED')

  const equity = current.equityMicros
  let gross = current.grossNotionalMicros
  let risk = current.aggregateOpenRiskMicros
  let funding = min(current.availableCashMicros, BigInt(book.buyingPowerMicros))
  // Opposing pending orders may never fill. Bound the all-long and all-short fill subsets separately.
  let longNet = current.netDirectionalNotionalMicros
  let shortNet = -longNet
  const pending = mode.kind === 'pending'
  const reservations = pending ? mode.reservations : []
  for (const position of reservations) {
    const notional = BigInt(position.notionalMicros)
    gross += notional
    risk += BigInt(position.stopRiskMicros)
    if (position.side === RiskParitySide.Short) {
      shortNet += notional
      funding -= shortCollateral(notional)
    } else {
      longNet += notional
      funding -= notional
    }
  }
  if (funding < 0n) return reject('COLLATERAL_DEFICIT')
  const positions = pending ? [...book.positions, ...reservations] : book.positions
  const grossLimit = (equity * BigInt(policy.maxPortfolioGrossWeightBps)) / BPS
  const netLimit = (equity * BigInt(policy.maxPortfolioNetDirectionalWeightBps)) / BPS
  const positionLimit = (equity * BigInt(policy.maxPerPositionWeightBps)) / BPS
  const riskLimit = (equity * BigInt(policy.maxAggregateOpenRiskBps)) / BPS
  const clusterCounts = new Map<string, number>()
  for (const position of positions) {
    const key = `${position.cluster}:${position.side}`
    const count = (clusterCounts.get(key) ?? 0) + 1
    if (count > policy.maxSameDirectionPerCluster || BigInt(position.notionalMicros) > positionLimit)
      return reject('EXISTING_LIMIT_BREACH')
    clusterCounts.set(key, count)
  }
  if (
    positions.length > policy.maxConcurrentPositions ||
    gross > grossLimit ||
    max(longNet, shortNet) > netLimit ||
    risk > riskLimit
  )
    return reject('EXISTING_LIMIT_BREACH')
  if (positions.length === policy.maxConcurrentPositions) return reject('SLOT_LIMIT')
  if (positions.some(({ symbol }) => symbol === candidate.symbol)) return reject('SYMBOL_ALREADY_OPEN')
  const cluster = clusterBySymbol[candidate.symbol]
  if ((clusterCounts.get(`${cluster}:${candidate.side}`) ?? 0) >= policy.maxSameDirectionPerCluster)
    return reject('CLUSTER_LIMIT')

  const effectivePrice = BigInt(candidate.effectiveEntryPriceMicros)
  const stopPrice = BigInt(candidate.stopPriceMicros)
  const plannedPrice = BigInt(candidate.plannedEntryPriceMicros)
  const stop = evaluateEffectiveStopFloorGuard({
    side: candidate.side,
    plannedEntryPriceMicros: plannedPrice,
    effectiveEntryPriceMicros: effectivePrice,
    stopPriceMicros: stopPrice,
    ...STOP_FLOORS,
  })
  if (!stop.admitted || stop.plannedStopDistanceMicros === null || stop.effectiveStopDistanceMicros === null)
    return reject('INVALID_STOP')
  const riskPerShare = max(BigInt(stop.plannedStopDistanceMicros), BigInt(stop.effectiveStopDistanceMicros))
  const short = candidate.side === RiskParitySide.Short
  const price = pending ? max(plannedPrice, effectivePrice) : effectivePrice
  const requiredBps = short ? (pending ? collateralBps : collateralBps - BPS) : BPS
  const fundingNotional = (funding * BPS) / requiredBps
  const shares = [
    BigInt(candidate.maximumShares),
    positionLimit / price,
    (grossLimit - gross) / price,
    (netLimit - (short ? shortNet : longNet)) / price,
    fundingNotional / price,
    min(BigInt(throttle.riskBudgetMicros), riskLimit - risk) / riskPerShare,
  ].reduce(min)
  if (shares === 0n) return reject('NO_WHOLE_SHARE_CAPACITY')

  const notional = shares * price
  return {
    admitted: true,
    shares: shares.toString(),
    position: {
      symbol: candidate.symbol,
      side: candidate.side,
      cluster,
      notionalMicros: notional.toString(),
      stopRiskMicros: (shares * riskPerShare).toString(),
    },
  }
}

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
    const cut = yield* allocationCut(book, previous, policy)
    const { policyHash, throttle } = cut
    const decision = sizePosition(cut, candidate, { kind: 'filled' })
    if (!decision.admitted) return { ...decision, policyHash, throttle }

    const notional = BigInt(decision.position.notionalMicros)
    const short = candidate.side === RiskParitySide.Short
    // Short proceeds stay in ledger cash and fund part of this slot's segregated collateral.
    const funding = short ? shortCollateral(notional) - notional : notional
    return {
      admitted: true,
      policyHash,
      throttle,
      shares: decision.shares,
      nextBook: {
        cashMicros: (BigInt(book.cashMicros) + (short ? notional : -notional)).toString(),
        buyingPowerMicros: (BigInt(book.buyingPowerMicros) - funding).toString(),
        positions: [...book.positions, decision.position],
      },
    }
  })

const ConcurrentAllocationSchema = Schema.Struct({
  book: PortfolioRiskBookSchema,
  reservations: Schema.Array(PortfolioRiskPositionSchema).check(Schema.isMaxLength(universeSize)),
  candidates: Schema.Array(PortfolioRiskCandidateSchema),
  drawdown: IntradayDrawdownStateSchema,
  policy: PortfolioRiskPolicySchema,
}).check(
  Schema.makeFilter(
    ({ book, reservations }) => {
      const occupied = [...book.positions, ...reservations]
      return new Set(occupied.map(({ symbol }) => symbol)).size === occupied.length
    },
    { expected: 'disjoint held and pending symbols' },
  ),
)

export type ConcurrentPortfolioAllocation = AllocationEvidence & {
  readonly decisions: readonly PositionDecision[]
  readonly reservations: readonly PortfolioRiskPosition[]
}

/**
 * Reserve ranked shadow candidates against one pre-order snapshot. Carry the returned reservations
 * forward until reconciliation, not as filled positions. Cash and buying power are before reservations.
 */
export const allocateConcurrentPortfolioRisk = (
  input: typeof ConcurrentAllocationSchema.Type,
): Result.Result<ConcurrentPortfolioAllocation, JevContractError> =>
  Result.gen(function* () {
    const { book, drawdown, policy, reservations, candidates } = yield* decode(
      ConcurrentAllocationSchema,
      input,
      'Invalid concurrent portfolio allocation',
    )
    const cut = yield* allocationCut(book, drawdown, policy)
    const pending = [...reservations]
    const decisions = candidates.map((candidate) => {
      const decision = sizePosition(cut, candidate, { kind: 'pending', reservations: pending })
      if (decision.admitted) pending.push(decision.position)
      return decision
    })
    return freezeEvidence({ policyHash: cut.policyHash, throttle: cut.throttle, decisions, reservations: pending })
  })
