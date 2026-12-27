import { describe, expect, it } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { currentEquityUniverse } from '../strategy/intraday-market'
import {
  allocateConcurrentPortfolioRisk,
  allocatePortfolioRisk,
  defaultPortfolioRiskPolicy,
  evaluateIntradayDrawdownThrottle,
  portfolioRiskBalances,
  portfolioRiskPolicyHash,
  type PortfolioRiskBook,
  type PortfolioRiskCandidate,
  type PortfolioRiskPolicy,
} from './portfolio-risk-allocator'
import { RiskParitySide } from './risk-parity-sizing'
import { v53PortfolioRiskPolicy } from './v47-equity-policy'

const EQUITY = 100_000_000_000n
const PRICE = 100_000_000n
const { Long, Short } = RiskParitySide
type Symbol = PortfolioRiskCandidate['symbol']
const flat = (cash: bigint = EQUITY, buyingPower: bigint = cash): PortfolioRiskBook => ({
  cashMicros: cash.toString(),
  buyingPowerMicros: buyingPower.toString(),
  positions: [],
})
const water = (high: bigint = EQUITY) => ({ highWaterEquityMicros: high.toString(), halted: false })
const candidate = (
  symbol: Symbol,
  side: RiskParitySide = Long,
  price = PRICE,
  distance = 1_000_000n,
  limit = 10_000n,
): PortfolioRiskCandidate => ({
  symbol,
  side,
  plannedEntryPriceMicros: price.toString(),
  effectiveEntryPriceMicros: price.toString(),
  stopPriceMicros: (price + (side === Short ? distance : -distance)).toString(),
  maximumShares: limit.toString(),
})
const decide = (
  book: PortfolioRiskBook,
  entry: PortfolioRiskCandidate,
  policy: PortfolioRiskPolicy = defaultPortfolioRiskPolicy,
  session = water(),
) => Result.getOrThrow(allocatePortfolioRisk(book, entry, session, policy))

const admit = (...args: Parameters<typeof decide>) => {
  const decision = decide(...args)
  if (!decision.admitted) throw new Error(`Expected allocation; received ${decision.reason}`)
  const position = decision.nextBook.positions.at(-1)
  if (position === undefined) throw new Error('Admitted allocation has no position')
  return { ...decision, position }
}

describe('portfolio admissions', () => {
  it('covers the entire current equity universe without aliases or caller-selected clusters', () => {
    const coverage = {
      SEMICONDUCTORS: ['AMD', 'AVGO', 'COHR', 'CRDO', 'INTC', 'LITE', 'MRVL', 'MU', 'NVDA', 'SMH', 'SNDK', 'WDC'],
      MEGACAP_TECH: ['AAPL', 'AMZN', 'GOOGL', 'META', 'MSFT', 'NFLX', 'TSLA'],
      BROAD_INDEX: ['IWM', 'QQQ', 'SPY'],
    } as const
    expect<readonly string[]>(Object.values(coverage).flat().toSorted()).toEqual(currentEquityUniverse.symbols)
    for (const [cluster, symbols] of Object.entries(coverage)) {
      for (const symbol of symbols) expect<string>(admit(flat(), candidate(symbol)).position.cluster).toBe(cluster)
    }
    for (const symbol of ['UNLISTED', 'aapl', 'toString', '__proto__'])
      expect(Result.isFailure(allocatePortfolioRisk(flat(), { ...candidate('AAPL'), symbol }, water()))).toBe(true)
  })

  it('admits INTC long, NFLX short and MSFT long, then enforces the slot limit', () => {
    const a = admit(flat(), candidate('INTC'))
    const b = admit(a.nextBook, candidate('NFLX', Short))
    const c = admit(b.nextBook, candidate('MSFT'))
    expect(c.nextBook.positions.map(({ symbol, side }) => [symbol, side])).toEqual([
      ['INTC', Long],
      ['NFLX', Short],
      ['MSFT', Long],
    ])
    expect(Result.getOrThrow(portfolioRiskBalances(c.nextBook))).toEqual({
      equityMicros: EQUITY,
      grossNotionalMicros: 36_000_000_000n,
      netDirectionalNotionalMicros: 12_000_000_000n,
      aggregateOpenRiskMicros: 360_000_000n,
      shortCollateralMicros: 18_000_000_000n,
      availableCashMicros: 70_000_000_000n,
    })
    expect(decide(c.nextBook, candidate('SPY'))).toMatchObject({ admitted: false, reason: 'SLOT_LIMIT' })
  })

  it('blocks correlated same-side stacks and same-symbol flips without blocking opposite cluster directions', () => {
    const nvda = admit(flat(), candidate('NVDA', Short))
    for (const symbol of ['AMD', 'SMH'] as const)
      expect(decide(nvda.nextBook, candidate(symbol, Short))).toMatchObject({
        admitted: false,
        reason: 'CLUSTER_LIMIT',
      })
    expect(decide(nvda.nextBook, candidate('NVDA'))).toMatchObject({ admitted: false, reason: 'SYMBOL_ALREADY_OPEN' })
    expect(decide(nvda.nextBook, candidate('AMD')).admitted).toBe(true)

    const relaxed = { ...defaultPortfolioRiskPolicy, maxSameDirectionPerCluster: 2 } as const
    const amd = admit(nvda.nextBook, candidate('AMD', Short), relaxed)
    expect(decide(amd.nextBook, candidate('SMH', Short), relaxed)).toMatchObject({
      admitted: false,
      reason: 'CLUSTER_LIMIT',
    })
    expect(decide(amd.nextBook, candidate('MSFT'), defaultPortfolioRiskPolicy)).toMatchObject({
      admitted: false,
      reason: 'EXISTING_LIMIT_BREACH',
    })
  })

  it('sizes to the gross, per-position and absolute signed net caps independently', () => {
    const grossPolicy = {
      ...defaultPortfolioRiskPolicy,
      maxPortfolioGrossWeightBps: 1_000,
      maxPortfolioNetDirectionalWeightBps: 1_000,
      maxPerPositionWeightBps: 750,
    }
    const a = admit(flat(), candidate('INTC', Long, PRICE, 150_000n), grossPolicy)
    expect(a.shares).toBe('75')
    const b = admit(a.nextBook, candidate('NFLX', Short, PRICE, 150_000n), grossPolicy)
    expect(b.shares).toBe('25')
    expect(decide(b.nextBook, candidate('SPY'), grossPolicy)).toMatchObject({
      admitted: false,
      reason: 'NO_WHOLE_SHARE_CAPACITY',
    })

    const netPolicy = { ...defaultPortfolioRiskPolicy, maxPortfolioNetDirectionalWeightBps: 1_500 }
    for (const side of [Long, Short]) {
      const directional = admit(flat(), candidate('INTC', side, PRICE, 150_000n), netPolicy)
      expect(directional.shares).toBe('150')
      expect(decide(directional.nextBook, candidate('SPY', side), netPolicy)).toMatchObject({
        admitted: false,
        reason: 'NO_WHOLE_SHARE_CAPACITY',
      })
      expect(
        admit(directional.nextBook, candidate('SPY', side === Short ? Long : Short, PRICE, 150_000n), netPolicy).shares,
      ).toBe('200')
    }
  })

  it('clips to residual risk and rejects an existing aggregate risk breach of a single micro', () => {
    const policy = { ...defaultPortfolioRiskPolicy, maxAggregateOpenRiskBps: 18 }
    const a = admit(flat(), candidate('INTC'), policy)
    const b = admit(a.nextBook, candidate('SPY', Short), policy)
    expect(a.position.stopRiskMicros).toBe('120000000')
    expect(b.position.stopRiskMicros).toBe('60000000')
    expect(decide(b.nextBook, candidate('META'), policy)).toMatchObject({
      admitted: false,
      reason: 'NO_WHOLE_SHARE_CAPACITY',
    })
    const over = { ...b.nextBook, positions: [a.position, { ...b.position, stopRiskMicros: '60000001' }] }
    expect(decide(over, candidate('META'), policy)).toMatchObject({ admitted: false, reason: 'EXISTING_LIMIT_BREACH' })
  })

  it('segregates short proceeds, rounds collateral upward per open short, and honors independent buying power', () => {
    const odd = PRICE + 1n
    const entry = candidate('NVDA', Short, odd, 1_000_000n, 1n)
    expect(decide(flat(EQUITY, 50_000_000n), entry)).toMatchObject({
      admitted: false,
      reason: 'NO_WHOLE_SHARE_CAPACITY',
    })
    const first = admit(flat(EQUITY, 50_000_001n), entry)
    expect(first.nextBook.cashMicros).toBe((EQUITY + odd).toString())
    expect(first.nextBook.buyingPowerMicros).toBe('0')
    expect(decide(first.nextBook, candidate('SPY'))).toMatchObject({
      admitted: false,
      reason: 'NO_WHOLE_SHARE_CAPACITY',
    })

    const second = admit(
      { ...first.nextBook, buyingPowerMicros: EQUITY.toString() },
      candidate('NFLX', Short, odd, 1_000_000n, 1n),
    )
    const balances = Result.getOrThrow(portfolioRiskBalances(second.nextBook))
    expect(balances.equityMicros).toBe(EQUITY)
    expect(balances.shortCollateralMicros).toBe(300_000_004n)
    expect(balances.availableCashMicros).toBe(EQUITY - 100_000_002n)
    const deficit = { ...first.nextBook, cashMicros: '150000001' }
    expect(decide(deficit, candidate('SPY'), defaultPortfolioRiskPolicy, water(50_000_000n))).toMatchObject({
      admitted: false,
      reason: 'COLLATERAL_DEFICIT',
    })
  })

  it('uses the wider stop distance and enforces the 15 bp post-drift floor down to the micro', () => {
    const entry = candidate('INTC', Long, PRICE, 1_000_000n)
    const atFloor = { ...entry, effectiveEntryPriceMicros: '99149000' }
    expect(admit(flat(), atFloor).shares).toBe('120')
    expect(decide(flat(), { ...atFloor, effectiveEntryPriceMicros: '99148723' })).toMatchObject({
      admitted: false,
      reason: 'INVALID_STOP',
    })
    expect(decide(flat(), { ...entry, stopPriceMicros: '100000001' })).toMatchObject({
      admitted: false,
      reason: 'INVALID_STOP',
    })
  })

  it('fails closed on malformed books, positions, proposals and policies', () => {
    const entry = candidate('MU')
    const { position } = admit(flat(), entry)
    for (const book of [
      null,
      { ...flat(), cashMicros: '-1' },
      { ...flat(), buyingPowerMicros: '1e10' },
      { ...flat(), pendingOrders: [] },
      { ...flat(), positions: [position, position] },
      { ...flat(), positions: [{ ...position, cluster: 'BROAD_INDEX' }] },
      { ...flat(), positions: [{ ...position, stopRiskMicros: '0' }] },
      { ...flat(), positions: [{ ...position, stopRiskMicros: '-1' }] },
      { ...flat(1n), positions: [{ ...position, side: Short }] },
    ])
      expect(Result.isFailure(allocatePortfolioRisk(book, entry, water()))).toBe(true)
    for (const invalid of [
      { ...entry, maximumShares: '1.5' },
      { ...entry, effectiveEntryPriceMicros: 100_000_000 },
      { ...entry, side: 'BUY' },
      { ...entry, stopPriceMicros: '0' },
    ])
      expect(Result.isFailure(allocatePortfolioRisk(flat(), invalid, water()))).toBe(true)
    for (const patch of [
      { maxConcurrentPositions: 0 },
      { maxPortfolioGrossWeightBps: 1_999 },
      { maxPortfolioNetDirectionalWeightBps: -1 },
      { maxAggregateOpenRiskBps: 1.5 },
      { maxSameDirectionPerCluster: 3 },
      { hardHaltDrawdownBps: 0 },
      { riskBudgetBps: 10_001 },
      { unexpected: true },
    ]) {
      const policy = { ...defaultPortfolioRiskPolicy, ...patch }
      expect(Result.isFailure(portfolioRiskPolicyHash(policy))).toBe(true)
      expect(Result.isFailure(allocatePortfolioRisk(flat(), entry, water(), policy))).toBe(true)
    }
  })

  it('enforces existing per-position breach guard and rejects zero-risk sentinel positions', () => {
    const driftedPolicy: PortfolioRiskPolicy = {
      ...defaultPortfolioRiskPolicy,
      maxConcurrentPositions: 4,
      maxPortfolioGrossWeightBps: 15_000,
      maxPortfolioNetDirectionalWeightBps: 10_000,
      maxAggregateOpenRiskBps: 180,
      maxPerPositionWeightBps: 5_000,
      maxSameDirectionPerCluster: 2,
      riskBudgetBps: 45,
      hardHaltDrawdownBps: 180,
    }
    const driftedBook: PortfolioRiskBook = {
      cashMicros: '50000000000',
      buyingPowerMicros: '50000000000',
      positions: [
        {
          symbol: 'NVDA',
          side: Long,
          cluster: 'SEMICONDUCTORS',
          // 50.09% of equity ($100,180,000,000) exceeds maxPerPositionWeightBps (50%)
          notionalMicros: '50180000000',
          stopRiskMicros: '120000000',
        },
      ],
    }
    expect(decide(driftedBook, candidate('INTC', Long, PRICE, 500_000n, 1_000n), driftedPolicy)).toMatchObject({
      admitted: false,
      reason: 'EXISTING_LIMIT_BREACH',
    })
    const zeroRiskBook: PortfolioRiskBook = {
      ...driftedBook,
      positions: [{ ...driftedBook.positions[0]!, notionalMicros: '40000000000', stopRiskMicros: '0' }],
    }
    expect(Result.isFailure(allocatePortfolioRisk(zeroRiskBook, candidate('INTC'), water(), driftedPolicy))).toBe(true)
  })

  it('rejects both same-direction and opposite-direction entries when existing net exceeds cap', () => {
    const netCapBook: PortfolioRiskBook = {
      cashMicros: '65000000000',
      buyingPowerMicros: '65000000000',
      positions: [
        {
          symbol: 'NVDA',
          side: Long,
          cluster: 'SEMICONDUCTORS',
          notionalMicros: '18000000000',
          stopRiskMicros: '120000000',
        },
        {
          symbol: 'MSFT',
          side: Long,
          cluster: 'MEGACAP_TECH',
          notionalMicros: '18000000000',
          stopRiskMicros: '120000000',
        },
      ],
    }
    // Equity = $101B micros, net = +$36B (> 30% = $30.3B).
    expect(decide(netCapBook, candidate('SPY', Long))).toMatchObject({
      admitted: false,
      reason: 'EXISTING_LIMIT_BREACH',
    })
    expect(decide(netCapBook, candidate('SPY', Short))).toMatchObject({
      admitted: false,
      reason: 'EXISTING_LIMIT_BREACH',
    })
  })
})

describe('concurrent pre-fill reservations', () => {
  const batch = (candidates: readonly PortfolioRiskCandidate[]) => ({
    book: flat(),
    reservations: [],
    candidates,
    drawdown: water(),
    policy: defaultPortfolioRiskPolicy,
  })
  const reserve = (input: Parameters<typeof allocateConcurrentPortfolioRisk>[0]) =>
    Result.getOrThrow(allocateConcurrentPortfolioRisk(input))

  it('bounds either one-sided fill subset, even if the opposite order never executes', () => {
    for (const side of [Long, Short]) {
      const inverse = side === Long ? Short : Long
      const input = batch([
        candidate('NVDA', side, PRICE, 150_000n),
        candidate('AAPL', inverse, PRICE, 150_000n),
        candidate('SPY', side, PRICE, 150_000n),
      ])
      const result = reserve(input)
      expect(result.decisions.map((d) => d.admitted && d.shares)).toEqual(['200', '200', '100'])
      expect(result.reservations.map((p) => p.stopRiskMicros)).toEqual(['30000000', '30000000', '15000000'])
      expect(input.book).toEqual(flat())
      expect(input.reservations).toEqual([])
      const first = reserve({ ...input, candidates: input.candidates.slice(0, 2) })
      const next = reserve({ ...input, candidates: input.candidates.slice(2), reservations: first.reservations })
      expect(next.reservations).toEqual(result.reservations)
      expect(first.reservations).toHaveLength(2)
      expect(Object.isFrozen(next.reservations)).toBe(true)
      expect(Object.isFrozen(next.reservations[0])).toBe(true)
    }
  })

  it('respects free cash even when leveraged v53 buying power could fund more shorts', () => {
    const input = batch([candidate('NVDA', Short), candidate('AAPL'), candidate('SPY')])
    const snapshot = { ...input, policy: v53PortfolioRiskPolicy, book: flat(EQUITY, 2n * EQUITY) }
    const outcomes = (result: ReturnType<typeof reserve>) =>
      result.decisions.map((d) => (d.admitted ? d.shares : d.reason))
    expect(outcomes(reserve(snapshot))).toEqual(['666', '1', 'NO_WHOLE_SHARE_CAPACITY'])

    // A settled $10k short adds $10k to cash but locks $15k, leaving $95k before the next order.
    const held = admit(snapshot.book, candidate('MSFT', Short, PRICE, 1_000_000n, 100n), v53PortfolioRiskPolicy)
    expect(outcomes(reserve({ ...snapshot, book: held.nextBook }))).toEqual([
      '633',
      'NO_WHOLE_SHARE_CAPACITY',
      'NO_WHOLE_SHARE_CAPACITY',
    ])
  })

  it('reserves 150% up front per short, including the odd micro, with no sale proceeds to spend', () => {
    const odd = PRICE + 1n
    const input = batch([candidate('NVDA', Short, odd, 1_000_000n, 1n), candidate('SPY', Short, odd)])
    const shares = (power: bigint) =>
      reserve({ ...input, book: flat(EQUITY, power) }).decisions.map((d) => (d.admitted ? d.shares : d.reason))
    expect(shares(150_000_001n)).toEqual(['NO_WHOLE_SHARE_CAPACITY', 'NO_WHOLE_SHARE_CAPACITY'])
    expect(shares(150_000_002n)).toEqual(['1', 'NO_WHOLE_SHARE_CAPACITY'])
    expect(shares(300_000_003n)).toEqual(['1', 'NO_WHOLE_SHARE_CAPACITY'])
    expect(shares(300_000_004n)).toEqual(['1', '1'])
    const short = { ...candidate('NVDA', Short), effectiveEntryPriceMicros: '99000000' }
    const plan = reserve({ ...batch([short, candidate('SPY')]), book: flat(EQUITY, 150_000_000n) })
    expect(plan.reservations).toMatchObject([{ notionalMicros: '100000000', stopRiskMicros: '2000000' }])
    expect(plan.decisions[1]).toEqual({ admitted: false, reason: 'NO_WHOLE_SHARE_CAPACITY' })
  })

  it('counts settled and pending risk, slots, symbols and cluster direction without charging rejected rows', () => {
    const held = admit(flat(), candidate('NVDA'))
    const input = {
      ...batch([
        candidate('NVDA', Short),
        candidate('MSFT', Short),
        candidate('MSFT'),
        candidate('AAPL', Short),
        candidate('SPY'),
        candidate('AMD', Short),
      ]),
      book: held.nextBook,
      policy: { ...defaultPortfolioRiskPolicy, maxAggregateOpenRiskBps: 25 },
    }
    const result = reserve(input)
    expect(result.decisions.map((d) => (d.admitted ? d.shares : d.reason))).toEqual([
      'SYMBOL_ALREADY_OPEN',
      '120',
      'SYMBOL_ALREADY_OPEN',
      'CLUSTER_LIMIT',
      '10',
      'SLOT_LIMIT',
    ])
    expect(result.reservations.map((p) => p.symbol)).toEqual(['MSFT', 'SPY'])
    const short = result.reservations[0]!
    const next = { ...input, candidates: [candidate('SPY')] }
    const residual = (stopRiskMicros: string) =>
      reserve({ ...next, reservations: [{ ...short, stopRiskMicros }] }).decisions[0]
    expect(residual('129000000')).toMatchObject({ admitted: true, shares: '1' })
    expect(residual('129000001')).toEqual({ admitted: false, reason: 'NO_WHOLE_SHARE_CAPACITY' })
    expect(residual('130000001')).toEqual({ admitted: false, reason: 'EXISTING_LIMIT_BREACH' })
    for (const reservations of [
      [held.position],
      [short, short],
      [{ ...short, stopRiskMicros: '0' }],
      [{ ...short, stopRiskMicros: '-1' }],
    ])
      expect(Result.isFailure(allocateConcurrentPortfolioRisk({ ...next, reservations }))).toBe(true)
  })

  it('never nets away an existing breach and never allocates while halted, under-collateralized or unprotected', () => {
    const { position } = admit(flat(), candidate('NVDA', Short))
    const input = batch([candidate('SPY')])
    const short = { ...position, notionalMicros: '31000000000' }
    const policy = { ...defaultPortfolioRiskPolicy, maxPerPositionWeightBps: 4_000 }
    expect(reserve({ ...input, reservations: [short], policy }).decisions[0]).toEqual({
      admitted: false,
      reason: 'EXISTING_LIMIT_BREACH',
    })
    const zero = { ...position, stopRiskMicros: '0' }
    expect(
      Result.isFailure(allocateConcurrentPortfolioRisk({ ...input, book: { ...flat(), positions: [zero] } })),
    ).toBe(true)
    expect(reserve({ ...input, drawdown: { ...water(), halted: true } }).decisions[0]).toEqual({
      admitted: false,
      reason: 'SESSION_HALTED',
    })
    expect(reserve({ ...input, book: flat(EQUITY, 1n), reservations: [position] }).decisions[0]).toEqual({
      admitted: false,
      reason: 'COLLATERAL_DEFICIT',
    })
    expect(reserve(batch([candidate('NVDA', Long, PRICE, 149_999n)])).decisions[0]).toEqual({
      admitted: false,
      reason: 'INVALID_STOP',
    })
  })

  it('property: every fill subset respects gross, signed net, stop risk and initial collateral', () => {
    const order = fc.record({
      symbol: fc.constantFrom<Symbol>('NVDA', 'AMD', 'MSFT', 'NFLX', 'AAPL', 'QQQ', 'SPY'),
      side: fc.constantFrom(Long, Short),
      price: fc.bigInt({ min: PRICE, max: 5n * PRICE }),
      stop: fc.bigInt({ min: 750_000n, max: 5_000_000n }),
    })
    fc.assert(
      fc.property(
        fc.array(order, { minLength: 1, maxLength: 10 }),
        fc.bigInt({ min: PRICE, max: EQUITY }),
        fc.constantFrom(Long, Short),
        (orders, buyingPower, side) => {
          const held = admit(flat(), candidate('INTC', side, PRICE, 1_000_000n, 10n))
          const book = { ...held.nextBook, buyingPowerMicros: buyingPower.toString() }
          const input = batch(orders.map((o) => candidate(o.symbol, o.side, o.price, o.stop)))
          const policy = { ...input.policy, maxConcurrentPositions: 4, maxSameDirectionPerCluster: 2 } as const
          const { reservations } = reserve({ ...input, book, policy })
          expect(reservations.length).toBeLessThanOrEqual(3)
          expect(new Set(reservations.map(({ symbol }) => symbol)).size).toBe(reservations.length)
          for (let mask = 0; mask < 1 << reservations.length; mask++) {
            let gross = 10n * PRICE
            let net = side === Short ? -gross : gross
            let risk = 10_000_000n
            let funding = 0n
            for (const [index, p] of reservations.entries()) {
              if (!(mask & (1 << index))) continue
              const amount = BigInt(p.notionalMicros)
              gross += amount
              net += p.side === Short ? -amount : amount
              expect(BigInt(p.stopRiskMicros)).toBeGreaterThan(0n)
              risk += BigInt(p.stopRiskMicros)
              funding += p.side === Short ? (3n * amount + 1n) / 2n : amount
            }
            expect(gross).toBeLessThanOrEqual(60_000_000_000n)
            expect(net < 0n ? -net : net).toBeLessThanOrEqual(30_000_000_000n)
            expect(risk).toBeLessThanOrEqual(360_000_000n)
            expect(funding).toBeLessThanOrEqual(buyingPower)
            expect(funding).toBeLessThanOrEqual(EQUITY - (side === Long ? 10n : 5n) * PRICE)
          }
        },
      ),
      { seed: 53_150, numRuns: 300 },
    )
  })
})

describe('session drawdown throttle', () => {
  it('interpolates through half risk at 40 bp and latches exactly at 80 bp', () => {
    const observe = (equity: bigint, previous = water()) =>
      Result.getOrThrow(evaluateIntradayDrawdownThrottle(previous, equity.toString()))
    expect(observe(EQUITY)).toMatchObject({ riskMultiplierBpsFloor: '10000', riskBudgetMicros: '120000000' })
    expect(observe(99_600_000_000n)).toMatchObject({
      riskMultiplierBpsFloor: '5000',
      drawdownBpsFloor: '40',
      riskBudgetMicros: '59760000',
    })
    expect(observe(99_200_000_001n)).toMatchObject({ state: { halted: false }, drawdownBpsFloor: '79' })
    const halted = observe(99_200_000_000n)
    expect(halted).toMatchObject({
      state: { halted: true },
      riskMultiplierBpsFloor: '0',
      riskBudgetMicros: '0',
      drawdownBpsFloor: '80',
    })
    expect(observe(EQUITY + 1n, halted.state)).toMatchObject({
      state: { highWaterEquityMicros: (EQUITY + 1n).toString(), halted: true },
      riskBudgetMicros: '0',
    })
    expect(decide(flat(), candidate('SPY'), defaultPortfolioRiskPolicy, halted.state)).toMatchObject({
      admitted: false,
      reason: 'SESSION_HALTED',
    })
    expect(admit(flat(99_600_000_000n), candidate('SPY')).shares).toBe('59')
    expect(observe(EQUITY + 1n)).toMatchObject({ state: water(EQUITY + 1n) })
  })

  it('fails closed on absent, invalid or untrusted watermark encodings', () => {
    for (const state of [
      undefined,
      {},
      { halted: false },
      { highWaterEquityMicros: EQUITY.toString() },
      { ...water(), highWaterEquityMicros: '0' },
      { ...water(), highWaterEquityMicros: EQUITY },
      { ...water(), halted: 'false' },
      { ...water(), forgedCurrentEquity: EQUITY.toString() },
    ]) {
      expect(Result.isFailure(evaluateIntradayDrawdownThrottle(state, EQUITY.toString()))).toBe(true)
      expect(Result.isFailure(allocatePortfolioRisk(flat(), candidate('SPY'), state))).toBe(true)
    }
    for (const equity of [EQUITY, '0', '-1', '1e11', undefined])
      expect(Result.isFailure(evaluateIntradayDrawdownThrottle(water(), equity))).toBe(true)
  })

  it('property: the exact budget follows the unrounded monotone throttle and the halt cannot recover intraday', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 10_000n, max: 10n ** 22n }),
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 0, max: 15_000 }),
        fc.integer({ min: 0, max: 15_000 }),
        (high, halt, a, b) => {
          const policy = { ...defaultPortfolioRiskPolicy, hardHaltDrawdownBps: halt }
          const [smaller, larger] = a <= b ? [a, b] : [b, a]
          const budget = (loss: number) => {
            const equity = high - (high * BigInt(loss)) / 1_000_000n
            const { state, riskBudgetMicros } = Result.getOrThrow(
              evaluateIntradayDrawdownThrottle(water(high), equity.toString(), policy),
            )
            const remaining = high * BigInt(halt) - (high - equity) * 10_000n
            expect(state.halted).toBe(remaining <= 0n)
            expect(BigInt(riskBudgetMicros)).toBe(
              remaining <= 0n ? 0n : (equity * 12n * remaining) / (10_000n * high * BigInt(halt)),
            )
            if (state.halted) {
              const recovered = Result.getOrThrow(
                evaluateIntradayDrawdownThrottle(state, (high + 1n).toString(), policy),
              )
              expect(recovered.state.halted).toBe(true)
              expect(recovered.riskBudgetMicros).toBe('0')
            }
            return BigInt(riskBudgetMicros)
          }
          expect(budget(larger)).toBeLessThanOrEqual(budget(smaller))
        },
      ),
      { seed: 8024, numRuns: 500 },
    )
  })
})

describe('portfolio risk invariants', () => {
  const clusters = {
    AMD: 'SEMICONDUCTORS',
    NVDA: 'SEMICONDUCTORS',
    SMH: 'SEMICONDUCTORS',
    INTC: 'SEMICONDUCTORS',
    NFLX: 'MEGACAP_TECH',
    MSFT: 'MEGACAP_TECH',
    AAPL: 'MEGACAP_TECH',
    SPY: 'BROAD_INDEX',
    QQQ: 'BROAD_INDEX',
  } as const

  it('property: every sequential allocation matches an independent whole-share enumeration and conserves capital', () => {
    const trade = fc.record({
      symbol: fc.constantFrom<keyof typeof clusters>(
        'AMD',
        'NVDA',
        'SMH',
        'INTC',
        'NFLX',
        'MSFT',
        'AAPL',
        'SPY',
        'QQQ',
      ),
      side: fc.constantFrom(Long, Short),
      priceBps: fc.integer({ min: 5, max: 3_000 }),
      distanceBps: fc.integer({ min: 16, max: 800 }),
      shares: fc.integer({ min: 1, max: 15 }),
    })
    fc.assert(
      fc.property(
        fc.bigInt({ min: 10_000_000n, max: 10n ** 22n }),
        fc.integer({ min: 1, max: 3 }),
        fc.constantFrom<1 | 2>(1, 2),
        fc.constantFrom(12, 18, 24),
        fc.integer({ min: 0, max: 10_000 }),
        fc.array(trade, { minLength: 5, maxLength: 16 }),
        (equity, slots, clusterCap, riskBps, buyingPowerBps, orders) => {
          const policy: PortfolioRiskPolicy = {
            ...defaultPortfolioRiskPolicy,
            maxConcurrentPositions: slots,
            maxSameDirectionPerCluster: clusterCap,
            riskBudgetBps: riskBps,
          }
          let book = flat(equity, (equity * BigInt(buyingPowerBps)) / 10_000n)
          let long = 0n
          let short = 0n
          let reserve = 0n
          let risk = 0n
          const positions = new Map<keyof typeof clusters, RiskParitySide>()

          for (const { symbol, side, priceBps, distanceBps, shares } of orders) {
            const price = (equity * BigInt(priceBps)) / 10_000n + 1n
            const distance = (price * BigInt(distanceBps)) / 10_000n + 1n
            const sameClusterSide = [...positions].filter(
              ([held, heldSide]) => heldSide === side && clusters[held] === clusters[symbol],
            ).length
            const free = BigInt(book.cashMicros) - reserve
            let feasible = 0n
            for (let q = 1n; q <= BigInt(shares); q++) {
              const notional = price * q
              const margin = side === Short ? (3n * notional + 1n) / 2n - notional : notional
              const net = long - short + (side === Long ? notional : -notional)
              if (
                positions.size < slots &&
                !positions.has(symbol) &&
                sameClusterSide < clusterCap &&
                (long + short + notional) * 10_000n <= equity * 6_000n &&
                net * 10_000n <= equity * 3_000n &&
                -net * 10_000n <= equity * 3_000n &&
                notional * 10_000n <= equity * 2_000n &&
                (risk + q * distance) * 10_000n <= equity * 36n &&
                q * distance * 10_000n <= equity * BigInt(riskBps) &&
                margin <= free &&
                margin <= BigInt(book.buyingPowerMicros)
              )
                feasible = q
            }

            const decision = decide(
              book,
              candidate(symbol, side, price, distance, BigInt(shares)),
              policy,
              water(equity),
            )
            expect(decision.admitted ? BigInt(decision.shares) : 0n).toBe(feasible)
            if (!decision.admitted) continue
            const notional = feasible * price
            const oldCash = BigInt(book.cashMicros)
            const oldPower = BigInt(book.buyingPowerMicros)
            const oldReserve = reserve
            if (side === Long) long += notional
            else {
              short += notional
              reserve += (notional * 3n + 1n) / 2n
            }
            risk += feasible * distance
            positions.set(symbol, side)
            book = decision.nextBook
            expect(book.positions.map((p) => [p.symbol, p.side])).toEqual([...positions])
            expect(BigInt(book.cashMicros) - oldCash).toBe(side === Long ? -notional : notional)
            const valued = Result.getOrThrow(portfolioRiskBalances(book))
            expect(valued).toEqual({
              equityMicros: equity,
              grossNotionalMicros: long + short,
              netDirectionalNotionalMicros: long - short,
              aggregateOpenRiskMicros: risk,
              shortCollateralMicros: reserve,
              availableCashMicros: equity - long + short - reserve,
            })
            expect(oldPower - BigInt(book.buyingPowerMicros)).toBe(free - valued.availableCashMicros)
            expect(reserve - oldReserve).toBe(side === Short ? (notional * 3n + 1n) / 2n : 0n)
          }
        },
      ),
      { seed: 12_036, numRuns: 500 },
    )
  })

  it('property: validated policy hashes are canonical and bind risk changes', () => {
    const hash = (policy: unknown) => Result.getOrThrow(portfolioRiskPolicyHash(policy))
    expect(hash(defaultPortfolioRiskPolicy)).toBe('77ef61ecc7cb2ff35e69b7df539fed650f4d35badfda4b1ba280200e2e54345d')
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 1, max: 100 }),
        (riskBudgetBps, hardHaltDrawdownBps) => {
          const policy = { ...defaultPortfolioRiskPolicy, riskBudgetBps, hardHaltDrawdownBps }
          expect(hash(policy)).toBe(hash(Object.fromEntries(Object.entries(policy).reverse())))
          expect(hash(policy)).not.toBe(hash({ ...policy, riskBudgetBps: riskBudgetBps + 1 }))
          expect(hash(policy)).not.toBe(hash({ ...policy, hardHaltDrawdownBps: hardHaltDrawdownBps + 1 }))
        },
      ),
      { seed: 252, numRuns: 150 },
    )
  })
})
